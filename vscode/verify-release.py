"""Check the complete release before uploading the first VSIX to the Marketplace."""

import hashlib
import json
import sys
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify(release, directory):
    version = release["tag_name"].removeprefix("vscode-v")
    targets = ("linux-x64", "linux-arm64", "alpine-x64", "alpine-arm64", "darwin-arm64")
    packages = {f"polytoken-{target}-{version}.vsix": target for target in targets}
    if {path.name for path in directory.glob("*.vsix")} != packages.keys():
        raise ValueError(f"Expected exactly the five platform VSIXs for {version}")

    # Bind the checksums to the publication event, including on workflow reruns.
    sums = directory / "SHA256SUMS"
    published = {asset["name"]: asset["digest"] for asset in release["assets"]}
    if published[sums.name] != f"sha256:{digest(sums)}":
        raise ValueError("SHA256SUMS differs from the published release")
    plugin = digest(directory / "comment.pt-plugin")
    expected = {f"{plugin}  comment.pt-plugin"}
    expected.update(f"{digest(directory / name)}  {name}" for name in packages)
    if set(sums.read_text().splitlines()) != expected:
        raise ValueError("Release assets do not match SHA256SUMS")

    for name, target in packages.items():
        with ZipFile(directory / name) as vsix:
            manifest = json.loads(vsix.read("extension/package.json"))
            xml = ElementTree.fromstring(vsix.read("extension.vsixmanifest"))
            identity = xml.find("{*}Metadata/{*}Identity")
            publisher = json.loads(vsix.read("extension/dist/publisher.json"))
        if (manifest["publisher"], manifest["name"], manifest["version"]) != ("orual", "polytoken", version):
            raise ValueError(f"{name}: unexpected extension identity or version")
        if identity is None or any(identity.get(key) != value for key, value in {
            "Publisher": "orual", "Id": "polytoken", "Version": version, "TargetPlatform": target,
        }.items()):
            raise ValueError(f"{name}: VSIX identity or target mismatch")
        if publisher.get("unsignedSha256") != plugin:
            raise ValueError(f"{name}: unexpected comment plugin checksum")
        print(f"Verified {name}")


if __name__ == "__main__":
    verify(json.loads(Path(sys.argv[1]).read_text())["release"], Path(sys.argv[2]))

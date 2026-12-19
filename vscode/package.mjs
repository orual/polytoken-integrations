import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

copyFileSync("../LICENSE", "LICENSE");
const publisher = JSON.parse(readFileSync("../plugins/comment/publisher.json", "utf8"));
const digest = process.env.COMMENT_PLUGIN_SHA256;
if (digest !== undefined) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid comment plugin checksum");
  publisher.unsignedSha256 = digest;
}
writeFileSync("dist/publisher.json", JSON.stringify(publisher));
const platform = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime
  ? "alpine" : process.platform;
execFileSync("vsce", ["package", "--no-dependencies", "--target", `${platform}-${process.arch}`,
  "--baseContentUrl", "https://github.com/orual/polytoken-integrations/blob/main/vscode/",
  "--baseImagesUrl", "https://raw.githubusercontent.com/orual/polytoken-integrations/main/vscode/"], {
  stdio: "inherit",
});

# VS Code extension development

## Build from source

From `vscode/`, with Rust, Node.js 22.12+ or 24, and npm installed:

```sh
npm ci
npm run package
```

Build on the target platform. The VSIX bundles the native Node-API module (`crates/native`), compiled extension, and Svelte webview; it does not include the `polytoken` CLI.

You can also build the extension with Nix from the repository root:

```sh
nix build .#vscode
```

## Tests

After building, run `npm test` from `vscode/` on Linux with `polytoken` on `PATH`. The suite runs against a temporary home and a local model fixture, including killing the Node host mid-turn and verifying reconnection to the same daemon.

Set `POLYTOKEN_TEST_VSCODE` to the absolute path of `code` to also run multi-tab editor tests in a disposable VS Code window.

## CI builds and releases

The [Build VS Code extension](https://github.com/orual/polytoken-integrations/actions/workflows/vsix.yml) workflow runs on manual dispatch. It builds `darwin-arm64` on macOS and uses native x64 and ARM64 runners for both Linux variants.

To reproduce a Linux release build on the same CPU architecture, run one of these commands from the repository root with Docker BuildKit:

```sh
docker build -f vscode/linux.Dockerfile --build-arg PLATFORM=linux --output type=local,dest=vscode .
docker build -f vscode/linux.Dockerfile --build-arg PLATFORM=alpine --output type=local,dest=vscode .
```

The Linux build uses Rocky Linux 8 (glibc 2.28). The Alpine build links against musl. Both run `npm run test:ci`, extract the native module from the VSIX, and run the transport test in a clean Node runtime without build tools. A plain `npm run package` uses your host libraries and may require a newer libc.

Before cutting a new release:

1. Bump the version in `vscode/package.json` and `vscode/package-lock.json`.
2. Update the `fetchNpmDeps` hash in `vscode/default.nix` with `prefetch-npm-deps vscode/package-lock.json`.
3. Add highlights at the top of [CHANGELOG.md](CHANGELOG.md) under an exact version heading such as `## 0.1.5`. Write freeform Markdown, including `###` subheadings for migration instructions or examples. VS Code displays this file on the extension’s Changelog tab.
4. Fetch the release tags with `git fetch origin --tags`. From `vscode/`, preview the GitHub draft with `npm run --silent release-notes`. The preview reads the local changelog and committed Git history.
5. Run the workflow on `main` and check **Create a draft GitHub Release** to bundle all five VSIXs, the unsigned `comment.pt-plugin`, and `SHA256SUMS` under tag `vscode-v<version>`.
6. Review the draft release and publish it manually. (Keep the same version if retrying an unpublished build; the workflow never publishes to the Marketplace.)

The draft opens with the matching changelog entry. A collapsible list links to commits since the previous stable `vscode-v*` tag. Without highlights, the list appears directly in the draft. The generator includes the extension, shared crates, comment plugin, Home Manager module, and VSIX workflow. It skips merges and routine `chore`, `ci`, `docs`, `refactor`, `style`, and `test` commits unless marked breaking with `!`. Use the highlights to explain changes that commit subjects alone won’t convey.

See [ROADMAP.md](ROADMAP.md) for Linux glibc portability notes and deferred work such as Outpost and virtual workspaces.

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

## Native bindings

After changing a Rust export, run `npm run native` from `vscode/` to regenerate
`native/polytoken.node` and `native/index.d.ts` together. Run `npm run check`
to check the extension and webview against the new declarations.

For shared Serde records, derive `ts_rs::TS` behind the `ts-rs` feature and
include the declaration in `crates/native/examples/bindings.rs`. Pass those
records through `Shared<T>` in the native API. For records specific to the
adapter, use `#[napi(object)]`. Both appear in `native/index.d.ts`.
`src/identity.ts` distinguishes opaque IDs and revisions that travel as strings.

The daemon can introduce new history blocks and job formats. Keep those
records `unknown` until the code that displays them can interpret them.
If an item is unfamiliar, show a non-interactive fallback and warn with its
location. Keep raw payloads out of warnings and fallback views.

## Tests

[CI](../.github/workflows/ci.yml) checks pull requests and pushes to `main` on Linux x64. It runs Rust formatting, Clippy, and workspace tests alongside the extension build, `npm run test:ci`, Git and Jujutsu workspace tests, and the Chrome regression test against the packaged VSIX. These checks don’t require a Polytoken account or CLI.

Run `node --test test/changes.mjs` with Git and `jj` on `PATH` to exercise both colocated and non-colocated workspaces. CI installs a checksum-verified `jj` 0.48.0 for this step. Local runs skip the Jujutsu cases if `jj` is missing.

After building, run `npm test` from `vscode/` on Linux with `polytoken` on `PATH`. The suite runs against a temporary home and a local model fixture, including killing the Node host mid-turn and verifying reconnection to the same daemon.

Set `POLYTOKEN_TEST_VSCODE` to the absolute path of `code` to also run multi-tab editor tests in a disposable VS Code window.

### Session webview and screenshots

Run `npm run test:webview` after building. Set `CHROMIUM` to your Chrome or Chromium executable if it isn't called `chromium`. The test opens the built webview in a disposable browser profile and supplies a fictional session through the VS Code message API. It checks questions, model and facet switches, inline review, subagent inspection, drafting, streaming, and scroll position. The release workflow repeats this check on the Linux x64 package.

With FFmpeg on `PATH`, run `npm run test:webview -- --record` to regenerate the scripted café scenes in `screenshots/`. Chromium serves the manager’s avatar from `test/browser/manager.svg` locally. The `attribution` and `theseus` captures come from live sessions in a VS Code Extension Development Host and require separate recording. Check the images for private details before committing them. The Marketplace README loads these files from GitHub, so they don’t add to the VSIX download.

Keep lossless captures locally in `target/recordings/` at the repository root. Encode from those originals, not a previous GIF. Ordered dithering creates a checkerboard when the README scales the editor down. To re-encode a live recording from `vscode/`:

```sh
clip=attribution # or theseus
ffmpeg -i "../target/recordings/$clip.mkv" \
  -filter_complex 'split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none' \
  -loop 0 -final_delay 300 "screenshots/$clip.gif"
```

### CLI compatibility

[VS Code CLI compatibility](../.github/workflows/vscode-compat.yml) builds the extension once on Linux x64 and runs the daemon integration suite against both public channels daily at 06:23 UTC (or on manual dispatch).

After `npm run build`, run either check from `vscode/` on Linux:

```sh
npm run test:compat -- stable
npm run test:compat -- latest
```

The runner downloads the CLI into a temporary directory, prints its version, and removes the download after the test.

To test **Polytoken’s `main` tip** before release, build the CLI at that revision in the private project’s build environment. Run the same suite there against the resulting executable, recording the upstream commit alongside the result:

```sh
npm run test:compat -- /absolute/path/to/polytoken
```

This mode uses the supplied binary without downloading a release or replacing your installed CLI. Keep private builds and their logs in the private environment. The public workflow needs no upstream credentials.

On the maintainer’s NixOS machine, run `~/.config/polytoken-dev/test-vscode-main` from anywhere in this checkout after building the extension. The helper lives alongside the local flake, outside Git. It checks that the Polytoken checkout is clean and matches `origin/main`, builds the CLI through `direnv` and `just`, then runs `test:compat` with that binary. Set `POLYTOKEN_SOURCE` to use a different checkout. It never pulls or switches branches.

Test the minimum supported release and the current `latest` channel when changing the daemon integration. On Linux x64, 0.10.3 and 0.10.4 passed this suite. Versions 0.10.0–0.10.2 failed attachment staging because `/state` omitted `session_dir`.

## CI builds and releases

The [Build VS Code extension](https://github.com/orual/polytoken-integrations/actions/workflows/vsix.yml) workflow runs automatically when a push to `main` bumps `version` in `vscode/package.json` (creating a draft GitHub Release) and also supports manual dispatch. It builds `darwin-arm64` on macOS and uses native x64 and ARM64 runners for both Linux variants.

To reproduce a Linux release build on the same CPU architecture, run one of these commands from the repository root with Docker BuildKit:

```sh
docker build -f vscode/linux.Dockerfile --build-arg PLATFORM=linux --output type=local,dest=vscode .
docker build -f vscode/linux.Dockerfile --build-arg PLATFORM=alpine --output type=local,dest=vscode .
```

The Linux build uses Rocky Linux 8 (glibc 2.28). The Alpine build links against musl. Both run `npm run test:ci`, extract the native module from the VSIX, and run the transport test in a clean Node runtime without build tools. A plain `npm run package` uses your host libraries and may require a newer libc.

Before cutting a new release:

1. From the repository root, run `nix develop -c npm --prefix vscode run bump -- patch` to increment the patch version, or replace `patch` with an exact version such as `0.2.0`. The script updates the extension, comment plugin, Cargo workspace, both lockfiles, and the Nix dependency hash.
2. Review the changes with `git diff`. The script doesn’t commit or tag anything.
3. Add highlights at the top of [CHANGELOG.md](CHANGELOG.md) under an exact version heading such as `## 0.1.5`. Write freeform Markdown, including `###` subheadings for migration instructions or examples. VS Code displays this file on the extension’s Changelog tab.
4. Fetch the release tags with `git fetch origin --tags`. From `vscode/`, preview the GitHub draft with `npm run --silent release-notes`. The preview reads the local changelog and committed Git history.
5. Push to `main`. Because `vscode/package.json` has a new untagged version, **Build VS Code extension** runs automatically and creates a draft GitHub Release under tag `vscode-v<version>` with all five VSIXs, the unsigned `comment.pt-plugin`, and `SHA256SUMS`. (You can also run the workflow manually on `main` with **release** set to `none`, `draft`, or `publish`.)
6. Publishing a draft `vscode-v<version>` GitHub release manually in the GitHub UI triggers Marketplace publishing automatically. If you chose `publish` in step 5, GitHub Actions won't chain workflows from `GITHUB_TOKEN`, so run **Publish VS Code extension** manually with tag `vscode-v<version>`. Keep the same version when retrying an unpublished build, and finish README edits before building (the Marketplace uses the README inside the VSIX).

The draft opens with the matching changelog entry. A collapsible list links to commits since the previous stable `vscode-v*` tag. Without highlights, the list appears directly in the draft. The generator includes the extension, shared crates, comment plugin, Home Manager module, and VSIX workflow. It skips merges and routine `chore`, `ci`, `docs`, `refactor`, `style`, and `test` commits unless marked breaking with `!`. Use the highlights to explain changes that commit subjects alone won’t convey.

### Marketplace publishing

[`publish-vscode.yml`](../.github/workflows/publish-vscode.yml) runs on manual GitHub release publication or via manual `workflow_dispatch` on `main` with a published `vscode-v<version>` tag (not on pushes, drafts, or prereleases). The tag must point to a commit on `main`. The job checks the published checksums, extension ID, version, platform, and comment plugin pin before submitting any packages. It never rebuilds the extension.

The `orual` publisher trusts `orual/polytoken-integrations` and the filename `publish-vscode.yml` via GitHub OIDC, with no environment or PAT. Update that policy before renaming the workflow. If an upload fails partway through, rerun the failed job. `vsce --skip-duplicate` skips platforms already published at that version. For changed assets, build a new version.

See [ROADMAP.md](ROADMAP.md) for Linux glibc portability notes and deferred work such as Outpost and virtual workspaces.

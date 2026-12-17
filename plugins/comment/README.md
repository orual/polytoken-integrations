# Polytoken comment plugin

`plugin__comment__reply` lets a Polytoken agent reply inline to file review comments in VS Code. The extension includes a `comment_id` and selected code in the review prompt; the plugin validates the reply arguments and returns the ID with zero host capabilities so the extension can attach the reply beside the selection.

The VS Code extension works without this plugin; review notes are sent as ordinary text feedback.

## Optional unsigned preview

Polytoken 0.10.3 currently rejects this repository's Sigstore bundle during verification, so releases include an **unsigned** `comment.pt-plugin` preview for trying inline replies.

Enabling unsigned local plugins applies to **every project for your account on the workspace host**. Polytoken still asks for approval before loading a plugin; approve only the expected `comment` package with zero host capabilities. A SHA-256 checksum verifies file integrity, not publisher identity.

### 1. Opt in on the workspace host

Merge the following into your user Polytoken config (`~/.config/polytoken/config.yaml`), keeping any other `plugin_trust` settings:

```yaml
plugin_trust:
  allow_unsigned_local: true
```

Or with the Home Manager module:

```nix
programs.polytoken.enable = true;
programs.polytoken.vscode.commentPlugin = {
  enable = true;
  allowUnsignedLocal = true; # applies to all unsigned local plugins
};
```

### 2. Install into a project

In VS Code, run **Polytoken: Install Comment Plugin…**, pick the project, and choose the unsigned preview. Release VSIXs verify the download against the SHA-256 embedded at build time; local builds prompt for the checksum. The installer uses `polytoken` on the workspace host's `PATH` and does not modify your trust settings or approvals.

To install from a terminal instead, copy the `comment.pt-plugin` hash from the matching release's `SHA256SUMS`:

```sh
polytoken-install-comment --unsigned-sha256 "$HASH" .
# Or without Home Manager:
nix run github:orual/polytoken-integrations#comment-plugin -- --unsigned-sha256 "$HASH" .
```

Append a local `.pt-plugin` path after the project directory to install a file you already downloaded. Pass `--replace` before `--unsigned-sha256` (or choose **Replace Existing** in VS Code) to update an existing installation. Without `--unsigned-sha256`, the installer requires a signed package from [the configured publisher](publisher.json).

### 3. Enable in your facet

Add `plugin__comment__reply` to your facet's `polytoken.tools` list, start a session or run `/daemon-reload`, and approve the plugin. When you send notes via **Comment on Selection**, the preview will include an ID such as `c_0123456789abcdef`.

## Restoring the default policy

Set `plugin_trust.allow_unsigned_local` to `false` and restart running daemons. With Home Manager, disable `allowUnsignedLocal` and explicitly set `programs.polytoken.settings.plugin_trust.allow_unsigned_local = false;` before activating (removing the option alone leaves writable YAML unchanged).

## Local development

From `plugins/comment` with the [Polytoken plugin build tools](https://docs.polytoken.dev/extending-polytoken/writing-plugins-in-typescript/) on `PATH`:

```sh
polytoken plugin-dev doctor
polytoken plugin-dev build
polytoken plugin-dev pack --out dist/comment.pt-plugin
polytoken plugin-dev install --project /absolute/path/to/project dist/comment.pt-plugin
```

Use an isolated development profile for unsigned local builds; see [plugin trust and approval](https://docs.polytoken.dev/extending-polytoken/plugins/).

On Linux x86-64, `bash ci.sh` downloads the pinned tools, builds the package, and runs unsigned preflight. Because Extism's Wizer snapshot embeds initialized JavaScript runtime data, two builds from identical source produce different hashes; CI builds once per run and embeds that hash in every release VSIX.

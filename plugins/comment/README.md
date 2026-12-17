# Polytoken comment plugin

`plugin__comment__reply` links a Markdown reply to a comment in the current
conversation. The submitting client includes the selected context and a
`comment_id` in the prompt. The plugin requests no host capabilities. It
validates the arguments and returns the ID. The client matches the recorded
call and its successful result to the original comment.

## Optional unsigned preview

The extension works without this plugin. Polytoken 0.10.3 rejects our
Sigstore bundle during verification, so this release provides an **unsigned**
`comment.pt-plugin` for people who want to try inline replies.

**Enabling unsigned local plugins affects every project for your user on
the workspace host.** Polytoken still asks for approval. Only approve the
expected `comment` package with **zero host capabilities**. A checksum can
detect a different file, but it does not authenticate the publisher. If
you don't want to change this policy, keep using ordinary text feedback.

To opt in, merge the following into your **user** configuration on the
workspace host. Keep any other `plugin_trust` settings.

```yaml
plugin_trust:
  allow_unsigned_local: true
```

Or use the Polytoken Home Manager module:

```nix
programs.polytoken.enable = true;
programs.polytoken.vscode.commentPlugin = {
  enable = true;
  allowUnsignedLocal = true; # applies to all local plugins
};
```

Run **Polytoken: Install Comment Plugin…** in VS Code and choose the
unsigned preview. The release VSIX checks the package against the SHA-256
embedded during that same build. Other builds ask for the checksum.
The installer uses `polytoken` on the workspace host's `PATH`. It never
changes your trust settings or retries a failed signature check as unsigned.

For a terminal installation, copy the `comment.pt-plugin` hash from a
trusted copy of the matching release's `SHA256SUMS`:

```sh
polytoken-install-comment --unsigned-sha256 "$HASH" .
# Or without Home Manager:
nix run github:orual/polytoken-integrations#comment-plugin -- --unsigned-sha256 "$HASH" .
```

The installer downloads the release matching the extension version.
To use a downloaded package, append its path after the project directory.
Use **Replace Existing** or put `--replace` before `--unsigned-sha256` to
update an existing installation. Without `--unsigned-sha256`, the CLI
requires a signed package from [the configured publisher](publisher.json).

Add `plugin__comment__reply` to the facet's `polytoken.tools` list. Start
a session in that project or run `/daemon-reload`, approve the plugin,
and check **Effective tools**. Polytoken can also ask for permission when
the model calls the tool.

In VS Code, open the session, select code, choose **Comment on Selection**,
and send the notes. The preview should show an ID such as `c_0123456789abcdef`.
If it doesn't, the extension will send ordinary text feedback.

## Restore the default policy

Set `plugin_trust.allow_unsigned_local` to `false` and restart the affected
daemons. With Home Manager, turn off `allowUnsignedLocal` and explicitly set
`programs.polytoken.settings.plugin_trust.allow_unsigned_local = false;`
before activating. Removing a declaration alone leaves the writable config
unchanged. This also stops other unsigned plugins from loading.

## Local development

Run these commands from `plugins/comment` with the
[Polytoken plugin build tools](https://docs.polytoken.dev/extending-polytoken/writing-plugins-in-typescript/)
on `PATH`. The plugin uses the Extism JSON interface directly.

```sh
polytoken plugin-dev doctor
polytoken plugin-dev build
polytoken plugin-dev pack --out dist/comment.pt-plugin
polytoken plugin-dev install --project /absolute/path/to/project dist/comment.pt-plugin
```

Local builds are unsigned. Polytoken rejects them by default. Use an isolated
development profile for unsigned builds. See
[plugin trust and approval](https://docs.polytoken.dev/extending-polytoken/plugins/)
before changing the global trust policy.

On Linux x86-64, `bash ci.sh` downloads the pinned tools, builds the
package, and runs unsigned preflight. Extism's Wizer snapshot contains
initialized JavaScript runtime data, including random identifiers. Even
with identical source and tools, two builds can have different hashes.
CI builds once per run and pins that exact package in every release VSIX.
Never exclude the data section from integrity checks: it contains code too.

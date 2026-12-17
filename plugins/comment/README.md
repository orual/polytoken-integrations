# Polytoken comment plugin

`plugin__comment__reply` links a Markdown reply to a comment in the current
conversation. The submitting client includes the selected context and a
`comment_id` in the prompt. The plugin requests no host capabilities. It
validates the arguments and returns the ID. The client matches the recorded
call and its successful result to the original comment.

## Install a signed build

Polytoken installs plugins per project on the workspace host. The installer
uses `polytoken` on that host's `PATH`. It checks the signature against your
existing trust policy and requires the `comment` publisher in
[publisher.json](publisher.json).

To trust builds signed by this repository's `vsix.yml` workflow on `main`,
append this entry to `plugin_trust.trusted_publishers` in your **user**
configuration. Keep any other publishers you already trust.

```yaml
plugin_trust:
  trusted_publishers:
    - plugin_name: comment
      issuer: https://token.actions.githubusercontent.com
      identity: https://github.com/orual/polytoken-integrations/.github/workflows/vsix.yml@refs/heads/main
```

With the Polytoken Home Manager module, enable the installer and add the
same publisher to your writable config as shown below.
Disabling the option does not revoke that trust. Remove the entry from the
config to revoke it.

```nix
programs.polytoken.enable = true;
programs.polytoken.vscode.commentPlugin.enable = true;
```

Run **Polytoken: Install Comment Plugin…** in VS Code or use the installer
from your project directory:

```sh
polytoken-install-comment .
# Or without Home Manager:
nix run github:orual/polytoken-integrations#comment-plugin -- .
```

By default, the installer downloads `comment.signed.pt-plugin` from the
GitHub release matching the VS Code extension version. Before a release
is published, download the signed artifact from a successful
[main workflow run](https://github.com/orual/polytoken-integrations/actions/workflows/vsix.yml).
Choose the local file in VS Code or run
`polytoken-install-comment . /path/to/comment.signed.pt-plugin`.
Use **Replace Existing** or `--replace` before the project path to update a
different installed package.

Add `plugin__comment__reply` to the facet's `polytoken.tools` list. Start
a session in that project or run `/daemon-reload`, approve the plugin,
and check **Effective tools**. Polytoken can also ask for permission when
the model calls the tool.

In VS Code, open the session, select code, choose **Comment on Selection**,
and send the notes. The preview should show an ID such as `c_0123456789abcdef`.
If it doesn't, the extension will send ordinary text feedback.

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
package, and runs unsigned preflight. The signing job uses GitHub OIDC,
contacts public Sigstore services, and runs Polytoken's offline verifier
before uploading the signed artifact. No signing key is stored in GitHub.

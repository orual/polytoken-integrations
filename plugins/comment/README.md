# Polytoken comment plugin

`plugin__comment__reply` links a Markdown reply to a comment in the current
conversation. The submitting client includes the selected context and a
`comment_id` in the prompt. The plugin requests no host capabilities. It
validates the arguments and returns the ID. The client matches the recorded
call and its successful result to the original comment.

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

Add `plugin__comment__reply` to the facet's `polytoken.tools` list. Start
a session in that project, approve the plugin, and check **Effective tools**.
Polytoken can also ask for permission when the model calls the tool.

In VS Code, open the session, select code, choose **Comment on Selection**,
and send the notes. The preview should show an ID such as `c_0123456789abcdef`.
If it doesn't, the extension will send ordinary text feedback.

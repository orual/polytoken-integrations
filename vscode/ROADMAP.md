# VS Code engineering notes

## Linux portability

Aim to support the [VS Code Server Linux baseline](https://code.visualstudio.com/docs/remote/linux)
without asking users to install extra libraries. Check the **workspace
host**, not the desktop running the UI.

The [0.1.2 CI builds](https://github.com/orual/polytoken-integrations/actions/runs/50086146240)
for x64 and ARM64 reference glibc 2.34 symbols, above VS Code Server's
2.28 baseline. Inspect the extracted `extension/native/polytoken.node`
with `readelf -d`, `readelf -V`, and `readelf --dyn-syms -W`. Both packages
also have weak `pidfd_*` imports from glibc 2.39, but only x64 marks the
2.39 version requirement itself as weak. Test on older hosts before claiming
a minimum supported version.

`crates/native` builds a Node-API shared library loaded into the extension
host. A static musl executable is not a drop-in replacement. First try
building against an older glibc sysroot and testing the packaged addon on
the oldest supported host. For musl hosts, evaluate separate Alpine VSIXs
with a matching Node runtime. If eliminating host library dependencies is
essential, weigh a separate static Rust process against the cost of IPC
and managing another process. Test session startup as well as module loading.

## Outpost and virtual workspaces (deferred)

Revisit Outpost with Ed when there's a concrete need to use a Polytoken
host other than the VS Code workspace host. Its fit is still open. SSH,
Tunnels, and WSL already run the extension beside the checkout and daemon;
keep that path working independently of Outpost.

Before enabling virtual workspaces, establish how a virtual URI maps to a
trusted checkout and revision. Decide how to handle unsaved buffers, branch
divergence, permissions, and attribution when the editor and agent see
different contents. A matching relative filename alone isn't sufficient.

## Native Chat handoff (deferred)

Revisit adding Polytoken to VS Code Chat's **Continue In** picker when
Marketplace extensions can register a session provider on the stable API.
VS Code 1.150 requires the proposed `chatSessionsProvider` API and
`canDelegate: true` for handoff. Until then, use `@polytoken` in Chat
and **Open in Polytoken** to continue in the conversation editor.

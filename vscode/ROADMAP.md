# VS Code engineering notes

## Conversation and review

Prioritise reading and drafting together, preserving scroll position and
expanded rows when switching tabs, and collecting review notes across
assistant responses, diffs, and files. Keep unsent notes across reloads.

## Worktree scope

Show where each agent is working, including linked Git worktrees and
Jujutsu workspaces. Surface their changes and let users navigate to them.
Leave creating, switching, and removing worktrees to users, agents, and
the IDE.

## Linux portability

Keep the glibc release builds compatible with the [VS Code Server Linux
baseline](https://code.visualstudio.com/docs/remote/linux). Building directly
on Ubuntu 24.04 made the 0.1.3 x64 addon fail to load on glibc 2.28.
`crates/native` is a shared library loaded into Node, so Alpine needs its
own musl build. See [the release build instructions](DEVELOPMENT.md#ci-builds-and-releases).

When changing the toolchain, inspect `extension/native/polytoken.node` from
the VSIX with `readelf -d` and `readelf -V`. Test session startup on the
workspace host as well as module loading.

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

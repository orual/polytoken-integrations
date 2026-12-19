# VS Code engineering notes

## Conversation and review (next priority)

Let people read earlier messages while drafting a reply, then collect
comments on responses, diffs, plans, and files into one review.

- [x] Keep the draft visible while scrolling back through the transcript.
- [x] Restore each tab’s reading position when switching conversations. Follow
  new output only if the reader was already at the bottom.
- [x] Remember which thoughts, tool calls, and edits the reader expanded or
  collapsed, including manual overrides of automatic folding.
- [x] Comment on any text selection in an assistant response. Include the
  selected passage when sending the review.
- [x] Comment on inline diffs, including deleted lines. Preserve which side
  of the diff the reviewer selected.
- [x] Restore unsent file, response, and inline diff notes after a window reload without submitting them.
- [x] Highlight selected passages, edit pending comments in place, and preview the review in the session tab.
- [x] Reply from existing VS Code editor comment threads.
- [x] Resolve and reopen discussions without losing their history.
- [x] Keep sent passage and diff comments at their source, with inline replies, resolution, and reopening in the session tab.
- [x] Improve initial rendering and scrolling in very long conversations.
- [x] Withdraw the newest queued message, edit it in the composer, and resubmit it at the end of the queue.

## Markdown rendering (later)

- [ ] Evaluate the existing WASM `pulldown-cmark` renderer and its JavaScript
  bindings as a separate dependency once it’s updated. Explore replacing
  Syntect with Arborium there, or using the extension’s lazy highlighter.
  Compare streaming and replay against `marked` in the webview. Check that
  saved passage comments still land on the right text, including emoji, and
  that model output cannot inject HTML or load remote images.

## Attribution

- [x] Index saved sessions in the background without opening tabs or starting daemons.
- [x] Show session IDs and edit metadata on the cursor-line annotation.
- [x] Link to nearby agent context, subagent assignments, and the current plan.
- [x] Try VS Code’s SCM gutter for inline edit previews and review actions.
- [x] Load matching diff previews from saved sessions without starting a daemon.
- [x] Preserve attribution across partial edits and file renames when the
  match is unambiguous.
- [x] Jump between agent-authored edits and filter them by conversation or agent.
- [x] Let users inspect, rebuild, and clear the local index.
- [x] Infer exact lines from successful literal shell writes, inline patches,
  and Nix lockfile updates in saved and open sessions. Label inferred matches
  and link to the command. General shell tracking needs daemon write records.

## Multi-agent activity and worktrees

Show where each agent is working, including linked Git worktrees and
Jujutsu workspaces. Surface their changes and let users navigate to them.
Leave creating, switching, and removing worktrees to users, agents, and
the IDE.

- [ ] Show running agents across projects and jump to sessions needing input.
- [ ] Make it easier to navigate between parent sessions and subagents.
- [ ] Compare changes made by different agents across worktrees.
- [ ] Summarise token use and cost across sessions where the daemon reports them.

## Testing and distribution

- [x] Automate Chromium webview tests for scrolling, drafting, and review interactions.
- [x] Exercise VS Code Tunnels and WSL on real workspace hosts.
- [ ] Exercise Remote SSH and dev containers on real workspace hosts.
- [ ] Automate compatibility checks against Polytoken’s `main` in a private
  environment. Prefer upstream push events and coalesce queued builds.
  Until then, use the [local compatibility runner](DEVELOPMENT.md#cli-compatibility).
- [x] Add Marketplace screenshots and a short demonstration GIF.
- [ ] Publish the existing release VSIXs to Open VSX once publisher setup is complete.
- [ ] Switch the comment plugin to signed releases when upstream verification supports them.

## Linux portability (completed)

Keep the glibc release builds compatible with the [VS Code Server Linux
baseline](https://code.visualstudio.com/docs/remote/linux). Building directly
on Ubuntu 24.04 made the 0.1.3 x64 addon fail to load on glibc 2.28.
`crates/native` is a shared library loaded into Node, so Alpine needs its
own musl build. See [the release build instructions](DEVELOPMENT.md#ci-builds-and-releases).

When changing the toolchain, inspect `extension/native/polytoken.node` from
the VSIX with `readelf -d` and `readelf -V`. Test session startup on the
workspace host as well as module loading.

## Deferred work

- Revisit native Windows builds when Polytoken supports Windows.
- Revisit cross-machine synchronisation of attribution and discussions.

### Outpost and virtual workspaces

Revisit Outpost with Ed when there's a concrete need to use a Polytoken
host other than the VS Code workspace host. Its fit is still open. SSH,
Tunnels, and WSL already run the extension beside the checkout and daemon;
keep that path working independently of Outpost.

Before enabling virtual workspaces, establish how a virtual URI maps to a
trusted checkout and revision. Decide how to handle unsaved buffers, branch
divergence, permissions, and attribution when the editor and agent see
different contents. A matching relative filename alone isn't sufficient.

### Native Chat handoff

Defer further `@polytoken` work, including stream recovery, until native session integration is available.

Revisit adding Polytoken to VS Code Chat's **Continue In** picker when
Marketplace extensions can register a session provider on the stable API.
VS Code 1.150 requires the proposed `chatSessionsProvider` API and
`canDelegate: true` for handoff. Until then, use `@polytoken` in Chat
and **Open in Polytoken** to continue in the conversation editor.

# Polytoken for VS Code

## 0.1.5

- Open sessions now notify you when an agent needs input or a turn fails. Configure these alerts separately from successful completions. All three default to `background`.
- Failed jobs move into **Finished** after a minute. Expand it to see the failure details.
- Read the release history in the extension’s **Changelog** tab.

## 0.1.4

- Linux builds now support glibc 2.28 on x64 and ARM64. Alpine Linux gets separate musl builds for both architectures.
- Conversation tabs reconnect after a dropped or stalled connection. **Resume session** can restart a stopped daemon without closing the tab.
- The editor can recover a lost prompt receipt without duplicating the message. If the daemon restarts before the editor sees your queue drain, you can restore queued drafts with their attachments and selected code. Check the transcript before resending.
- The Home Manager desktop integration keeps VS Code settings writable by default.

## 0.1.3

- Queued messages appear below the agent’s live output. Press **Ctrl+Enter** to queue your draft and interrupt the current turn, or **Escape** to stop without sending.
- The Stop button works again when a queued prompt takes over immediately.
- Older shell calls collapse automatically. Configure shell and edit folding separately with `polytoken.autoCollapseShell` and `polytoken.autoCollapseEdits`.

## 0.1.2

- Open multiple conversations in independent tabs, reconnect to running turns, and search saved sessions.
- Trace code back to the agent or subagent that edited it and discuss a selection in the originating conversation.
- Multi-step tool calls no longer leave duplicate streamed text below the transcript.
- Try inline comment replies with the optional unsigned `comment.pt-plugin`.

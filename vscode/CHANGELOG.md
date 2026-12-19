# Polytoken for VS Code

## 0.2.1

- Inline diffs and Markdown code blocks now highlight Go, C, C++, Java, SQL, Svelte, and many more languages. The grammars ship with the extension and work offline.

## 0.2.0

- See which session edited a line, even after you close the session. Hover over the Polytoken label at the end of the line to jump to the tool call, add a review comment, or discuss the code.
- The editor shows session colours to the left of line numbers. Click a change marker on the right to compare the agent’s edit with your current file. Use the toolbar to jump between edits, filter by session, model, or subagent, or hide markers for the file.
- The extension automatically indexes saved workspace sessions. Turn off `polytoken.agentAttribution` to disable indexing and hide attribution. **Polytoken: Manage Attribution Index** lets you inspect, rebuild, or clear the index.
- **Inferred from shell** marks exact line matches from supported shell commands. Click **Possible shell edits** in the status bar to inspect Python or `sed` commands that targeted the file without recording which lines changed.
- Long sessions open on the latest messages. Load older pages without losing your place or your draft. Search still covers the whole session.
- The sidebar counts pending review notes and distinguishes permission requests, plan reviews, and requests that need the TUI for open sessions.
- Streamed responses stay visible while the agent starts a tool and the session catches up. Large diffs render faster and use the same text size as terminal output.
- Copy shell commands and output separately, or copy an agent’s response as Markdown, including in subagent transcripts.
- Attribution links keep pointing to the original selection when the cursor moves or the index refreshes.

## 0.1.6

- Run **Polytoken: Install and Set Up** from the sidebar or Command Palette to install the latest CLI on the workspace host and open `polytoken config ui` in a terminal.
- Comment inline on selected passages, whole assistant responses, inline diff lines (including deleted lines), and files. Pending notes collect under **Pending Review**, survive window reloads, and can be edited or previewed in the session tab before sending.
- Reply directly to sent comments beside their source without submitting other pending notes, and fold or reopen discussions locally with **Resolve** and **Reopen**. File comments track surrounding lines when quoted code changes.
- Your draft stays visible while scrolling earlier messages, tabs remember your reading position and manual folds, and long transcripts render in pages as you scroll.
- Click **Edit** on the newest queued message to move it (and its attachments and selected code) back into the composer without losing your current draft.
- Added the Polytoken icon to the extension listing.

## 0.1.5

- Open sessions now notify you when an agent needs input or a turn fails. Configure these alerts separately from successful completions. All three default to `background`.
- Failed jobs move into **Finished** after a minute. Expand a job to see its failure details.
- Read the release history in the extension’s **Changelog** tab.

## 0.1.4

- Linux builds now support glibc 2.28 on x64 and ARM64. Alpine Linux gets separate musl builds for both architectures.
- Session tabs reconnect after a dropped or stalled connection. **Resume session** can restart a stopped daemon without closing the tab.
- The editor can recover a lost prompt receipt without duplicating the message. If the daemon restarts before the editor sees your queue drain, you can restore queued drafts with their attachments and selected code. Check the transcript before resending.
- The Home Manager desktop integration keeps VS Code settings writable by default.

## 0.1.3

- Queued messages appear below the agent’s live output. Press **Ctrl+Enter** to queue your draft and interrupt the current turn, or **Escape** to stop without sending.
- The Stop button works again when a queued prompt takes over immediately.
- Older shell calls collapse automatically. Configure shell and edit folding separately with `polytoken.autoCollapseShell` and `polytoken.autoCollapseEdits`.

## 0.1.2

- Open multiple sessions in independent tabs, reconnect to running turns, and search saved sessions.
- Trace code back to the agent or subagent that edited it and discuss a selection in the source session.
- Multi-step tool calls no longer leave duplicate streamed text below the transcript.
- Try inline comment replies with the optional unsigned `comment.pt-plugin`.

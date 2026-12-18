# Polytoken for VS Code

Use [Polytoken](https://polytoken.dev) in VS Code: open sessions in editor tabs, browse files where the agent is operating as well as in linked Git or Jujutsu worktrees, review agent plans and work inline, monitor subagents and background jobs, and generally get things done in a better environment than a terminal, with familiar niceties.

What's Polytoken? It is an LLM agent harness, and a pretty good one. Open a trusted project in VS Code and run **Polytoken: Install and Set Up** to get started.

Maintained by [orual](https://bsky.app/profile/nonbinary.computer). Report extension bugs on [GitHub](https://github.com/orual/polytoken-integrations/issues) or join the [Polytoken Discord](https://discord.gg/5fhv7mxEUZ).

## Requirements and installation

For Remote SSH, Remote Tunnels, and WSL, connect to the remote window first. Install the extension there so it runs alongside the workspace and daemon.

Choose **Install and Set Up** in the Polytoken sidebar or run **Polytoken: Install and Set Up** from the Command Palette. The extension looks for `polytoken` on the workspace host’s `PATH`, then in `~/.local/bin` and `~/bin`. If it’s missing, the extension asks before downloading the latest release to `~/.local/bin/polytoken` and verifies its SHA-256 before installation. It leaves existing installations, shell profiles, and update settings alone.

In the terminal that opens, [connect a provider and choose a default model](https://docs.polytoken.dev/quick-start/). Save your configuration, then click **+** in the sidebar. Run the setup command again whenever you want to reopen `polytoken config ui`.

For [manual CLI installation](https://docs.polytoken.dev/installation/), use **Polytoken 0.10.3 or newer**. Earlier 0.10 releases lack the session directory information needed to stage attachments.

<details>
<summary><strong>Manual installation and compatibility</strong></summary>

If you don't want to get it from the marketplace, or need to manually install, download the VSIX for your **workspace host** from [GitHub Releases](https://github.com/orual/polytoken-integrations/releases) or [GitHub Actions](https://github.com/orual/polytoken-integrations/actions/workflows/vsix.yml), then run **Extensions: Install from VSIX…**.

| Workspace host                                               | x64          | ARM64          |
| ------------------------------------------------------------ | ------------ | -------------- |
| Linux with glibc 2.28 or newer (including Ubuntu and Debian) | `linux-x64`  | `linux-arm64`  |
| Alpine Linux (musl)                                          | `alpine-x64` | `alpine-arm64` |
| macOS on Apple Silicon                                       | —            | `darwin-arm64` |

The Linux compatibility baseline and Alpine packages apply from 0.1.4 onward. For example, if you connect from a Mac to an x64 Alpine container, choose `alpine-x64`. The platform limitations are because the extension wraps a native Rust client library which performs many of the core functions and also underlies integrations targeted at other editors (these are also what Polytoken currently supports).

</details>

Nix users can install via the [Home Manager module](https://github.com/orual/polytoken-integrations/blob/main/modules/polytoken/README.md#vs-code).

## Sessions and the sidebar

Open a trusted project and click the Polytoken icon in the Activity Bar. Click **+** to start a new session, or select a session to open it in an editor tab. Each session's daemon is separate, and you can arrange the tabs around as you wish, you're not stuck with one thread view. Closing a tab detaches the session (leaving the daemon running, it will be fine, I promise).

Expand a session's chevron in the sidebar to browse its files (following the selected agent's Git or Jujutsu workspaces and/or working directory), and click any file to open it beside the session. Enable `polytoken.groupSessionsByProject` to group sessions under workspace folders and browse **Files** before starting a session. This may become the default in the future, depending on expressed preferences (it is the author's default).

From the sidebar or Command Palette you can:

- Star sessions (synced with Polytoken's `/star-session`) to keep them in **Starred** and exempt from normal cleanup; older unstarred sessions fold under **Older sessions**.
- Rename sessions (leave the title blank to restore the automatic title), export a session as standalone HTML, or stop a running daemon.
- Toggle the globe icon to switch between workspace sessions and all sessions on the host.
- Click the magnifying glass (or run **Polytoken: Search Sessions…**) to search titles, prompts, and replies across saved sessions. Polytoken sessions are flat files so this doesn't need to start a daemon, but it takes the amount of time a filesystem search takes.
- Click **Open TUI** to attach to the same session in a terminal for controls outside VS Code (if you hit a bug, please do this and include what you find in your bug report).

Live sessions show activity/completion and unread indicators. If an unfocused session completes or needs your input, it will notify you. This is configurable.

In VSCode Chat, `@polytoken` lets you start a new session there and jump into the full editor tab with **Open in Polytoken**.

## Working in a session

Slash commands, models, facets, reasoning effort, permissions, goals, plans, todos, and subagents work like they do in the Polytoken TUI, if you've used it (and quite a lot like most other agent harnesses if you haven't, the goal here is to be good but relatively unsurprising).

Type `/` to browse commands with completion, or use the bottom bar to switch models, facets, reasoning levels, and permission policies. Use `//` to start a literal prompt with a slash.

Type `@` to reference files, directories, skills, models, model groups, or subagents (`@skill:`/`@s:`, `@model:`/`@m:`, `@modelgroup:`/`@mg:`, `@subagent:`/`@a:`, with prefix-based search for those and files). With a model highlighted, press `[` or `]` to set the reasoning level.

### Session shortcuts

Your draft stays visible at the bottom while you scroll back through the conversation. Switch tabs and come back to the same spot, with the same thoughts, tool calls, and edits expanded. Click **↓** to jump back to the latest output and follow along again.

Long conversations open at the latest messages or your saved reading position. Older messages render as you scroll. The scrollbar estimates their height until then. Opening **Find** renders the full transcript, so the first search can take longer.

A few controls and shortcuts, some of which are a bit more tailored to the editor:

| Shortcut | Action |
| --- | --- |
| **Enter** | Send a message, or queue it if a turn is running. |
| **Shift+Enter** | Insert a newline. |
| **Ctrl+Enter** | Queue your draft, interrupt the turn, and process the queue in order. |
| **Escape** | Dismiss open menus, search, or dialogs first. Otherwise, stop the turn. |
| **Ctrl+R** or `/history` | Search earlier prompts in this session. |
| **Up** in an empty composer | Step through recent prompts. |
| **Ctrl+F** (**Cmd+F** on macOS) | Search the transcript, including collapsed thoughts and tool output. |
| **Alt+Up/Down** | Jump between prompts. You can also drag the position bar on the right. |

**Edit a queued message.** While a turn is running, **Queue** places your next message below the agent's live output, above the composer. Queued messages appear in italics until processed. Click **Edit** on the newest queued message to move it back to the composer. The tab saves your current draft text and restores the attachments and selected code for messages you queued here. Press **Enter** to send the revision. If the agent is still busy, it goes to the end of the queue.

**Stop a turn.** **Escape** or **Stop** interrupts the turn without sending your draft. Messages already in the queue can start immediately. **Ctrl+Enter** adds your draft last and processes the whole queue together. With no draft or queued messages, it just stops the turn.

**Shell commands.** With an empty composer, type `!` to run a private shell command in the daemon's shell, or `!!` to share the command and output with the agent on its next turn. **Enter** runs the command as you would expect. It doesn't kick off an agent turn.

**Session details.** Click **Ready** or **Working** in the bottom bar (or run `/inspect`) to inspect providers, MCP servers, plugins, language servers, tools, and diagnostics without disturbing your draft. Run `/feedback` to file an extension issue or send feedback to Polytoken (or the author of this extension).

**Attachments.** Click the paperclip, drag and drop files, or paste images to attach up to 16 files (20 MiB total). Images that fit travel inline; larger images, PDFs, and other files are staged privately in the session directory on the workspace host and the agent will read them with `file_read`. We currently do not support audio because Polytoken does not support audio. If you want to talk at your computer like Ed (or, perhaps, regrettably, like xQc), there are apps for that.

**Rewind.** Hover over a prompt, compaction, context clear, facet switch, or question (or run `/rewind`) to rewind an idle session's history, todos, and flags. Unlike in some harnesses, **this won't undo changes.** This is why you use version control (the author is a particular fan of [Jujutsu VCS](https://jj-vcs.dev/)), work with agents in contained environments where possible, and make backups.

## Reviewing responses, code, and plans

Select text in an agent response, including a passage of formatted text or code, and click **Comment**. To comment on the whole response, hover over it and click the speech bubble. Write your note and choose **Add to review** (Ctrl+Enter or Cmd+Enter).

In an inline diff, hover over an added, removed, or unchanged line and click **+** in the gutter. The note quotes the preview and uses the original line number for deletions or the updated number for additions, when available.

Pending comments appear below the passage or diff line. In wide tabs, passage comments sit in the margin. Use the pencil to edit a comment or the trash icon to remove it.

Response and diff notes join file notes under **Pending Review** in that session. Click a note to jump back to its source, even for a deleted line. The send button below the draft opens a preview in the session tab. Choose **Back to editing** or confirm with **Send notes**.

Sent comments stay beside the passage or diff line. Choose **Reply** to follow up without sending your draft or other pending notes. **Resolve** folds the discussion locally. You can read the replies while it’s folded or choose **Reopen** to continue. The extension saves locations in `attribution.sqlite` and reads the text from the conversation.

You can comment and follow up without the comment plugin. With the plugin enabled, agent replies addressed to a comment appear beside it. If the discussion is unavailable, you can still read the replies in the main transcript.

Pending reviews survive window reloads in the same workspace. VS Code stores the notes and quoted text in its encrypted secret storage until you remove or send them. Restoring a review never sends it.

File comments follow the quoted text as it moves. If you rewrite the same number of lines, Polytoken can still locate the selection when the surrounding lines match in just one place. Open a gutter comment marked **Code changed** to compare the original selection with the current code. Use **Remove Review Note** if the edit addressed your feedback.

If Polytoken can’t locate a pending note, hover over it in **Pending Review** to see the original quote. Sending a review always uses the original quote and coordinates.

Select text in any editor and right-click **Send to Polytoken** (or press `Ctrl+K Ctrl+Alt+P` / `Cmd+K Cmd+Option+P`) to send it with instructions to a session. Under **More Polytoken Actions**, you can also:

- **Add to Context** to attach the selection to a session's draft message.
- **Comment on Selection** (or use the editor gutter) to collect local notes under **Pending Review**, then send them together from the sidebar, the **Send notes** button, or **Polytoken: Submit File Review**.

If you want agents to reply inline beside your file comments, install the optional [comment plugin](https://github.com/orual/polytoken-integrations/tree/main/plugins/comment) via **Polytoken: Install Comment Plugin…**. It is currently an unsigned preview and requires opting in to unsigned local plugins in Polytoken's user config. If you're using Home Manager, the module includes this option.

With the plugin enabled, open a submitted file comment in the gutter and choose **Reply**. **Send Reply** sends your follow-up directly to the original conversation, even if another tab is active. It doesn’t submit your pending review. If the agent is busy, Polytoken queues the reply.

Use **Resolve Discussion** to close a thread locally. Open the resolved thread and choose **Reopen Discussion** to continue where you left off. Both actions preserve the replies and send nothing to the agent. The trash icon removes the editor thread but keeps the conversation history.

When an agent writes a plan (having them do this is strongly encouraged), click **Open plan** (or run `/plan`) to edit it beside the session. Add notes in the gutter or via **Polytoken: Annotate Plan Selection**, then click **Submit review** to send your edits and notes back to the agent. Questions, confirmations, goal proposals, and plan handoffs appear above the bottom bar.

## Monitoring subagents, jobs, and attribution

The **Activity** panel on the right-hand side of a Polytoken tab (hidden by default at narrow widths) shows flagged files, running and finished background jobs, and subagents. Select a job to stream its stdout and stderr beside the thread, or expand a subagent to view its progress, tool calls, and file changes. For isolated subagents in Git worktrees or Jujutsu workspaces, **Changes** compares the worktree against the fork point (`polytoken.diffTrunk`), and **Agent edits** groups edits recorded by file tools. If your agent likes to throw sed or python at the wall and see what sticks because it's been trained in the `mini-swe-agent` harness too much for benchmaxxing purposes, those may or may not get picked up.

Click any agent's directory path (or run **Polytoken: Follow Agent Directory**) to reveal it in Explorer.

Click the colour icon in the editor toolbar (or run **Polytoken: Toggle File Attribution**) to highlight lines edited by Polytoken sessions in the gutter, colour-coded by session. Place the cursor on a line or selection to see which session and subagent made the edit, attach it to the parent session's draft, or jump to the subagent tool call in **Activity**. The extension indexes the sessions you open on the workspace host and matches as exactly as possible at a line level, including retrospectively as best it can. It cannot track subsequent edits made elsewhere and currently requires that you open a session to index it.

## Persistence

Open tabs keep draft text, attachments, and selected code across window reloads. If the daemon stops responding, the tab tries to reconnect and catch up. **Retry** looks for a running daemon. **Resume session** can also start a stopped daemon and run the project's startup hooks. If the connection drops while sending a message, the conversation editor can retry once with the same operation ID, to avoid an accidental duplicate message. If you see **Delivery unknown**, check the transcript and queue before re-attempting.

Polytoken can still lose messages in its queue if the daemon exits, though the daemon is in practice extremely resilient (your agents will 100% load your system and your connection, if non-local, will die before it crashes). The tab nonetheless keeps an encrypted copy of messages you queue from its composer, including attachments and selected code just in case. If the daemon restarts before the tab sees the queue drain, **Restore draft** brings the message back so you can pick up where you left off. **Closing the tab clears its recovery copies.** Keep that in mind if you're in the scenario where you've lost connection to the daemon host and have some important stuff in the buffer.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `polytoken.groupSessionsByProject` | `false` | Group sessions by workspace folder below a shared **Starred** section. |
| `polytoken.inputNotifications` | `background` | Notify when an open session needs permission, an answer, or another decision. |
| `polytoken.completionNotifications` | `background` | Notify when the main agent completes a turn successfully. |
| `polytoken.failureNotifications` | `background` | Notify when the main agent’s turn fails. |
| `polytoken.autoHideThoughts` | `whenDone` | Collapse thought blocks (`always`, `whenDone`, or `never`). |
| `polytoken.autoCollapseShell` | `true` | Collapse finished agent shell commands after two more tool calls. |
| `polytoken.autoCollapseEdits` | `false` | Collapse file edit previews on the same schedule. |
| `polytoken.diffBase` | `current` | Main agent diff base (`current`, a local branch/bookmark, or a remote ref). |
| `polytoken.diffTrunk` | `auto` | Trunk branch or bookmark used to find the fork point for isolated subagents. |
| `polytoken.workspaceFocus` | `follow` | How Explorer follows the focused agent's directory (`follow`, `suggest`, or `off`). |
| `polytoken.fileComments` | `true` | Show the Polytoken comment gutter in ordinary text editors. |
| `polytoken.multilinePlanComments` | `true` | Use VS Code's inline discussion editor for multiline plan notes. |
| `polytoken.agentAttribution` | `true` | Index opened sessions and show matching Polytoken edits in the gutter and hover. |
| `polytoken.githubAvatar` | `true` | Load your public GitHub avatar when one GitHub account is signed in to VS Code. |

Set each notification independently to `background` (another tab is active or VS Code is unfocused), `always`, or `off`.

## Credits

Model and provider marks come from [Simple Icons](https://github.com/simple-icons/simple-icons/tree/14.15.0/icons) (CC0), [Lobe Icons](https://github.com/lobehub/lobe-icons/tree/c71762f85b4eb965f369de91a1063cd5cebbd623) (MIT, see `media/LICENSE.lobe-icons`), and the [Neuralwatt logomark](https://neuralwatt.com/static/images/Neuralwatt-Logomark-Black.png). Todo status icons come from [VS Code Codicons](https://github.com/microsoft/vscode-codicons/tree/05cd07810b55f9904f747b1402b5baa7ff4560e3/src/icons) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

## License

This extension is made available under the [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) license, source code is published on [GitHub](https://github.com/orual/polytoken-integrations/tree/main/vscode).

Polytoken is made available under the following [End User License Agreement](https://docs.polytoken.dev/legal/license-agreement/). Contact `ed@polytoken.dev` for license inquiries.

It is not open-source, at Ed's discretion.
If you yell at either of us about that you will lose the privilege of yelling at us.
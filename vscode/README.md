# Polytoken for VS Code

Work with [Polytoken](https://polytoken.dev) sessions directly inside VS Code: open sessions in independent editor tabs, browse session files and linked Git or Jujutsu worktrees, review code and plans inline, monitor subagents and background jobs, and chat via `@polytoken`.

New to Polytoken? It is an LLM agent harness. Install and configure the `polytoken` CLI at [polytoken.dev](https://polytoken.dev) (see the [docs](https://docs.polytoken.dev) for setup), then open a trusted project in VS Code.

Maintained by [orual](https://bsky.app/profile/nonbinary.computer). Report extension bugs on [GitHub](https://github.com/orual/polytoken-integrations/issues) or join the [Polytoken Discord](https://discord.gg/5fhv7mxEUZ).

## Requirements and installation

Install `polytoken` on the machine that hosts your workspace and run it once in a terminal to verify your provider and model. The VS Code extension host must find `polytoken` on `PATH`.

For Remote SSH, Remote Tunnels, and WSL, connect to the remote window first and install the extension there so it runs alongside the workspace and daemon over loopback. (WSL needs the Linux build inside the distribution.)

Download the VSIX for your **workspace host** from [GitHub Releases](https://github.com/orual/polytoken-integrations/releases) or [GitHub Actions](https://github.com/orual/polytoken-integrations/actions/workflows/vsix.yml), then run **Extensions: Install from VSIX…**.

| Workspace host | x64 | ARM64 |
| --- | --- | --- |
| Linux with glibc 2.28 or newer (including Ubuntu and Debian) | `linux-x64` | `linux-arm64` |
| Alpine Linux (musl) | `alpine-x64` | `alpine-arm64` |
| macOS on Apple Silicon | — | `darwin-arm64` |

The Linux compatibility baseline and Alpine packages apply from 0.1.4. For example, if you connect from a Mac to an x64 Alpine container, choose `alpine-x64`. Nix users can install desktop and remote server builds through the [Home Manager module](https://github.com/orual/polytoken-integrations/blob/main/modules/polytoken/README.md#vs-code).

## Sessions and the sidebar

Open a trusted project and click the Polytoken icon in the Activity Bar. Click **+** to start a new session, or select any live or stopped session to open it in an editor tab. Each session runs in its own daemon and tab, and you can drag tabs into separate editor groups to work side by side. Closing a tab detaches without stopping the daemon.

Expand a session's chevron in the sidebar to browse its files (following the selected agent's Git or Jujutsu workspace) without opening the chat, and click any file to open it beside the session. Enable `polytoken.groupSessionsByProject` to group sessions under workspace folders and browse **Files** before starting a session.

From the sidebar or Command Palette you can:

- Star sessions (synced with Polytoken's `/star-session`) to keep them in **Starred** and exempt from normal cleanup; older unstarred sessions fold under **Older sessions**.
- Rename sessions (leave the title blank to restore the automatic title), export a session as standalone HTML, or stop a running daemon for all clients.
- Toggle the globe icon to switch between workspace sessions and all sessions on the host.
- Click the magnifying glass (or run **Polytoken: Search Sessions…**) to search titles, prompts, and replies across saved sessions without starting stopped daemons.
- Click **Open TUI** to attach to the same session in a terminal for controls outside VS Code.

Live sessions show **Working**, **Needs input**, **Completed**, or **Failed** badges in the sidebar, with unread dots and a badge count on the Activity Bar icon. When a background session finishes a turn, VS Code shows a notification with **Open session**.

If VS Code Chat is available, `@polytoken` lets you start a session there and jump into the full editor tab with **Open in Polytoken**.

## Working in a session

Slash commands, models, facets, reasoning effort, permissions, goals, plans, todos, and subagents work like they do in the Polytoken TUI. Type `/` to browse commands with completion, or use the bottom bar to switch models, facets, reasoning levels, and permission policies. Use `//` to start a literal prompt with a slash.

A few controls and shortcuts are tailored to the editor:

- Type `@` to reference files, directories, skills, models, model groups, or subagents (`@skill:`, `@model:`, `@modelgroup:`, `@subagent:`). With a model highlighted, press `[` or `]` to set its reasoning level for that reference only.
- Press **Enter** to send or **Shift+Enter** for a newline. While a turn is running, **Queue** places your next message below the agent's live output, above the composer. Queued messages appear in italics until processed. **Withdraw** returns the newest one to the composer.
- Press **Escape** or click **Stop** to interrupt the current turn. A queued message can start immediately. Escape dismisses open menus, search, and dialogs first.
- Press **Ctrl+Enter** to interrupt and process all queued messages together, in order. If you have a draft, Polytoken queues it last before interrupting. With no draft or queued messages, **Ctrl+Enter** just stops the turn.
- Press **Ctrl+R** (or `/history`) to search earlier prompts in the session, or press **Up** in an empty composer to step through recent prompts.
- Press **Ctrl+F** (**Cmd+F** on macOS) to search the open transcript, including collapsed thoughts and tool output. Press **Alt+Up/Down** or drag the position bar on the right to jump between prompts.
- Click **Ready** or **Working** in the bottom bar (or run `/inspect`) to inspect providers, MCP servers, plugins, language servers, tools, and diagnostics without disturbing your draft. Run `/feedback` to file an extension issue or send feedback to Polytoken.
- With an empty composer, type `!` to run a private shell command in the daemon's shell, or `!!` to share the command and output with the agent on its next turn. **Enter** runs the command immediately without starting an agent turn.
- Click the paperclip, drag and drop files, or paste images to attach up to 16 files (20 MiB total). Images that fit travel inline; larger images, PDFs, and other files are staged privately in the session directory on the workspace host.
- Hover over a prompt, compaction, context clear, facet switch, or question (or run `/rewind`) to rewind an idle session's history, todos, and flags without modifying files on disk.

Open tabs keep draft text, attachments, and selected code across window reloads. If the daemon stops responding, the tab tries to reconnect and reloads history and pending approvals. **Retry** looks for a running daemon. **Resume session** can also start a stopped daemon and run the project's startup hooks.

If the connection drops while sending a message, the conversation editor can retry once with the same operation ID. This lets the daemon return its original receipt without adding a duplicate message. The editor never retries with a new ID or on a daemon that lacks this protection. If you see **Delivery unknown**, check the transcript and queue before sending the recovered draft again.

Polytoken can lose messages still in its queue when the daemon exits. The tab keeps an encrypted copy of messages you queue from its composer, including attachments and selected code. If the daemon restarts before the tab sees the queue drain, **Restore draft** brings the message back for review. Check the transcript first: the daemon may have processed the message while the tab was disconnected. Closing the tab clears its recovery copies.

## Reviewing code and plans

Select text in any editor and right-click **Send to Polytoken** (or press `Ctrl+K Ctrl+Alt+P` / `Cmd+K Cmd+Option+P`) to send it with instructions to a session. Under **More Polytoken Actions**, you can also:

- **Add to Context** to attach the selection to a session's draft.
- **Comment on Selection** (or use the editor gutter) to collect local notes under **Pending Review**, then send them together from the sidebar, the **Send notes** button, or **Polytoken: Submit File Review**.

If you want agents to reply inline beside your file comments, install the optional [comment plugin](https://github.com/orual/polytoken-integrations/tree/main/plugins/comment) via **Polytoken: Install Comment Plugin…**. It is currently an unsigned preview and requires opting in to unsigned local plugins in Polytoken's user config.

When an agent writes a plan, click **Open plan** (or run `/plan`) to edit it beside the session. Add notes in the gutter or via **Polytoken: Annotate Plan Selection**, then click **Submit review** to send your edits and notes back to the agent. Questions, confirmations, goal proposals, and plan handoffs appear above the bottom bar.

## Monitoring subagents, jobs, and attribution

The **Activity** panel shows flagged files, running and finished background jobs, and subagents. Select a job to stream its stdout and stderr beside the thread, or expand a subagent to view its progress, tool calls, and file changes. For isolated subagents in Git worktrees or Jujutsu workspaces, **Changes** compares the worktree against the fork point (`polytoken.diffTrunk`), and **Agent edits** groups edits recorded by file tools.

Click any agent's directory path (or run **Polytoken: Follow Agent Directory**) to reveal it in Explorer.

Click the colour icon in the editor toolbar (or run **Polytoken: Toggle File Attribution**) to highlight lines edited by Polytoken sessions in the gutter, colour-coded by session. Place the cursor on a line or selection to see which session and subagent made the edit, attach it to the parent session's draft, or jump to the subagent tool call in **Activity**. The extension indexes sessions you open on the workspace host and matches exact unique lines; attribution indicates a past edit rather than proof of current authorship.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `polytoken.groupSessionsByProject` | `false` | Group sessions by workspace folder below a shared **Starred** section. |
| `polytoken.completionNotifications` | `background` | Show a notification when a turn finishes (`background`, `always`, or `off`). |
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

## Credits

Model and provider marks come from [Simple Icons](https://github.com/simple-icons/simple-icons/tree/14.15.0/icons) (CC0), [Lobe Icons](https://github.com/lobehub/lobe-icons/tree/c71762f85b4eb965f369de91a1063cd5cebbd623) (MIT, see `media/LICENSE.lobe-icons`), and the [Neuralwatt logomark](https://neuralwatt.com/static/images/Neuralwatt-Logomark-Black.png). Todo status icons come from [VS Code Codicons](https://github.com/microsoft/vscode-codicons/tree/05cd07810b55f9904f747b1402b5baa7ff4560e3/src/icons) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

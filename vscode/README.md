# Polytoken for VS Code

Run [Polytoken](https://polytoken.dev) agents in separate VS Code tabs, even if they all use the same model. Follow each agent into its worktree, review changes inline, and trace a line of code back to the conversation that produced it.

Open a trusted project and run **Polytoken: Install and Set Up** to get started.

![VS Code: tracing a line in the café rota back to the conversation that changed it](screenshots/attribution.gif)

[Still image of the attribution hover](screenshots/attribution.png)

Maintained by [orual](https://bsky.app/profile/nonbinary.computer). Report extension bugs on [GitHub](https://github.com/orual/polytoken-integrations/issues) or join the [Polytoken Discord](https://discord.gg/5fhv7mxEUZ).

## Requirements and installation

For Remote SSH, Remote Tunnels, and WSL, connect to the remote window first. Install the extension there so it runs alongside the workspace and daemon.

Choose **Install and Set Up** in the Polytoken sidebar or run **Polytoken: Install and Set Up** from the Command Palette. If `polytoken` is not found on the workspace host, the extension asks before downloading the latest release to `~/.local/bin/polytoken` and verifying its checksum.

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

The sidebar marks unread activity with **●** and counts pending review notes beside each session. Open tabs can show **Permission needed**, **Review plan**, or **Respond in TUI**. **Needs input** covers other questions and sessions where the daemon only reports that it’s waiting. You can also [configure notifications](#settings) for sessions in the background.

In VSCode Chat, `@polytoken` lets you start a new session there and jump into the full editor tab with **Open in Polytoken**.

## Working in a session

Slash commands, models, facets, reasoning effort, permissions, goals, plans, todos, and subagents work like they do in the Polytoken TUI, if you've used it (and quite a lot like most other agent harnesses if you haven't, the goal here is to be good but relatively unsurprising).

Type `/` to browse commands with completion, or use the bottom bar to switch models, facets, reasoning levels, and permission policies. Use `//` to start a literal prompt with a slash.

![The café manager answers a question, switches models and facets, and watches three subagents check the rota](screenshots/planning.gif)

Still images: [covering the full moon](screenshots/question.png) · [three agents on the case](screenshots/fanout.png)

Type `@` to reference files, directories, skills, models, model groups, or subagents (`@skill:`/`@s:`, `@model:`/`@m:`, `@modelgroup:`/`@mg:`, `@subagent:`/`@a:`, with prefix-based search for those and files). With a model highlighted, press `[` or `]` to set the reasoning level.

### Session shortcuts

Your draft stays visible at the bottom while you scroll back through the session. Switch tabs and come back to the same spot, with the same thoughts, tool calls, and edits expanded. Click **↓** to jump back to the latest output and follow along again.

![Aboard Theseus, a draft about the captain stays put while the reader jumps from GLM-5.3’s diagnosis to the regression test results](screenshots/theseus.gif)

[Still image of the flight recorder](screenshots/theseus.png)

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

Long sessions open at the bottom. Click **Load earlier messages** at the top to fetch one page at a time without losing your place. Transcript search, prompt history, and rewind load the full history automatically.

**Copy text.** Hover over a response and choose **Copy as Markdown** to keep the original formatting. In a terminal block, **Copy command** copies just the command, and **Copy output** copies standard output followed by standard error, without terminal colours. These controls also work in the Activity panel.

**Edit a queued message.** Queued messages appear below the agent's live output until processed. Click **Edit** on the newest queued message to pull it (and its attachments and selected code) back into the composer without losing your current draft.

**Stop a turn.** **Escape** or **Stop** interrupts the current turn without sending your draft (queued messages can start right away). **Ctrl+Enter** queues your draft first and interrupts the turn so the queue runs in order.

**Shell commands.** With an empty composer, type `!` to run a private shell command in the daemon's shell, or `!!` to share the command and output with the agent on its next turn. **Enter** runs the command as you would expect. It doesn't kick off an agent turn.

**Session details.** Click **Ready** or **Working** in the bottom bar (or run `/inspect`) to inspect providers, MCP servers, plugins, language servers, tools, and diagnostics without disturbing your draft. Run `/feedback` to file an extension issue or send feedback to Polytoken (or the author of this extension).

**Attachments.** Click the paperclip, drag and drop files, or paste images to attach up to 16 files (20 MiB total). Images that fit travel inline; larger images, PDFs, and other files are staged privately in the session directory on the workspace host and the agent will read them with `file_read`. We currently do not support audio because Polytoken does not support audio. If you want to talk at your computer like Ed (or, perhaps, regrettably, like xQc), there are apps for that.

**Rewind.** Hover over a prompt, compaction, context clear, facet switch, or question (or run `/rewind`) to rewind an idle session's history, todos, and flags. Unlike in some harnesses, **this won't undo changes.** This is why you use version control (the author is a particular fan of [Jujutsu VCS](https://jj-vcs.dev/)), work with agents in contained environments where possible, and make backups.

## Reviewing responses, code, and plans

[All 12 tests passed](screenshots/night-shift.png). Nobody tested what happens when the shift starts *before* moonrise.

![Adding a review note on a changed line, previewing it, and checking the subagent’s overnight test](screenshots/review.gif)

[Still image of the inline review](screenshots/review.png)

You can collect review notes across agent responses, inline diffs, and files before sending them together:

- Select text in an agent response and click **Comment**, or hover over a response and click the speech bubble to comment on the whole message (`Ctrl+Enter` or `Cmd+Enter` adds the note).
- Hover over any added, removed, or unchanged line in an inline diff and click **+** in the gutter.
- Select text in any editor and right-click **More Polytoken Actions → Comment on Selection**, or use the editor gutter.

All pending notes gather under **Pending Review** in the session and survive window reloads. Click a note to jump back to its source, edit or remove it inline, and click **Send notes** below the composer (or run **Polytoken: Submit File Review**) to preview and send them together.

Sent comments stay attached beside the passage, diff line, or file selection. File comments track code as it moves; if the quoted lines are rewritten, the gutter marks them **Code changed** so you can compare before and after. Click **Reply** on any sent comment to follow up directly in the original session without submitting other pending notes, and use **Resolve** / **Reopen** to fold or reopen the discussion locally without sending anything to the agent.

If you want agents to reply inline beside your comments, install the optional [comment plugin](https://github.com/orual/polytoken-integrations/tree/main/plugins/comment) via **Polytoken: Install Comment Plugin…**. It is currently an unsigned preview and requires opting in to unsigned local plugins in Polytoken's user config. If you're using Home Manager, the module includes this option.

For quick one-off selections without starting a review, select text in any editor and right-click **Send to Polytoken** (or press `Ctrl+K Ctrl+Alt+P` / `Cmd+K Cmd+Option+P`) to send it with instructions, or choose **More Polytoken Actions → Add to Context** to attach it to a session's draft.

When an agent writes a plan (having them do this is strongly encouraged), click **Open plan** (or run `/plan`) to edit it beside the session. Add notes in the gutter or via **Polytoken: Annotate Plan Selection**, then click **Submit review** to send your edits and notes back to the agent. Questions, confirmations, goal proposals, and plan handoffs appear above the bottom bar.

## Monitoring subagents, jobs, and attribution

![The night shift subagent reproduces the failure at 23:59 beside the original conversation](screenshots/overnight.png)

The **Activity** panel on the right-hand side of a Polytoken tab (hidden by default at narrow widths) shows flagged files, running and finished background jobs, and subagents. Select a job to stream its stdout and stderr beside the thread, or expand a subagent to view its progress, tool calls, and file changes. For isolated subagents in Git worktrees or Jujutsu workspaces, **Changes** compares the worktree against the fork point (`polytoken.diffTrunk`), and **Agent edits** groups edits recorded by file tools. If your agent likes to throw sed or python at the wall and see what sticks because it's been trained in the `mini-swe-agent` harness too much for benchmaxxing purposes, those may or may not get picked up.

Click any agent's directory path (or run **Polytoken: Follow Agent Directory**) to reveal it in Explorer.

Place the cursor on an attributed line and hover over the **Polytoken** label at the end of the line to see the session title and ID, model, subagent, and edit time. Use **View edit** to jump to the tool call, **Comment** to add a pending review note, or **Discuss** to attach the code to the session’s draft. For subagent edits, comments and drafts go to the parent session.

Attribution is on by default. The colour **left of the line number** identifies the session for each attributed line. Click the Polytoken icon in the editor toolbar (or run **Polytoken: Toggle File Attribution**) to hide or show markers for this file.

When Polytoken can reconstruct the original lines, click the change marker **right of the line number** to open VS Code’s inline diff. If Git also changed those lines, pick **Polytoken** from the diff dropdown. The Polytoken and comment icons in the diff header open the edit and add a review note, respectively. Polytoken reads saved diff previews on demand without starting the daemon.

With attribution on, use the arrows in the editor toolbar to jump between agent edits in this file. Use the filter icon to narrow the results by session, subagent, or model. Choose **All edits** to reset the filter.

For context, jump to the preceding agent message or tool call in the same turn. For subagent edits, **Subagent prompt** takes you to the call that assigned the work. When the session is open, the hover can also show the assignment and link to the **Current plan**, which may have changed since the edit.

The extension indexes saved sessions for the open workspace at startup and checks for updates when session logs change, the window regains focus, or you refresh the session list. This includes subagent edits and edits from other clients. It reads saved tool results on the workspace host without opening tabs or starting daemons. Showing all sessions in the sidebar doesn’t expand the background scan to other projects.

The local index stores line fingerprints and edit metadata, not the code itself. An exact, unique line match takes priority. **Partial match** means the indentation changed or enough text and surrounding context survived an edit to identify the line. Ambiguous matches stay blank. Polytoken follows file renames observed in VS Code and can use rename records from Git or the latest jj snapshot.

**Inferred from shell** means the line matches text from a successful foreground command in the agent’s history. The extension recognises literal `echo` and `printf` redirects, quoted `cat` heredocs, inline `apply_patch` and `git apply` patches, and incoming `flake.lock` revisions reported by Nix. It requires an exact, unique match and never reruns the command. Use **View edit** to inspect the evidence. Arbitrary scripts, formatters, and external patch files remain unattributed.

**Possible shell edits** in the status bar lists commands that targeted the file but may not have changed it. Click the count to inspect the original commands. Polytoken checks literal paths in `sed -i` and inline Python writes such as `Path(...).write_text(...)` and `open(..., "w")`. These hints don’t mark individual lines.

Run **Polytoken: Manage Attribution Index** to inspect counts and the database location, rebuild the workspace index, or clear it. Clearing leaves review comments and session history intact and pauses indexing in this window until you rebuild or reload. Turn off `polytoken.agentAttribution` to stop indexing and hide attribution across reloads.

## Persistence

Open tabs keep draft text, attachments, and selected code across window reloads. If the daemon stops responding, the tab reconnects and catches up: **Retry** looks for a running daemon, while **Resume session** can also restart a stopped daemon and run the project's startup hooks. If the connection drops mid-send, the extension retries once with the same operation ID to avoid duplicates. If you see **Delivery unknown**, check the transcript and queue before resending.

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
| `polytoken.agentAttribution` | `true` | Index saved workspace sessions and show matching Polytoken edits in the gutter and hover. |
| `polytoken.githubAvatar` | `true` | Load your public GitHub avatar when one GitHub account is signed in to VS Code. |

Set each notification independently to `background` (another tab is active or VS Code is unfocused), `always`, or `off`.

## Credits

Model and provider marks come from [Simple Icons](https://github.com/simple-icons/simple-icons/tree/14.15.0/icons) (CC0), [Lobe Icons](https://github.com/lobehub/lobe-icons/tree/c71762f85b4eb965f369de91a1063cd5cebbd623) (MIT, see `media/LICENSE.lobe-icons`), and the [Neuralwatt logomark](https://neuralwatt.com/static/images/Neuralwatt-Logomark-Black.png). Todo status icons come from [VS Code Codicons](https://github.com/microsoft/vscode-codicons/tree/05cd07810b55f9904f747b1402b5baa7ff4560e3/src/icons) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

## License

This extension is made available under the [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) license, source code is published on [GitHub](https://github.com/orual/polytoken-integrations/tree/main/vscode).

Polytoken is made available under the following [End User License Agreement](https://docs.polytoken.dev/legal/license-agreement/). Contact `ed@polytoken.dev` for license inquiries.

It is not open-source, at Ed's discretion.
If you yell at either of us about that you will lose the privilege of yelling at us.
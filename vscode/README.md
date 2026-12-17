# Polytoken for VS Code

Maintained by [orual](https://bsky.app/profile/nonbinary.computer).
[Report extension bugs on GitHub](https://github.com/orual/polytoken-integrations/issues)
or join the [Polytoken Discord](https://discord.gg/5fhv7mxEUZ) for discussion.

Open a trusted project and select the Polytoken icon in the Activity Bar.
Use **+** to start a conversation, or select a live or historical session.
The active session expands in the Polytoken sidebar. Use a session’s
chevron to browse its files without opening the chat. The tree follows
the selected agent’s registered Git or jj workspace, falling back to the
project folder. Click a file to open it beside the conversation.
Set `polytoken.groupSessionsByProject` to `true` to browse **Files** under
each workspace folder, even before you start a session. Linked Git worktrees
and jj workspaces have their own expandable rows. Each linked folder appears
under the first project that lists it unless it has its own heading.

Hover over a session and click the star to keep it in **Starred**. These
are Polytoken's own stars (`/star-session`), so starred sessions also survive
normal session cleanup. With project grouping enabled, **Starred** stays
above the project folders and shows each session’s project. Expand
**Older sessions** to see unstarred, inactive conversations last updated
more than a week ago.

Right-click a session and choose **Rename Session…**. Leave the title blank
to restore the automatic title. You can also star, unstar and rename sessions
from the Command Palette. Editing a stopped session asks before resuming it
and leaves it running.

Choose **Show All Sessions on This Host** in the picker or click the globe
in the sidebar to include other projects. The picker changes scope for one
selection. The sidebar sets the default for the window.

Click the sidebar magnifying glass or run **Polytoken: Search Sessions…**
to find a phrase in titles, prompts and replies. Search follows the sidebar
scope and shows up to 100 matches. Select a message to open the conversation
at that point. Searching reads saved public text from `sessions-v1` on the
workspace host. It skips reasoning and tool output. Stopped sessions stay
stopped until you choose one. For tool output, use **Ctrl+F** in an open tab.

Each new conversation gets a separate daemon and editor tab, even when you
use the same model. Drag a tab into another editor group to work side by side.

The sidebar shows **Working**, **Needs input**, **Completed**, or **Failed**
beside live conversations. **Completed** returns to the default icon after
30 seconds. A dot marks unread activity, and the Polytoken
icon counts unread sessions in this window. Focus a conversation to clear
its dot. **Needs input** stays until the request is resolved.

Open tabs update from daemon events. While the sidebar is visible, it also
checks other listed live sessions in trusted projects every five seconds.
These checks don't start stopped daemons or open extra tabs.

When an open conversation finishes a turn in the background, VS Code shows
a notification with **Open session**. Set `polytoken.completionNotifications`
to `always` to include the active conversation or `off` to disable them.
Subagents, failures, and cancelled turns do not trigger completion notifications.

The editor shows the transcript, tool results, latest status, flagged files,
and todos. The goal row shows its state, summary, and any reason the agent
stopped. **Open goal** opens the goal file. Click the status to see earlier
updates with local timestamps. After your first message, click anywhere
below the thread to type a reply.

If you have one GitHub account signed in to VS Code, the conversation loads
your public avatar from `avatars.githubusercontent.com` using your numeric
account ID. It does not request an access token. Set `polytoken.githubAvatar`
to `false` to use the built-in person icon without making that request.

Assistant replies show the model maker’s logo with a smaller provider badge
when both are known and differ. Hover for the model label. Marks come from
[Simple Icons](https://github.com/simple-icons/simple-icons/tree/14.15.0/icons)
(CC0) and [Lobe Icons](https://github.com/lobehub/lobe-icons/tree/c71762f85b4eb965f369de91a1063cd5cebbd623)
(MIT, see `media/LICENSE.lobe-icons`). The Neuralwatt badge uses the
[Neuralwatt logomark](https://neuralwatt.com/static/images/Neuralwatt-Logomark-Black.png).
Todo status icons come from [VS Code Codicons](https://github.com/microsoft/vscode-codicons/tree/05cd07810b55f9904f747b1402b5baa7ff4560e3/src/icons)
by Microsoft and contributors ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

Click or drag the position indicator at the right of the conversation to
jump through the thread. **Alt+Up/Down** jumps between prompts. Click the
floating down arrow or the bottom tick to resume following new messages.

Press **Ctrl+F** (**Cmd+F** on macOS) to search the conversation, including
collapsed thoughts and tool output. **Enter** and **Shift+Enter** step through
matches. **Escape** closes search. Hover over a prompt or response and click
**Copy message** to copy the original text, including Markdown.

Provider retries and cooldowns appear in the thread. Failed turns stay in
the transcript. After reopening a session, older turns may show only that
they failed. The editor also shows current provider discovery warnings,
cached model availability, and MCP connection problems. These diagnostics
stay in the editor and never become prompts.

`polytoken.autoHideThoughts` controls provider-supplied thinking text and
summaries in both main and subagent conversations. `whenDone` (default)
expands live thoughts and collapses finished ones. `always` starts every
block collapsed and `never` starts every block expanded. Short, single-line
summaries appear beside the duration unless you choose `always`. Click a
longer block to toggle it. If the provider supplies only timing, the row has no body.

After two more agent tool calls, finished shell commands collapse to their
command and status, including failed commands. Click a command to expand
it. Running commands and commands you ran yourself stay open. Set
`polytoken.autoCollapseShell` to `false` to keep agent commands open, or
`polytoken.autoCollapseEdits` to `true` to fold file edits on the same
schedule. Each subagent counts its own tool calls.

The bottom bar shows the
main agent’s working directory, branch or jj change ID, and remaining context.
Hover over the path or context percentage for the full path or token counts.
Click the directory to follow the main agent in Explorer.

`polytoken.diffBase` defaults to `current` (the current jj change or Git
changes against `HEAD`). Set it to a local branch or bookmark such as `main`,
or a remote such as `origin/main` (`main@origin` also works for jj), to
compare the working copy directly with that revision.

The extension runs native `jj diff` on both colocated and non-colocated
workspaces. This can snapshot the working copy. Counts refresh on open,
send, and session idle, and three seconds after edits or saves.

Type `@` to search files, directories, skills, models, model groups, and
subagents together. Narrow the list with `@skill:` (`@s:`), `@model:` (`@m:`),
`@modelgroup:` (`@mg:`), or `@subagent:` (`@a:`). Press **Tab** to insert a reference.
With a model highlighted, press `[` or `]` to change the reasoning level for
that reference only, for example `@model:provider/model(high)`.

Press **Enter** to send or **Shift+Enter** for a newline. During a turn,
**Queue** sends your next message to the daemon’s input queue. **Stop**
still targets the current turn. Use **Withdraw newest** to bring the most
recent queued message and its images back for editing. If another client
changes the queue first, check the refreshed list before trying again.
Closing the tab detaches without stopping the daemon.

When VS Code restores an open tab after a window reload, it restores the
draft text, inline files and editor selections. Opening the same session
in a new tab or on another device does not import that draft. Shell commands
are never saved as drafts.

If the event stream drops, the tab retries the same live session with
increasing delays. Drafts and attachments stay in the tab. After reconnecting,
the extension reloads history and pending approvals without resending prompts
or commands. If automatic retries stop, click **Retry**. To resume a stopped
daemon, close the tab and reopen the session from the sidebar.

Use **Open TUI** to attach to the same session in a terminal for controls
outside the editor. Only one TUI can attach at a time. If VS Code warns
that another TUI is attached, detach it in the other terminal and retry.

Right-click a session in the sidebar or use the Command Palette:

- **Stop Session…** closes the conversation tab and stops the daemon for all
  clients after confirmation. Save unsent drafts first. Detach any connected
  TUI before stopping. You can reopen saved conversations later, but Polytoken
  may discard empty sessions.
- **Export Session as HTML…** saves a standalone transcript on the workspace
  host, even for a stopped session. Check the file for sensitive content before
  sharing it.

The editor supports one-time tool permissions. Review the proposed input
before granting access.

## Run a shell command

With an empty composer, type `!` for a private command or `!!` to share
the command and its output with the agent on its next turn. **Enter runs
the command immediately** without a confirmation dialog. Neither mode starts
an agent turn. Click the command in the thread to collapse its output.
Press **Escape** to discard the command. A third `!` before the command
returns to prompt mode. Pasting text does not activate shell mode.

Commands run in the daemon’s shell on the workspace host. Private output
appears only in the current tab. Both modes can change files and shell state.
Shared commands require an idle session. Polytoken returns up to the last
4 KiB of stdout and stderr each and rejects background commands.

## Recall a prompt

Press **Ctrl+R** in the composer or type `/history` to search this session’s
previous prompts. Select a result to edit its text without sending it. Use
**Restore draft** to bring back what you were typing. History uses the saved
conversation and does not reattach images.

With an empty composer, press **Up** to recall the latest prompt. Use **Up**
and **Down** to browse, or **Escape** to return to the empty composer.
Once you edit the prompt, the arrow keys move the cursor as usual.

## Attach files

Click the paperclip to browse files. In a remote window, choose **This device**
for files on your client or **Workspace host** for files on the remote
machine. Choosing local files transfers their contents to the extension host
immediately. You can also drop files into the conversation or paste an image
into the composer. Backspace immediately
after a thumbnail removes it. You can also right-click **Remove Attachment**.
Attach up to 16 files totalling 20 MiB per message.

PNG, JPEG, GIF, and WebP images travel inline when they fit the daemon's
2 MiB prompt limit after base64 encoding. Images over 5 MB are resized
to a still image. For files from this device, resizing happens before upload.

For images that don't fit inline, PDFs, and other files, the extension
writes private copies inside the session directory on the workspace host
when you send. The prompt asks the agent to read those paths. You may need
to approve access. The model must support image tool results to see staged
images, and reading PDFs may require a PDF reader such as `pdftotext` on
the host. Staged copies remain with the session, including after withdrawal.
For reload recovery, the extension stores an encrypted copy of unsent
attachments and selected code (including unsaved edits) in VS Code's
extension storage on the workspace host. The recovery key stays with the
tab's saved state. Sending, removing the last item or closing the tab
deletes the backup. Drafts aren't sent to the daemon until you submit them.

In the transcript, click an image to enlarge it or a filename to open
the file beside the conversation. Staged images load as you scroll, including
when you reopen the session. **Copy message** copies your caption without
the file instructions. Expand the agent's tool call to see the full path.

## Send a selection or review several files

Select text in an editor and right-click **Send to Polytoken**. Choose a
conversation, enter your instructions, and press Enter. The sidebar can stay
closed. You can also use the send button in the editor title bar, the Command
Palette, or `Ctrl+K Ctrl+Alt+P` (`Cmd+K Cmd+Option+P` on macOS).

Right-click **More Polytoken Actions** for two other ways to share a selection:
- **Add to Context** attaches a copy to the chosen conversation. Expand
  the attachment to check the captured text or remove it before sending.
  Slash commands leave attachments in place.
- **Comment on Selection** adds a local note to **Pending Review**. You
  can also add gutter comments. Set `polytoken.fileComments` to `false`
  to hide the gutter on ordinary files.

Notes belong to the last focused conversation. Expand **Pending Review**
under that session to revisit or remove notes. Use its send button or
**Send notes** above the bottom bar to preview the session’s notes and
send them without changing your draft. To choose a different destination,
run **Polytoken: Submit File Review** from the Command Palette.
Busy agents queue feedback. Plan comments stay with
the plan and use the [plan review workflow](#questions-and-plan-review).

Inline replies require an [optional unsigned preview](https://github.com/orual/polytoken-integrations/tree/main/plugins/comment).
Polytoken rejects unsigned plugins by default. Allowing them applies to
**all projects for your account on the workspace host**. If you opt in,
run **Polytoken: Install Comment Plugin…** and select the project. The
release VSIX checks the whole package against its embedded checksum, not
a publisher signature. Approve only `comment` with zero host capabilities.
The command leaves trust settings and approvals unchanged.

If the destination tab is open and its active facet exposes
`plugin__comment__reply`, the preview includes a comment ID for each note.
The agent can use the optional `comment` plugin to reply beside the selection.
Click the quote above a reply in the conversation to revisit the original
message. After a restart, open the conversation and the file in either
order to restore submitted comments and replies. If the selected text
moves, the comment follows it. If the text changes or appears more than
once, the discussion stays in the conversation without an editor marker.

The extension saves the file path, project, session and comment IDs,
prompt fingerprint, and text offsets in the host's `attribution.sqlite`.
It reads the comment and selected code from conversation history.
Removing a submitted editor comment forgets its location on this host
and leaves the conversation intact. Unsent notes and untitled files
do not get persistent markers.

The picker prioritizes the last focused session for the file's workspace
folder. Each reference includes the file path, range, and selected editor
text, including unsaved changes. Check the destination before sending.
Unsubmitted notes live in the extension host; closing a conversation
discards its unsent attachments.

## Agent attribution

Click the colour icon in the editor toolbar or run **Polytoken: Toggle
File Attribution** to mark matching lines in the active file's gutter.
The newest matching edit determines each line's colour. A conversation
and its subagents share a hue, even across files. The hue rotates with
the timestamp in the session ID, so sessions started in the same second
share a colour. Switching themes adjusts the brightness.

Place the cursor on a line or select a range to see matching Polytoken
edits. The annotation shows the parent conversation, the subagent (if
any), and the edit date when available. For several matches it shows
the latest known date. Hover for individual dates, times, and actions:

- **Discuss in parent** attaches the selection (or the current line) to the
  parent conversation's draft. You can add a question before sending.
  If several conversations match, **Choose conversation** lists each once.
- **View subagent edit** opens the parent conversation and highlights the
  tool call in **Activity**. If the edit predates the last 256 records,
  it appears above the recent transcript under **Earlier edit**.

The Command Palette offers **Polytoken: Discuss Selection in Originating
Session** and **Polytoken: Show Agent Attribution**.

The extension indexes sessions you open on this host, including collapsed
subagents with retained history. It matches added lines from successful
file tool previews against the current file at its exact path,
including unsaved changes. A line can move, but its text must still match
exactly and occur only once in that file. A match indicates a past edit,
not proof of current authorship. Shell commands, punctuation-only lines,
and files over two million UTF-16 code units are excluded.

Turn off `polytoken.agentAttribution` to stop indexing and hide annotations.
The existing index remains in `attribution.sqlite` in the extension's
global storage on the workspace host. It contains line fingerprints, paths,
session IDs and titles, subagent handles, tool call IDs, model names, and timestamps.

## Monitor commands and agents

In narrow editors, **Activity** opens the sidebar over the conversation.
Press Escape or click outside it to return. Flagged files appear first.

In the thread, **→** marks a subagent launch and **←** marks its return.
Expand the return line to read the result summary. These lines come from
session history. Other background notifications appear in the open tab as
they arrive, even when notification auto-drain is off.

Completed and cancelled jobs move under **Finished** after one minute.
The subagent header and its tool call show the launch model and reasoning
effort when the daemon reports them. Hover over a shortened label to read it.
Expand a running job or subagent and choose **Stop job** or **Stop subagent**
to cancel just that job. The composer’s **Stop** button targets the main turn.
Select a job in **Activity** to watch its stdout and stderr beside the main
conversation. Each channel shows up to the latest 32 KiB. Scroll up to pause
auto-scroll, and return to the bottom to follow new output. Foreground tools
without a daemon job appear in the transcript. Expand a tool to see its
arguments, output, and file links. Small, complete `grep` and `glob` results
link to project files. Treat transcripts and output as sensitive even though
the extension masks common credential fields in structured tool data.

For isolated subagents, the counts and workspace previews include committed
and pending changes since the fork from trunk. `polytoken.diffTrunk` selects
the branch or bookmark. The default, `auto`, uses jj’s `trunk()` with local
`main` or `master` as fallbacks, or Git’s `origin/HEAD`, then remote and
local `main` or `master`. If none exists, Git uses the session project’s
`HEAD` and jj uses the root. Shared-workspace agents show recorded edits.

Expand a subagent to see its progress, current tool, and most recent 256 history
items. Click the folder path in its header to **Show in Explorer** and track its directory.
Click the path in the bottom bar to return to the main agent without collapsing
the subagent. The composer always sends to the main agent.

Click **Changes** or **Agent edits** above the subagent transcript to fold
the file list. The file count and line totals stay visible. Lists with more
than six files, more than 300 changed lines, or a truncated preview fold
automatically. Your choice sticks for that agent while the view is open.

**Agent edits** groups successful file tools from the full child history.
Tool counts reflect available previews, not net changes. In a linked Git
worktree or Jujutsu workspace, expand an edited file to compare
its recorded edits with its current working tree diff. Only additional paths
appear separately. The extension previews up to 40 files and lists untracked
Git paths without reading their contents.

## Follow an agent's directory

Use **Show in Explorer** or **Polytoken: Follow Agent Directory** to reveal the selected
agent's working directory in Explorer. For subagents the extension uses
the launch directory and recorded `pushd` and `popd` operations. If the
daemon hasn't recorded a directory, the extension shows it as unavailable.
Creating a worktree alone doesn't change focus. The agent must enter it.

Set `polytoken.workspaceFocus` in user settings:

- `suggest`: follow only on request. Confirm before adding a folder.
- `follow` (default): reveal directories inside the project and linked Git worktrees
  automatically. Only untitled multi-root workspaces can gain a linked
  worktree automatically. Use **Show in Explorer** to confirm additions elsewhere.
- `off`: disable directory tracking actions.

VS Code restarts the extension host when converting a single folder to a
multi-root workspace. The extension keeps existing roots and asks the Git
extension to open repositories for Source Control. VS Code controls which
repository appears selected.

When VS Code Chat is available, use `@polytoken` to start a session there.
**Open in Polytoken** opens the same session in the conversation editor.
File references pass paths and line numbers, so save changes before asking
the agent to read them. The sidebar and editors work independently of Chat.

## Commands and session controls

### Rewind conversation

When the session is idle, type `/rewind` or hover over a prompt, compaction,
context clear, facet switch, or `ask_user_question` call and click the rewind
icon. After confirmation, Polytoken discards that step and later history for
all attached clients. If the step falls inside a tool batch, the confirmation
lists the calls that will be discarded together. Polytoken restores the
conversation, todos, and flags.
**Files on disk stay unchanged.**

Rewinding a prompt puts its text in the composer without sending it. Use
**Restore draft** to recover text you had already typed. Other rewind points
leave the draft alone. **Rewind and Re-ask** asks the model to repeat the
original question. When the model calls the tool again, you can answer it
in the conversation.

### Slash commands

`/compact` shows progress in the thread. Once compaction starts, use
**Cancel compaction** beside the progress message to stop it. Expand
**Context compacted** to read the summary when available. Compactions, model and
facet switches, and context clears appear where they occurred in history.

Use `/todo` to list IDs, `/todo ID` to inspect an item, and `/todo delete ID`
to remove it. You can also hover over a todo and click **×**. Deletion
requires confirmation, an idle session, and no dependent todos.

In the conversation editor, type `/` to see commands. Use the arrow keys
and Tab to complete a command or argument, Escape to dismiss the list, and
Enter to submit. `/help` lists the commands this editor supports. Use `//`
to start a literal prompt with a slash.

Choose a model, facet, reasoning level, or permission policy in the
bottom bar, or use `/model`, `/facet`, `/reasoning`, or `/permissions`.
Options come from the attached daemon. Reasoning levels appear only for
models that offer them. Permission changes require confirmation and affect
all clients of this session.

Choose **Model options** in `/inspect` or run `/model-option` to change one
request option. The picker shows the active model’s supported values. Choose
**Inherit** to remove an override. You can also type `/model-option speed fast`
or `/model-option speed unset` on models that support `speed`.
`/model-option status` shows effective values, explicit overrides, and the
last provider comparison when available. `/model-options` is an alias.

Click **Ready** or **Working** in the bottom bar, or use `/inspect`, to
inspect the session without changing your draft. Reports appear in the thread.
Use `/plugins` for plugin status, `/lsp` for language servers and recent
failures, and `/tools` for the active facet’s tool list. Filter tool names
with `/tools file` or `/tools mcp__`.

Use `/providers` for model counts and provider warnings. `/mcp` opens a
server picker with connection status and tool counts. Select a server to
manage it, or type `/mcp SERVER enable`, `disable`, `disconnect`, or
`reconnect`. Changes require confirmation. Use `/tui` for MCP authentication.

### Feedback and diagnostics

Run `/feedback` or choose **Feedback** in `/inspect`. `/feedback TEXT`
prefills the form. Neither command sends a prompt to your agent.

- **Extension** opens a GitHub issue draft with your report in the URL.
  Review it before posting publicly. For long reports, use **Copy** and
  paste the text into GitHub. You can also reach orual on
  [Bluesky](https://bsky.app/profile/nonbinary.computer) or discuss the
  extension on the [Polytoken Discord](https://discord.gg/5fhv7mxEUZ).
- **Polytoken** sends the reviewed text through the daemon's external
  feedback service after confirmation. Use the TUI for logs or screenshots.
- **Diagnostics** shows the same summary as `/diagnostics`. You can
  also click **Disconnected** to inspect it after losing the daemon.

Diagnostic details are optional. Review the versions, host platform and
session counts before including them. The extension doesn't attach logs,
conversation text, files or screenshots.

### Session automation

Open `/inspect` or use either command below. Add `status` to check the
current setting, or `on` or `off` to change it for this session. Enabling
either setting requires confirmation and affects all attached clients.

- `/notifications` controls whether background notifications can start
  agent work automatically. When off, notifications wait for the next turn.
  The footer shows how many notifications are waiting for the agent when
  the saved queue is available. These are separate from queued prompts,
  requests for your input, and VS Code completion popups.
- `/auto-handoff` lets the agent proceed from planning to implementation
  without waiting for your review. The footer shows **Auto-handoff** when
  the setting is enabled and the current facet supports plan handoff.

`/jobs` and `/subagents` open an activity picker. `/goal set TEXT` and
`/goal resume` can start agent work. `/new` is an alias for `/clear`;
use **+** for a separate session. Use `/tui` for terminal-only commands.

## Questions and plan review

Answer questions, confirmations, clarifications, and goal proposals above
the bottom bar. Questions can include multiple selections and custom text.
Capability grants are separate from one-time tool approvals and may persist.

Choose **Open plan** or type `/plan` to edit the plan beside the conversation.
Save normally to update the session's Markdown file. If the daemon cannot
identify a unique plan file, the extension opens an editable untitled copy.
Other file links outside your open workspace folders ask for confirmation.

Select text in the plan and choose **Add note** above the first line, or
**Polytoken: Annotate Plan Selection** from the context menu. Press Enter
to add the note. Saved notes appear collapsed in the gutter. Multiline
gutter comments are enabled by default. Set `polytoken.multilinePlanComments`
to `false` to use only the compact input. Notes stay local
to this VS Code window and plan revision. They do not survive an extension
host restart.

Click **Submit review** above the first line, in the editor title bar, or
in the context menu. Review your edits and quoted notes before sending.
During handoff, submitting requests changes. Otherwise it sends a message
to the same session, queued if the agent is busy. Saving alone never
approves a plan. If you edit a pending plan, submit it for a fresh review
before implementation. Polytoken may ask the agent to confirm the plan path.

Inline diffs and Markdown code blocks use Arborium's Tree-sitter grammars
for Nix, Rust, TypeScript, TSX, JavaScript, Python, Bash, JSON, YAML, TOML,
CSS, and HTML. Other languages display as plain text.

## Installation

Install and configure `polytoken` on the machine that hosts the workspace.
Run it once in a terminal to finish setup and verify the model works.
The workspace extension host must be able to find `polytoken` on `PATH`.

For Remote SSH, Remote Tunnels, or WSL, connect first. Use **Extensions:
Install from VSIX** and install the build for the remote OS and CPU in
the remote window. WSL needs a Linux build inside the distribution.
The native module connects to the daemon over that host's loopback interface.
No port forwarding is required. A browser alone cannot run the native module.

## Download or build a VSIX on GitHub

Open [Build VS Code extension](https://github.com/orual/polytoken-integrations/actions/workflows/vsix.yml)
and select a completed run. Download the artifact for the workspace host:
`darwin-arm64` for Apple Silicon, `linux-x64` for Intel or AMD Linux, or
`linux-arm64` for ARM Linux. The Linux packages target glibc.

Before each new release, bump the extension version in `vscode/package.json`
and `vscode/package-lock.json`. Update the `fetchNpmDeps` hash in
`vscode/default.nix` with `prefetch-npm-deps vscode/package-lock.json`.
Keep the same version when retrying an unpublished build.

Maintainers can select **Run workflow** and choose a branch or tag. Builds
run only on request. On `main`, check **Create a draft GitHub Release** to collect
all three VSIXs, the unsigned `comment.pt-plugin`, and `SHA256SUMS` in a draft. The tag
is `vscode-v<version>` from `vscode/package.json`. Review the draft and
publish it separately. This workflow never publishes to the Marketplace.

## Build from source

From `vscode/`, with Rust, Node.js 22.12+ or 24, and npm installed:

```sh
npm ci
npm run package
```

Build on the target platform. The VSIX includes the native module, compiled
extension, and Svelte editor. It does not include the Polytoken CLI.

After building, run `npm test` on Linux with `polytoken` on `PATH`. The
test uses a temporary home and a local model fixture. It kills the Node
host during a turn, reattaches, and checks the daemon PID, turn, and reply.
Set `POLYTOKEN_TEST_VSCODE` to the absolute path of `code` to also exercise
multiple editor tabs in a disposable VS Code window.

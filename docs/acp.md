# ACP adapter (`polytoken-attach-acp`)

`polytoken-attach-acp` connects ACP v1 editors such as Zed to local Polytoken daemon sessions. Polytoken manages the conversation, model, tools, and permissions; the editor is a client. Closing the adapter or editor leaves the daemon and any running turn intact.

Configure Polytoken in a terminal first (including a provider and default model). No running TUI is needed afterward.

## Setup in Zed

Build the adapter with `nix build` or `cargo build --locked`, then add it to `agent_servers` in Zed's settings:

```json
{
  "agent_servers": {
    "Polytoken": {
      "type": "custom",
      "command": "/absolute/path/to/polytoken-attach-acp",
      "args": []
    }
  }
}
```

If you manage Zed with Home Manager, set `programs.polytoken.acp.zed.enable = true` instead. See [Home Manager module reference](../modules/polytoken/README.md#acp-petal-and-zed).

Optional startup flags for new sessions:

- `--model MODEL` and `--facet FACET` set the initial model or facet for new sessions (they do not change existing sessions).
- Passing `["SESSION_ID"]` pins an entry to one running session from `polytoken sessions`. In pinned mode, starting a new thread attaches without replaying history.

## Sessions and history

Starting a new Polytoken thread launches a separate daemon session for that project. You can attach to the same session from a terminal at any time with `polytoken attach SESSION_ID`.

To reopen a live or stopped session in Zed, use [Thread History](https://zed.dev/docs/ai/parallel-agents#importing-threads) and import from Polytoken:

- `session/list` lists live and stopped sessions (filtered to the workspace when the editor passes `cwd`).
- `session/load` attaches to a running daemon or resumes a stopped one and replays messages and tool cards without re-running tools.
- `session/resume` reconnects without replaying history for clients that already have the transcript.

## Controls and slash commands

Slash commands, facets, models, reasoning effort, permissions, goals, plans, todos, and subagents work like they do in the Polytoken TUI. Type `/` or run `/help` in a thread to see the available commands and syntax. Send commands as standalone text without attachments so the adapter handles them directly.

A few behaviors are specific to ACP.

The adapter adds four commands: `/pins` lists flagged files as clickable links, `/subagents` shows a snapshot of child threads with session links, `/model-refs FILTER` prints copyable `@model:` references without switching models, and `/fyi close` / `/fyi open` hides or restores status notices and the title suffix.

The ACP session config menu exposes local display preferences alongside Polytoken's facet, model, and reasoning selectors: **Notifications** (`All`, `Important`, `Warnings & errors`, `Off`), **Persistent panel** (`Automatic`, `Todos`, `Pinned files`, `Plan`, `Hidden`), **Status display** (`Inline and title`, `Inline only`, `Title only`), **Tool detail** (`Compact`, `Normal`, `Verbose`), **Image previews**, **Subagent display**, and **Petal monitoring**. These apply only to the current adapter attachment.

In Automatic panel mode, Zed's plan panel shows flagged files whenever no checklist or plan is active. Because Zed's panel has a single **Open Plan File** button, use `/pins` when multiple files are flagged.

Questions, confirmations, goal proposals, and plan handoffs use ACP forms. Destructive commands (`/clear`, `/rewind`, `/todo delete`, `/reset-shell`, `/quit`, `/feedback`) require confirmation and refuse to run if the client does not support ACP forms. Rewinding restores conversation history, todos, and flags without modifying files on disk; reload the thread afterward.

`/theme` and `/inputdebug` belong to the terminal interface, so in ACP they point you to the relevant UI instead. If a client cannot display a form or confirm an answer, attach in the TUI.

## Prompt queuing and stopping

Sending another `session/prompt` while a turn is running queues it behind the current turn (up to eight waiting requests per session in memory; they do not survive disconnects). Model, facet, reasoning, and model-option changes share the same queue, so sending a message, switching models, and sending another message runs each prompt on its intended model.

Clients that see `_meta.steering.supported` on initialization or session open can instead send `_session/steering` with the same `sessionId` and `prompt` blocks. `injected` means Polytoken accepted the input for its next safe boundary, usually after the next tool result. The original ACP prompt stays open through the follow-up. `promptRequired` means no input was submitted; the client can send a normal prompt. After an unconfirmed delivery, check the session before resending. A client using Petal’s model picker can query the selected route with `_albedo/steering_supported` and `sessionId`.

Pressing **Stop** interrupts the active turn and clears queued prompts and pending model switches. For a waiting tool such as `job_block`, Stop interrupts the wait without killing the underlying background job. Avoid prompting or changing model options from two clients at once.

## Scope and limitations

- Connects only to loopback daemons for trusted local projects; no automatic reconnect or remote daemon support.
- ACP v1 clients that advertise `clientCapabilities._meta["albedo.backgroundTurn"]: true` receive live parent replies that have no matching editor prompt, including follow-ups after a subagent finishes. `_albedo/background_turn` carries the session and turn IDs with `running`, `text`, and a terminal state (`completed`, `cancelled`, or `failed`). `_albedo/cancel_background_turn` stops only that turn. Child replies and user prompts are not mirrored by this extension.
- A continuation-only `session/prompt` can set `_meta["albedo.continueActiveTurn"]: true` to attach to a turn that is already running. When attached, subsequent updates and the result use the ordinary prompt stream. If the adapter already announced the turn in the background, it ends that stream with `attached`. If there is no active turn, the continuation is queued as a normal prompt.
- Live file edits produce native ACP diffs when the adapter can snapshot the files before and after, without writing to editor buffers. History replay uses the daemon's stored previews.
- Subagent child threads are read-only in the editor; ask the parent agent to steer a running worker with `message_subagent`.
- Treat editor transcripts as sensitive: common credential keys are masked in structured tool data, but commands, output, and file contents can still contain secrets.

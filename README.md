# Polytoken integrations

`polytoken-attach-acp` is a Rust ACP v1 adapter for **new and existing local
Polytoken sessions**. Polytoken owns the conversation, model, tools and permissions. The
editor is another client, not the owner of the daemon. Closing the adapter
doesn't stop the daemon or cancel a running turn.

## Build and install

On x86-64 or ARM64 Linux, `nix build` produces
`./result/bin/polytoken-attach-acp`. Use `nix profile install .` for a stable
path in your profile, or `nix develop` for a Rust development shell.
Without Nix, run `cargo install --locked --path .` to install with Cargo.
Both builds use the `polytoken` CLI on the editor's `PATH`; the adapter
doesn't bundle Polytoken or its configuration.

## Try it in Zed

1. Install as above or build locally with `cargo build --locked` for the
   debug path below. The adapter was tested with Polytoken 0.10.3.
2. Complete Polytoken's normal setup in a terminal, including configuring a
   provider and model. No TUI or running session is required after setup.
3. Merge this entry into `agent_servers` in Zed's settings, replacing the path:

```json
{
  "agent_servers": {
    "Polytoken": {
      "type": "custom",
      "command": "/absolute/path/to/polytoken-integrations/target/debug/polytoken-attach-acp",
      "args": []
    }
  }
}
```

Start a new **Polytoken** thread in a trusted project. `session/new` runs
`polytoken --working-dir <root> new --no-attach`. Each new thread gets a
distinct daemon session. Optional startup arguments are `--model MODEL` and
`--facet FACET`. These don't change existing sessions.

The session controls expose Polytoken's facets as ACP modes, the daemon's
model catalog, and reasoning effort when the model advertises levels. Changing
a facet may also change the model. Avoid simultaneous changes from two clients:
the daemon replaces model options rather than merging them.

The **Notifications** selector controls new notices above the composer:

- **All** includes routine status, model and facet updates.
- **Important** (default) keeps goal and permission changes, recovery events,
  warnings and errors.
- **Warnings & errors** omits informational notices.
- **Off** routes even warnings and errors to the transcript instead.

Other display settings in the same menu:

- **Persistent panel:** Automatic (default), Todos, Pinned files, Plan, or
  Hidden. Switch immediately without changing session data. An empty selection
  hides the panel until content arrives. Handoff decisions still show the plan.
- **Status display:** Inline and title (default), Inline only, or Title only.
  Notifications are controlled separately.
- **Tool detail:** Normal (default), Compact (shorter previews, keeping errors
  and diffs), or Verbose (tool names and extra details alongside diffs).
- **Image previews:** On (default) or Off for tool and job results. This
  doesn't affect images you send to the model.
- **Subagent display:** Native cards (default), Compact summaries, or Cards
  and summaries. Compact mode preserves child links and `/subagents`.

These settings last for this adapter attachment. Changes affect the panel,
title and new activity, not already rendered transcript entries. Dismiss
existing notices in the editor.

Polytoken enables private session scratch space by default, shared with
subagents. The adapter respects `daemon.scratch_space` on start and resume.
Scratch paths aren't workspace files. If initialization fails, check that
the daemon can set private directory permissions in its session storage.

In Automatic mode, when no checklist or plan is active, Zed's plan panel shows **Pinned files**
from Polytoken's `flag_important` tool. The panel's **Open Plan File** arrow
opens the sole pin, or the active plan when its path is known. Zed provides
only one button, so for multiple pins use `/pins` for individual transcript
links. Successful pins, plan writes and edits, and scratch file operations
also produce inline paths on live turns and replay. Absolute Markdown links
let Zed open files outside the project, including session plans. Paths that
can't be represented safely as links fall back to text. Unpinning a file
doesn't delete it.

### Slash commands

Type `/` in a Polytoken thread or send `/help`. The adapter advertises the
29 public commands and nine aliases from Polytoken 0.10.3 plus `/pins` and `/subagents`. `/help goal` shows
the syntax for one command. Send commands as standalone text, without
attachments. The adapter handles them locally instead of asking the model to
interpret them.

- **Goals:** `/goal`, `/goal set TEXT`, `/goal pause`, `/goal resume`,
  `/goal clear`. Setting or resuming a goal can start model work. For queued
  operations the daemon owns the continuation. `/goal resume` is distinct from
  reopening a session. A busy daemon can reject a pause.
- **Settings:** `/model`, `/model-option`, `/facet`, `/permissions`, `/mcp`.
  Try `/facet plan`, `/model MODEL`, or `/model-option status`. The same
  selections are used by the running daemon and the ACP config selectors.
- **Inspect:** `/todo`, `/jobs`, `/subagents`, `/pins`, `/plugins`, `/lsp`, `/fyi`, `/version`.
  Expand `/subagents` in Zed for a snapshot of named child threads, active
  workers first. Session buttons reopen existing children without resending
  prompts. Jobs without a loaded child thread have a `/jobs HANDLE` hint.
  `/jobs HANDLE result` retrieves retained output. `/fyi close` hides status
  notices and the title suffix locally; `/fyi open` restores them.
- **Session:** `/title`, `/star-session`, `/compact`, `/clear`, `/reset-shell`,
  `/bg-shell`, `/daemon-reload`, `/refresh`, `/rewind`, `/export-session`,
  `/detach`, `/quit`. `/new` is Polytoken's alias for `/clear`, not a new
  editor thread. Rewind affects conversation, todos and flags, not disk
  edits. Reload the thread after rewinding. `/detach` leaves the daemon
  alive; `/quit` requests shutdown for all attached clients.
- **Other:** `/help`, `/license`, `/feedback`, `/theme`, `/inputdebug`.
  Legal documents open via links. Feedback is text-only with confirmation;
  no logs or screenshots are attached. Theme and keyboard overlays belong
  to the TUI, so their commands describe the relevant UI instead.

Query results and errors appear in the thread. Daemon events such as model
changes, goal transitions and completed compactions use ACP notices when
enabled and supported, otherwise inline text. Local command output isn't added to the
model's context or the daemon's historical transcript. Commands that require
confirmation won't proceed if the client can't display ACP forms.

### Open existing work

In Zed's [Thread History](https://zed.dev/docs/ai/parallel-agents#importing-threads),
use the import button and select Polytoken. The adapter implements:

- `session/list`: lists live and stopped sessions with usable metadata and
  project directories. A supplied `cwd` restricts results to that project.
  Without it, the client receives titles, IDs, timestamps and paths across
  projects, not transcript bodies or credentials.
- `session/load`: reuses a running daemon or calls `polytoken continue
  --no-attach` for a stopped session. Replays user and assistant text and tool
  cards without running the tools again. Does not replay hidden reasoning.
- `session/resume`: reconnects the same way without replay, for clients that
  already have the conversation. Both methods verify the project root.

Alternatively, pass `["SESSION_ID"]` as the adapter arguments to pin a dedicated
entry to one **running** session from `polytoken sessions`. In this mode
`session/new` attaches without replay instead of starting a new session.
To access the same session in the terminal, use `polytoken attach SESSION_ID`.

Don't prompt concurrently from the editor, TUI or Discord. If another client wins a race, Polytoken may
queue your message; check the session before retrying.

For a separate Petal thread, use `{"type":"custom","command":"petal","args":["acp"]}`.
To start on Antigravity, use `["acp","antigravity/default"]`. This is independent
of the Polytoken adapter. The adapter doesn't install Petal's MCP servers into
a running daemon, or forward editor-provided servers or credentials.

## What crosses the bridge

- Text, resource links (as URI text), and inline PNG, JPEG, GIF and WebP
  images. Polytoken enforces size limits and the model must support vision.
  Image results use native ACP image blocks when the daemon supplies the bytes;
  the editor controls display size and zoom.
- The native context gauge uses Polytoken's usable input limit, including
  fixed overhead once. An unmeasured native window produces no numeric update.
  Compaction-aware clients get progress, retries, completion, failure and
  cancellation in a single ACP card per compaction; other clients get notices.
- Live assistant replies and tool status for the attached session, including
  notification-driven follow-up turns after a worker finishes. Cancellation
  targets an outstanding editor prompt, not whichever turn happens to be running.
- Retry warnings show the attempt, delay, error category and HTTP status when
  available. Provider cooldowns, MCP reconnection attempts and terminal failures
  are reported separately. The daemon controls retries; the adapter doesn't
  resend prompts. Raw HTTP responses are not included in retry notices.
- By default each `conversation_update` appears inline as `Status: …`. Clients advertising
  `session.notices` with **All** selected also get a notice for each new committed
  update, not for historical ones. The latest update appears in the editor
  title after a short prefix of the native title. This doesn't rename the
  session in Polytoken.
- Expanded cards show tool inputs and results, including job details,
  subagent prompts, model overrides and question answers. Treat the editor
  transcript as sensitive: common credential keys are masked, but commands,
  output and file contents can still contain secrets.
- File tools report locations. For live edits the adapter samples up to 16
  in-project text files (256 KiB each) before and after an operation and
  sends native ACP diffs when possible. It does not write to editor buffers.
  Concurrent edits can affect the snapshots. Without a complete snapshot,
  the adapter uses the daemon's preview or tool details instead; these can
  be truncated. History never reads today's files to recreate an old edit.
- On clients advertising ACP form elicitation, `ask_user_question` batches
  support text, single and multiple choices, and custom answers. Confirmations,
  clarifications, goal proposals and plan handoffs use forms too. Tool and
  capability approvals use ACP permission requests. A saved rule requires
  selecting a persistence target offered by Polytoken. Review the scope before
  granting it. Permission details, including the proposed tool input, are
  visible to the editor.
- Polytoken todos populate an ACP checklist with IDs and dependencies. Blocked
  tasks are labeled explicitly because ACP has no blocked state. On clients
  supporting keyed plans, the active Markdown plan is a separate document.
  Handoff shows the exact proposed text, target facet and decision form.
- Subagents get linked sessions on clients advertising `subagents`, otherwise
  bounded tool cards. In Zed look for the delegation card or expand the spawn
  tool and open the session link. Delivered follow-ups appear as linked
  messages in parent and child (the daemon supplies a 200-character preview).
  Subagents use `progress_update` rather than
  the parent's `conversation_update`. Child history is best effort on load
  (up to 4,096 messages per child). Children are read-only; ask the parent to
  use `message_subagent` to steer a running worker.

If a client can't display a form, or an answer can't be confirmed, use the
Polytoken TUI. The adapter does not grant permissions on errors or resubmit
uncertain operations. It connects only to loopback, checks the project's
canonical path and private daemon credential file, and doesn't follow HTTP
redirects. Use a trusted editor and local `polytoken` executable.

No automatic reconnect or remote daemon support. Other clients' prompts are
not mirrored live. Reopen the session to see their user messages.

## Development

Run `cargo test --locked` and `cargo clippy --locked --all-targets -- -D warnings`.
The default tests don't require an account or running daemon. With Polytoken
installed, `cargo test --locked -- --include-ignored` also compares the ACP
menu to `polytoken print slash-commands` and runs real daemons against a
loopback mock model under temporary homes. It exercises creation, commands,
model and facet changes, goals, plans, child sessions, images, file creation,
discovery, history replay and stopped-session resumption. For protocol changes,
compare `polytoken print openapi` and `polytoken print event-schema` against the
installed version. The daemon API can change independently of ACP.
If the test sandbox denies directory `fchmod`, use `--include-ignored --skip scratch_write`
and run `cargo test --locked --test sessions scratch_write -- --ignored`
in a normal terminal.

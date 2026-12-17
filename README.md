# Polytoken integrations

The [VS Code extension](vscode/README.md) opens Polytoken sessions in
independent conversation tabs and provides an `@polytoken` chat participant.
It runs on the workspace host, including SSH, Tunnels, and WSL. Its native
Node module and the ACP adapter share the Rust daemon client in `crates/core`.
Build the extension with `nix build .#vscode` or add it to Home Manager:

```nix
programs.vscode.enable = true;
programs.polytoken = {
  enable = true;
  vscode = {
    enable = true; # desktop
    server.enable = true; # SSH, Tunnels, or WSL on this host
    commentPlugin.enable = true; # optional installer and publisher trust
  };
};
```

Desktop and server installation are independent. See the
[Home Manager module](modules/polytoken/README.md#vs-code) for server setup.
See [VS Code engineering notes](vscode/ROADMAP.md) for Linux portability
and the open question of Outpost integration.
For inline replies, see the [comment plugin](plugins/comment/README.md).
The current plugin preview is unsigned. Enabling it requires a separate
opt-in that permits unsigned local plugins across all projects for that user.

`polytoken-attach-acp` is a Rust ACP v1 adapter for **new and existing local
Polytoken sessions**. Polytoken owns the conversation, model, tools and permissions. The
editor is another client, not the owner of the daemon. Closing the adapter
doesn't stop the daemon or cancel a running turn.

## Build and install

The flake follows Petal's supported systems: x86-64 and ARM64 Linux, and
Apple Silicon macOS. `nix build` produces `polytoken-attach-acp` and
`petal-acp` in `./result/bin`. Both package names refer to the same build;
`nix run .#petal-acp -- --help` selects the wrapper. Use `nix profile install .` for a stable
path in your profile, or `nix develop` for a Rust development shell.
Without Nix, run `cargo install --locked --path .` to install with Cargo.
Both builds use the `polytoken` CLI on the editor's `PATH`; the adapter
doesn't bundle Polytoken or its configuration. The wrapper needs `petal` on `PATH`.

## Home Manager

Add an input alongside your existing `nixpkgs`, Home Manager and Petal inputs
(replace `home` with your Home Manager input name):

```nix
inputs.polytoken-integrations = {
  url = "github:orual/polytoken-integrations";
  inputs.nixpkgs.follows = "nixpkgs";
  inputs.home-manager.follows = "home";
  inputs.petal.follows = "petal";
};
```

Then in your home configuration:

```nix
{
  imports = [
    inputs.polytoken-integrations.homeManagerModules.default
    inputs.petal.homeManagerModules.default
  ];

  programs.polytoken = {
    enable = true;
    acp = {
      enable = true;
      petal.enable = true;
      zed.enable = true;
      # petal.projectMemory = true; # allow same-project history in Zed's Petal entry
    };
  };
  programs.petal.enable = true;
  programs.zed-editor.enable = true;
}
```

Import each module once. When migrating from a local `programs.polytoken`
module, **replace** that import; keep your existing `programs.polytoken.settings`
and Petal settings. `homeModules` aliases `homeManagerModules`. Use `.polytoken`
for the [CLI and writable YAML module](modules/polytoken/README.md) alone.
`.acp` and `.default` include that module. The CLI module runs the official
installer or updater at activation; the adapters themselves are Nix-built.

- `programs.polytoken.enableMcpIntegration = true;` imports enabled
  [shared Home Manager MCP servers](modules/polytoken/README.md#shared-mcp-servers)
  directly into Polytoken, including terminal sessions. This is separate
  from forwarding MCP servers through ACP.
- For direct ACP only, omit the Petal and Zed imports/settings and enable
  `programs.polytoken` and `programs.polytoken.acp`. Set `acp.mcpBridge.enable`
  to forward editor MCP servers. This defaults on with `acp.petal.enable`
  and owns the `petal` and `acp` server commands in Polytoken's YAML.
- Enable `acp.petal.enable` **after** configuring a working Polytoken model.
  Activation runs `--print-petal-config` after the CLI and Petal settings
  are ready. It replaces the `polytoken` account's model list with the
  live catalogue, including `polytoken/default`, while preserving other
  accounts and embedding settings. A failed catalogue read fails activation
  rather than writing an empty list. Keep `programs.petal.mutableSettings`
  enabled and leave `programs.petal.settings.accounts` unset if you maintain
  other accounts manually: Petal's own settings merge replaces declared arrays.
  The integration defaults `programs.petal.package` to this flake's `petal`
  build. It lists the shared Polytoken history once per account instead of
  starting an adapter for each generated `--model` route. All picker and
  delegation targets remain available; selecting a route can still start a
  backend. An explicit `programs.petal.package` overrides this default.
- `acp.zed.enable` adds `Polytoken` and, with Petal enabled, `Petal` to
  `programs.zed-editor.userSettings.agent_servers`. Leave it off if you
  manage Zed manually. `acp.petal.projectMemory` adds `--project-memory`
  only to the managed Petal entry; see [project memory](#petal-wrapper-and-optional-project-memory).

Like other writable settings, generated accounts and MCP servers persist
when disabled. Remove them manually before garbage-collecting the package.
`nix flake check` builds both binaries and tests activation in temporary
homes, using a fixture installer and catalogue instead of a live account.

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
- **Off** hides informational notices. Warnings and errors still appear in the thread.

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
- **Petal monitoring:** Automatic (default) or MCP only. The latter disables
  local journal monitoring for the attachment.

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
29 public commands and nine aliases from Polytoken 0.10.3 plus `/pins`,
`/subagents` and `/model-refs`. `/help goal` shows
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
  `/model-refs FILTER` lists copyable `@model:` references from the live
  catalog without switching models. ACP v1 supports argument hints, not
  interactive completion of partially typed arguments or mentions.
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
enabled and supported. Only warnings and errors fall back to inline text.
Local command output isn't added to the
model's context or the daemon's historical transcript. Commands that require
confirmation won't proceed if the client can't display ACP forms. The
adapter asks before clearing context or a goal, rewinding, deleting todos,
resetting the shell, stopping the daemon, or sending feedback externally.
MCP changes and permission changes (including bypass modes) take effect
without a second prompt. Polytoken's own approval policy still applies.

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

**Stop or queue:** During a tool call such as `job_block`, send another
message to wait for the current turn, or press Stop **before** sending it to
interrupt the turn. Stop cancels the turn and discards messages already
waiting in the adapter. It interrupts the wait, not the underlying background
job. Messages sent after Stop run in order, each as a separate turn.

Model picker changes and `/model NAME` share the prompt queue. For example,
`message A` → `/model second` → `message B` runs A on the current model and
B on `second`. Facet, reasoning effort and model option changes also wait
their turn. The picker responds when the switch finishes, not when it's
queued. Stop clears pending switches. If a switch fails, the adapter cancels
requests waiting behind it rather than sending them to the wrong model.

Both adapters hold up to eight waiting requests per session in memory. They
don't survive disconnects. Stop targets the session's active turn, including
when you reattach to a busy daemon. Avoid prompting simultaneously from
other clients: if another client wins admission, Polytoken may queue the
message itself. Check the session before retrying.

## Run Polytoken through Petal

With `polytoken` and `polytoken-attach-acp` on `PATH`, try the custom route
without changing your Petal configuration:

```sh
petal --config "$PWD/petal.example.toml"
```

Choose `polytoken/default` in **new session**. To keep the route, add the
account in [petal.example.toml](petal.example.toml) to `~/.config/petal/config.toml`.
Use an absolute adapter path if your editor has a different `PATH`.

To expose each Polytoken model to Petal's picker and delegation tools, run
`polytoken-attach-acp --print-petal-config` from the installed binary. It
prints a TOML account using that binary's absolute path. Replace just the
`polytoken` account and its model entries, preserving other accounts and
`[history.embeddings]`. Restart Petal after updating the file. Regenerate
when the catalog changes; Petal doesn't dynamically discover custom routes.

`polytoken/default` follows the configured default. A route such as
`polytoken/codex/gpt-6.1-terra` launches `--model codex/gpt-6.1-terra` for
new sessions. Reasoning effort remains a session setting. Use the Polytoken
`/model` command for an in-place change; switching Petal routes can start a
different daemon session.

For a Zed thread routed through Petal, use
`{"type":"custom","command":"petal","args":["acp","polytoken/default"]}`
after adding the account. `["acp","antigravity/default"]` starts Antigravity
instead. To let a Polytoken parent use Petal's delegation and search tools,
enable the optional bridge below.

### Petal wrapper and optional project memory

`petal-acp` runs `petal acp` from PATH and accepts its arguments. For
example, add a separate Zed agent entry for sessions where you want models
to have access to previous conversations:

```json
{
  "type": "custom",
  "command": "petal-acp",
  "args": ["--project-memory", "polytoken/default"]
}
```

Without `--project-memory`, the wrapper adds **no model tools**. Either way,
`/project-search TEXT` searches locally in the editor without submitting a
prompt. With the flag first, the wrapper supplies a `petal_history` stdio
MCP server to each session. The harness must accept editor-supplied servers;
Polytoken needs the `--remaining petal` bridge below.

- `project_search(query)` returns up to 20 recent literal phrase matches.
- `project_open(reference)` reads up to 8,192 characters of one message by
  numeric reference. No search is required to read a known reference.

The tools read Petal's local index for the session's exact working directory,
including user, assistant and tool messages across accounts and sessions,
not system messages. **Retrieved text can reach your model provider.** This
doesn't change Petal's own session-scoped search or add embeddings, and
native transcripts missing from Petal's index aren't searchable here.

On ACP clients with subagent support, the wrapper also reads Petal's journal
for delegated threads, including nested Polytoken tool cards. `/subagents`
lists observed threads unless the harness provides its own directory.
For the `antigravity` account it also checks local Antigravity CLI logs for
matching parent, child, task and workspace records, displaying tool names
and replies rather than private thinking or raw tool results. These are
read-only views, not resumable sessions.

Petal's delegation, activity, model and history tools get readable cards.
On clients that support ACP subagents, `delegate` also creates a read-only
child view linked from the tool and `/subagents`. Automatic monitoring checks
Petal's per-project `index.sqlite` in the XDG state directory every 300 ms
while a delegated child is active. It reads tool activity, permission state
and final replies, not a live token stream. The adapter opens the database
read-only, verifies the project and parent session, and never acknowledges a
result or consumes a completion wake.

Petal's journal is an internal format. A missing or incompatible journal,
invalid data or a binding mismatch disables journal reads for that child.
Temporary SQLite locks are retried. MCP `activity` and `wait` results still
populate the same view, including during replay. In MCP-only mode, status
reflects the last report; ask the parent to fetch outstanding results.

### Forward client-provided stdio MCP servers

Merge the two entries from [mcp-bridge.example.yaml](mcp-bridge.example.yaml)
into Polytoken's `mcp_servers` map, using the **absolute installed adapter
path** for both commands. Do not overwrite existing servers. Start a new
Polytoken session through the ACP client and use `/mcp` to check connections.
For example, ask the model to call `mcp__petal__models` from a Petal session.

- `--mcp-bridge --server petal` forwards one server's stdio unchanged. Use
  the same name as the Polytoken config key to preserve `mcp__petal__delegate`.
  This works with other server names too.
- `--mcp-bridge --remaining petal` aggregates tools from all other supplied
  servers. List every dedicated server after `--remaining` to exclude it;
  omit the names if this is the only entry. The `acp` entry exposes e.g.
  `mcp__github__search` as `mcp__acp__github_search`. Descriptions include
  the original tool name. Ambiguous aliases fail rather than silently routing
  to the wrong server. This route snapshots tools on connection, not resources
  or prompts; use a dedicated entry for other MCP features.

Only use this with trusted clients and projects. The adapter starts the
client's absolute executable paths in the project directory, with the
supplied arguments and environment plus `HOME`, `PATH`, `LANG` and `TMPDIR`
when set. The adapter doesn't write these definitions to disk. The daemon
receives a private per-launch Unix socket path via `POLYTOKEN_ACP_SOCKET`.
Tools are available to the daemon session, not just one editor. Treat other
processes running as your user as trusted. Sessions without a socket offer
no tools through these entries.

**Restarting the editor or Petal:** Reopen the same session with the MCP
servers configured. When the previous adapter has exited, the new one can
reclaim the socket and ask Polytoken to reconnect the bridge entries. Use
the dedicated server's name as its config key and `acp` for `--remaining`.
Reconnection is asynchronous; check `/mcp` before relying on the tools.
The adapter checks Polytoken's recorded MCP choices before recovering a
relay disabled by a transport failure. It skips explicitly disabled servers,
leaves them disabled if history cannot be verified, and does not take over
from a live adapter.

This requires a daemon started or resumed with this version and the same
runtime directory. A private lock file under `$XDG_RUNTIME_DIR/pt-acp-<uid>`
(temporary directory fallback) stores only a random socket ID and relay
names. The lookup is scoped to the authenticated daemon's session and
process lifetime. If that record is lost, reopen the session through Petal
and run `/mcp petal enable` and `/mcp acp enable` for the affected entries.
Relaunched helpers can find the adapter via a same-user socket for the
daemon PID (an abstract socket on Linux, a socket in the private runtime
directory on macOS). This requires a daemon originally launched with the
bridge socket environment. Otherwise start a new daemon.
The client supplies fresh server definitions and credentials. The old
stdio processes, their in-memory state and in-flight calls cannot be
restored. The adapter never retries interrupted tool calls.
HTTP and SSE server definitions are not supported.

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
- `glob` and `grep` show the pattern, search roots, returned file or line
  count and output in the card. Replays preview up to 20 lines or 4 KiB per
  search and retain Polytoken's truncation and partial-walk notices.
  Complete searches with at most 10 result lines also link to regular
  files inside the project, including matched line numbers for `grep`.
  Replay shares a budget of 50 candidate lines across the thread and its
  children. Cards that don't fit, larger searches and partial results stay
  text-only. Search roots
  are never ACP locations: Zed would scan external directories as hidden worktrees.
- Other file tools report locations only for existing regular files during
  live turns. For live edits the adapter samples up to 16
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
With Petal and Python 3 on PATH, `cargo test --locked --test sessions project_memory_through_petal -- --ignored`
checks opt-in, retrieval and project isolation with temporary conversations.
The default tests don't require an account or running daemon. With Polytoken
and Python 3 installed, `cargo test --locked -- --include-ignored` also compares the ACP
menu to `polytoken print slash-commands` and runs real daemons against a
loopback mock model under temporary homes. It exercises creation, commands,
model and facet changes, goals, plans, child sessions, images, file creation,
discovery, history replay and stopped-session resumption. For protocol changes,
compare `polytoken print openapi` and `polytoken print event-schema` against the
installed version. The daemon API can change independently of ACP.
Run `TEST_PETAL=1 cargo test --locked --test sessions mcp_bridge -- --ignored`
to exercise Petal's real model catalog alongside a mock stdio server.
If the test sandbox denies directory `fchmod`, use `--include-ignored --skip scratch_write`
and run `cargo test --locked --test sessions scratch_write -- --ignored`
in a normal terminal.

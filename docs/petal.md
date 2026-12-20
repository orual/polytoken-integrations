# Petal integration

You can run Polytoken as a custom route inside Petal, wrap `petal acp` with optional cross-session project search (`petal-acp`), and forward client-provided stdio and HTTP MCP servers into Polytoken.

## Running Polytoken through Petal

With `polytoken` and `polytoken-attach-acp` on `PATH`, try the route without modifying your Petal config:

```sh
petal --config "$PWD/petal.example.toml"
```

Select `polytoken/default` when starting a new session. To keep the route permanently, copy the account from [petal.example.toml](../petal.example.toml) into `~/.config/petal/config.toml` (use an absolute path to `polytoken-attach-acp` if your editor has a different `PATH`).

To expose every model in your Polytoken catalog to Petal's picker and delegation tools, run:

```sh
polytoken-attach-acp --print-petal-config
```

Replace only the `polytoken` account and its model entries in `~/.config/petal/config.toml` (keeping other accounts and `[history.embeddings]`), then restart Petal. Regenerate when your Polytoken catalog changes.

- `polytoken/default` follows your configured default model.
- A specific route such as `polytoken/codex/gpt-6.1-terra` launches new sessions with `--model`. Use Polytoken's `/model` command to switch models in place; switching Petal routes can start a new daemon session.

For `polytoken/agy/…` routes, Petal gives the new prompt priority over replayed history. When replay does not fit, Petal includes a path to the archived transcript under `$XDG_STATE_HOME/petal/handoffs` (default `~/.local/state/petal/handoffs`). These owner-only exports can contain prompts and tool output. You can delete the exports without deleting the original Petal archive.

For a Zed thread routed through Petal, add an `agent_servers` entry with `"command": "petal"` and `"args": ["acp", "polytoken/default"]` (or `"antigravity/default"` for Antigravity). If you use Home Manager, `programs.polytoken.acp.petal.enable = true` manages the Petal catalog and patched package for you; see [Home Manager module reference](../modules/polytoken/README.md#acp-petal-and-zed).

## `petal-acp` wrapper and project memory

`petal-acp` wraps `petal acp` from `PATH` and forwards its arguments. It adds `/project-search TEXT` for searching past Petal conversations in the current directory locally without sending a prompt, and populates read-only subagent views from Petal's journal (and local Antigravity CLI logs for `antigravity` accounts) on ACP clients with subagent support.

Pass `--project-memory` before the route to also expose a `petal_history` stdio MCP server to the model:

```json
{
  "type": "custom",
  "command": "petal-acp",
  "args": ["--project-memory", "polytoken/default"]
}
```

Without `--project-memory`, the wrapper adds no model tools. With it enabled (and the `--remaining` MCP bridge configured if using Polytoken), the model gets two tools over Petal's local index for the exact working directory:

- `project_search(query)` returns up to 20 recent literal phrase matches across user, assistant, and tool messages.
- `project_open(reference)` reads up to 8,192 characters of one message by numeric reference.

Retrieved text can be sent to your model provider. Native Polytoken transcripts that are not in Petal's index are not searchable here.

To disable local journal polling for delegated Petal children and rely only on MCP `activity` and `wait` results, set **Petal monitoring** to **MCP only** in the ACP session config menu.

## Forwarding MCP servers

To let a Polytoken session use MCP servers supplied by Petal or your editor (such as `mcp__petal__delegate`, `petal_history`, or an HTTP server like `albedo`), merge the two entries from [mcp-bridge.example.yaml](../mcp-bridge.example.yaml) into Polytoken's `mcp_servers` map, replacing both commands with the absolute path to `polytoken-attach-acp`:

- `--mcp-bridge --server NAME` forwards one server directly (raw stdio for stdio servers, or an MCP proxy preserving unprefixed tools, resources, and prompts for HTTP servers). Give the Polytoken config key the same name (for example `petal`) to keep tool names like `mcp__petal__delegate`.
- `--mcp-bridge --remaining [EXCLUDED...]` aggregates tools from every other client-supplied stdio or HTTP server under one entry (typically `acp`), excluding any dedicated servers listed after `--remaining`. Tools are prefixed with their server name (for example `mcp__acp__github_search`). This catch-all route snapshots tools on connect and does not forward resources or prompts; use a dedicated `--server` entry when you need those.

Legacy SSE MCP definitions are not forwarded through the bridge.

### Trust and restarts

Use the MCP bridge only with trusted clients and projects. The adapter launches the client's executables in the project directory and connects them to the daemon over a private per-launch Unix socket (`POLYTOKEN_ACP_SOCKET`). Bridged tools are available to the daemon session for any attached client.

If you restart the editor or Petal and reopen the same session with the MCP servers configured, the new adapter can reclaim the bridge and ask Polytoken to reconnect it (skipping servers you explicitly disabled). Old stdio server processes and in-flight tool calls are not restored or retried. Check `/mcp` after reconnecting; if Polytoken does not reconnect the servers automatically, run `/mcp petal enable` and `/mcp acp enable`.

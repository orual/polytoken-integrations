# Polytoken Home Manager module

Manage the [Polytoken](https://polytoken.dev) CLI, writable configuration, shared MCP servers, VS Code extension, and ACP/Petal/Zed integrations through Home Manager.

Add this flake as an input alongside `nixpkgs` and `home-manager` (and `petal` if you enable the Petal integration):

```nix
inputs.polytoken-integrations = {
  url = "github:orual/polytoken-integrations";
  inputs.nixpkgs.follows = "nixpkgs";
  inputs.home-manager.follows = "home-manager";
  inputs.petal.follows = "petal";
};
```

Available module outputs (`homeModules` aliases `homeManagerModules`):

- `homeManagerModules.default` (alias for `.acp`) includes the CLI, config, VS Code, and ACP/Petal/Zed options.
- `homeManagerModules.polytoken` includes only the CLI, writable YAML config, shared MCP servers, and VS Code options.

Import each module once. If you are migrating from a local `programs.polytoken` module, replace that import and keep your existing `programs.polytoken.settings` and Petal settings.

## Basic setup

```nix
{
  imports = [
    inputs.polytoken-integrations.homeManagerModules.default
  ];

  programs.polytoken = {
    enable = true;
    settings.tui.theme = "dark";
  };
}
```

### CLI installation

If `~/.local/bin/polytoken` is missing, the Home Manager activation script runs the official Polytoken installer; on later activations, it runs `~/.local/bin/polytoken update`. The ACP adapters and VS Code extension are built by Nix.

## Writable configuration

The activation script merges `programs.polytoken.settings` into writable `$XDG_CONFIG_HOME/polytoken/config.yaml`. Close Polytoken's configurator before activating.

- Maps merge recursively; declared scalars win.
- Arrays keep manual order and append missing declared entries without duplicating values on reactivation. Explicit `mcp_servers.<name>.args` replace the old argument list.
- Undeclared settings survive, and removing a declaration leaves its stored value in YAML. Delete retired entries manually.
- Existing file permissions are kept; new files use `0600`. YAML comments and formatting are rewritten.
- Empty `settings` with no shared MCP imports leaves the file untouched.

Malformed YAML, non-map roots, store symlinks, and competing config files are rejected. Set `configFileName = "config.yml"` to use that filename instead.

Use Polytoken's native [configuration keys](https://docs.polytoken.dev/reference/configuration/). Because Nix values enter the Nix store, reference credentials via environment variables at runtime rather than putting secrets in Nix strings. This module always writes to Home Manager's XDG path regardless of CLI config-path overrides.

## VS Code

```nix
programs.vscode.enable = true;
programs.polytoken = {
  enable = true;
  vscode = {
    enable = true;        # desktop VS Code
    server.enable = true; # VS Code Server (SSH, Tunnels, WSL) on this host
    commentPlugin.enable = true;
  };
};
```

Desktop and server installation are independent. On a headless host, enable only `programs.polytoken.enable` and `programs.polytoken.vscode.server.enable`.

By default, the desktop integration keeps `settings.json` writable. Home Manager merges declared settings into the file and preserves undeclared values, but removes comments and reformats the file. Set `programs.vscode.profiles.default.mutableUserSettings = false;` if you prefer a Nix store symlink.

For Remote SSH, Tunnels, and WSL, enable `server.enable` on the machine or distribution hosting the workspace. If VS Code Server is not installed yet, connect once and run `polytoken-install-vscode-server` or reactivate Home Manager. The installer uses `VSCODE_AGENT_FOLDER` when set and defaults to `~/.vscode-server`. Disabling the option stops updates without removing the installed copy.

### Comment plugin

`programs.polytoken.vscode.commentPlugin.enable = true` adds `polytoken-install-comment` to `PATH` and trusts the `comment` plugin signed by this repository's release workflow. Because the current preview is unsigned, loading it also requires:

```nix
programs.polytoken.vscode.commentPlugin.allowUnsignedLocal = true;
```

Enabling `allowUnsignedLocal` permits **all unsigned local plugins across all projects** for your account on this host (Polytoken still asks for approval). To revoke it later, disable the option and explicitly set `programs.polytoken.settings.plugin_trust.allow_unsigned_local = false;`. See [Comment plugin](../../plugins/comment/README.md) for facet setup.

## ACP subagents

Enable `acp.subagent` independently of `acp.enable`, Petal, and VS Code:

```nix
programs.polytoken = {
  enable = true;
  acp.subagent = {
    enable = true;
    agy.enable = true;
    claude.enable = true;
    allowUnsignedLocal = true;
    projects = [ "/home/me/src/project" ];
  };
  settings = {
    config_command_substitution = true;
    modelgroups.agy = "agy/gemini-4-carbon(low)"; # optional
  };
};
```

`agy.enable` installs `antigravity-cli`. `claude.enable` installs `claude-code` and `claude-agent-acp`. Enable either or both. The module allows the two unfree CLIs in a private nixpkgs import without changing your system policy. Override `agy.package`, `claude.package` (the adapter), or `claude.cliPackage` if needed.

By default the bridge serves the agents you enabled, or `agy` from `PATH` when neither package is managed. Set `agents = [ "agy" "claude" ];` to use both with existing installations. Sign in on the workspace host before discovery. Enabling a package does not sign you in.

Activation runs `polytoken-acp-subagent --config` against each selected agent. It refreshes the `acp-bridge` models and effort levels. Each model group (`agy` or `claude`) uses the agent's active model unless you override it in `settings.modelgroups`. Keep your normal main model as `settings.modelgroups."polytoken:default_model_full"`. The bridge only handles subagent jobs. To set a model's context size, use `settings.models."agy/<model>".context_window` or `settings.models."claude/<model>".context_window`.

With `settings.config_command_substitution = true`, activation creates a private token under `$XDG_DATA_HOME/polytoken/acp-subagent/` if missing. The CLI and VS Code read it at runtime. Command substitution allows Polytoken to run shell commands from configuration. To leave it disabled, export `POLYTOKEN_ACP_TOKEN` before starting Polytoken or the bridge instead. Never put the token in Nix.

`projects` defaults to `[]`. Activation installs or updates the plugin in each listed project after the CLI bootstrap. For other projects run `polytoken-install-acp-subagent /absolute/path/to/project` (add `--replace` to update). `allowUnsignedLocal` permits unsigned plugins for **all projects** on the host. Polytoken asks you to approve each package on first load and after changes.

Run `polytoken-acp-subagent` in the workspace or use **Polytoken: Start ACP Subagent Bridge…** in VS Code. To start the bridge automatically for one workspace, configure the Home Manager systemd user service:

```nix
programs.polytoken.acp.subagent.service = {
  enable = true;
  workspace = "/home/me/src/project";
};
```

The workspace must be an absolute path and must exist when the service starts. All sessions through this bridge use that workspace, even when requested from another project. The service listens on `127.0.0.1:8743`, so stop any manually started bridge before starting it. The bridge reads the existing token from `$XDG_DATA_HOME/polytoken/acp-subagent/token`; when command substitution is disabled, provide the same token to the service through the systemd user environment or create that file separately. The service has no terminal, so native ACP permission requests are declined. Use an interactive bridge when you need to approve them. The service starts with the user systemd manager; enable user lingering separately if it must run without a login.

Delegate to `acp-subagent:agy` or `acp-subagent:claude` with the normal `subagent` tool. See [ACP subagents](../../plugins/acp-subagent/README.md) for model overrides and permissions.

## ACP, Petal, and Zed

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
      # petal.projectMemory = true; # pass --project-memory to Zed's Petal entry
    };
  };
  programs.petal.enable = true;
  programs.zed-editor.enable = true;
}
```

For direct ACP without Petal or Zed, omit those imports and enable `programs.polytoken` and `programs.polytoken.acp`. Set `acp.mcpBridge.enable = true` to configure the `petal` and `acp` stdio bridge entries in Polytoken's YAML (enabled automatically when `acp.petal.enable` is on).

Enable `acp.petal.enable` after configuring a working Polytoken model. The activation script runs `polytoken-attach-acp --print-petal-config` and updates the `polytoken` account in Petal's config with your live model catalog while preserving other accounts and embedding settings. Keep `programs.petal.mutableSettings` enabled and leave `programs.petal.settings.accounts` unset if you maintain other accounts manually. By default, `programs.petal.package` uses this flake's patched Petal build so shared Polytoken history is listed once per account instead of starting an adapter per model route; an explicit `programs.petal.package` overrides it.

Enable `acp.zed.enable` to add `Polytoken` (and `Petal` when Petal is enabled) to `programs.zed-editor.userSettings.agent_servers`. Leave it off if you manage Zed manually. `acp.petal.projectMemory` adds `--project-memory` to the managed Petal entry; see [Petal integration](../../docs/petal.md#petal-acp-wrapper-and-project-memory).

Generated Petal accounts and MCP bridge entries persist in writable config when disabled; remove them manually before garbage-collecting the package.

## Shared MCP servers

```nix
{
  programs.mcp = {
    enable = true;
    servers = {
      local = {
        command = "example-mcp";
        args = ["serve"];
        env.API_KEY.file = "/run/secrets/example";
      };
      remote = {
        url = "https://example.org/mcp";
        headers.Authorization = "{env:EXAMPLE_AUTHORIZATION}";
      };
    };
  };
  programs.polytoken = {
    enable = true;
    enableMcpIntegration = true;
    excludedMcpServers = ["exa" "tavily"]; # optional, e.g. native search providers
  };
}
```

This integration is off by default. When enabled, the module reads enabled `programs.mcp.servers` declarations directly (`command` selects stdio; `url` selects streamable HTTP) and imports them into Polytoken, including terminal sessions. Explicit `programs.polytoken.settings.mcp_servers` entries win by name; use those for Polytoken-specific options such as OAuth.

Home Manager wraps stdio commands to read `env.NAME.file` at launch. In stdio `env` and HTTP `headers`, `{env:NAME}` translates to Polytoken's `${NAME}` at config load (literal `$` is escaped). Set the variable in Polytoken's environment; `"Bearer {env:TOKEN}"` works in Polytoken, while Petal expects a whole-header variable.

Imported servers replace same-named entries in writable YAML so stale headers or environment variables are not left behind. Removing a declaration stops importing it but does not delete the existing YAML entry. When the managed ACP bridge is active, it excludes enabled shared server names (including `excludedMcpServers`) from its catch-all `acp` server to avoid launching duplicates.

## Verification

```sh
nix build --no-link --print-build-logs .#checks.x86_64-linux.home-manager
polytoken config validate --user
```

The activation tests also run under `nix flake check` using fixture data instead of a live account.

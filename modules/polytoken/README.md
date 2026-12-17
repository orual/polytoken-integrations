# Polytoken Home Manager module

Available through the default home module or `homeModules.polytoken`.

```nix
programs.polytoken = {
  enable = true;
  settings.tui.theme = "dark";
};
```

## Config

Activation merges `settings` into writable `$XDG_CONFIG_HOME/polytoken/config.yaml`.
Close Polytoken's configurator before activating.

- Maps merge recursively; declared scalars win.
- Arrays keep manual order and append missing declared entries. Each value keeps
  the greater occurrence count from either input; reactivation adds no duplicates.
  Explicit `mcp_servers.<name>.args` replace the old command line instead.
- Undeclared settings survive. Removing a declaration leaves its stored value.
- YAML comments and formatting are rewritten. Existing permissions are retained;
  new files use `0600`.
- Empty `settings` without shared server imports leaves the file alone.

Malformed YAML, non-map roots, store symlinks and competing config files are
rejected. Set `configFileName = "config.yml"` to use that filename; convert other
formats before activation.

Use native [configuration keys](https://docs.polytoken.dev/reference/configuration/).
Values enter the Nix store; reference credentials at runtime. This module always
writes the Home Manager XDG path, regardless of CLI config-path overrides.

## VS Code

```nix
programs.vscode.enable = true;
programs.polytoken = {
  enable = true;
  vscode = {
    enable = true;
    server.enable = true;
    commentPlugin.enable = true;
  };
};
```

`vscode.enable` adds the extension to Home Manager's default desktop
profile. `vscode.server.enable` installs the same build in the stable
VS Code Server on this host during activation. On a headless host, set
only `programs.polytoken.enable` and `programs.polytoken.vscode.server.enable`.

For SSH, Tunnels, and WSL, enable the server option on the machine or
distribution running the workspace. If the server isn't installed yet,
connect once and run `polytoken-install-vscode-server` or activate Home
Manager again. The installer uses `VSCODE_AGENT_FOLDER` when set and
otherwise targets `~/.vscode-server`. Disabling the option stops updates
but leaves the server's copy installed.

### Comment plugin

Set `programs.polytoken.vscode.commentPlugin.enable = true;` to add
`polytoken-install-comment` to your path and trust the `comment` plugin
signed by this repository's VSIX workflow on `main`. This alone does
not allow unsigned plugins. The current preview is unsigned. Setting
`programs.polytoken.vscode.commentPlugin.allowUnsignedLocal = true;`
also permits **all unsigned local plugins across all projects** for your
account on this host. Approval is still required. To undo it, disable the
option and set `programs.polytoken.settings.plugin_trust.allow_unsigned_local = false;`.
See [comment plugin setup](../../plugins/comment/README.md) for facet
configuration and how to revoke trust.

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

The integration is off by default. It reads enabled `programs.mcp.servers`
declarations, not the generated JSON file. `command` selects stdio, `url`
selects streamable HTTP. Explicit `programs.polytoken.settings.mcp_servers`
entries win by name, including the `acp` and `petal` bridges when configured.
Use an explicit entry for Polytoken-specific options such as OAuth.
Other clients' extra fields are not copied.

Home Manager wraps stdio commands to read `env.NAME.file` at launch.
In stdio `env` and HTTP `headers`, `{env:NAME}` becomes Polytoken's
`${NAME}` at config load. Set the variable in Polytoken's environment;
the example expects the complete header including any `Bearer ` prefix.
`"Bearer {env:TOKEN}"` also works in Polytoken, but Petal requires a
whole-header variable. Literal dollars are escaped. Don't put secret values
in Nix strings.

An imported server replaces the same-named entry in writable YAML so stale
headers and environment variables aren't sent to a different endpoint.
Unrelated entries survive. As with other writable settings, disabling or
removing a declaration stops importing it but does not delete an existing
entry. Remove that entry from YAML to retire it.

Direct imports work without an editor. The managed ACP bridge excludes
enabled shared names from its catch-all server to avoid launching duplicates
when Petal or Zed forwards the same stdio servers. This includes names in
`excludedMcpServers`, so skipped imports don't come back through ACP.
The filter only affects shared imports, not explicit Polytoken entries,
native search providers, or other clients.

## Binary

Activation runs the official installer if `~/.local/bin/polytoken` is missing.
It detects the host OS and architecture at activation, downloads the matching
Linux or macOS executable and verifies its SHA-256 checksum. Later activations
run `~/.local/bin/polytoken update`. Updater settings are unchanged.

## Check

```sh
nix build --no-link --print-build-logs .#checks.x86_64-linux.home-manager
polytoken config validate --user
```

The activation tests also run through `nix flake check`.

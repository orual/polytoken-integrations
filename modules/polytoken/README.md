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
- Empty `settings` leaves the file alone.

Malformed YAML, non-map roots, store symlinks and competing config files are
rejected. Set `configFileName = "config.yml"` to use that filename; convert other
formats before activation.

Use native [configuration keys](https://docs.polytoken.dev/reference/configuration/).
Values enter the Nix store; reference credentials at runtime. This module always
writes the Home Manager XDG path, regardless of CLI config-path overrides.

## Binary

Activation runs the official installer if `~/.local/bin/polytoken` is missing,
or `~/.local/bin/polytoken update` if it exists. Updater settings are unchanged.

## Check

```sh
nix build --no-link --print-build-logs .#checks.x86_64-linux.home-manager
polytoken config validate --user
```

The activation tests also run through `nix flake check`.

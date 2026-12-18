# Polytoken integrations

Editor integrations, Nix Home Manager modules, and companion tools for [Polytoken](https://polytoken.dev). If you are new to Polytoken, it is an LLM agent harness. Start with the [Polytoken documentation](https://docs.polytoken.dev). In VS Code, run **Polytoken: Install and Set Up** to install the CLI and configure a provider. The Home Manager module also installs the CLI automatically. For other integrations, install `polytoken` first.

Supports Linux (x86-64, ARM64) and Apple Silicon macOS. All integrations talk to the `polytoken` CLI and daemon on your workspace host; none bundle Polytoken or its configuration.

## What's in this repository

### VS Code extension

Open Polytoken sessions in independent editor tabs, browse session files and linked Git/jj worktrees in the sidebar, review code and plans inline, monitor subagents and background jobs, and use the `@polytoken` chat participant. Runs on the workspace host, including Remote SSH, Tunnels, and WSL.

See [Polytoken for VS Code](vscode/README.md) for usage and installation, and [VS Code development](vscode/DEVELOPMENT.md) for building and releasing VSIXs.

### ACP adapter (`polytoken-attach-acp`)

Connects ACP v1 editors such as Zed to Polytoken daemon sessions. Polytoken manages the session, model, tools, and permissions; the editor is another client, so closing the editor leaves the daemon and any running turn intact.

See [ACP adapter guide](docs/acp.md) for Zed setup, session controls, and ACP-specific details.

### Petal integration (`petal-acp`)

Runs Polytoken as a custom route inside Petal (including per-model catalog generation with `--print-petal-config`), wraps `petal acp` with optional `--project-memory` search across past conversations in a directory, and bridges client-provided stdio MCP servers into Polytoken.

See [Petal integration guide](docs/petal.md) for configuration and MCP bridge setup.

### Home Manager modules

Manages the `polytoken` CLI, merges declarative settings into writable `config.yaml`, imports shared `programs.mcp` servers, installs the VS Code desktop and remote server extension, and wires up ACP, Petal, and Zed.

See [Home Manager module reference](modules/polytoken/README.md) for all options.

### Comment plugin

Optional Polytoken plugin (`plugin__comment__reply`) that lets agents reply inline to VS Code file review comments. Currently distributed as an unsigned preview while Sigstore verification is sorted out upstream.

See [Comment plugin](plugins/comment/README.md) for installation and trust details.

## Build and install

With Nix:

```sh
nix build              # produces polytoken-attach-acp and petal-acp in ./result/bin
nix build .#vscode     # builds the VS Code extension
nix profile install .  # installs the ACP binaries into your profile
```

Without Nix, install the ACP binaries with Cargo:

```sh
cargo install --locked --path .
```

To use the Home Manager modules, add this flake as an input alongside `nixpkgs` and `home-manager` (plus `petal` if you enable the Petal integration):

```nix
inputs.polytoken-integrations = {
  url = "github:orual/polytoken-integrations";
  inputs.nixpkgs.follows = "nixpkgs";
  inputs.home-manager.follows = "home-manager";
  inputs.petal.follows = "petal";
};
```

Then import `inputs.polytoken-integrations.homeManagerModules.default` and enable the pieces you want under `programs.polytoken`. See [Home Manager module reference](modules/polytoken/README.md) for full examples.

## Development

In `0.2.0`, Rust callers can match `polytoken_core::Error` for session and daemon failures and the individual modules’ error types for operations such as history, settings, and commands. For example, match `Error::RecentDaemonExit` when resuming a session. Pass a `settings::Setting` to `settings::set` instead of a string. The two ACP entry points return `AdapterError` and `PetalError`.

Enter a Rust development shell with `nix develop`, or use a local Rust toolchain and SQLite headers.

- `cargo test --locked` and `cargo clippy --locked --all-targets -- -D warnings` run unit tests and lints without an account or running daemon.
- `cargo test --locked -- --include-ignored` runs end-to-end daemon tests against a loopback mock model (requires `polytoken` and Python 3 on `PATH`). If your sandbox denies directory `fchmod`, skip `scratch_write` and run `cargo test --locked --test sessions scratch_write -- --ignored` in a normal terminal.
- `nix flake check` builds the Rust binaries and VS Code extension and runs Home Manager activation tests against fixtures.
- For VS Code extension builds and tests, see [VS Code development](vscode/DEVELOPMENT.md) and [VS Code engineering notes](vscode/ROADMAP.md).

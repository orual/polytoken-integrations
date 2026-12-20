{
  inputs,
  system ? builtins.currentSystem,
}: let
  pkgs = inputs.nixpkgs.legacyPackages.${system};
  declared = {
    tui.theme = "dark";
    daemon.discovery.extra_skills_dirs = ["/tmp/declared" "/tmp/repeated" "/tmp/repeated"];
    providers.fixture = {
      kind.type = "custom_open_ai_compatible";
      url = "http://127.0.0.1:9/v1";
      auth.type = "no_auth";
    };
    models.fixture = {
      provider = "fixture";
      provider_name = "fixture-model";
      class = "full";
      variant = "other";
      context_window = 8192;
      max_tokens = 512;
    };
  };
  installerCurl = pkgs.writeShellScriptBin "curl" ''
    set -e
    test "$*" = "-fsS https://get.polytoken.dev"
    if [[ -v POLYTOKEN_TEST_CURL_FAIL ]]; then
      exit 22
    fi
    cat <<'INSTALLER'
    set -e
    mkdir -p "$PT_INSTALL_DIR"
    cat > "$PT_INSTALL_DIR/polytoken" <<'BINARY'
    #!${pkgs.runtimeShell}
    if [[ "''${1-}" = update ]]; then
      echo update >> "$0.updates"
    elif [[ "$*" = 'models --format json' ]]; then
      test -f "$HOME/.config/polytoken/config.yaml" || exit 1
      cat "$HOME/catalogue.json"
    elif [[ "$*" = 'sessions --all --format json' ]]; then
      echo list >> "$HOME/history-requests"
      echo '[{"session_id":"example","project_path":"/tmp","last_activity_at":"2026-01-01T00:00:00Z","has_metadata":true,"is_live":false}]'
    else
      echo bootstrap-fixture
    fi
    BINARY
    chmod 755 "$PT_INSTALL_DIR/polytoken"
    INSTALLER
  '';
  testPkgs = pkgs // {curl = installerCurl;};
  testBridge = pkgs.runCommand "test-acp-bridge" {meta.mainProgram = "polytoken-acp-subagent";} ''
    mkdir -p "$out/bin"
    cat > "$out/bin/polytoken-acp-subagent" <<'EOF'
    #!${pkgs.runtimeShell}
    [[ $1 == --config ]] || exit 1
    [[ "$POLYTOKEN_ACP_AGENTS" == agy,claude ]] || exit 1
    [[ -x "$POLYTOKEN_CLAUDE_ACP" && -x "$POLYTOKEN_CLAUDE_CODE" ]] || exit 1
    exec "$POLYTOKEN_AGY"
    EOF
    cat > "$out/bin/polytoken-install-acp-subagent" <<'EOF'
    #!${pkgs.runtimeShell}
    [[ $1 == --replace && -x $HOME/.local/bin/polytoken ]] || exit 1
    printf '%s\n' "$2" >> "$HOME/installed"
    EOF
    chmod +x "$out/bin/"*
  '';
  shared = {
    enable = true;
    servers = {
      local = {
        command = "example";
        args = ["--format" "$HOME" "$(literal)"];
        env = {
          MODE = "test";
          API_KEY = "{env:LOCAL_KEY}";
        };
      };
      wrapped = {
        command = "${pkgs.coreutils}/bin/printenv";
        args = ["TEST_TOKEN"];
        env.TEST_TOKEN.file = "runtime-token";
      };
      remote = {
        url = "https://example.org/mcp";
        type = "http";
        headers = {
          Authorization = "Bearer {env:REMOTE_TOKEN}";
          X-Client = "polytoken";
        };
      };
      off = {
        command = "disabled";
        enabled = false;
      };
      skipped = {
        url = "https://example.org/unused";
        type = "sse";
        disabled = true;
      };
    };
  };
  mkHome = options:
    inputs.home-manager.lib.homeManagerConfiguration {
      pkgs = testPkgs;
      modules =
        [
          inputs.self.homeManagerModules.default
          {
            _module.args.pkgs = pkgs.lib.mkForce testPkgs;
            home.username = "polytoken-test";
            home.homeDirectory = "/@POLYTOKEN_TEST_HOME@";
            home.stateVersion = "24.11";
            programs.mcp = options.mcp or {};
            programs.vscode = pkgs.lib.mkIf (options.vscode.enable or false) {
              enable = true;
              package = null;
              profiles.default.userSettings."editor.fontSize" = 14;
            };
            programs.polytoken = removeAttrs options ["mcp"];
          }
        ]
        ++ pkgs.lib.optionals (options.acp.petal.enable or false) [
          inputs.petal.homeManagerModules.default
          {
            programs.petal = {
              enable = true;
              settings.history.embeddings = {
                provider = "openai-compatible";
                base_url = "http://127.0.0.1:9/v1";
                model = "test-embedding";
              };
            };
            programs.zed-editor.enable = true;
          }
        ];
    };
  homes = {
    subagent = mkHome {
      enable = true;
      acp.subagent = {
        enable = true;
        package = testBridge;
        agy = {
          enable = true;
          package = pkgs.writeShellScriptBin "agy" ''cat "$HOME/agy.yaml"'';
        };
        claude = {
          enable = true;
          package = pkgs.writeShellScriptBin "claude-agent-acp" "exit 0";
          cliPackage = pkgs.writeShellScriptBin "claude" "exit 0";
        };
        allowUnsignedLocal = true;
        service.enable = true;
        projects = ["/@POLYTOKEN_TEST_HOME@/some project"];
      };
      settings =
        declared
        // {
          config_command_substitution = true;
          modelgroups.agy = "agy/test(low)";
        };
    };
    claudeOnly = mkHome {
      enable = true;
      acp.subagent = {
        enable = true;
        package = testBridge;
        agents = ["claude"];
      };
    };
    desktop = mkHome {
      enable = true;
      vscode.enable = true;
      vscode.commentPlugin.enable = true;
    };
    unsigned = mkHome {
      enable = true;
      vscode.commentPlugin = {
        enable = true;
        allowUnsignedLocal = true;
      };
    };
    server = mkHome {
      enable = true;
      vscode.server.enable = true;
    };
    configured = mkHome {
      enable = true;
      settings = declared;
    };
    yml = mkHome {
      enable = true;
      settings = declared;
      configFileName = "config.yml";
    };
    localModels = mkHome {
      enable = true;
      settings = {
        config_command_substitution = true;
        providers.unsloth.auth.key = "$(${pkgs.gnused}/bin/sed -n 's/^UNSLOTH_API_KEY=//p' /@POLYTOKEN_TEST_HOME@/.config/local-models/unsloth.env)";
      };
    };
    integrated = mkHome {
      enable = true;
      enableMcpIntegration = true;
      excludedMcpServers = ["exa" "tavily"];
      settings.integrations.search.providers = {
        exa.enabled = true;
        tavily.enabled = true;
      };
      mcp = {
        enable = true;
        servers = {
          acp.command = "unwanted";
          petal.url = "https://example.org/unwanted";
          local.command = "imported";
          search.command = "search-mcp";
          exa.command = "exa-mcp";
          tavily.url = "https://example.org/tavily";
          off = {
            command = "disabled";
            enabled = false;
          };
        };
      };
      settings.mcp_servers.local = {
        transport = "http";
        url = "https://example.org/explicit";
      };
      acp = {
        enable = true;
        petal.enable = true;
        petal.projectMemory = true;
        zed.enable = true;
      };
    };
    direct = mkHome {
      enable = true;
      acp.enable = true;
      mcp = shared;
    };
    sharedOnly = mkHome {
      enable = true;
      enableMcpIntegration = true;
      mcp = shared;
    };
    sharedOff = mkHome {
      enable = true;
      enableMcpIntegration = true;
      mcp = shared // {enable = false;};
    };
    empty = mkHome {enable = true;};
    disabled = mkHome {settings = declared;};
  };
  rejected = name: server: let
    translate = import ../modules/polytoken/mcp.nix {
      inherit pkgs;
      inherit (pkgs) lib;
    };
    result = translate name ({
        command = null;
        headers = {};
        url = "https://example.org/mcp";
      }
      // server);
  in
    !(builtins.tryEval (builtins.deepSeq result true)).success;
  script = name: home:
    pkgs.writeShellScript "polytoken-${name}-activation" ''
      set -euo pipefail
      errorEcho() { echo "$*" >&2; }
      run() {
        if [[ ! -v DRY_RUN ]]; then
          "$@"
        fi
      }
      ${(home.config.home.activation.checkPolytokenConfig or {data = "";}).data}
      ${(home.config.home.activation.polytokenAcpToken or {data = "";}).data}
      ${(home.config.home.activation.polytokenSettings or {data = "";}).data}
      ${(home.config.home.activation.polytokenBootstrap or {data = "";}).data}
      ${(home.config.home.activation.polytokenAcpProjects or {data = "";}).data}
      ${(home.config.home.activation.polytokenVSCodeServer or {data = "";}).data}
      ${(home.config.home.activation.petalSettings or {data = "";}).data}
      ${(home.config.home.activation.polytokenPetal or {data = "";}).data}
    '';
  manifest = (pkgs.formats.json {}).generate "polytoken-test-manifest.json" {
    scripts = pkgs.lib.mapAttrs script homes;
    inherit declared;
    filter = ../modules/polytoken/merge.jq;
    agents = homes.integrated.config.programs.zed-editor.userSettings.agent_servers;
    petal = pkgs.lib.getExe homes.integrated.config.programs.petal.package;
    storeConfig = pkgs.writeText "polytoken-test-config.yaml" "{}";
  };
in
  assert rejected "bad__name" {};
  assert builtins.all (a: a.assertion) homes.subagent.config.assertions;
  assert builtins.elem "POLYTOKEN_ACP_SESSION_WORKSPACES=1" homes.subagent.config.systemd.user.services.polytoken-acp-subagent.Service.Environment;
  assert homes.subagent.config.xdg.configFile."polytoken/subagents/agy.md".source == ../plugins/acp-subagent/resources/subagents/agy.md;
  assert homes.subagent.config.xdg.configFile."polytoken/subagents/claude.md".source == ../plugins/acp-subagent/resources/subagents/claude.md;
  assert homes.claudeOnly.config.xdg.configFile ? "polytoken/subagents/claude.md";
  assert !(homes.claudeOnly.config.xdg.configFile ? "polytoken/subagents/agy.md");
  assert !(homes.empty.config.xdg.configFile ? "polytoken/subagents/agy.md");
  assert !(homes.subagent.config.home.activation ? polytokenPetal);
  assert rejected "legacy" {type = "sse";};
  assert rejected "broken" {headers.Authorization = "{env:bad-ref}";};
  assert !(homes.direct.config.home.activation ? polytokenPetal);
  assert map (extension: extension.vscodeExtUniqueId) homes.desktop.config.programs.vscode.profiles.default.extensions == ["orual.polytoken"];
  assert homes.desktop.config.home.activation ? vscodeMutableUserSettings;
  assert !(homes.desktop.config.home.activation ? vscodeImmutableUserSettings);
  assert !(homes.desktop.config.home.activation ? polytokenVSCodeServer);
  assert !homes.server.config.programs.vscode.enable;
  assert !(homes.server.config.home.activation ? polytokenSettings);
  assert !(homes.direct.config.home.activation ? polytokenSettings);
  assert !(homes.sharedOff.config.home.activation ? polytokenSettings);
  assert builtins.all (a: a.assertion) homes.sharedOnly.config.assertions;
  assert pkgs.lib.elem "petalSettings" homes.integrated.config.home.activation.polytokenPetal.after;
  assert pkgs.lib.elem "polytokenBootstrap" homes.integrated.config.home.activation.polytokenPetal.after;
  assert builtins.all (a: a.assertion) homes.integrated.config.assertions;
  assert pkgs.lib.elem "polytokenSettings" homes.configured.config.home.activation.polytokenBootstrap.after;
  assert !(homes.empty.config.home.activation ? polytokenSettings);
  assert !(homes.disabled.config.home.activation ? polytokenSettings);
  assert map pkgs.lib.getName homes.configured.config.home.packages
  == map pkgs.lib.getName homes.disabled.config.home.packages;
  assert !(homes.configured.config.xdg.configFile ? "polytoken/config.yaml");
    pkgs.runCommand "polytoken-home-manager-check" {
      nativeBuildInputs = [pkgs.python3 pkgs.jaq];
      passthru = {inherit manifest;};
    } ''
      python3 ${./polytoken.py} ${manifest}
      touch "$out"
    ''

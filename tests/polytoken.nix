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
            programs.polytoken = options;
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
    };
    empty = mkHome {enable = true;};
    disabled = mkHome {settings = declared;};
  };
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
      ${(home.config.home.activation.polytokenSettings or {data = "";}).data}
      ${(home.config.home.activation.polytokenBootstrap or {data = "";}).data}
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
  assert !(homes.direct.config.home.activation ? polytokenPetal);
  assert !(homes.direct.config.home.activation ? polytokenSettings);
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

self: {
  config,
  lib,
  options,
  pkgs,
  ...
}: let
  cfg = config.programs.polytoken.acp;
  adapter = lib.getExe' cfg.package "polytoken-attach-acp";
  wrapper = lib.getExe' cfg.package "petal-acp";
  # Skip all enabled shared names, even excludedMcpServers: a forwarded
  # copy would otherwise bypass Polytoken's import filter.
  sharedNames =
    lib.optionals (config.programs.polytoken.enableMcpIntegration && config.programs.mcp.enable)
    (builtins.attrNames (lib.filterAttrs (name: server:
      !(builtins.elem name ["acp" "petal"]) && lib.hm.mcp.resolveEnabled server != false)
    config.programs.mcp.servers));
  bridge = args: {
    transport = "stdio";
    command = adapter;
    args = ["--mcp-bridge"] ++ args;
    pass_env = ["POLYTOKEN_ACP_SOCKET"];
    log_stderr = false;
  };
  # The catalogue belongs to the user's CLI, not the Nix build environment.
  # Use Home Manager's snapshot/atomic merge for both inputs, reading the
  # adapter's generated TOML in place of a store-backed static document.
  readPetal = pkgs.writeShellScript "read-petal-settings" ''
    set -eo pipefail
    if [[ "$1" == ${lib.escapeShellArg adapter} ]]; then
      export PATH="$HOME/.local/bin:$PATH"
      cd "$HOME"
      ${adapter} --print-petal-config | ${lib.getExe pkgs.jaq} --from toml -c '.'
    else
      ${lib.getExe pkgs.jaq} --from toml -c '.' "$1"
    fi
  '';
in {
  imports = [./polytoken];

  options.programs.polytoken.acp = {
    enable = lib.mkEnableOption "the Polytoken and Petal ACP adapters";
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.polytoken-attach-acp;
      defaultText = lib.literalExpression "polytoken-integrations.packages.\${system}.polytoken-attach-acp";
      description = "Package providing polytoken-attach-acp and petal-acp.";
    };
    mcpBridge.enable = lib.mkOption {
      type = lib.types.bool;
      default = cfg.petal.enable;
      defaultText = lib.literalExpression "config.programs.polytoken.acp.petal.enable";
      description = "Forward editor MCP servers to Polytoken through the petal and acp stdio bridges.";
    };
    petal = {
      enable = lib.mkEnableOption "refreshing Petal's polytoken account from the local model catalogue at activation";
      projectMemory = lib.mkEnableOption "model access to same-project Petal history in the managed Zed entry";
    };
    zed.enable = lib.mkEnableOption "agent entries in Home Manager's Zed settings";
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [
    {
      home.packages = [cfg.package];
      assertions = [
        {
          assertion = config.programs.polytoken.enable;
          message = "programs.polytoken.acp requires programs.polytoken.enable.";
        }
        {
          assertion = !cfg.petal.enable || ((config.programs.petal.enable or false) && (config.programs.petal.mutableSettings or false));
          message = "Import Petal's Home Manager module and enable programs.petal with mutableSettings for ACP catalogue discovery.";
        }
        {
          assertion = !cfg.zed.enable || config.programs.zed-editor.enable;
          message = "Enable programs.zed-editor to manage Zed ACP entries.";
        }
        {
          assertion = !cfg.petal.projectMemory || (cfg.petal.enable && cfg.zed.enable && cfg.mcpBridge.enable);
          message = "The projectMemory Zed entry requires Petal, Zed and the MCP bridge.";
        }
      ];
    }
    (lib.mkIf cfg.mcpBridge.enable {
      programs.polytoken.settings.mcp_servers = {
        petal = bridge ["--server" "petal"];
        acp = bridge (["--remaining" "petal"] ++ sharedNames);
      };
    })
    (lib.optionalAttrs (options.programs ? petal) {
      programs.petal.package = lib.mkIf cfg.petal.enable (
        lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.petal
      );
    })
    (lib.mkIf cfg.petal.enable {
      home.activation.polytokenPetal = lib.hm.dag.entryAfter ["polytokenBootstrap" "petalSettings"] (
        lib.hm.generators.mkImpureConfigMerger {
          inherit pkgs;
          format = "toml";
          empty = "{}";
          mode = "600";
          path = "${config.xdg.configHome}/petal/config.toml";
          reader = toString readPetal;
          staticSettings = adapter;
          jqOperation = builtins.readFile ./petal.jq;
        }
      );
    })
    (lib.mkIf cfg.zed.enable {
      programs.zed-editor.userSettings.agent_servers =
        {
          Polytoken = {
            type = "custom";
            command = adapter;
          };
        }
        // lib.optionalAttrs cfg.petal.enable {
          Petal = {
            type = "custom";
            command = wrapper;
            args = lib.optional cfg.petal.projectMemory "--project-memory";
          };
        };
    })
  ]);
}

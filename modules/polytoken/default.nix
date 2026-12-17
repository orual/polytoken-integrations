{
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.polytoken;
  extension = pkgs.callPackage ../../vscode {};
  serverInstaller = import ./vscode-server.nix {inherit pkgs extension;};
  yaml = pkgs.formats.yaml {};
  configDirectory = "${config.xdg.configHome}/polytoken";
  configPath = "${configDirectory}/${cfg.configFileName}";
  otherConfigNames = lib.remove cfg.configFileName [
    "config.json"
    "config.json5"
    "config.toml"
    "config.yaml"
    "config.yml"
  ];
  binaryPath = "${config.home.homeDirectory}/.local/bin/polytoken";
  declared = cfg.settings.mcp_servers or {};
  shared =
    if cfg.enableMcpIntegration && config.programs.mcp.enable
    then
      lib.filterAttrs (_: server: lib.hm.mcp.resolveEnabled server != false)
      (removeAttrs config.programs.mcp.servers (cfg.excludedMcpServers ++ builtins.attrNames declared))
    else {};
  settings =
    cfg.settings
    // lib.optionalAttrs (shared != {}) {
      mcp_servers = declared // lib.mapAttrs (import ./mcp.nix {inherit lib pkgs;}) shared;
    };
  # Never carry credentials or arguments from a previous server into a
  # new shared command or URL of the same name.
  merge =
    builtins.readFile ./merge.jq
    + lib.optionalString (shared != {}) ''
      | reduce (${builtins.toJSON (builtins.attrNames shared)}[]) as $name
          (.; .mcp_servers[$name] = $static.mcp_servers[$name])
    '';
in {
  options.programs.polytoken = {
    enable = lib.mkEnableOption "Polytoken";
    vscode.enable = lib.mkEnableOption "the Polytoken extension in Home Manager's default VS Code profile";
    vscode.server.enable = lib.mkEnableOption ''
      installing the Polytoken extension in an existing stable VS Code Server
      on this host for SSH, Tunnels, or WSL, independently of desktop VS Code
    '';
    vscode.commentPlugin.enable = lib.mkEnableOption ''
      the comment plugin installer and trust for the publisher of signed
      comment releases. Installation and approval are per project
    '';
    vscode.commentPlugin.allowUnsignedLocal = lib.mkEnableOption ''
      unsigned local Polytoken plugins for this user in ALL projects on this
      host. This is not limited to the comment plugin. Each plugin still
      requires approval. Set settings.plugin_trust.allow_unsigned_local to
      false explicitly to revoke the written setting
    '';
    enableMcpIntegration = lib.mkEnableOption ''
      importing enabled stdio and HTTP servers from programs.mcp.servers.
      Explicit programs.polytoken.settings.mcp_servers entries win by name
    '';
    excludedMcpServers = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [];
      example = ["exa" "tavily"];
      description = ''
        Shared server names to skip when importing programs.mcp.servers.
        Explicit Polytoken settings and other clients are unaffected.
      '';
    };
    settings = lib.mkOption {
      type = yaml.type;
      default = {};
      example = {tui.theme = "auto";};
      description = ''
        Settings merged into writable YAML at activation. Declared scalars win;
        maps merge recursively; arrays keep manual order and maximum occurrence
        counts except for MCP command arguments, which are replaced. Values
        enter the Nix store.
      '';
    };
    configFileName = lib.mkOption {
      type = lib.types.enum ["config.yaml" "config.yml"];
      default = "config.yaml";
      description = "User config filename. Other config formats must be moved aside before activation.";
    };
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [
    (lib.mkIf cfg.vscode.enable {
      assertions = [
        {
          assertion = config.programs.vscode.enable;
          message = "Enable programs.vscode to install the Polytoken VS Code extension.";
        }
      ];
      programs.vscode.profiles.default.extensions = [extension];
      programs.vscode.profiles.default.mutableUserSettings = lib.mkDefault true;
    })
    (lib.mkIf cfg.vscode.server.enable {
      home.packages = [serverInstaller];
      home.activation.polytokenVSCodeServer = lib.hm.dag.entryAfter ["linkGeneration"] ''
        run ${lib.getExe serverInstaller}
      '';
    })
    (lib.mkIf cfg.vscode.commentPlugin.enable {
      home.packages = [(pkgs.callPackage ../../plugins/comment {})];
      programs.polytoken.settings.plugin_trust.allow_unsigned_local =
        lib.mkIf cfg.vscode.commentPlugin.allowUnsignedLocal true;
      programs.polytoken.settings.plugin_trust.trusted_publishers = [
        (builtins.fromJSON (builtins.readFile ../../plugins/comment/publisher.json))
      ];
    })
    (lib.mkIf (settings != {}) {
      home.activation.checkPolytokenConfig = lib.hm.dag.entryBefore ["writeBoundary"] ''
        for other in ${lib.escapeShellArgs (map (name: "${configDirectory}/${name}") otherConfigNames)}; do
          if [[ -e "$other" || -L "$other" ]]; then
            errorEcho "Another Polytoken config exists at '$other'; refusing to create conflicting config files."
            exit 1
          fi
        done
      '';
      home.activation.polytokenSettings = lib.hm.dag.entryAfter ["linkGeneration"] (
        lib.hm.generators.mkImpureConfigMerger {
          inherit pkgs;
          format = "yaml";
          empty = "{}";
          mode = "600";
          path = configPath;
          staticSettings = yaml.generate "polytoken-settings.yaml" settings;
          jqOperation = merge;
        }
      );
    })
    {
      home.sessionPath = ["${config.home.homeDirectory}/.local/bin"];
      home.activation.polytokenBootstrap =
        lib.hm.dag.entryAfter
        (["writeBoundary"] ++ lib.optional (settings != {}) "polytokenSettings")
        ''
          target=${lib.escapeShellArg binaryPath}
          if [[ -e "$target" || -L "$target" ]]; then
            run "$target" update
          else
            run ${pkgs.bash}/bin/bash -o pipefail -c ${lib.escapeShellArg ''
            export PATH=${lib.makeBinPath [pkgs.curl pkgs.coreutils pkgs.gawk pkgs.gnugrep pkgs.gnused]}:$PATH
            export PT_INSTALL_DIR=${lib.escapeShellArg "${config.home.homeDirectory}/.local/bin"}
            curl -fsS https://get.polytoken.dev | ${pkgs.bash}/bin/bash
          ''}
          fi
        '';
    }
  ]);
}

{
  config,
  lib,
  pkgs,
  ...
}: let
  polytoken = config.programs.polytoken;
  cfg = polytoken.acp.subagent;
  token = "${config.xdg.dataHome}/polytoken/acp-subagent/token";
  installer = lib.getExe' cfg.package "polytoken-install-acp-subagent";
  # Home Manager may receive a preconfigured pkgs, including under useGlobalPkgs.
  # Scope the licence exceptions to the two optional agent packages.
  agentPkgs = import pkgs.path {
    inherit (pkgs.stdenv.hostPlatform) system;
    config.allowUnfreePackages = ["antigravity-cli" "claude-code"];
  };
in {
  options.programs.polytoken.acp.subagent = {
    enable = lib.mkEnableOption "ACP subagents independently of Petal and editor adapters";
    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ../../plugins/acp-subagent {};
      defaultText = lib.literalExpression "polytoken-integrations.packages.\${system}.acp-subagent";
      description = "ACP bridge and project plugin installer.";
    };
    agy = {
      enable = lib.mkEnableOption "installing the Antigravity CLI from nixpkgs";
      package = lib.mkPackageOption agentPkgs "antigravity-cli" {};
    };
    claude = {
      enable = lib.mkEnableOption "installing Claude Code and its ACP adapter";
      package = lib.mkPackageOption agentPkgs "claude-agent-acp" {};
      cliPackage = lib.mkPackageOption agentPkgs "claude-code" {};
    };
    agents = lib.mkOption {
      type = lib.types.nonEmptyListOf (lib.types.enum ["agy" "claude"]);
      default = lib.optional (cfg.agy.enable || !cfg.claude.enable) "agy" ++ lib.optional cfg.claude.enable "claude";
      defaultText = lib.literalExpression ''Enabled agent packages, or [ "agy" ] if neither is managed'';
      description = "Subagents to discover, install and serve. Unmanaged executables are resolved on PATH.";
    };
    projects = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [];
      example = ["/home/me/src/project"];
      description = "Absolute project directories where activation installs or updates the acp-subagent plugin.";
    };
    service = {
      enable = lib.mkEnableOption "starting the ACP bridge as a systemd user service";
      workspace = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "/home/me/src/project";
        description = "Optional absolute workspace directory used for all ACP sessions. When unset, each session uses its Polytoken launch workspace.";
      };
    };
    allowUnsignedLocal = lib.mkEnableOption "unsigned local plugins for every Polytoken project on this host";
  };

  config = lib.mkIf (polytoken.enable && cfg.enable) {
    assertions = [
      {
        assertion = builtins.all (lib.hasPrefix "/") cfg.projects;
        message = "programs.polytoken.acp.subagent.projects must contain absolute paths.";
      }
      {
        assertion = cfg.service.workspace == null || lib.hasPrefix "/" cfg.service.workspace;
        message = "programs.polytoken.acp.subagent.service.workspace must be an absolute path when set.";
      }
    ];
    xdg.configFile = lib.genAttrs (map (agent: "polytoken/subagents/${agent}.md") cfg.agents) (path: {
      source = ../../plugins/acp-subagent/resources/subagents + "/${builtins.baseNameOf path}";
    });
    home.packages =
      [cfg.package]
      ++ lib.optional cfg.agy.enable cfg.agy.package
      ++ lib.optionals cfg.claude.enable [cfg.claude.package cfg.claude.cliPackage];
    home.sessionVariables = {
      POLYTOKEN_ACP_AGENTS = lib.concatStringsSep "," cfg.agents;
      POLYTOKEN_AGY = lib.mkIf cfg.agy.enable (lib.getExe' cfg.agy.package "agy");
      POLYTOKEN_CLAUDE_ACP = lib.mkIf cfg.claude.enable (lib.getExe' cfg.claude.package "claude-agent-acp");
      POLYTOKEN_CLAUDE_CODE = lib.mkIf cfg.claude.enable (lib.getExe' cfg.claude.cliPackage "claude");
    };
    systemd.user.services.polytoken-acp-subagent = lib.mkIf cfg.service.enable {
      Unit.Description = "Polytoken ACP subagent bridge";
      Install.WantedBy = ["default.target"];
      Service = {
        ExecStart = lib.getExe cfg.package;
        WorkingDirectory = if cfg.service.workspace == null then config.home.homeDirectory else cfg.service.workspace;
        Restart = "on-failure";
        RestartSec = 5;
        Environment =
          [
            "PATH=${config.home.profileDirectory}/bin:${config.home.homeDirectory}/.local/bin:/run/current-system/sw/bin"
            "XDG_DATA_HOME=${config.xdg.dataHome}"
            "POLYTOKEN_ACP_AGENTS=${lib.concatStringsSep "," cfg.agents}"
          ]
          ++ lib.optional (cfg.service.workspace == null) "POLYTOKEN_ACP_SESSION_WORKSPACES=1"
          ++ lib.optional cfg.agy.enable "POLYTOKEN_AGY=${lib.getExe' cfg.agy.package "agy"}"
          ++ lib.optionals cfg.claude.enable [
            "POLYTOKEN_CLAUDE_ACP=${lib.getExe' cfg.claude.package "claude-agent-acp"}"
            "POLYTOKEN_CLAUDE_CODE=${lib.getExe' cfg.claude.cliPackage "claude"}"
          ];
      };
    };
    programs.polytoken.settings.plugin_trust.allow_unsigned_local = lib.mkIf cfg.allowUnsignedLocal true;
    programs.polytoken.settings.providers.acp-bridge.auth.key =
      lib.mkIf (polytoken.settings.config_command_substitution or false)
      (lib.mkDefault "$(${pkgs.coreutils}/bin/cat ${lib.escapeShellArg token})");

    # Use the existing user policy. Never enable command substitution implicitly.
    home.activation.polytokenAcpToken = lib.mkIf (polytoken.settings.config_command_substitution or false) (
      lib.hm.dag.entryBetween ["polytokenSettings"] ["linkGeneration"] ''
        run ${lib.getExe pkgs.nodejs} -e ${lib.escapeShellArg ''
          const fs = require("node:fs");
          const file = process.argv[1];
          fs.mkdirSync(require("node:path").dirname(file), { recursive: true, mode: 0o700 });
          if (!fs.existsSync(file)) {
            fs.writeFileSync(file, require("node:crypto").randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
          }
        ''} ${lib.escapeShellArg token}
      ''
    );
    home.activation.polytokenAcpProjects = lib.mkIf (cfg.projects != []) (
      lib.hm.dag.entryAfter ["polytokenBootstrap"] ''
        (
          export PATH="$HOME/.local/bin:$PATH"
          export POLYTOKEN_ACP_AGENTS=${lib.escapeShellArg config.home.sessionVariables.POLYTOKEN_ACP_AGENTS}
          for project in ${lib.escapeShellArgs cfg.projects}; do
            run ${installer} --replace "$project"
          done
        )
      ''
    );
  };
}

{
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.polytoken;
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
in {
  options.programs.polytoken = {
    enable = lib.mkEnableOption "Polytoken";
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
    (lib.mkIf (cfg.settings != {}) {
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
          staticSettings = yaml.generate "polytoken-settings.yaml" cfg.settings;
          jqOperation = builtins.readFile ./merge.jq;
        }
      );
    })
    {
      home.sessionPath = ["${config.home.homeDirectory}/.local/bin"];
      home.activation.polytokenBootstrap =
        lib.hm.dag.entryAfter
        (["writeBoundary"] ++ lib.optional (cfg.settings != {}) "polytokenSettings")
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

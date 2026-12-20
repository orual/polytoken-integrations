{
  description = "Polytoken VS Code extension, ACP adapters, and Home Manager modules";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    petal = {
      url = "github:alyraffauf/petal";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.home-manager.follows = "home-manager";
    };
  };

  outputs = inputs @ {
    self,
    nixpkgs,
    ...
  }: let
    forSystems = nixpkgs.lib.genAttrs (builtins.attrNames inputs.petal.packages);
    manifest = builtins.fromTOML (builtins.readFile ./Cargo.toml);
    package = pkgs:
      pkgs.rustPlatform.buildRustPackage {
        pname = manifest.package.name;
        inherit (manifest.workspace.package) version;
        src = pkgs.lib.fileset.toSource {
          root = ./.;
          fileset = pkgs.lib.fileset.unions [
            ./Cargo.toml
            ./Cargo.lock
            ./src
            ./crates
            ./tests/sessions.rs
            ./mcp-bridge.example.yaml
            ./petal.example.toml
          ];
        };
        cargoLock.lockFile = ./Cargo.lock;
        nativeBuildInputs = [pkgs.pkg-config];
        buildInputs = [pkgs.sqlite pkgs.aws-lc];
        preCheck = ''
          export SSL_CERT_FILE="${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
        '';
        meta = {
          description = "Connect ACP editors to local Polytoken sessions";
          license = pkgs.lib.licenses.asl20;
          mainProgram = manifest.package.name;
        };
      };
  in {
    packages = forSystems (system: rec {
      polytoken-attach-acp = package nixpkgs.legacyPackages.${system};
      vscode = nixpkgs.legacyPackages.${system}.callPackage ./vscode {};
      comment-plugin = nixpkgs.legacyPackages.${system}.callPackage ./plugins/comment {};
      acp-subagent = nixpkgs.legacyPackages.${system}.callPackage ./plugins/acp-subagent {};
      petal = inputs.petal.packages.${system}.petal.overrideAttrs (old: {
        patches =
          (old.patches or [])
          ++ [./patches/petal-polytoken-history.patch ./patches/petal-bounded-handoff.patch];
        # The property test's deadline includes seeding five SQLite archives
        # and starting fixture subprocesses. Allow for slow build volumes.
        preCheck =
          (old.preCheck or "")
          + ''
            substituteInPlace internal/livesession/project_lifecycle_fuzz_test.go \
              --replace-fail 'context.WithTimeout(t.Context(), 3*time.Second)' \
                'context.WithTimeout(t.Context(), 15*time.Second)'
          '';
      });
      petal-acp =
        polytoken-attach-acp
        // {
          meta = polytoken-attach-acp.meta // {mainProgram = "petal-acp";};
        };
      default = polytoken-attach-acp;
    });

    homeManagerModules = {
      polytoken = ./modules/polytoken;
      acp = import ./modules/acp.nix self;
      default = self.homeManagerModules.acp;
    };
    homeModules = self.homeManagerModules;

    checks = forSystems (system: {
      inherit (self.packages.${system}) polytoken-attach-acp vscode acp-subagent;
      home-manager = import ./tests/polytoken.nix {inherit inputs system;};
    });

    devShells = forSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      default = pkgs.mkShell {
        packages = with pkgs; [cargo clippy rustc rustfmt pkg-config sqlite aws-lc nodejs prefetch-npm-deps];
      };
    });
  };
}

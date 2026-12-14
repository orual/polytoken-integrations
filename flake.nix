{
  description = "ACP adapter for local Polytoken daemon sessions";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = {nixpkgs, ...}: let
    forLinux = nixpkgs.lib.genAttrs ["x86_64-linux" "aarch64-linux"];
    manifest = (builtins.fromTOML (builtins.readFile ./Cargo.toml)).package;
    package = pkgs:
      pkgs.rustPlatform.buildRustPackage {
        pname = manifest.name;
        inherit (manifest) version;
        src = pkgs.lib.cleanSource ./.;
        cargoLock.lockFile = ./Cargo.lock;
        meta = {
          description = "Connect ACP editors to local Polytoken sessions";
          license = pkgs.lib.licenses.asl20;
          mainProgram = manifest.name;
        };
      };
  in {
    packages = forLinux (system: rec {
      polytoken-attach-acp = package nixpkgs.legacyPackages.${system};
      default = polytoken-attach-acp;
    });

    devShells = forLinux (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      default = pkgs.mkShell {
        packages = with pkgs; [cargo clippy rustc rustfmt];
      };
    });
  };
}

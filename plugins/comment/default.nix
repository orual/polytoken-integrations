{
  lib,
  nodejs,
  writeShellApplication,
}: let
  version = (builtins.fromJSON (builtins.readFile ../../vscode/package.json)).version;
  installer = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [./install.cjs ./publisher.json];
  };
in
  writeShellApplication {
    name = "polytoken-install-comment";
    text = ''
      exec ${nodejs}/bin/node ${installer}/install.cjs ${lib.escapeShellArg version} "$@"
    '';
  }

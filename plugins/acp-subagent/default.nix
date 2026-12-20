{
  lib,
  buildNpmPackage,
}:
buildNpmPackage {
  pname = "polytoken-acp-subagent";
  version = (builtins.fromJSON (builtins.readFile ./package.json)).version;
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./package.json
      ./package-lock.json
      ./tsconfig.json
      ./src
      ./test
      ./config.yaml
      ./install.mjs
      ./polytoken.plugin.json
      ./antigravity
      ./resources
    ];
  };
  npmDepsHash = "sha256-/MaR950/4TM4TIJT3k3ojhex1ydZnsOCTO3/m4WLxpI=";
  doCheck = true;
  checkPhase = "npm test";
  meta = {
    mainProgram = "polytoken-acp-subagent";
    license = lib.licenses.asl20;
  };
}

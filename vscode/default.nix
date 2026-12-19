{
  lib,
  rustPlatform,
  nodejs,
  npmHooks,
  fetchNpmDeps,
  pkg-config,
  sqlite,
}: let
  manifest = builtins.fromJSON (builtins.readFile ./package.json);
  id = "${manifest.publisher}.${manifest.name}";
in
  rustPlatform.buildRustPackage {
    pname = "vscode-extension-${id}";
    inherit (manifest) version;
    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../Cargo.toml
        ../Cargo.lock
        ../crates
        ../src
        ../LICENSE
        ../plugins/comment/install.cjs
        ../plugins/comment/publisher.json
        ./package.json
        ./package-lock.json
        ./tsconfig.json
        ./webview.tsconfig.json
        ./vite.config.mts
        ./src
        ./webview
        ./media
        ./screenshots
        ./README.md
        ./CHANGELOG.md
      ];
    };
    cargoLock.lockFile = ../Cargo.lock;
    nativeBuildInputs = [nodejs npmHooks.npmConfigHook pkg-config];
    buildInputs = [sqlite];
    npmRoot = "vscode";
    npmDeps = fetchNpmDeps {
      name = "polytoken-vscode-npm-deps";
      src = lib.fileset.toSource {
        root = ./.;
        fileset = ./package-lock.json;
      };
      hash = "sha256-F3COTdKW4dbia16Ty3LiPJug4WuNNGG8l+bR1odGb4A=";
    };
    buildPhase = ''
      runHook preBuild
      (cd vscode && npm run build)
      runHook postBuild
    '';
    checkPhase = ''
      runHook preCheck
      (cd vscode && node -e "require('./native/polytoken.node')")
      runHook postCheck
    '';
    installPhase = ''
      runHook preInstall
      dest=$out/share/vscode/extensions/${id}
      mkdir -p "$dest/native"
      cp -r LICENSE vscode/{package.json,README.md,CHANGELOG.md,media,screenshots,dist} "$dest/"
      cp vscode/native/polytoken.node "$dest/native/"
      runHook postInstall
    '';
    passthru = {
      vscodeExtPublisher = manifest.publisher;
      vscodeExtName = manifest.name;
      vscodeExtUniqueId = id;
    };
    meta.license = lib.licenses.asl20;
  }

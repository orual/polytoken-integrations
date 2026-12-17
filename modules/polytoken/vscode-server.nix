{
  pkgs,
  extension,
}: let
  platform = pkgs.stdenv.hostPlatform;
  target = {
    x86_64-linux = "linux-x64";
    aarch64-linux = "linux-arm64";
    aarch64-darwin = "darwin-arm64";
  }.${platform.system};
  id = extension.vscodeExtUniqueId;
  vsix = pkgs.runCommand "polytoken-${target}-${extension.version}.vsix" {
    nativeBuildInputs = [pkgs.vsce];
  } ''
    export HOME="$TMPDIR"
    cd ${extension}/share/vscode/extensions/${id}
    vsce package --no-dependencies --target ${target} --out "$out"
  '';
in
  pkgs.writeShellApplication {
    name = "polytoken-install-vscode-server";
    runtimeInputs = [pkgs.coreutils pkgs.gnugrep];
    text = ''
      data="''${VSCODE_AGENT_FOLDER:-$HOME/.vscode-server}"
      server=
      for candidate in \
        "$data"/cli/servers/Stable-*/server/bin/code-server \
        "$HOME"/.vscode/cli/servers/Stable-*/server/bin/code-server \
        "$data"/bin/*/bin/code-server; do
        if [[ -x "$candidate" && ( -z "$server" || "$candidate" -nt "$server" ) ]]; then
          server=$candidate
        fi
      done
      if [[ -z "$server" ]]; then
        echo "Polytoken: connect to VS Code Server once, then run polytoken-install-vscode-server." >&2
        exit 0
      fi

      # Keep the native addon's Nix dependencies alive even though VSIX
      # compression hides their store references from Nix.
      build=${extension}
      stamp="$data/.polytoken-extension-build"
      cli=("$server" --server-data-dir "$data" --extensions-dir "$data/extensions")
      if [[ -f "$stamp" && $(cat "$stamp") == "$build" ]] &&
        "''${cli[@]}" --list-extensions --show-versions | grep -Fx '${id}@${extension.version}' >/dev/null; then
        exit 0
      fi
      "''${cli[@]}" --install-extension ${vsix} --force
      "''${cli[@]}" --list-extensions --show-versions | grep -Fx '${id}@${extension.version}' >/dev/null
      printf '%s\n' "$build" > "$stamp"
    '';
  }

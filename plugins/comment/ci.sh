#!/usr/bin/env bash
set -euo pipefail

tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT
fetch() {
  curl --proto '=https' --proto-redir '=https' --retry 3 -fsSL "$1" -o "$tools/$2"
  echo "$3  $tools/$2" | sha256sum --check
}

fetch https://dl.polytoken.dev/0.10.3/linux-amd64/polytoken polytoken \
  d6863e2327aadc039032f6d2fb7d6dc04f69591454c8a5e49709070564b36b3c
fetch https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.25.11.tgz esbuild.tgz \
  e9e893cfe6a327b97b8d749a2d477d7379ef87eb576b88e03e91b7d07ec935e0
fetch https://github.com/extism/js-pdk/releases/download/v1.7.0/extism-js-x86_64-linux-v1.7.0.gz extism.gz \
  63b72da2f5e88655522dc21477de549f238a2f40546a69ce4e0fce7e78654035
fetch https://github.com/WebAssembly/binaryen/releases/download/version_132/binaryen-version_132-x86_64-linux.tar.gz binaryen.tar.gz \
  195ddc94f9bc89f45abdabb0b9eea86023d727ba90eac8b35b80f2544fc30572
tar -xzf "$tools/esbuild.tgz" -C "$tools" --strip-components=2 package/bin/esbuild
gzip -dc "$tools/extism.gz" > "$tools/extism-js"
tar -xzf "$tools/binaryen.tar.gz" -C "$tools" --strip-components=2 \
  binaryen-version_132/bin/wasm-opt binaryen-version_132/bin/wasm-merge
chmod +x "$tools"/{polytoken,extism-js}
export PATH="$tools:$PATH"

polytoken plugin-dev build
polytoken plugin-dev pack --out dist/comment.pt-plugin
polytoken plugin-dev verify dist/comment.pt-plugin
if [[ ${1:-} != sign ]]; then exit 0; fi

fetch https://github.com/sigstore/cosign/releases/download/v2.6.5/cosign-linux-amd64 cosign-bin \
  c3b4f5410e608af03a5eb0aaac84a4313d8da131248e08ff1759ac70c79d1644
# plugin-dev invokes cosign sign-blob --bundle without the v0.3 bundle flag.
cat > "$tools/cosign" <<'EOF'
#!/usr/bin/env bash
exec cosign-bin "$@" --new-bundle-format --oidc-provider=github-actions
EOF
chmod +x "$tools"/{cosign,cosign-bin}

# The CLI validates the entire user config, even during offline verification.
export XDG_CONFIG_HOME="$tools/config"
mkdir -p "$XDG_CONFIG_HOME/polytoken"
jq '{
  plugin_trust: {trusted_publishers: [.]},
  providers: {offline: {kind: {type: "custom_open_ai_compatible"}, url: "http://127.0.0.1:9/v1", auth: {type: "no_auth"}}},
  models: {offline: {provider: "offline", provider_name: "offline", class: "full", variant: "other", context_window: 8192, max_tokens: 512}}
}' publisher.json > "$XDG_CONFIG_HOME/polytoken/config.json"
polytoken config validate
polytoken plugin-dev sign dist/comment.pt-plugin
polytoken plugin-dev verify --require-signature dist/comment.signed.pt-plugin

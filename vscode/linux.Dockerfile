# Build on the runner's architecture. The Node process and addon must use the same libc.
ARG PLATFORM=linux
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node-gnu
FROM rust:1.99-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd AS rust-gnu
FROM node:24-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS runtime-alpine

FROM rockylinux/rockylinux:8@sha256:e8a49c5403b687db05d4d67333fa45808fbe74f36e683cec7abb1f7d0f2338c6 AS runtime-linux
COPY --from=node-gnu /usr/local/ /usr/local/
RUN test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.28" && node --version

FROM runtime-linux AS build-linux
RUN dnf install -y gcc gcc-c++ git make unzip && dnf clean all
COPY --from=rust-gnu /usr/local/cargo/ /usr/local/cargo/
COPY --from=rust-gnu /usr/local/rustup/ /usr/local/rustup/
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH

FROM rust:1.99-alpine@sha256:44819b27be4c97b0e4d7203bd2e02c4820f97700211b6a37fb4c246a2de59383 AS build-alpine
RUN apk add --no-cache bash g++ git make unzip
COPY --from=runtime-alpine /usr/local/ /usr/local/
# Rust's musl targets default to static executables, not loadable cdylibs.
ENV RUSTFLAGS="-C target-feature=-crt-static"
# napi defaults to a cross-linker name even on native ARM64 Alpine.
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=gcc

FROM build-${PLATFORM} AS package
WORKDIR /src/vscode
COPY vscode/package*.json ./
RUN npm ci
COPY Cargo.toml Cargo.lock LICENSE ../
COPY src ../src
COPY crates ../crates
COPY plugins/comment/install.cjs plugins/comment/publisher.json ../plugins/comment/
COPY vscode/src src
COPY vscode/webview webview
COPY vscode/media media
COPY vscode/screenshots screenshots
COPY vscode/*.json vscode/*.mts vscode/*.mjs vscode/.vscodeignore vscode/README.md vscode/CHANGELOG.md ./
RUN npm run build
COPY vscode/test test
RUN npm run test:ci
ARG COMMENT_PLUGIN_SHA256
RUN PATH="$PWD/node_modules/.bin:$PATH" node package.mjs \
    && unzip -q polytoken-*.vsix 'extension/native/*' -d /check

# Exercise the VSIX contents without any compilers or development libraries.
FROM runtime-${PLATFORM} AS verify
WORKDIR /check
COPY --from=package /check/extension/native native
COPY vscode/test/transport.mjs test/
RUN node --test test/transport.mjs
COPY --from=package /src/vscode/polytoken-*.vsix /out/

FROM scratch
COPY --from=verify /out/ /

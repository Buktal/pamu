# Prebuilt Linux CI container image published to GHCR (`ghcr.io/buktal/pamu-ci`) by `.github/workflows/ci-image.yml`.
# Bakes Ubuntu 24.04 + Tauri native libraries + clang/mold + pinned Rust toolchain + cargo-nextest + cargo-deny + Node 24 + Bun
# so GitHub Actions Linux jobs start immediately without per-run apt-get or toolchain installs.
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
ARG NODE_MAJOR=24
ARG BUN_VERSION=1.4.4

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH="/usr/local/cargo/bin:/usr/local/bin:${PATH}"

COPY scripts/release/install-ubuntu-build-dependencies.sh /tmp/install-ubuntu-build-dependencies.sh
COPY rust-toolchain.toml /tmp/rust-toolchain.toml

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config unzip xz-utils \
    && bash /tmp/install-ubuntu-build-dependencies.sh \
    # Node.js 24 LTS
    && curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    # Bun runtime
    && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o /tmp/bun.zip \
    && unzip -q /tmp/bun.zip -d /tmp/bun-extract \
    && install -m 0755 /tmp/bun-extract/bun-linux-x64/bun /usr/local/bin/bun \
    && ln -sf /usr/local/bin/bun /usr/local/bin/bunx \
    # Pinned Rust toolchain from rust-toolchain.toml
    && RUST_CHANNEL="$(tr -d '\r' < /tmp/rust-toolchain.toml | sed -n 's/^channel *= *"\([^"]*\)"/\1/p')" \
    && test -n "${RUST_CHANNEL}" \
    && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "${RUST_CHANNEL}" --component rustfmt,clippy \
    # Prebuilt cargo-nextest and cargo-deny in /usr/local/bin (outside CARGO_HOME cache)
    && curl -fsSL https://get.nexte.st/latest/linux | tar -xz -C /usr/local/bin \
    && DENY_TAG="$(curl -fsSL https://api.github.com/repos/EmbarkStudios/cargo-deny/releases/latest | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)" \
    && test -n "${DENY_TAG}" \
    && curl -fsSL "https://github.com/EmbarkStudios/cargo-deny/releases/download/${DENY_TAG}/cargo-deny-${DENY_TAG}-x86_64-unknown-linux-musl.tar.gz" \
      | tar -xz --strip-components=1 -C /usr/local/bin --wildcards '*/cargo-deny' \
    && git config --system --add safe.directory '*' \
    && rm -rf /tmp/bun.zip /tmp/bun-extract /tmp/install-ubuntu-build-dependencies.sh /tmp/rust-toolchain.toml /var/lib/apt/lists/*

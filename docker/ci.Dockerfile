# Prebuilt Linux CI container image published to GHCR (`ghcr.io/buktal/pamu-ci`) by `.github/workflows/ci-image.yml`.
# Bakes Ubuntu 24.04 + Tauri native libraries + clang/mold + pinned Rust toolchain + cargo-nextest + cargo-deny + Node 24 + Bun
# so GitHub Actions Linux jobs start immediately without per-run apt-get or toolchain installs.
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
ARG NODE_MAJOR=24
ARG BUN_VERSION=1.4.4
ARG CARGO_DENY_VERSION=0.22.3
ARG NEXTEST_VERSION=0.9.154

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=clang \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="-C link-arg=-fuse-ld=mold" \
    PATH="/usr/local/cargo/bin:/usr/local/bin:${PATH}"

COPY scripts/release/install-ubuntu-build-dependencies.sh /tmp/install-ubuntu-build-dependencies.sh
COPY rust-toolchain.toml /tmp/rust-toolchain.toml

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config unzip xz-utils zstd \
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
    # Pinned prebuilt cargo-nextest and cargo-deny in /usr/local/bin (outside CARGO_HOME cache)
    && curl -fsSL "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${NEXTEST_VERSION}/cargo-nextest-${NEXTEST_VERSION}-x86_64-unknown-linux-gnu.tar.gz" \
      | tar -xz -C /usr/local/bin \
    && curl -fsSL "https://github.com/EmbarkStudios/cargo-deny/releases/download/${CARGO_DENY_VERSION}/cargo-deny-${CARGO_DENY_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
      | tar -xz --strip-components=1 -C /usr/local/bin --wildcards '*/cargo-deny' \
    && git config --system --add safe.directory '*' \
    && groupadd --gid 1001 runner \
    && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash runner \
    && chown -R 1001:1001 /usr/local/cargo /usr/local/rustup \
    && cargo --version && cargo nextest --version && cargo deny --version \
    && bun --version && node --version && mold --version \
    && rm -rf /tmp/bun.zip /tmp/bun-extract /tmp/install-ubuntu-build-dependencies.sh /tmp/rust-toolchain.toml /var/lib/apt/lists/*

USER runner

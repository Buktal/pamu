# Prebuilt Linux CI container image published to GHCR (`ghcr.io/buktal/pamu-ci`) by `.github/workflows/ci-image.yml`.
# Bakes Ubuntu 24.04 + Tauri native libraries + clang/mold + pinned Rust toolchain + cargo-nextest + moon + Node + Bun
# reading all pinned versions from `mise.toml` and `rust-toolchain.toml` (single source of truth).
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=clang \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="-C link-arg=-fuse-ld=mold" \
    PATH="/usr/local/cargo/bin:/usr/local/bin:${PATH}"

COPY scripts/packaging/install-ubuntu-build-dependencies.sh /tmp/install-ubuntu-build-dependencies.sh
COPY rust-toolchain.toml /tmp/rust-toolchain.toml
COPY mise.toml /tmp/mise.toml

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config unzip xz-utils zstd \
    && bash /tmp/install-ubuntu-build-dependencies.sh \
    && read_mise_tool() { \
      tr -d '\r' < /tmp/mise.toml | sed -n "s/^$1 *= *\"\([^\"]*\)\"/\1/p" | head -n 1; \
    } \
    && NODE_MAJOR="$(read_mise_tool node)" \
    && BUN_VERSION="$(read_mise_tool bun)" \
    && NEXTEST_VERSION="$(read_mise_tool cargo-nextest)" \
    && MOON_VERSION="$(read_mise_tool moon)" \
    && RUST_CHANNEL="$(tr -d '\r' < /tmp/rust-toolchain.toml | sed -n 's/^channel *= *"\([^"]*\)"/\1/p')" \
    && test -n "${NODE_MAJOR}" && test -n "${BUN_VERSION}" && test -n "${NEXTEST_VERSION}" && test -n "${MOON_VERSION}" && test -n "${RUST_CHANNEL}" \
    # Node.js LTS pinned by mise.toml
    && curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    # Bun runtime pinned by mise.toml
    && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o /tmp/bun.zip \
    && unzip -q /tmp/bun.zip -d /tmp/bun-extract \
    && install -m 0755 /tmp/bun-extract/bun-linux-x64/bun /usr/local/bin/bun \
    && ln -sf /usr/local/bin/bun /usr/local/bin/bunx \
    # Moon task runner pinned by mise.toml
    && mkdir -p /tmp/moon-extract \
    && curl -fsSL "https://github.com/moonrepo/moon/releases/download/v${MOON_VERSION}/moon_cli-x86_64-unknown-linux-gnu.tar.xz" \
      | tar -xJf - --strip-components=1 -C /tmp/moon-extract \
    && install -m 0755 /tmp/moon-extract/moon /usr/local/bin/moon \
    # Pinned Rust toolchain from rust-toolchain.toml
    && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "${RUST_CHANNEL}" --component rustfmt,clippy \
    # Pinned prebuilt cargo-nextest in /usr/local/bin (outside CARGO_HOME cache)
    && curl -fsSL "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${NEXTEST_VERSION}/cargo-nextest-${NEXTEST_VERSION}-x86_64-unknown-linux-gnu.tar.gz" \
      | tar -xz -C /usr/local/bin \
    && git config --system --add safe.directory '*' \
    && groupadd --gid 1001 runner \
    && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash runner \
    && chown -R 1001:1001 /usr/local/cargo /usr/local/rustup \
    && cargo --version && cargo nextest --version \
    && bun --version && node --version && moon --version && mold --version \
    && node -e "process.exit(Number(process.versions.node.split('.')[0]) === ${NODE_MAJOR} ? 0 : 1)" \
    && rm -rf /tmp/bun.zip /tmp/bun-extract /tmp/moon-extract /tmp/install-ubuntu-build-dependencies.sh /tmp/rust-toolchain.toml /tmp/mise.toml /var/lib/apt/lists/*

USER runner

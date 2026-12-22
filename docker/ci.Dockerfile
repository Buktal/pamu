# Prebuilt Linux CI container image published to GHCR (`ghcr.io/buktal/pamu-ci`) by `.github/workflows/container-images.yml`.
# Three cache-friendly layers with digest-pinned Ubuntu base, SHA-256-verified mise, and MISE_LOCKED=1 tool installs.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

ARG DEBIAN_FRONTEND=noninteractive
ARG MISE_VERSION=2026.12.15
ARG MISE_SHA256=96391ec0da41ec9409ca52f0c17bd795e4264f2af30dc344b6f8e42a73ce2aaf

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

# Layer 1: OS build dependencies and Tauri native libraries.
COPY scripts/packaging/install-ubuntu-build-dependencies.sh /tmp/install-ubuntu-build-dependencies.sh
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config unzip xz-utils zstd \
    && bash /tmp/install-ubuntu-build-dependencies.sh \
    && rm -rf /tmp/install-ubuntu-build-dependencies.sh /var/lib/apt/lists/*

# Layer 2: Pinned mise binary and locked cross-language toolchain (zero piped shell installers).
ENV MISE_DATA_DIR=/usr/local/share/mise \
    MISE_CONFIG_DIR=/usr/local/etc/mise \
    MISE_TRUSTED_CONFIG_PATHS=/usr/local/etc/mise \
    MISE_LOCKED=1 \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    CARGO_INCREMENTAL=0 \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=clang \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="-C link-arg=-fuse-ld=mold" \
    PATH="/usr/local/cargo/bin:/usr/local/bin:${PATH}"

COPY mise.toml mise.lock rust-toolchain.toml /usr/local/etc/mise/
RUN mise_archive="/tmp/mise-v${MISE_VERSION}-linux-x64.tar.xz" \
    && curl -fsSL "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64.tar.xz" -o "${mise_archive}" \
    && echo "${MISE_SHA256}  ${mise_archive}" | sha256sum -c - \
    && mkdir -p /tmp/mise-extract \
    && tar -xJf "${mise_archive}" --strip-components=1 -C /tmp/mise-extract \
    && install -m 0755 /tmp/mise-extract/bin/mise /usr/local/bin/mise \
    && rm -rf "${mise_archive}" /tmp/mise-extract \
    && mise install --cd /usr/local/etc/mise \
      bun node rust moon ast-grep cargo-nextest cargo-deny github:Boshen/cargo-shear git-cliff tauri-cli \
    && for bin in bun node moon ast-grep cargo-nextest cargo-deny cargo-shear git-cliff cargo-tauri; do \
      bin_path="$(mise which --cd /usr/local/etc/mise "${bin}")"; \
      ln -sf "${bin_path}" "/usr/local/bin/${bin}"; \
    done \
    && ln -sf /usr/local/bin/bun /usr/local/bin/bunx

# Layer 3: Non-root runner identity, ownership, and baked-binary smoke verification.
RUN git config --system --add safe.directory '*' \
    && groupadd --gid 1001 runner \
    && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash runner \
    && chown -R 1001:1001 /usr/local/cargo /usr/local/rustup /usr/local/share/mise /usr/local/etc/mise \
    && cargo --version \
    && cargo nextest --version \
    && cargo deny --version \
    && cargo shear --version \
    && cargo tauri --version \
    && git-cliff --version \
    && ast-grep --version \
    && bun --version \
    && node --version \
    && moon --version \
    && mold --version

USER runner

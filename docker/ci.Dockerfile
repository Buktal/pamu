# Prebuilt stable Linux OS-base image published to GHCR (`ghcr.io/buktal/pamu-ci`).
# Bakes only slow-changing OS libraries (Tauri GTK/WebKit, clang, mold), the pinned mise binary,
# and a toolchain-free rustup binary. Locked dev tools and the Rust compiler version are resolved
# per-commit by `.github/actions/setup-toolchain` from `.config/mise.lock` and `rust-toolchain.toml`.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

ARG DEBIAN_FRONTEND=noninteractive
ARG RUSTUP_VERSION=1.29.4
ARG RUSTUP_INIT_SHA256=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

# Layer 1: OS build dependencies and Tauri native libraries (clang + mold included).
COPY scripts/packaging/install-ubuntu-build-dependencies.sh /tmp/install-ubuntu-build-dependencies.sh
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config unzip xz-utils zstd \
    && bash /tmp/install-ubuntu-build-dependencies.sh \
    && rm -rf /tmp/install-ubuntu-build-dependencies.sh /var/lib/apt/lists/*

# Layer 2: Official mise binary (managed via Renovate docker datasource) + SHA-256-verified rustup.
COPY --from=jdxcode/mise:2026.12.15@sha256:a91c955b883f6ea1f24d595685e2e5d5b59e5c664b90fa9145f309e596ce16e2 /usr/local/bin/mise /usr/local/bin/mise

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    CARGO_INCREMENTAL=0 \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=clang \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="-C link-arg=-fuse-ld=mold" \
    PATH="/usr/local/cargo/bin:/usr/local/bin:${PATH}"

RUN curl -fsSL "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init" -o /tmp/rustup-init \
    && echo "${RUSTUP_INIT_SHA256}  /tmp/rustup-init" | sha256sum -c - \
    && chmod 0755 /tmp/rustup-init \
    && /tmp/rustup-init -y --default-toolchain none --no-modify-path \
    && rm -f /tmp/rustup-init

# Layer 3: Non-root runner identity, ownership, and OS-base smoke verification.
RUN git config --system --add safe.directory '*' \
    && groupadd --gid 1001 runner \
    && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash runner \
    && chown -R 1001:1001 /usr/local/cargo /usr/local/rustup \
    && mise --version \
    && rustup --version \
    && clang --version \
    && mold --version

USER runner

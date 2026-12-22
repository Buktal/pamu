# Prebuilt Ubuntu desktop packaging smoke-test image published to GHCR (`ghcr.io/buktal/pamu-smoke`).
# Parameterized by `UBUNTU_RELEASE` (`24.04`, `26.04`) with digest-pinned bases and intentionally
# omits Node.js and all Agent CLIs.
ARG UBUNTU_RELEASE=24.04
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS ubuntu-24.04
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS ubuntu-26.04
FROM ubuntu-${UBUNTU_RELEASE}

ARG DEBIAN_FRONTEND=noninteractive

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      dbus-x11 \
      libayatana-appindicator3-1 \
      libgtk-3-bin \
      libwebkit2gtk-4.1-0 \
      xauth \
      xdotool \
      xvfb \
    && command -v xvfb-run >/dev/null \
    && command -v dbus-run-session >/dev/null \
    && command -v gtk-launch >/dev/null \
    && command -v xdotool >/dev/null \
    && for forbidden in node claude codex opencode pi; do \
      if command -v "$forbidden" >/dev/null; then \
        echo "Forbidden binary present in smoke image: $forbidden" >&2; \
        exit 1; \
      fi; \
    done \
    && rm -rf /var/lib/apt/lists/*

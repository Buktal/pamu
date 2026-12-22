# Prebuilt Ubuntu desktop packaging smoke-test image published to GHCR (`ghcr.io/buktal/pamu-smoke`).
# Parameterized by `UBUNTU_RELEASE` (`24.04`, `26.04`) and pre-installs Xvfb, GTK, D-Bus, WebKitGTK,
# tray indicator runtime, and xdotool while intentionally omitting Node.js and all Agent CLIs.
ARG UBUNTU_RELEASE=24.04
FROM ubuntu:${UBUNTU_RELEASE}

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

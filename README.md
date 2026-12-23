<p align="center">
  <img src="./apps/desktop/src-tauri/icons/128x128@2x.png" width="80" height="80" alt="Pamu logo" />
</p>

<h1 align="center">Pamu</h1>

<p align="center">A local-first desktop workbench for coding agents.</p>

<p align="center">
  <a href="https://github.com/Buktal/pamu/releases/latest"><strong>Download</strong></a> ·
  <a href="#documentation">Docs</a> ·
  <a href="https://github.com/Buktal/pamu/discussions/categories/ideas">Discussions</a> ·
  <a href="https://github.com/Buktal/pamu/issues/new?template=bug_report.yml">Report a Bug</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

> **Early Preview** — Pamu is actively evolving toward 1.0. Preview packages are signed with Tauri v2 Ed25519 updater keys for verified in-app updates, while commercial OS code-signing certificates are not yet enabled. See the Install, Provider Setup & Troubleshooting Guide via [Documentation](#documentation) for checksums and first-launch steps.

Pamu orchestrates locally installed coding agents through a unified native desktop interface built with Tauri and Rust.

It includes native integrations for **Claude Code**, **Codex**, **Google Antigravity**, **OpenCode 2.x**, and **Pi**, plus generic support for any local **[ACP](https://agentclientprotocol.com/) (Agent Client Protocol)** command.

## Capabilities

- **Local CLI and subscription reuse.** Pamu does not resell tokens or proxy prompts through third-party servers. It runs locally authenticated agent CLIs directly.
- **Five native integrations and generic ACP.** Auto-detect local CLIs, follow official-channel install and upgrade command guidance in **Settings → Providers (Agent Marketplace)**, and manage multiple isolated Provider instances (separate accounts, endpoints, and secret stores).
- **Local-first data ownership.** Workspaces, threads, turns, and settings remain on the local machine (`agent.sqlite3`, versioned `settings.json`, OS Keyring + encrypted `secrets.enc`). No cloud account or telemetry backend is required.
- **Built-in files, Git, and terminal.** Browse, search, and read-only preview workspace files within a unified path boundary (with one-click open in your external editor), inspect diffs, manage branches, stage and commit locally, create or track pull requests, and run workspace-scoped integrated PTY terminals.
- **Safe exit and recovery.** Confirm in-flight turns, pending interactions, and active host tasks before quitting or updating; cleanly reclaim managed subprocess trees; and reconcile interrupted turns on restart.
- **Offline redacted diagnostics.** Export a bounded (≤ 10 MiB) redacted **Diagnostic Bundle** (`.zip`) directly offline under a strict whitelist that excludes credentials, thread databases, and workspace source code.
- **Verified auto-updates.** Check, download, verify (Ed25519), and apply updates inside the app from GitHub Releases.

## Install

Download the latest Early Preview installer for your platform from [GitHub Releases](https://github.com/Buktal/pamu/releases/latest):

| Platform                      | Artifact                           | Auto-Update                                        |
| ----------------------------- | ---------------------------------- | -------------------------------------------------- |
| Windows x64                   | NSIS `*-setup.exe`                 | In-app verified update                             |
| macOS (Apple Silicon / Intel) | `*_aarch64.dmg` / `*_x64.dmg`      | In-app verified update                             |
| Ubuntu x64                    | `*_amd64.AppImage` / `*_amd64.deb` | In-app for `.AppImage`; manual download for `.deb` |

### Connect an agent

At least one installed and authenticated agent CLI is required (available via first-run onboarding or **Settings → Providers (Agent Marketplace)**):

- **Claude Code**: Install Claude Code (requires local Node.js 18.14+ for the bundled SDK bridge) and sign in with `claude auth login`.
- **Codex**: Install Codex CLI and run `codex login`.
- **Google Antigravity**: Use the `agy` CLI and complete isolated in-app authentication in **Settings → Providers (Agent Marketplace)**.
- **OpenCode 2.x**: Use a local OpenCode 2.x CLI or connect to a remote OpenCode 2.x server URL.
- **Pi**: Install Pi and configure provider credentials before starting a thread.
- **Generic ACP**: Add a local ACP-compatible command or add from the official ACP Registry in **Settings → Providers (Agent Marketplace)**, with capabilities negotiated during the session handshake.

See the Install, Provider Setup & Troubleshooting Guide via [Documentation](#documentation) for `SHA256SUMS` verification, Windows SmartScreen / macOS Gatekeeper first-launch instructions, and update procedures.

## Feedback & Community

- **Bug reports**: Open the [Bug Report form](https://github.com/Buktal/pamu/issues/new?template=bug_report.yml) (or click **Help & About → Report a bug** in the titlebar, or **Report issue** on any Turn Failure Card). Including the **Pamu Error ID** and attaching a redacted **Diagnostic Bundle** (`.zip`) enables rapid triage.
- **Feature ideas**: Share suggestions and workflow requests in [GitHub Discussions (Ideas)](https://github.com/Buktal/pamu/discussions/categories/ideas).

## Development

Requires **Rust** (`rust-toolchain.toml`) and **[mise](https://mise.jdx.dev/)** (`.config/mise.toml`, pinning `bun`, `node`, `moon`, `tauri-cli`, `ast-grep`, `gitleaks`, and other CI CLIs).

```sh
# Install locked tools once (ensure mise shims are on PATH or enable `mise activate` in your shell)
mise install

# Install dependencies and start the desktop app in dev mode
bun install
bun run tauri dev
```

`bun run tauri dev` builds the Claude bridge first (`bun run build:claude`), then starts the Vite frontend dev server and the Tauri Rust host.

### Testing & Verification

```sh
# Run the full local CI verification suite (lint, design tokens, structure rules, contracts, TS/Rust tests)
bun run check:all

# Or run individual verification commands:
bun run build:claude
cargo test --locked --workspace
bun run build:contracts
bun test
bun run check:ast
bun run lint
bun run build
```

- Live Claude CLI end-to-end tests are ignored by default: `cargo test -p pamu-adapter-claude -- --ignored`.
- Local desktop packaging runs via `bun install --frozen-lockfile && bun run tauri build`; see the Release, Code Signing & Rollback Runbook via [Documentation](#documentation) for maintainer release workflows.

## Documentation

- [Technical Documentation Index](./docs/README.md) — entry point for installation and troubleshooting, architecture, ADRs, collaboration workflows, release runbooks, and roadmap.

## License

The source code in this repository is licensed under the [Apache License 2.0](./LICENSE).

## Acknowledgments

Parts of Pamu's design and engineering practices are inspired by:

[T3Code](https://github.com/pingdotgg/t3code) · [ZCode](https://github.com/zai-org/ZCode) · [LoopForge](https://github.com/Tencent/LoopForge)

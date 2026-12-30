<p align="center">
  <img src="./apps/desktop/src-tauri/icons/128x128@2x.png" width="80" height="80" alt="Pamu logo" />
</p>

<h1 align="center">Pamu</h1>

<p align="center">本地优先的桌面端 AI 编程 Agent 工作台。</p>

<p align="center">
  <a href="https://github.com/Buktal/pamu/releases"><img src="https://img.shields.io/github/v/release/Buktal/pamu?label=release&style=flat-square" alt="最新版本" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="Apache-2.0 协议" /></a>
  <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555?style=flat-square" alt="支持平台" />
</p>

<p align="center">
  <a href="https://github.com/Buktal/pamu/releases/latest"><strong>下载预览版</strong></a> ·
  <a href="#文档">技术文档</a> ·
  <a href="https://github.com/Buktal/pamu/discussions/categories/ideas">功能建议</a> ·
  <a href="https://github.com/Buktal/pamu/issues/new?template=bug_report.yml">遇错反馈</a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

> **Early Preview（早期预览版 `0.x`）**— Pamu 仍在向 `1.0.0` 持续演进。当前预览包已启用 Tauri v2 Ed25519 应用内更新验签，商业 OS 代码签名证书尚未开启；下载校验与首次运行放行步骤见[文档](#文档)中的安装、Provider 配置与排障指南。

Pamu 基于 Tauri 与 Rust 构建，通过统一的本地桌面界面编排与驱动本机已安装的编程 Agent。

内置支持 **Claude Code**、**Codex**、**Google Antigravity**、**OpenCode 2.x**、**Pi** 五家原生集成 Provider，并支持任意符合 **[ACP](https://agentclientprotocol.com/)（Agent Client Protocol）** 协议的本地自定义命令。

## 核心能力

- **复用自有订阅与本地 CLI**：不转售 Token，不经第三方中转提示词，直接运行本机已登录的 Agent CLI。
- **五家原生集成与通用 ACP**：自动探测本地 CLI，支持在 **设置 → 智能体市场**（或侧边栏 **智能体市场**）获取官方原渠道安装与升级命令引导，并支持多实例配置与独立凭据隔离。
- **本地数据所有权**：工作区、线程历史、草稿、设置与凭据均存储在本地（WAL 模式 `agent.sqlite3`、版本化 `settings.json` 与 OS Keyring + `XChaCha20Poly1305` 加密 `secrets.enc`），无需云端账号或遥测后台。
- **只读文件预览、全文检索、Git 与内置终端**：在统一工作区路径边界内浏览、ripgrep 全文检索（Grep）与只读预览文件（支持一键在外部编辑器打开），查看 Diff、切换分支、按文件暂存并本地提交、创建或关联 GitHub PR，以及运行归属工作区的内置 PTY 终端（含搜索、分屏与路径跳转）。
- **受管 Git Worktree 与轻量检查点**：支持多线程在独立受管 Worktree 中并行执行（含 `.worktreeinclude` 文件复制与一次性工作区确认的 Setup 初始化脚本），以及基于隐藏 Git ref 的轻量工作区检查点与三级冲突预览恢复。
- **工作区扩展、外部 MCP 与会话进阶**：本机工作区默认透传规则、技能与扩展（支持单条禁用），原生直传外部 MCP（与用户全局 MCP 故障隔离）并支持 `rmcp` 探活，以及线程分叉、压缩与跨 Provider 单向交接。
- **用量统计、桌面驻留与出站代理**：单源 Token / 动态成本统计与带内配额窗口，支持 `Mod+K` 全局命令面板、系统托盘驻留、失焦原生通知、活跃轮次防休眠（KeepAwake）及统一 HTTP / SOCKS5 全局出站代理。
- **安全退出、脱敏诊断包与强验签自动更新**：退出或更新前确认在途任务并回收受管子进程树，重启自动对账中断轮次；支持离线白名单流式导出 ≤ 10 MiB 脱敏**诊断包**（`.zip`），以及基于 GitHub Releases 与 Ed25519 验签的应用内自动更新。

## 下载与安装

前往 [GitHub Releases](https://github.com/Buktal/pamu/releases/latest) 下载对应平台的早期预览安装包：

| 平台                           | 安装包格式                         | 自动更新支持                                        |
| ------------------------------ | ---------------------------------- | --------------------------------------------------- |
| Windows x64                    | NSIS `*-setup.exe`                 | 支持应用内验签更新                                  |
| macOS（Apple Silicon / Intel） | `*_aarch64.dmg` / `*_x64.dmg`      | 支持应用内验签更新                                  |
| Ubuntu x64                     | `*_amd64.AppImage` / `*_amd64.deb` | `.AppImage` 支持应用内更新；`.deb` 引导手动下载新版 |

### 接入 Agent Provider

使用前需至少就绪一家已安装并完成认证的 Agent（可通过首启引导或 **设置 → 智能体市场** 配置）：

- **Claude Code**：安装 Claude Code（随包 SDK 桥接依赖本机 Node.js 18.14+）并执行 `claude auth login`。
- **Codex**：安装 Codex CLI 并执行 `codex login`。
- **Google Antigravity**：安装 `agy` CLI，并在 **设置 → 智能体市场** 选择认证方式完成应用内隔离登录。
- **OpenCode 2.x**：使用本机 OpenCode 2.x CLI 或连接已有的远端 OpenCode 2.x 服务 URL。
- **Pi**：安装 Pi 并配置对应模型提供方凭据后即可创建线程。
- **通用 ACP**：在 **设置 → 智能体市场** 添加自定义本地 ACP 命令或从官方 ACP Registry 接入，并在会话握手阶段动态协商能力。

`SHA256SUMS` 校验、Windows SmartScreen / macOS Gatekeeper 首次放行与更新说明见[文档](#文档)中的安装、Provider 配置与排障指南。

## 反馈与社区

- **遇错反馈**：通过 [GitHub 遇错反馈表单](https://github.com/Buktal/pamu/issues/new?template=bug_report.yml) 提交（也可在客户端顶栏「帮助与关于 → 反馈问题」或轮次失败卡点击「反馈问题」打开预填表单）。附上 **Pamu 错误编号** 与导出的脱敏**诊断包**（`.zip`）便于快速定位问题。
- **功能建议**：在 [GitHub Discussions（Ideas）](https://github.com/Buktal/pamu/discussions/categories/ideas) 提出改进建议。

## 本地开发

需要本机已安装 **Rust**（`rust-toolchain.toml`）与 **[mise](https://mise.jdx.dev/)**（`.config/mise.toml`，统一锁定 `bun`、`node`、`tauri-cli`、`ast-grep`、`gitleaks` 等工具链）。

```sh
# 首次安装锁定工具（需将 mise shims 目录加入 PATH 或在 Shell 中启用 `mise activate`）
mise install

# 安装依赖并启动桌面端开发模式
bun install
mise run tauri:dev
```

`mise run tauri:dev` 会通过 `mise run dev:desktop` 构建 Claude 桥并启动 Vite 前端开发服务，随后拉起启用 `src-tauri/tauri.dev.conf.json`（`~/.pamu/dev`）的 Tauri Rust 宿主。

### 测试与校验

```sh
# 运行本地全量 CI 门禁（代码检查、设计令牌、结构门禁、契约同步与 TS/Rust 测试）
bun run check:all

# 或按需分项执行：
bun run build:claude
cargo test --locked --workspace
mise run contracts-build
bun test
mise run ast-grep
bun run lint
bun run build
```

- 真实 Claude CLI 端到端测试默认忽略，需手动执行：`cargo test -p pamu-adapter-claude -- --ignored`。
- 本机打包可在仓库根执行 `bun install --frozen-lockfile && mise run tauri:build`；发布、签名与坏版本撤回流程见[文档](#文档)中的发布、代码签名与坏版本撤回手册。

## 文档

- [技术文档索引](./docs/README.md) — 统一索引安装与排障指南、系统架构、ADR、协作规范、发布手册与路线图。

## 开源协议

本仓库源码基于 [Apache License 2.0](./LICENSE) 开源。

## 致谢

部分设计与工程实践参考了以下开源项目：

[T3Code](https://github.com/pingdotgg/t3code) · [ZCode](https://github.com/zai-org/ZCode) · [LoopForge](https://github.com/Tencent/LoopForge)

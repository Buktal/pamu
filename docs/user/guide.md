# 安装、Provider 配置与排障指南

Pamu Early Preview 用户手册：安装校验、首次放行、Provider 接入、自动更新、故障诊断与卸载。

## 1. 下载与安装

前往 [GitHub Releases](https://github.com/Buktal/pamu/releases/latest) 下载对应平台安装包及同版本 `SHA256SUMS`。

| 平台                      | 安装包                          | 安装方式                                                                                | 应用内更新   |
| ------------------------- | ------------------------------- | --------------------------------------------------------------------------------------- | ------------ |
| Windows x64               | `Pamu_<version>_x64-setup.exe`  | 运行 NSIS 向导（当前用户安装，支持含中文/空格路径与覆盖升级；缺 WebView2 时按提示补装） | 支持         |
| macOS Apple Silicon       | `Pamu_<version>_aarch64.dmg`    | 打开 `.dmg`，将 `Pamu.app` 拖入「应用程序」后启动                                       | 支持         |
| macOS Intel               | `Pamu_<version>_x64.dmg`        | 同上                                                                                    | 支持         |
| Ubuntu x64（`.deb`）      | `Pamu_<version>_amd64.deb`      | `sudo apt install ./Pamu_<version>_amd64.deb`（已验 Ubuntu 24.04 / 26.04 LTS）          | 手动下载新版 |
| Ubuntu x64（`.AppImage`） | `Pamu_<version>_amd64.AppImage` | `chmod +x ./Pamu_<version>_amd64.AppImage && ./Pamu_<version>_amd64.AppImage`           | 支持         |

### 校验 `SHA256SUMS`

- **Windows（PowerShell）**：`Get-FileHash .\Pamu_<version>_x64-setup.exe -Algorithm SHA256`，与 `SHA256SUMS` 对应行比对（不区分大小写）。
- **macOS（Terminal）**：`shasum -a 256 Pamu_<version>_aarch64.dmg` 或 `shasum -a 256 -c SHA256SUMS --ignore-missing`。
- **Ubuntu / Linux（Terminal）**：`sha256sum -c SHA256SUMS --ignore-missing`。

## 2. 首次运行系统放行

Early Preview 尚未启用商业 Windows Authenticode 与 macOS Developer ID / 公证证书，首次启动会触发系统提示：

- **Windows SmartScreen**：点击「**更多信息**」→「**仍要运行**」。
- **macOS Gatekeeper**（任选其一）：
  - 打开「**系统设置 → 隐私与安全性**」，点击底部 Pamu 记录旁的「**仍要打开**」；
  - 将 `Pamu.app` 放入 `/Applications` 后执行 `xattr -dr com.apple.quarantine /Applications/Pamu.app`。

> 应用内自动更新仍强制使用 **Ed25519** 公钥验签（公钥内置客户端），篡改或签名不匹配的更新包会被直接拒装。

## 3. 接入 Provider

Pamu 直接复用本机已安装并登录的 Agent CLI，不中转或转售 Token。可在首启引导页或「**设置 → Providers（智能体市场）**」管理实例。

| Provider               | 运行前提                                                              | 认证方式                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Claude Code**        | **Node.js 18.14+** 与 `claude` CLI                                    | `claude auth login` 或配置 `ANTHROPIC_API_KEY`；多实例支持独立 `CLAUDE_CONFIG_DIR`                                             |
| **Codex**              | `codex` CLI（`codex app-server`）                                     | ChatGPT 登录或 `OPENAI_API_KEY`；支持独立 `CODEX_HOME` 或 Shadow 目录                                                          |
| **Google Antigravity** | `agy` CLI（`agy acp`）                                                | 在「**设置 → Providers（智能体市场）**」实例详情选择认证方式（Google 个人 / 企业 GCP OAuth、Gemini API Key 或 Agent Platform） |
| **OpenCode 2.x**       | 仅支持 2.x；留空地址由 Pamu 托管 `opencode serve`，也可填远端 URL     | 本机通过终端登录；远端填写 URL 与 Basic Auth 密码                                                                              |
| **Pi**                 | `pi` CLI（自定义参数不可覆盖 `--mode` / `--extension` / `--session`） | 终端或实例敏感环境变量配置模型密钥                                                                                             |
| **通用 ACP**           | 官方 ACP Registry 条目，或本地 ACP 命令 + 逐行字面参数                | 由命令自行管理或使用 `agent` / `terminal` / `env_var` 标准认证                                                                 |

### 常用配置

- **原渠道命令引导**：Pamu 优先探测系统 `PATH`，不维护私有 CLI 副本；缺装、升级或卸载时直接展示官方命令（可复制或在内置终端执行）。移除实例仅删 Pamu 配置，不删本机 CLI、外部配置与历史线程。
- **多实例与加密凭据**：同一 Provider 最多可配置 64 个隔离实例。标记「敏感」的环境变量与远端密码经 OS Keyring 主密钥以 `XChaCha20Poly1305` 加密存入 `secrets.enc`，界面不回显明文。
- **自定义路径**：自动探测未命中（如版本管理器目录）时，手动填写可执行文件路径并点击「**保存并检测**」。

## 4. 自动更新

- **检查更新**：默认启动 15 秒后静默检查一次，并在应用持续运行时每 6 小时静默复查一次（可在「**设置 → 关于与诊断**」开关），发现新版仅在顶栏提示，不自动下载或重启；也可经「**帮助与关于 → 检查更新**」手动触发。
- **升级流程**（Windows NSIS、macOS `.app`、Ubuntu `.AppImage`）：在更新弹窗点击「**下载更新**」→ 通过 Ed25519 验签 → 点击「**重启并安装更新**」。若存在活跃轮次、终端、Git 写操作、Worktree 创建、检查点恢复、压缩或外部 MCP 调用，会先弹出安全退出确认并回收子进程。
- **Ubuntu `.deb`**：不支持应用内覆写。发现新版后按提示下载新版 `.deb`，执行 `sudo apt install ./Pamu_<version>_amd64.deb` 覆盖升级（需应用内更新可改用 `.AppImage`）。
- **失败保护**：断网、超时或验签失败不会修改现有安装，界面保留 `Pamu 错误编号` 与重试入口。

## 5. 排障与反馈

1. **获取版本号与 `Pamu 错误编号`**：
   - 版本号：在「**帮助与关于 → 关于 Pamu**」或「**设置 → 关于与诊断**」点击复制。
   - `Pamu 错误编号`（UUID）：见轮次失败卡、更新失败条、启动故障弹窗或「**帮助与关于 → 打开日志目录**」。
2. **离线导出 `诊断包`（`.zip`）**：
   - 打开「**帮助与关于 → 导出诊断包**」或「**设置 → 关于与诊断 → 导出诊断包**」。
   - 仅收录白名单文件：`manifest.json`、`environment.json`、`settings.redacted.json`、`providers.redacted.json`、`external_mcp.redacted.json` 与脱敏日志 `logs/*.jsonl`；**硬排除** `secrets.enc`、`agent.sqlite3*`、工作区源码与终端滚动历史。
   - 自动擦除凭据/API Key/JWT/URL 密码，主目录替换为 `~`，工作区路径替换为 `<workspace-N>`；总大小不超过 **10 MiB**（超限按时间截断旧日志）。导出后在文件管理器定位，可解压核验。
3. **提交反馈**：
   - Bug 报告：[GitHub Bug 报告表单](https://github.com/Buktal/pamu/issues/new?template=bug_report.yml)（应用内跳转仅预填版本、平台、安装形态、故障区域与可选错误编号，不含路径、用户名、凭据或正文；请手动附带 `.zip` `诊断包`）。
   - 功能建议：[GitHub Discussions · Ideas](https://github.com/Buktal/pamu/discussions/categories/ideas)。

## 6. 卸载与清理数据

任何卸载或应用内重置**绝不触碰**用户工作区与外部 CLI 目录（如 `~/.claude`、`~/.codex`），且默认保留受管 `worktrees/` 以防误删未提交代码。

- **Windows**：在「**系统设置 → 应用 → 已安装的应用**」卸载；如需清理自有数据，勾选「**删除应用数据**」（或传 `/DELETEAPPDATA`）。仅清理 `%APPDATA%\win.buktal.pamu` 与 `%LOCALAPPDATA%\win.buktal.pamu` 下自有文件，保留 `worktrees\`。
- **macOS**：完全退出后将 `/Applications/Pamu.app` 移入废纸篓；按需清理自有数据（保留 `worktrees/`）：

  ```bash
  PAMU_DATA="$HOME/Library/Application Support/win.buktal.pamu"
  rm -f "$PAMU_DATA"/agent.sqlite3* "$PAMU_DATA"/settings.json* "$PAMU_DATA"/secrets.enc "$PAMU_DATA"/running "$PAMU_DATA"/.pamu-backup-* "$PAMU_DATA"/*.tmp
  rm -rf "$PAMU_DATA"/{antigravity-tmp,attachments,backups,cache,logs,providers} \
    "$HOME/Library/Caches/win.buktal.pamu" \
    "$HOME/Library/Logs/win.buktal.pamu" \
    "$HOME/Library/WebKit/win.buktal.pamu"
  # 确认无未提交改动后再删 worktrees；按需清理钥匙串主密钥：
  # rm -rf "$PAMU_DATA/worktrees" && rmdir "$PAMU_DATA" 2>/dev/null || true
  # security delete-generic-password -s win.buktal.pamu -a master-key-v1
  ```

- **Ubuntu / Linux**：完全退出后执行 `sudo apt remove pamu`（或直接删 `.AppImage`）；按需清理 XDG 数据（保留 `worktrees/`）：

  ```bash
  PAMU_DATA="${XDG_DATA_HOME:-$HOME/.local/share}/win.buktal.pamu"
  PAMU_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/win.buktal.pamu"
  PAMU_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/win.buktal.pamu"
  rm -f "$PAMU_DATA"/agent.sqlite3* "$PAMU_DATA"/settings.json* "$PAMU_DATA"/secrets.enc "$PAMU_DATA"/running "$PAMU_DATA"/.pamu-backup-* "$PAMU_DATA"/*.tmp
  rm -rf "$PAMU_DATA"/{antigravity-tmp,attachments,backups,cache,logs,providers} "$PAMU_CONFIG" "$PAMU_CACHE"
  # 确认无未提交改动后再删 worktrees；按需清理 Secret Service 主密钥：
  # rm -rf "$PAMU_DATA/worktrees" && rmdir "$PAMU_DATA" 2>/dev/null || true
  # secret-tool clear service win.buktal.pamu username master-key-v1
  ```

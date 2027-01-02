# 本地数据与目录布局

应用标识（Bundle / Identifier）：正式版 `win.buktal.pamu`，开发版经 `tauri.dev.conf.json` 隔离为 `win.buktal.pamu.dev`（运行期统一从 Tauri 配置读取，驱动单实例锁、OS 凭据库槽位与电源断言）。业务数据统一收口在用户主目录 `~/.pamu/` 下，WebView 壳层缓存与运行态独立存放在各平台本地缓存根。

## 三平台标准目录

| 平台    | 业务数据目录（`<data_dir>`）             | WebView / 本地运行态缓存目录                                                                                                                                           |
| ------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows | `%USERPROFILE%\.pamu\data`（开发 `dev`） | `%LOCALAPPDATA%\pamu-webview`（开发 `pamu-webview-dev`；与默认 NSIS 安装目录 `%LOCALAPPDATA%\Pamu` 隔离）                                                              |
| macOS   | `~/.pamu/data`（开发 `dev`）             | `~/Library/Application Support/pamu`、`~/Library/Caches/pamu`、`~/Library/WebKit/win.buktal.pamu`（开发态 `tauri.dev.conf.json` 覆盖为 `$LOCALDATA/pamu-webview-dev`） |
| Linux   | `~/.pamu/data`（开发 `dev`）             | `${XDG_DATA_HOME:-~/.local/share}/pamu`、`${XDG_CACHE_HOME:-~/.cache}/pamu`（开发态 `tauri.dev.conf.json` 覆盖为 `$LOCALDATA/pamu-webview-dev`）                       |

日志目录统一位于 `<data_dir>/logs`（`~/.pamu/data/logs` / `~/.pamu/dev/logs`）。

## 用户数据目录清单

| 路径                                | 写入方           | 用途                                                                                                                                                          | 重置本地数据 | 卸载勾选清理 |
| ----------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------ |
| `agent.sqlite3`（含 `-wal`/`-shm`） | Rust Runtime     | 线程（含 MCP 来源与 `ON DELETE SET NULL` 父关联）、会话游标、轮次、待发追问队列、工作区、FTS5、草稿、用量、扩展覆盖与定时任务（18 张 `STRICT` 表，schema v1） | 清理         | 清理         |
| `settings.json`                     | 桌面宿主         | 非敏感桌面设置、Provider 实例、外部 MCP 元数据与本地 MCP 配置（v1）                                                                                           | 保留         | 清理         |
| `managed-skills.json`               | Rust Runtime     | 受管 `.agents/skills` 技能的内容哈希归属与跨 CLI 同步目标清单（上限 512 条）                                                                                  | 保留         | 清理         |
| `cli-path-owner.json`               | 桌面宿主（Unix） | 记录 Pamu 创建的 Unix `pamu` CLI 符号链接与目标路径归属，确保移除或卸载时不误删外部同名命令                                                                   | 保留         | 清理         |
| `secrets.enc`                       | 桌面宿主         | `XChaCha20Poly1305` 加密凭据（含代理密码、实例/外部 MCP 凭据与本地 MCP HTTP 令牌）                                                                            | 保留         | 清理         |
| `running`                           | 桌面宿主         | 运行中与异常退出检测标记                                                                                                                                      | 清理         | 清理         |
| `attachments/`                      | Rust Runtime     | 暂存与线程已认领附件                                                                                                                                          | 清理         | 清理         |
| `backups/`                          | Rust Runtime     | 恢复前 `pre-restore-*.sqlite3` 一致性安全点                                                                                                                   | 清理         | 清理         |
| `mcp-scratch/`                      | Runtime / 平台   | `0700`（Unix）非 symlink 永远为空的只读目录，承载无工作区 `pamu_ask` 零文件权限执行根目录                                                                     | 保留         | 清理         |
| `ipc/`                              | 平台层（Unix）   | `0700` 同用户 Unix Domain Socket 目录（数据目录路径超长时按同哈希回退至每 UID 临时目录；Windows 走 Named Pipe）                                               | 保留         | 清理         |
| `cache/`                            | 宿主 / Runtime   | `acp-registry.json`、`model-pricing.json`、`quota-windows.json`、`ca-bundle.pem`（启用自定义根证书时由宿主合成）                                              | 保留         | 清理         |
| `logs/`                             | 桌面宿主         | `pamu.log` 轮转 JSONL 日志（含结构化脱敏 `detail`）、`crash.log` 与 `crash.previous.log`                                                                      | 保留         | 清理         |
| `providers/` / `antigravity-tmp/`   | 适配器 / 宿主    | Provider 隔离运行态与临时目录                                                                                                                                 | 保留         | 清理         |

Windows WebView2 运行态与缓存目录独立位于 `%LOCALAPPDATA%\pamu-webview\EBWebView\`，卸载勾选清理时同步清理（保留 `~/.pamu/worktrees/` 与 `~/.pamu/dev/`）。

## 受管 Worktree 目录

默认位于用户主目录下独立于 `<data_dir>` 的 `~/.pamu/worktrees/`（可通过「设置 → 常规 → 工作副本目录」修改基准目录，固定后缀 `.pamu/worktrees`；两级布局 `<base>/.pamu/worktrees/<8-hex>/<repoName>`）。应用内重置与系统卸载默认均**保留**该目录，防止误删未提交代码。

## OS 凭据库条目

主密钥（32 字节，用于加解密 `secrets.enc`）仅存于操作系统凭据库：

| 属性               | 值                                                |
| ------------------ | ------------------------------------------------- |
| Service            | `win.buktal.pamu`（开发版 `win.buktal.pamu.dev`） |
| Account / Username | `master-key-v1`                                   |

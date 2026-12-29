# 本地数据与目录布局

应用标识（Bundle / Identifier）：`win.buktal.pamu`（经 Tauri `app.appDirectoriesOverride` 将跨平台用户数据与日志目录名覆写为 `pamu`，保留反向域名用于 Bundle 与 OS 凭据库标识）。

## 三平台标准目录

| 平台    | 数据目录（`<data_dir>`）                | 配置 / 缓存 / 日志 / WebView 目录                                                                                      |
| ------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Windows | `%APPDATA%\pamu`                        | `%APPDATA%\pamu\{logs,cache,EBWebView}`（与默认 NSIS 安装目录 `%LOCALAPPDATA%\Pamu` 隔离，避免 NTFS 大小写冲突）       |
| macOS   | `~/Library/Application Support/pamu`    | `~/Library/Caches/pamu`、`~/Library/Logs/pamu`、`~/Library/WebKit/win.buktal.pamu`（由 `CFBundleIdentifier` 决定）     |
| Linux   | `${XDG_DATA_HOME:-~/.local/share}/pamu` | `${XDG_CONFIG_HOME:-~/.config}/pamu`、`${XDG_CACHE_HOME:-~/.cache}/pamu`、`${XDG_DATA_HOME:-~/.local/share}/pamu/logs` |

## 用户数据目录清单

| 路径                                | 写入方         | 用途                                                                                   | 重置本地数据 | 卸载勾选清理 |
| ----------------------------------- | -------------- | -------------------------------------------------------------------------------------- | ------------ | ------------ |
| `agent.sqlite3`（含 `-wal`/`-shm`） | Rust Runtime   | 线程、会话游标、轮次、工作区、FTS5、草稿、用量、扩展覆盖与定时任务（17 表，schema v1） | 清理         | 清理         |
| `settings.json`                     | 桌面宿主       | 非敏感桌面设置、Provider 实例与外部 MCP 元数据（v1）                                   | 保留         | 清理         |
| `secrets.enc`                       | 桌面宿主       | `XChaCha20Poly1305` 加密凭据                                                           | 保留         | 清理         |
| `running`                           | 桌面宿主       | 运行中与异常退出检测标记                                                               | 清理         | 清理         |
| `attachments/`                      | Rust Runtime   | 暂存与线程已认领附件                                                                   | 清理         | 清理         |
| `backups/`                          | Rust Runtime   | 恢复前 `pre-restore-*.sqlite3` 一致性安全点                                            | 清理         | 清理         |
| `cache/`                            | 宿主 / Runtime | `acp-registry.json`、`model-pricing.json`、`quota-windows.json`                        | 保留         | 清理         |
| `logs/`                             | 桌面宿主       | `pamu.log` 轮转 JSONL 日志、`crash.log` 与 `crash.previous.log`                        | 保留         | 清理         |
| `EBWebView/`                        | WebView2       | Windows 桌面端内置 WebView2 运行态与缓存目录                                           | 保留         | 清理         |
| `providers/` / `antigravity-tmp/`   | 适配器 / 宿主  | Provider 隔离运行态与临时目录                                                          | 保留         | 清理         |

## 受管 Worktree 目录

默认位于用户主目录下独立于 `<data_dir>` 的 `~/.pamu/worktrees/`（可通过「设置 → 常规 → 工作副本目录」修改基准目录，固定后缀 `.pamu/worktrees`；两级布局 `<base>/.pamu/worktrees/<8-hex>/<repoName>`）。应用内重置与系统卸载默认均**保留**该目录，防止误删未提交代码。

## OS 凭据库条目

主密钥（32 字节，用于加解密 `secrets.enc`）仅存于操作系统凭据库：

| 属性               | 值                |
| ------------------ | ----------------- |
| Service            | `win.buktal.pamu` |
| Account / Username | `master-key-v1`   |

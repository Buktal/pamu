# 本地数据与目录布局

应用标识（Bundle / Identifier）：`win.buktal.pamu`。

## 三平台标准目录

| 平台    | 数据目录（`<data_dir>`）                           | 缓存 / 日志 / WebView 目录                                                                     |
| ------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Windows | `%APPDATA%\win.buktal.pamu`                        | `%LOCALAPPDATA%\win.buktal.pamu\{logs,cache,EBWebView}`                                        |
| macOS   | `~/Library/Application Support/win.buktal.pamu`    | `~/Library/{Caches,Logs,WebKit}/win.buktal.pamu`                                               |
| Linux   | `${XDG_DATA_HOME:-~/.local/share}/win.buktal.pamu` | `${XDG_CONFIG_HOME:-~/.config}/win.buktal.pamu`、`${XDG_CACHE_HOME:-~/.cache}/win.buktal.pamu` |

## 用户数据目录清单

| 路径                                | 写入方         | 用途                                                               | 重置本地数据 | 卸载勾选清理 |
| ----------------------------------- | -------------- | ------------------------------------------------------------------ | ------------ | ------------ |
| `agent.sqlite3`（含 `-wal`/`-shm`） | Rust Runtime   | 线程、轮次、工作区、FTS5、草稿、用量与扩展授权（15 表，schema v1） | 清理         | 清理         |
| `settings.json`                     | 桌面宿主       | 非敏感桌面设置、Provider 实例与外部 MCP 元数据（v1）               | 保留         | 清理         |
| `secrets.enc`                       | 桌面宿主       | `XChaCha20Poly1305` 加密凭据                                       | 保留         | 清理         |
| `running`                           | 桌面宿主       | 运行中与异常退出检测标记                                           | 清理         | 清理         |
| `attachments/`                      | Rust Runtime   | 暂存与线程已认领附件                                               | 清理         | 清理         |
| `backups/`                          | Rust Runtime   | 恢复前 `pre-restore-*.sqlite3` 一致性安全点                        | 清理         | 清理         |
| `cache/`                            | 宿主 / Runtime | `acp-registry.json`、`model-pricing.json`、`quota-windows.json`    | 保留         | 清理         |
| `logs/`                             | 桌面宿主       | `pamu.log` 轮转 JSONL 日志、`crash.log` 与 `crash.previous.log`    | 保留         | 清理         |
| `providers/` / `antigravity-tmp/`   | 适配器 / 宿主  | Provider 隔离运行态与临时目录                                      | 保留         | 清理         |
| `worktrees/`                        | Rust Runtime   | 默认受管 Worktree 根目录（`<root>/<8-hex>/<repoName>`）            | **保留**     | **默认保留** |

## OS 凭据库条目

主密钥（32 字节，用于加解密 `secrets.enc`）仅存于操作系统凭据库：

| 属性               | 值                |
| ------------------ | ----------------- |
| Service            | `win.buktal.pamu` |
| Account / Username | `master-key-v1`   |

# 快捷键与本地路径

## 键盘快捷键

来源：`apps/desktop/ui/lib/shortcuts.ts`。`Mod` 在 macOS 为 `⌘`，在 Windows / Linux 为 `Ctrl`。派发优先级：`composer > thread > global`（IME 组合态自动让位）。

| ID                       | 组合键            | 作用域     | 终端冒泡 | 作用               |
| ------------------------ | ----------------- | ---------- | -------- | ------------------ |
| `new-task`               | `Mod+N`           | `global`   | 否       | 新建线程           |
| `search-threads`         | `Mod+K`           | `global`   | 否       | 打开统一命令面板   |
| `toggle-sidebar`         | `Mod+B`           | `global`   | 是       | 切换左侧栏         |
| `toggle-side-pane`       | `Mod+Shift+E`     | `global`   | 是       | 切换右侧工作区面板 |
| `toggle-terminal`        | `Mod+J`           | `global`   | 是       | 切换底部集成终端   |
| `find-in-thread`         | `Mod+F`           | `thread`   | 否       | 线程内搜索         |
| `open-model-picker`      | `Mod+M`           | `composer` | 否       | 打开模型选择器     |
| `cycle-reasoning-effort` | `Mod+T`           | `composer` | 否       | 切换推理强度       |
| `cycle-permission-mode`  | `Mod+Shift+M`     | `composer` | 否       | 切换权限模式       |
| `zoom-in`                | `Mod+=` / `Mod++` | `global`   | 是       | 放大界面           |
| `zoom-out`               | `Mod+-`           | `global`   | 是       | 缩小界面           |
| `zoom-reset`             | `Mod+0`           | `global`   | 是       | 重置缩放（100%）   |
| `open-settings`          | `Mod+,`           | `global`   | 是       | 打开设置           |
| `quit-app`               | `Mod+Q`           | `global`   | 是       | 退出应用           |
| `close-view`             | `Esc`             | `global`   | 否       | 关闭当前弹窗或视图 |

## 本地数据目录

应用标识：`win.buktal.pamu`。

| 平台    | 数据目录                                           | 缓存 / 日志 / WebView 目录                                                                     |
| ------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Windows | `%APPDATA%\win.buktal.pamu`                        | `%LOCALAPPDATA%\win.buktal.pamu\{logs,cache,EBWebView}`                                        |
| macOS   | `~/Library/Application Support/win.buktal.pamu`    | `~/Library/{Caches,Logs,WebKit}/win.buktal.pamu`                                               |
| Linux   | `${XDG_DATA_HOME:-~/.local/share}/win.buktal.pamu` | `${XDG_CONFIG_HOME:-~/.config}/win.buktal.pamu`、`${XDG_CACHE_HOME:-~/.cache}/win.buktal.pamu` |

## 数据目录内容

| 路径                                | 写入方         | 用途                                                               | 卸载/重置默认行为              |
| ----------------------------------- | -------------- | ------------------------------------------------------------------ | ------------------------------ |
| `agent.sqlite3`（含 `-wal`/`-shm`） | Rust Runtime   | 线程、轮次、工作区、FTS5、草稿、用量与扩展授权（15 表，schema v1） | 清理                           |
| `settings.json`                     | 桌面宿主       | 非敏感桌面设置、Provider 实例与外部 MCP 元数据（v1）               | 重置本地数据保留；卸载勾选清理 |
| `secrets.enc`                       | 桌面宿主       | `XChaCha20Poly1305` 加密凭据（主密钥存于 OS Keyring）              | 重置凭据库或卸载勾选清理       |
| `running`                           | 桌面宿主       | 运行中标记                                                         | 清理                           |
| `attachments/`                      | Rust Runtime   | 暂存与线程已认领附件                                               | 清理                           |
| `backups/`                          | Rust Runtime   | 恢复前 `pre-restore-*.sqlite3` 一致性安全点                        | 清理                           |
| `cache/`                            | 宿主 / Runtime | `acp-registry.json`、`model-pricing.json`、`quota-windows.json`    | 卸载勾选清理                   |
| `logs/`                             | 桌面宿主       | `pamu.log` 轮转 JSONL 日志、`crash.log` 与 `crash.previous.log`    | 卸载勾选清理                   |
| `providers/` / `antigravity-tmp/`   | 适配器 / 宿主  | Provider 隔离运行态与临时目录                                      | 卸载勾选清理                   |
| `worktrees/`                        | Rust Runtime   | 默认受管 Worktree 根目录（`<root>/<8-hex>/<repoName>`）            | **默认保留**                   |

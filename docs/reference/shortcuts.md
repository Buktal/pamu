# 键盘快捷键

来源：`apps/desktop/ui/lib/shortcuts.ts`（`APP_SHORTCUTS`）。

## 派发规则

- **`Mod` 映射**：macOS 为 `⌘`，Windows / Linux 为 `Ctrl`。
- **作用域优先级**：`composer > thread > global`，同作用域按 LIFO 派发。
- **自定义偏好**：支持在「设置 → 键盘快捷键」中切换对话发送键偏好（`composerSendKey`：`mod_enter` | `enter`）并对非锁定快捷键录制单键覆写（`shortcutOverrides`，前后端同步校验规则见 `apps/desktop/src-tauri/src/host_store/settings_shortcuts.rs`）；仅 `close-view`（`Esc`）锁定不可覆写；保留 `Mod+C`/`Mod+V`/`Mod+X`/`Mod+A`/`Mod+Z`/`Mod+W`、`Alt+F4` 及非退出项的 `Mod+Q`，保留无 `Alt` 的 `F1`–`F12`，并拒绝重复绑定。
- **冲突保护与跨平台语义**：输入法组合态（`isComposing` / `keyCode === 229`）自动让位；位于 `inert` 祖先容器内的作用域快捷键自动跳过（防止全视图侧面板下按 `Esc` 误中止隐藏主线程）；macOS 对 `Option` 组合键启用物理 `event.code` 回退以正确识别 `Cmd+Option+<letter>`，原生菜单加速器随 `shortcutOverrides` 动态重建并在录制期间暂停；除 `zoom-in` / `zoom-out` 外忽略按住连发（`event.repeat`）；模态框打开时按模态门控限制触发；「终端冒泡」按实际生效按键组合与平台判定（macOS 使用 `⌘` 与终端 `Ctrl` 序列隔离；Windows / Linux 避开裸功能键与纯 `Ctrl+<a-z>` / `Ctrl+[\]^_` 等 TTY 控制序列）；Windows 为 `quit-app` 提供默认 `Ctrl+Shift+Q` 显式键盘退出路径（开启 `closeToTray` 后 `Alt+F4` 遵循窗口关闭最小化到托盘，仍可通过 `Ctrl+Shift+Q` 或自定义覆写直接退出），Linux 保留全局 `Ctrl+Q`（默认不从终端冒泡）。

## 快捷键清单（21 项）

| ID                            | 组合键                             | 作用域     | 终端冒泡                            | 作用                                             |
| ----------------------------- | ---------------------------------- | ---------- | ----------------------------------- | ------------------------------------------------ |
| `new-thread`                  | `Mod+N`                            | `global`   | 否                                  | 新建线程                                         |
| `search-threads`              | `Mod+K`                            | `global`   | 否                                  | 打开统一命令面板                                 |
| `previous-thread`             | `Mod+Alt+ArrowUp`                  | `global`   | 否                                  | 切换到上一条活跃线程                             |
| `next-thread`                 | `Mod+Alt+ArrowDown`                | `global`   | 否                                  | 切换到下一条活跃线程                             |
| `navigate-thread-back`        | `Mod+[`                            | `global`   | 否                                  | 返回上一访问线程（Win/Linux 保留 TTY Esc）       |
| `navigate-thread-forward`     | `Mod+]`                            | `global`   | 否                                  | 前进到下一访问线程                               |
| `toggle-sidebar`              | `Mod+B`                            | `global`   | 仅 macOS                            | 切换左侧栏（Win/Linux 留给 TTY）                 |
| `toggle-side-pane`            | `Mod+Shift+E`                      | `global`   | 是                                  | 切换右侧工作区面板                               |
| `reopen-closed-side-pane-tab` | `Mod+Shift+T`                      | `global`   | 是                                  | 恢复最近关闭的右侧面板页签                       |
| `toggle-terminal`             | `Mod+J`                            | `global`   | 仅 macOS                            | 切换底部集成终端（Win/Linux 留给 TTY）           |
| `find-in-thread`              | `Mod+F`                            | `thread`   | 否                                  | 线程内搜索                                       |
| `open-model-picker`           | `Mod+/`                            | `composer` | 否                                  | 打开模型选择器                                   |
| `cycle-reasoning-effort`      | `Mod+T`                            | `composer` | 否                                  | 切换推理强度                                     |
| `cycle-permission-mode`       | `Mod+Shift+M`                      | `composer` | 否                                  | 切换权限模式                                     |
| `zoom-in`                     | `Mod+=` / `Mod++`                  | `global`   | 是                                  | 放大界面                                         |
| `zoom-out`                    | `Mod+-`                            | `global`   | 是                                  | 缩小界面                                         |
| `zoom-reset`                  | `Mod+0`                            | `global`   | 是                                  | 重置缩放（100%）                                 |
| `open-settings`               | `Mod+,`                            | `global`   | 是                                  | 打开设置                                         |
| `quit-app`                    | `Mod+Q`（Windows：`Ctrl+Shift+Q`） | `global`   | macOS / Windows（按生效组合键判定） | 退出应用（Windows 开启关闭到托盘时仍可直接退出） |
| `close-view`                  | `Esc`                              | `global`   | 否                                  | 关闭当前弹窗或视图                               |
| `submit-diff-review`          | `Mod+Enter`                        | `thread`   | 否                                  | 批量提交差异行内评审意见                         |

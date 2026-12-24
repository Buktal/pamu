# 键盘快捷键

来源：`apps/desktop/ui/lib/shortcuts.ts`（`APP_SHORTCUTS`）。

## 派发规则

- **`Mod` 映射**：macOS 为 `⌘`，Windows / Linux 为 `Ctrl`。
- **作用域优先级**：`composer > thread > global`，同作用域按 LIFO 派发。
- **冲突保护**：输入法组合态（`isComposing` / `keyCode === 229`）自动让位；模态框打开时按模态门控限制触发；「终端冒泡」标为「是」的快捷键在集成终端聚焦时仍会穿透至全局处理。

## 快捷键清单（15 项）

| ID                       | 组合键            | 作用域     | 终端冒泡 | 作用               |
| ------------------------ | ----------------- | ---------- | -------- | ------------------ |
| `new-thread`             | `Mod+N`           | `global`   | 否       | 新建线程           |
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

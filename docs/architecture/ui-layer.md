# 桌面 UI 层架构

## 总览

```mermaid
flowchart TD
    Shell["features/shell 组合根"] --> Feature["features 其余 7 个垂直业务域"]
    Feature --> Composition["components 组合组件"]
    Feature --> State["state 壳层领域态"]
    Feature --> Projection["agent/projection 只读投影"]
    Composition --> Primitive["components/ui shadcn 原语"]
    Feature --> Agent["agent 唯一后端入口 (bridge.ts)"]
    State --> Agent
    Agent --> Contracts["@pamu/contracts"]
    Agent -->|"Tauri IPC & Events"| Runtime["Tauri 宿主 / Rust Agent Runtime"]
```

前端采用单桌面壳架构，围绕三条核心边界组织：

1. **后端调用单点收口**：业务组件仅通过 `apps/desktop/ui/agent/` 访问桌面宿主与 Rust Runtime，`ui/agent/bridge.ts` 是 `@tauri-apps/api/*` 在前端的唯一导入点。
2. **状态按来源与生命周期分层**：外部订阅投影、请求-响应查询、跨特性壳层领域态与局部 UI 临时态四层分离，单向依赖；`ui/features/` 严禁跨业务域平级互导。
3. **组件三层物理隔离**：生成原语（`components/ui/`）、手写组合与深模块（`components/`）、8 个垂直切分业务域（`features/`），辅以独立测试树（`apps/desktop/test/`）。

## 技术选型与安全边界

- **独立第一方实现与许可边界**：工作台外壳、输入框、审批/问答卡、统一命令面板、模型选择、用量统计与设置界面均基于公共基础控件独立设计与实现，严禁复用任何 AGPL-3.0 或其附加例外条款源码。
- **核心 UI 与工具栈**：
  - **控件、样式与图标**：采用 `base-nova` 风格 shadcn/ui + `@base-ui/react`（含 `@base-ui/react/toast` 全局提示队列、`@base-ui/react/preview-card` 悬停预览卡与无 `cmdk` 的统一 `Mod+K` 命令面板 Dialog）、Tailwind CSS v4（`@tailwindcss/vite`）、`class-variance-authority`（CVA）、`tw-animate-css`、直接从 `"cn"` 包导入的 `cn()`（`apps/desktop/ui/lib/utils.ts` 仅保留重导出以兼容 shadcn CLI 别名）、`lucide-react` 界面图标（根部统一 `LucideProvider` `strokeWidth={1.5}` 与 `createLucideIcon` 专用窗口/面板状态图标）、`material-icon-theme` 文件树图标、操作系统原生无衬线界面字体栈 + `Fontsource` 本地可变字体（`JetBrains Mono` 辅以显式 CJK 无衬线回退、`Source Serif 4` 品牌字）、`motion`（`motion/react` + 根部 `MotionConfig reducedMotion="user"`）以及 `i18next` / `react-i18next` + `Intl`。
  - **输入与内容渲染**：消息输入采用 `Lexical` 纯文本与历史扩展及自定义引用/技能节点（含中文 IME 组合态防误触修正，确保全角顿号与斜杠命令不冲突）；只读回复采用 `streamdown` + 显式静态 Markdown 插件配置（关闭单波浪线删除线）+ `@streamdown/cjk` + `@streamdown/math`（`katex`）+ `remark-breaks` + 独立 Web Worker 驱动的 `shiki` 代码高亮（`ui/components/markdown/shikiWorker.ts`）+ 按需懒加载 `@streamdown/mermaid`；Diff 视图与检查点差异采用共享 `@pierre/diffs` Shiki Worker 池（仅保留主流语言包、2–6 Worker、30 秒空闲回收，高行数降级纯文本）及 **200 条** LRU 缓存；工具输出消费 Rust `vte` 结构化 ANSI span 渲染，不再引入前端 ANSI 解析包。
  - **虚拟化、分栏、树、预览、终端与图表**：消息时间线按每轮虚拟行采用 `@tanstack/react-virtual` 卸载式虚拟化（配套交付 `Mod+F` 线程内搜索 `ThreadSearchBar.tsx`）；窗格分栏采用 `react-resizable-panels`（shadcn Resizable）；文件树采用 `@tanstack/react-virtual` + 原生 ARIA `role="tree"`；代码预览统一只读（内置编辑器已退役，编辑操作一键交给 `preferredExternalEditor`）；集成终端采用 `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links` + `@xterm/addon-search` + `@xterm/addon-unicode11`（支持终端内搜索、`:line:col` 路径点击跳转只读预览或外部 IDE、选区一键引用至输入框与水平/垂直分屏，保持默认渲染器）；用量趋势图采用 `React.lazy` 懒加载的 shadcn 官方图表库 `recharts`。
  - **请求、表单与边界校验**：可重取异步列表使用 `@tanstack/react-query`；Provider 与多实例配置采用 `features/providers/config/driverFieldSchema.ts` 声明式字段 schema + 一等 API Key / Base URL / 端点预设面板（双向映射至加密环境变量行），不引入第三方表单运行时库；外部输入在边界集中校验。
- **Markdown 与 SVG 渲染安全规则（`apps/desktop/ui/components/markdown/markdownSafety.ts`）**：`escapeRawHtmlRemarkPlugin` 将所有原始 HTML mdast 节点降级为纯文本；`classifyExternalUrl` 将外链协议严格限制为 `http:`、`https:` 与 `mailto:`；`classifyMarkdownImageSource` 将外部 `http:`/`https:` 图片收敛为防静默拉取占位卡，阻断内联 `<svg>` 与不安全 `data:`/`file:` URL（仅放行安全位图 base64 `data:image/*` 与 `blob:`）。工作区独立 `.svg` 文件只读预览编码为 base64 `<img>` 展示，不注入内联 SVG DOM。

## 后端边界（`ui/agent/`）

- **单一类型化桥接**：`ui/agent/bridge.ts`（`invokeCommand` / `listenEvent`）是 `@tauri-apps/api/*` 在前端的唯一导入点，单点将全部 `invoke` 拒绝解码为带稳定 `命令失败码` 与 `Pamu 错误编号` 的 `CommandFailure`（`errors.ts`）。`transport.ts` 仅依赖 `@pamu/contracts` 定义 `AgentTransport`、`ShellTransport` 与 `DesktopTransport`；各领域入口（`client.ts`、`workspaceClient.ts`、`shell.ts`、`marketplace.ts`、`extensions.ts`、`usage.ts`、`antigravityAuth.ts`、`startup.ts`）经类型化契约调用，纯桌面设置模型沉淀于 `desktopSettingsModel.ts`。非桌面环境在最外层拦截提示，自动化测试与内存 Tauri 桩全部隔离于 `apps/desktop/test/`（`support/transportHarness.ts` 与 `support/fakeTauriBridge.ts`）。
- **跨语言契约单源**：Runtime 与宿主 DTO、容量常量及事件名统一由 Rust 经 `ts-rs` 生成至 `@pamu/contracts`（`packages/contracts/`），前端不手写镜像契约；失败提示经 `ui/i18n/` 按 `命令失败码` 本地化渲染。

## 状态分层与运行期调度

| 层次       | 承载内容                                                                                                                      | 落点                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 订阅投影   | 线程快照、增量事件、全局轻量线程活动状态、线程时间线、动态协商能力、工作区/Git 监听变更及自动更新状态事件                     | `ui/agent/projection/`（`zustand` 只读投影 store）与事件订阅桥  |
| 请求响应   | Provider 实例探测、模型与斜杠命令目录、工作区与线程列表、用量与运行状态报表                                                   | `@tanstack/react-query`（缓存键按 `instanceId` 与配置指纹隔离） |
| 壳层领域态 | Toast 队列、视图/工作区/线程导航、桌面设置与系统主题/缩放同步、面板布局、统一模态作用域、草稿缓存、工作台同步信号与活跃线程态 | `ui/state/` 独立领域 store（零反向依赖 `features/`）            |
| UI 临时态  | 按 `ExecutionRoot` 隔离的只读文件预览标签/缓存、Git 变更与 Diff LRU 缓存、终端标签分桶、PR 缓存及弹窗局部交互态               | `features/*` 领域 store 或组件局部 state                        |

- **投影 store 纪律（`ui/agent/projection/`）**：唯一写入方为订阅回调，UI 只读；快照到达时整体替换，不与旧状态合并；增量仅在线程 `seq` 严格衔接时应用，断档立即重拉快照；内部隐藏分页动作实现（`historyActions.ts`）。
- **壳层状态与作用域快捷键**：
  - `ui/state/` 收口全部跨特性壳层状态：`toast.ts`（`@base-ui/react/toast` 全局提示队列，含启动前缓冲队列与可选操作按钮如 Worktree 设置命令一键运行）、`navigationStore.ts`、`settingsStore.ts`、`layoutStore.ts`、`dialogStore.ts`（`useModalScope` / `registerModalPredicate` / `isBlockingModalOpen` 唯一模态拦截源，零 DOM 嗅探）、`draftStore.ts`（64 线程 LRU / 256 KiB UTF-8 与 SQLite `composer_drafts` 同步）、`threadNavigationStore.ts`（`openSearchHit` 单调用原子跳转）、`threadActivityStore.ts`（消费独立于单活跃正文订阅的全局轻量线程活动流，驱动切离后的侧栏运行中/待审批/未读完成实时状态圆点与失焦系统通知）、`workbenchSyncStore.ts`（替代全局可变回调注册表，协调跨区动作如在终端运行命令与刷新目录）、`lifecycleStore.ts`、`workspaceQueries.ts` 与 `bugReport.ts`。
  - `ui/lib/shortcuts.ts` 为全应用唯一 `window` `keydown` 注册与分发中枢，按作用域优先级（`composer > thread > global`）与 LIFO 顺序派发，统一处理中文 IME 组合态让步（`isComposing || keyCode === 229`）、缩放快捷键（`Mod+=`/`Mod+-`/`Mod+0`）、统一命令面板（`Mod+K`）与模态门控；终端冒泡快捷键集合由同一注册表派生。
  - `features/shell/lifecycle/shellRuntime.ts` 托管启动水合、宿主事件订阅、快捷键绑定与模态谓词注册，使 `App.tsx` 保持纯布局装配与视图挂载。
- **跨特性无头编排与横切不变量**：
  - **时间线视口与日常对话闭环**：`features/threads/` 封装每轮虚拟化时间线视口控制器、`Mod+F` 线程内搜索、单轮用户/助手 Markdown 复制按钮、空输入区 `↑/↓` 提示历史回溯、历史用户轮次编辑并重发、流式有界待发队列（上限 64 线程 × 16 条，支持编辑放回输入框、重排与失败无损回弹）、Lexical 输入与 `$` 启用技能补全（自动过滤 `disabledUserSkills` 与工作区级禁用的 `WorkspaceExtensionKind::Skill`）、附件拖放、检查点恢复预览、`SwitchStrip` / `HandoffDivider` 与单层轻量折叠子 Agent 摘要卡片（支持原生取消者提供行内停止）。
  - **统一命令面板与导航**：`features/shell/sidebar/` 提供基于 `@base-ui/react` Dialog 的统一 `Mod+K` 命令面板（聚合快捷动作、工作区切换、设置分区跳转、最近/FTS5 线程检索与当前工作区文件搜索并支持在 Files 面板揭示预览，输入 `>` 进入纯命令过滤模式）及线程实时状态圆点；`features/shell/home/` 提供按工作区隔离的默认实例/模型/权限预设配置。
  - **按 `ExecutionRoot` 分桶隔离（`ui/lib/executionRoot.ts`）**：以当前激活线程（首页草稿态取激活工作区主目录）派生单一 `ExecutionRootTarget`，同步切换只读文件树（`@tanstack/react-virtual` + ARIA `role="tree"`，单目录上限 **2,000** 项）与 ripgrep 跨文件搜索面板、只读预览标签缓存（全局上限 **64** 标签 / **32 MiB** LRU）、Changes 面板高频本地 Git 工具栏（暂存/取消暂存、丢弃、Stash Push/Pop、Fetch、Pull、提交、分支与受控推送，`writeLeaseStore` 在活跃写租约期间互斥锁定）、受管 Worktree 管理（含可选合并分支清理与基于 `workspace_extension_trust` SHA-256 摘要校验的 `.pamu/worktree-setup.json` 终端信任与运行确认）、底部集成终端抽屉（每执行根目录 **4** 标签、全局 **8** 活跃 PTY、抽屉高度 `18%–70%`）、PR 视图（**32** 桶 LRU）与扩展授权视图（含工作区及白名单用户全局规则/技能的外部编辑器打开），并按 `(workspaceId, executionRootKey)` 过滤外部变更监听事件（文件监听上限 `MAX_WATCHED_DIRS = 64`）。
  - **统一退出与存储启动边界**：`components/task-confirmation/` 统一渲染退出、更新重启、快照恢复与重置的任务摘要、确认按钮和忙碌锁定，直接消费完整 `RuntimeExitSummary`，不导入业务域。启动存储失败由宿主原生弹窗在创建 WebView 前处理，主界面不维护排障状态或启动恢复 IPC。

## 组件组织

| 目录                 | 职责                                                                                                                                                                                                                                                                                                                                       | 写入方           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `ui/components/ui/`  | shadcn CLI 生成的基础组件（`base-nova`，已纳入 `biome.json` 排除范围；增改删仅经 CLI）                                                                                                                                                                                                                                                     | 仅 `bunx shadcn` |
| `ui/components/`     | 跨 feature 组合组件（`AppToaster`、`BrandMark`、`Button`、`ClosableTabs`、`Overlays`、`ConfirmDialog`、`StatusAlert`、`EmptyState`、`SegmentedControl`、`StatusBadge`、`FormField`、`ToggleSwitch`、`VersionCopyButton`、`WindowControls`）及窄门面深模块 `code-view/`、`file-icon/`、`markdown/`、`task-confirmation/`、`thread-dialogs/` | 手写             |
| `ui/features/<域>/`  | 8 个垂直业务域（`extensions`、`providers`、`settings`、`shell`、`terminal`、`threads`、`usage`、`workspace`），`shell/` 为组合根，严禁跨业务域平级互导；超限域按独立子职责垂直拆分（嵌套 ≤ 2 层，单目录 ≤ 15 文件）                                                                                                                        | 手写             |
| `ui/i18n/`           | 顶层国际化聚合模块（`bundle.ts`、`errors.ts`、`errorMessage.ts`、`runtime.ts`、`index.ts`），汇聚各域词条并切断底层反向导入                                                                                                                                                                                                                | 手写             |
| `ui/state/`          | 跨 feature 壳层领域 store（12 个独立模块 + `index.ts`），由 `scripts/check-structure.mjs` 强制零反向导入 `features/`、`components/` 与 `i18n/`                                                                                                                                                                                             | 手写             |
| `ui/lib/`            | `cn()` 类名出口、作用域快捷键注册表、共享 `queryClient`、`executionRoot`、主题、格式化与纯通用工具，由 `scripts/check-structure.mjs` 强制零反向导入 `features/`、`components/` 与 `i18n/`                                                                                                                                                  | 手写             |
| `apps/desktop/test/` | 前端自动化测试及测试注入桩、内存 Tauri 桥接桩与状态重置工具（`test/support/`），与 `ui/` 物理隔离并由 `scripts/check-structure.mjs` 守护                                                                                                                                                                                                   | 手写             |

## 样式与令牌

- `apps/desktop/ui/App.css` 是语义色、绑定 `--ui-font-size` 的 Tailwind v4 受控字阶（`--text-xs`–`--text-3xl`）、Provider 语义色标（`--provider-accent-*`）、6 色图表序列与 5 级蓝色年度热力图令牌、Git 状态语义色（`--git-added` / `--git-modified` / `--git-deleted`）、集成终端浅/深 16 ANSI 语义令牌（`--terminal-*`，通过 `MutationObserver` 监听根节点 `.dark` 类切换实时刷新 xterm 与 CodeView 主题）及默认字号的唯一变量来源；纯动效关键帧与交互过渡类拆分至 `apps/desktop/ui/motion.css`（零自定义变量声明）。
- 变体定义使用 CVA，条件类名合并一律直接 `import { cn } from "cn"`（`ui/lib/utils.ts` 仅保留重导出以兼容 shadcn CLI 别名）；组件禁止引入裸色值或未登记的 Tailwind 调色板类，遵循设计系统规范并由 `scripts/check-design-tokens.mjs`（`bun run check:design`）与 `bun run check:ci` 自动校验。

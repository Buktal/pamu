# 桌面 UI 层架构

## 总览

```mermaid
flowchart TD
    Feature["features 业务界面"] --> Composition["components 组合组件"]
    Feature --> State["state 壳层领域态"]
    Feature --> Projection["agent/projection 只读投影"]
    Composition --> Primitive["components/ui shadcn 原语"]
    Feature --> Agent["agent 唯一后端入口"]
    State --> Agent
    Agent --> Contracts["@pamu/contracts"]
    Agent -->|"Tauri IPC & Events"| Runtime["Tauri 宿主 / Rust Agent Runtime"]
```

前端采用单桌面壳架构，围绕三条核心边界组织：

1. **后端调用单点收口**：业务组件仅通过 `apps/desktop/ui/agent/` 访问桌面宿主与 Rust Runtime，严禁直接导入 `@tauri-apps/api/*`。
2. **状态按来源与生命周期分层**：外部订阅投影、请求-响应查询、跨特性壳层领域态与局部 UI 临时态四层分离，单向依赖。
3. **组件三层物理隔离**：生成原语（`components/ui/`）、手写组合与深模块（`components/`）、垂直切分业务域（`features/`），辅以独立测试树（`apps/desktop/test/`）。

## 技术选型与安全边界

- **独立第一方实现与许可边界**：工作台外壳、输入框、审批卡、模型选择、用量统计与设置界面均基于公共基础控件独立设计与实现，严禁复用任何 AGPL-3.0 或其附加例外条款（如 `affectUI`）源码。
- **核心 UI 与工具栈**：
  - **控件、样式与图标**：采用 `base-nova` 风格 shadcn/ui + `@base-ui/react`、Tailwind CSS v4（`@tailwindcss/vite`）、`class-variance-authority`（CVA）、`tw-animate-css`、本地唯一类名合并出口 `cn()`（`apps/desktop/ui/lib/utils.ts`）、`lucide-react` 界面图标、`material-icon-theme` 文件树图标、`Fontsource` 本地可变字体（Inter、JetBrains Mono、Source Serif 4）与平台中文字体栈、`motion`（`motion/react`）以及 `i18next` / `react-i18next` + `Intl`（日期区间按需引入 `date-fns` / `@internationalized/date`）。
  - **输入与内容渲染**：消息输入采用 `Lexical` 纯文本与历史扩展及自定义引用/技能节点；只读回复采用 `streamdown` + `@streamdown/cjk` + `@streamdown/math`（`katex`）+ `remark-breaks`；代码块高亮由 `apps/desktop/ui/components/markdown/shikiHighlighter.ts` 封装 `Shiki 4` 双主题（`github-light` / `github-dark`）按需加载并维护 **200 条**上界的 `ShikiHighlightCache` LRU 缓存；工具输出采用 `ansi-to-react`。
  - **虚拟化、分栏、树、编辑器、Diff 与终端**：消息时间线与长列表采用 `@tanstack/react-virtual`（第一天即启用卸载式虚拟化，配套交付 `Mod+F` 线程内搜索 `ThreadSearchBar.tsx` 弥补已卸载 DOM 不可被浏览器原生查找命中的限制）；窗格分栏采用 `react-resizable-panels`（shadcn Resizable）；文件树采用 `react-aria-components` `<Tree>` 与虚拟化布局；文件编辑按需 `React.lazy` 加载 `CodeMirror 6`（含 `@codemirror/language-data`），避免侵入首屏主包；代码预览与 Diff 统一采用 `@pierre/diffs` `<CodeView>`；集成终端采用 `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links`（保持默认渲染器，未出现实测帧率瓶颈前不启用 WebGL 插件）；设置页趋势图按需懒加载 `recharts` 独立分包；工作流视图按需接入 `@xyflow/react`。
  - **防抖、请求、表单与边界校验**：搜索防抖统一使用 `es-toolkit` `debounce`（配合 `.cancel()` 与请求序号防乱序）；可重取异步列表使用 `@tanstack/react-query`；Provider 与多实例配置采用 `features/providers/config/driverFieldSchema.ts` 声明式字段 schema 定义渲染与校验，不引入第三方表单运行时库；外部输入采用集中手写类型守卫（多边界重复结构按需引入 Zod）。
- **Markdown 与 SVG 渲染安全规则（`apps/desktop/ui/components/markdown/markdownSafety.ts`）**：`escapeRawHtmlRemarkPlugin` 将所有原始 HTML mdast 节点降级为纯文本；`classifyExternalUrl` 将外链协议严格限制为 `http:`、`https:` 与 `mailto:`；`classifyMarkdownImageSource` 将外部 `http:`/`https:` 图片收敛为防静默拉取占位卡，阻断内联 `<svg>` 与不安全 `data:`/`file:` URL（仅放行安全位图 base64 `data:image/*` 与 `blob:`）。工作区独立 `.svg` 文件预览经 `features/workspace-pane/file-preview/filePreviewModel.ts` 与 `WorkspaceFilePreviewBody.tsx` 编码为 base64 `<img>` 展示，不注入内联 SVG DOM。

## 后端边界（`ui/agent/`）

- **唯一 Tauri 桥接与分片适配**：`ui/agent/tauri/bridge.ts` 是 `@tauri-apps/api/*` 在前端的唯一导入点，通过 `createBridgeInvoker` 单点将全部 `invoke` 拒绝解码为带稳定 `命令失败码` 与 `Pamu 错误编号` 的 `CommandFailure`；`eventGuards.ts` 在订阅边界校验事件载荷。`tauri/desktopAdapter.ts` 组合 Runtime 命令分片（`tauri/runtime/index.ts` 汇聚 13 个 `*Commands.ts` 分片：`attachment`、`checkpoint`、`extensions`、`git`、`provider`、`pullRequest`、`sessionOps`、`terminal`、`thread`、`turn`、`usage`、`workspaceFile`、`worktree`，以及 `terminalAckBatcher.ts`）与宿主命令分片（`tauri/host/index.ts` 汇聚 11 个 `*Commands.ts` 分片：`appLifecycle`、`auth`、`dataRecovery`、`dialog`、`extensions`、`hostSystem`、`installer`、`marketplace`、`settings`、`updater`、`window`）。
- **无环入口与测试隔离**：`transport.ts` 仅依赖 `@pamu/contracts` 定义 `AgentTransport`、`ShellTransport` 与 `DesktopTransport`；`desktop.ts` 一次绑定生产适配器并通过实时委托代理暴露，各领域入口（`client.ts`、`shell.ts`、`installer.ts`、`marketplace.ts`、`extensions.ts`、`usage.ts`、`antigravityAuth.ts`、`startup.ts`）直接解构绑定而不重复声明签名，纯桌面设置模型沉淀于 `desktopSettingsModel.ts`。非桌面环境在最外层拦截提示，自动化测试与可注入桩全部隔离于 `apps/desktop/test/`（`support/transportHarness.ts` 与 `support/fakeTauriBridge.ts`）。
- **跨语言契约单源**：Runtime 与宿主 DTO、容量常量及事件名统一由 Rust 经 `ts-rs` 生成至 `@pamu/contracts`（`packages/contracts/`），前端不手写镜像契约；失败提示经 `ui/i18n/` 按 `命令失败码` 本地化渲染。

## 状态分层与运行期调度

| 层次       | 承载内容                                                                                                        | 落点                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 订阅投影   | 线程快照、增量事件、线程时间线、动态协商能力、工作区/Git 监听变更及自动更新状态事件                             | `ui/agent/projection/`（`zustand` 只读投影 store）与事件订阅桥  |
| 请求响应   | Provider 实例探测、安装计划、模型与斜杠命令目录、工作区与线程列表、用量报表                                     | `@tanstack/react-query`（缓存键按 `instanceId` 与配置指纹隔离） |
| 壳层领域态 | 提示横幅、视图/工作区/线程导航、桌面设置与系统主题同步、面板布局、统一模态作用域、有界草稿缓存与单调用搜索跳转  | `ui/state/` 独立领域 store（零反向依赖 `features/`）            |
| UI 临时态  | 按 `ExecutionRoot` 隔离的多文件标签/编辑缓冲、Git 变更与 Diff LRU 缓存、终端标签分桶、PR 缓存及弹窗局部交互状态 | `features/*` 领域 store 或组件局部 state                        |

- **投影 store 纪律（`ui/agent/projection/`）**：唯一写入方为订阅回调，UI 只读；快照到达时整体替换，不与旧状态合并；增量仅在线程 `seq` 严格衔接时应用，断档立即重拉快照；内部隐藏分页动作实现（`historyActions.ts`）。
- **壳层状态与作用域快捷键**：
  - `ui/state/` 拆分为 `noticeStore`、`navigationStore`、`settingsStore`、`layoutStore`、`dialogStore`（以 `useModalScope` / `registerModalPredicate` / `isBlockingModalOpen` 作为唯一模态拦截源，零 DOM 嗅探）、`draftStore`（64 线程 LRU / 256 KiB UTF-8 草稿内存上限）与 `threadNavigationStore`（`openSearchHit` 单调用原子跳转）。
  - `ui/lib/shortcuts.ts` 为全应用唯一 `window` `keydown` 注册与分发中枢，按作用域优先级（`editor > composer > thread > global`）与 LIFO 顺序派发，统一处理中文 IME 组合态让步（`isComposing || keyCode === 229`）与模态门控；终端冒泡快捷键集合由同一注册表派生。
  - `features/shell/lifecycle/shellRuntime.ts` 托管启动水合、宿主事件订阅、快捷键绑定与模态谓词注册，使 `App.tsx` 保持纯布局装配与视图挂载。
- **跨特性无头编排与横切不变量**：
  - **时间线视口与搜索**：`features/threads/timeline/timelineViewportController.ts` 经可注入 `TimelineViewportPort` 编排贴底跟随、切线程滚动恢复、历史前插高度补偿、锚定跳转与 `Mod+F` 搜索跳转（与 `components/markdown/markdownFindHighlight.ts` 及 `scrollAnchor.ts` 协同）。
  - **输入与提交流水线**：`features/threads/submission/threadActivityModel.ts` 与 `turnSubmission.ts` 统一派生输入区阶段与提交/重试/恢复守卫；`features/composer/ComposerTray.tsx` 与 `composerDropRouter.ts` 收口输入托盘（Lexical 编辑器、`$` 技能补全、附件与 Tauri/HTML5 拖放边界）。
  - **按 `ExecutionRoot` 分桶隔离（`ui/lib/executionRoot.ts`）**：以当前激活线程（首页草稿态取激活工作区主目录）派生单一 `ExecutionRootTarget`，同步切换文件树（`<Tree>` 单目录上限 **2,000** 项）、`fileEditorStore`（单文件编辑上限 **2 MiB**、每执行根目录上限 **16** 标签 / **16 MiB** 未保存缓冲预算）、`workspaceGitStore`、`writeLeaseStore`（当前执行根目录活跃写租约禁用本地 Git 写操作）、底部集成终端抽屉（每执行根目录 **4** 标签、全局 **8** 活跃 PTY、抽屉高度 `18%–70%`）、`pullRequestStore`（**32** 桶 LRU）与扩展授权视图，并按 `(workspaceId, executionRootKey)` 过滤外部变更监听事件（文件监听上限 `MAX_WATCHED_DIRS = 64`）。
  - **统一退出与存储启动边界**：`features/shell/lifecycle/lifecycleStore.ts` 消费宿主退出摘要与结算事件。`components/task-confirmation/` 统一渲染退出、更新重启、快照恢复与重置的任务摘要、确认按钮和忙碌锁定，业务域保留各自的动作文案与状态。摘要直接消费完整 `RuntimeExitSummary`，按统一行模型展示活跃轮次、交互请求、Worktree 创建、检查点恢复、远端交付、上下文压缩、终端、本地 Git 写、外部 MCP 调用及安装任务；共享组件不导入业务域。启动存储失败由宿主原生弹窗在创建 WebView 前处理，主界面不维护排障状态或启动恢复 IPC。
  - **核心业务界面边界**：主侧栏一级入口「智能体市场」（`features/marketplace/{store,detail,dialogs}/`）与 `features/providers/` 统一承接发现、安装/升级/卸载透明预览、多账号实例管理与三类 ACP 认证；`features/workspace-pane/` 承接右侧文件/变更/子 Agent（按需浮现）三页签与统一 `<CodeView>`（2–6 Vite Web Worker，30 秒空闲回收，高行数降级纯文本）；`features/checkpoints/`、`features/worktrees/`、`features/git/`、`features/pull-requests/`、`features/session-import/`、`features/subagents/`（四平面只读与 16 项已结束 LRU 缓存）、`features/provider-switch/`（`SwitchStrip` 与 `HandoffDivider`）、`features/extensions/`（`FolderTrustDialog`、规则/技能、`mcp/` 三区与 `ComposerExtensionsButton.tsx`）、`features/usage/`（设置页「使用统计」双视图、用量浮层与 `TurnFailureRecoveryBanner.tsx` / `features/threads/turn/TurnFailureCard.tsx`）、`features/storage/`（数据与备份、存储配额横幅与卸载前清理向导）与 `features/settings/`（「设置 → 关于与诊断」等分区）各自封装领域逻辑与状态。

## 组件组织

| 目录                 | 职责                                                                                                                                                                                                                                                                                                                                              | 写入方           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `ui/components/ui/`  | shadcn CLI 生成的基础组件（`base-nova`，已纳入 `biome.json` 排除范围；增改删仅经 CLI）                                                                                                                                                                                                                                                            | 仅 `bunx shadcn` |
| `ui/components/`     | 跨 feature 组合组件（`Button`、`ClosableTabs`、`Overlays`、`ConfirmDialog`、`StatusAlert`、`EmptyState`、`SegmentedControl`、`StatusBadge`、`FormField`、`ToggleSwitch`）及窄门面深模块 `code-view/`、`file-icon/`、`markdown/`、`task-confirmation/`                                                                                             | 手写             |
| `ui/features/<域>/`  | 20 个业务域（`checkpoints`、`composer`、`extensions`、`git`、`marketplace`、`provider-switch`、`providers`、`pull-requests`、`session-import`、`settings`、`shell`、`storage`、`subagents`、`terminal`、`threads`、`updater`、`usage`、`workspace-pane`、`workspaces`、`worktrees`），超限域按独立子职责垂直拆分（嵌套 ≤ 2 层，单目录 ≤ 15 文件） | 手写             |
| `ui/i18n/`           | 顶层国际化聚合模块（`bundle.ts`、`errors.ts`、`errorMessage.ts`、`runtime.ts`、`index.ts`），汇聚各域词条并切断底层反向导入                                                                                                                                                                                                                       | 手写             |
| `ui/state/`          | 跨 feature 壳层领域 store（7 个独立 store），由 `scripts/check-structure.mjs` 强制零反向导入 `features/`、`components/` 与 `i18n/`                                                                                                                                                                                                                | 手写             |
| `ui/lib/`            | `cn()` 类名出口、作用域快捷键注册表、共享 `queryClient`、`executionRoot`、主题、格式化与纯通用工具，由 `scripts/check-structure.mjs` 强制零反向导入 `features/`、`components/` 与 `i18n/`                                                                                                                                                         | 手写             |
| `apps/desktop/test/` | 前端自动化测试及测试注入桩、内存 Tauri 桥接桩与状态重置工具（`test/support/`），与 `ui/` 物理隔离并由 `scripts/check-structure.mjs` 守护                                                                                                                                                                                                          | 手写             |

## 样式与令牌

- `apps/desktop/ui/App.css` 是语义色、界面字阶、Provider 语义色标（`--provider-accent-*`）、Git 状态语义色（`--git-added` / `--git-modified` / `--git-deleted`）、CodeMirror 6 编辑器与语法高亮浅/深语义令牌（`--editor-*` / `--syntax-*`）、集成终端浅/深 16 ANSI 语义令牌（`--terminal-*`，通过 `MutationObserver` 监听根节点 `.dark` 类切换实时刷新 xterm 与 CodeView 主题）及默认字号的唯一来源。
- 变体定义使用 CVA，条件类名合并一律经 `ui/lib/utils.ts` 导出的 `cn()`；组件禁止引入裸色值或未登记的 Tailwind 调色板类，遵循设计系统规范并由 `scripts/check-design-tokens.mjs`（`bun run check:design`）与 `bun run check:ci` 自动校验。

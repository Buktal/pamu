# 桌面 UI 层架构

适用对象：开发者与 AI Coding Agent（`apps/desktop/ui/` 分层依赖、状态归属、技术栈安全规则与目录职责）。

## 分层与依赖流

```mermaid
flowchart TD
    Shell["features/shell/ 组合根"] --> Feature["features/ 其余 8 个业务域"]
    Feature --> Composition["components/ 组合组件 & 深模块"]
    Feature --> State["state/ 壳层领域态"]
    Feature --> Projection["agent/projection/ 只读投影"]
    Composition --> Primitive["components/ui/ shadcn 原语"]
    Feature --> Agent["agent/ 唯一后端入口 (bridge.ts)"]
    State --> Agent
    Agent --> Contracts["@pamu/contracts"]
    Agent -->|"Tauri IPC & Events"| Runtime["Tauri 宿主 / Rust Agent Runtime"]
```

三条核心硬边界：

1. **后端调用单点收口**：`apps/desktop/ui/` 仅允许 `ui/agent/bridge.ts` 导入 `@tauri-apps/api/*`（与 `tauri-specta` 生成的 `@pamu/contracts` 构成受控 IPC 边界），单点解码 `CommandFailure`（`命令失败码` + `Pamu 错误编号`）；非桌面环境于入口拦截提示。
2. **状态四层分离**：订阅投影、请求响应、壳层领域态与 UI 临时态各自归属、单向依赖。
3. **业务域隔离**：`ui/features/` 下 9 个业务域由 `scripts/check-repo-invariants.ts` 禁止横向互引，统一由 `features/shell/` 装配；`ui/lib/` 与 `ui/state/` 严禁反向导入 `features/`、`components/`、`i18n/`（由 `biome.json` 强制校验，循环依赖由 `mise run biome-cycles` 拦截）。

## 技术栈与渲染安全

| 能力域              | 唯一标准件                                                                                                                            | 硬约束                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 控件与样式          | `base-nova` shadcn/ui + `@base-ui/react`、Tailwind CSS v4、CVA、`cn`                                                                  | 包含 Toast、PreviewCard 与统一 `Mod+K` 命令面板 Dialog；禁裸 `<button>` 与裸色值                                                                                                                                                                                                                                                                                                                                                                |
| 图标、字体与动效    | `lucide-react`、`material-icon-theme`、本地可变字体（`JetBrains Mono`）、`motion`、`i18next`                                          | `motion` 启用 `reducedMotion="user"`；零外部 CDN 字体依赖                                                                                                                                                                                                                                                                                                                                                                                       |
| 输入内核            | `Lexical`                                                                                                                             | 全仓唯一输入编辑器内核（含中文 IME 顿号防误触修正）                                                                                                                                                                                                                                                                                                                                                                                             |
| Markdown 与图表     | `streamdown` + `@streamdown/cjk` + `@streamdown/math` + `@streamdown/mermaid`、`recharts`                                             | 静态插件禁单波浪线删除线；Mermaid 与 `recharts` 均按需懒加载                                                                                                                                                                                                                                                                                                                                                                                    |
| 文档与演示预览      | `react-pdf`（`pdfjs-dist`）、`docx-preview`、`@extend-ai/react-xlsx`、`@aiden0z/pptx-renderer`                                        | 仅只读渲染 ≤ 25 MiB 文档；Worker 与 CMap/WASM 离线随包打包；外链限 `http:`/`https:`/`mailto:`；按需懒加载并置于错误边界内                                                                                                                                                                                                                                                                                                                       |
| 代码预览与 Diff     | `@pierre/diffs`（共享 Shiki Worker 池）                                                                                               | 裁剪主流语言/主题子集，高行数降级纯文本虚拟化；工具输出直渲 Rust `vte` ANSI span                                                                                                                                                                                                                                                                                                                                                                |
| 虚拟化、终端与校验  | `@tanstack/react-virtual`、`react-resizable-panels`、`@xterm/xterm`（fit/web-links/search/unicode11）、`@tanstack/react-query`、`zod` | 时间线按整轮虚拟行；外部数据在边界由 `zod` 校验                                                                                                                                                                                                                                                                                                                                                                                                 |
| Markdown / SVG 安全 | `ui/components/markdown/markdownSafety.ts`                                                                                            | 仅精确放行 `<details>`（限可选布尔 `open`）、`<summary>`、`<br>`、`<kbd>` 安全白名单，其余原始 HTML 与非法属性标签转纯文本；外链限 `http:`/`https:`/`mailto:`；绑定执行根目录时，工作区边界内本地文件/目录链接、行内代码路径与页内 `#heading` 锚点经受控预览/文件树定位/外部 IDE 打开（禁止浏览器导航），工作区本地图片按需经 `readWorkspaceFilePreview` 加载为受限 `data:` URL（独立与内联 `.svg` 仅以 base64 `<img>` 展示，阻断内联 `<svg>`） |

## 状态分层

| 层次       | 承载内容                                                                                         | 落点                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 订阅投影   | 线程快照、增量事件、全局活动流、协商能力、文件/Git 监听与更新状态                                | `ui/agent/projection/`（`zustand` 只读 store，订阅回调及单调 `seq` 校验的 IPC 助手 `syncThreadSnapshot` / `applyFollowupQueueState` 可写；`seq` 断档重拉快照） |
| 请求响应   | Provider 探测、模型/命令目录、工作区/线程列表、用量与运行状态                                    | `@tanstack/react-query`（按 `instanceId` 与配置指纹隔离键）                                                                                                    |
| 壳层领域态 | Toast 队列、导航、设置/主题/缩放、布局、模态作用域、草稿缓存、跨区同步信号、活跃线程态、生命周期 | `ui/state/`（零反向依赖）                                                                                                                                      |
| UI 临时态  | 按 `ExecutionRoot` 分桶的文件预览、Git/Diff LRU、终端标签、PR 缓存与弹窗局部态                   | `features/` 领域 store 或组件局部 state                                                                                                                        |

## 快捷键、生命周期与退出边界

- **快捷键中枢**：`ui/lib/shortcuts.ts` 为全应用唯一 `window` `keydown` 注册与分发入口（优先级 `composer > thread > global`、LIFO 派发、IME 让位与模态门控）。
- **壳层生命周期**：`features/shell/lifecycle/shellRuntime.ts` 托管启动水合与事件订阅，保持 `DesktopShell.tsx` 仅作布局装配。
- **退出与开库故障边界**：`components/task-confirmation/` 统一渲染退出、更新重启、快照恢复与重置确认（消费 `RuntimeExitSummary`，零导入业务域）。开库故障在创建 WebView 前由宿主原生弹窗处置，前端不设启动排障态。

## 目录职责

| 目录                 | 职责                                                                                                                                                                              | 写入方           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `ui/components/ui/`  | shadcn CLI 基础原语（`biome.json` 排除）                                                                                                                                          | 仅 `bunx shadcn` |
| `ui/components/`     | 跨 feature 组合组件与窄门面深模块（`code-view/`、`document-preview/`、`file-icon/`、`image-preview/`、`markdown/`、`selection-bar/`、`task-confirmation/`、`thread-dialogs/`）    | 手写             |
| `ui/features/`       | 9 个垂直业务域：`extensions/`、`providers/`、`schedules/`、`settings/`、`shell/`（组合根）、`terminal/`、`threads/`、`usage/`、`workspace/`（含 `browser/` 内嵌浏览器与元素拾取） | 手写             |
| `ui/i18n/`           | 顶层国际化聚合（词条与 `命令失败码` 本地化格式化）                                                                                                                                | 手写             |
| `ui/state/`          | 跨 feature 壳层领域 store（零反向导入）                                                                                                                                           | 手写             |
| `ui/lib/`            | `cn` 出口、快捷键注册表、`queryClient`、`executionRoot`、`browser-preview/`、`selection-quotes/` 与纯工具（零反向导入）                                                           | 手写             |
| `apps/desktop/test/` | 独立测试树与内存 Tauri 桥接桩（与 `ui/` 物理隔离）                                                                                                                                | 手写             |

## 样式与静态门禁

- `apps/desktop/ui/App.css` 是语义色、绑定 `--ui-font-size` 的受控字阶（`--text-xs`–`--text-3xl`）、Provider 色标、图表/热力图色、Git 语义色与终端 ANSI 16 色的唯一变量来源；纯动效拆分至 `ui/motion.css`。
- 条件类名直接 `import { cn } from "cn"`；禁裸色值与裸 `<button>`，由 `biome.json` 与 `sgconfig.yml`（`ast-grep`）强制校验。

# 桌面 UI 层架构

前端渲染层（`apps/desktop/ui/`）的分层结构、状态归属、技术栈与渲染安全边界。

## 分层与依赖流

```mermaid
flowchart TD
    Shell["features/shell 组合根"] --> Feature["features 其余 7 个业务域"]
    Feature --> Composition["components 组合组件 & 深模块"]
    Feature --> State["state 壳层领域态"]
    Feature --> Projection["agent/projection 只读投影"]
    Composition --> Primitive["components/ui shadcn 原语"]
    Feature --> Agent["agent 唯一后端入口 (bridge.ts)"]
    State --> Agent
    Agent --> Contracts["@pamu/contracts"]
    Agent -->|"Tauri IPC & Events"| Runtime["Tauri 宿主 / Rust Agent Runtime"]
```

三条核心边界：

1. **后端调用单点收口**：`apps/desktop/ui/` 仅允许 `ui/agent/bridge.ts` 导入 `@tauri-apps/api/*`（与 `tauri-specta` 生成的 `@pamu/contracts` 绑定共同构成受控 IPC 边界），单点将全部拒绝解码为 `CommandFailure`（`命令失败码` + `Pamu 错误编号`）；非桌面环境在入口层拦截提示。
2. **状态四层分离**：订阅投影、请求响应、壳层领域态与 UI 临时态各自归属、单向依赖。
3. **业务域隔离**：`ui/features/` 下 8 个业务域由 `.config/dependency-cruiser.cjs` 强制禁止横向互引，统一由 `features/shell/` 装配，共享底层 `ui/lib/` 与 `ui/state/` 严禁反向导入 `features/`、`components/`、`i18n/`。

## 技术选型与安全规则

- **控件与样式**：`base-nova` shadcn/ui + `@base-ui/react`（含 Toast、PreviewCard 与统一 `Mod+K` 命令面板 Dialog）、Tailwind CSS v4、CVA、`cn`、`lucide-react`、`material-icon-theme`、本地可变字体（`JetBrains Mono`、`Source Serif 4`）、`motion`（`reducedMotion="user"`）、`i18next`。
- **输入、渲染与预览**：`Lexical` 为全仓唯一输入内核（含中文 IME 防误触修正）；只读回复用 `streamdown`（静态插件禁单波浪线删除线）+ `@streamdown/cjk` + `@streamdown/math` + `@streamdown/mermaid`（懒加载）；代码预览与 Diff 共用 `@pierre/diffs` Shiki Worker 池（裁剪主流语言/主题子集，高行数降级纯文本）；工具输出直渲 Rust `vte` ANSI span。
- **虚拟化、终端、图表与请求**：`@tanstack/react-virtual`（时间线整轮虚拟行与文件树）、`react-resizable-panels`、`@xterm/xterm` 及其 fit/web-links/search/unicode11 插件、`recharts`（`React.lazy` 懒加载）、`@tanstack/react-query`、`zod`（边界校验）。
- **Markdown 与 SVG 安全（`ui/components/markdown/markdownSafety.ts`）**：原始 HTML 节点转纯文本；外链仅允许 `http:`、`https:`、`mailto:`；外部图片收敛为防静默拉取占位卡，阻断内联 `<svg>` 与不安全 `data:`/`file:` URL；独立 `.svg` 预览仅以 base64 `<img>` 展示。

## 状态分层

| 层次       | 承载内容                                                                                         | 落点                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 订阅投影   | 线程快照、增量事件、全局活动流、协商能力、文件/Git 监听与更新状态                                | `ui/agent/projection/`（`zustand` 只读 store，仅订阅回调可写；`seq` 断档重拉快照） |
| 请求响应   | Provider 探测、模型/命令目录、工作区/线程列表、用量与运行状态                                    | `@tanstack/react-query`（按 `instanceId` 与配置指纹隔离键）                        |
| 壳层领域态 | Toast 队列、导航、设置/主题/缩放、布局、模态作用域、草稿缓存、跨区同步信号、活跃线程态、生命周期 | `ui/state/`（零反向依赖）                                                          |
| UI 临时态  | 按 `ExecutionRoot` 分桶的文件预览、Git/Diff LRU、终端标签、PR 缓存与弹窗局部态                   | `features/*` 领域 store 或组件局部 state                                           |

- **快捷键与生命周期**：`ui/lib/shortcuts.ts` 为全应用唯一 `window` `keydown` 注册与分发中枢（`composer > thread > global` 优先级、LIFO 派发、IME 让步与模态门控）；`features/shell/lifecycle/shellRuntime.ts` 托管启动水合与事件订阅，保持 `App.tsx` 仅作布局装配。
- **退出与存储启动边界**：`components/task-confirmation/` 统一渲染退出、更新重启、快照恢复与重置确认（消费完整 `RuntimeExitSummary`，不导入业务域）。开库故障在创建 WebView 前由宿主原生弹窗处置，前端不设启动排障态。

## 目录职责

| 目录                 | 职责                                                                                                                  | 写入方           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `ui/components/ui/`  | shadcn CLI 基础原语（`biome.json` 排除）                                                                              | 仅 `bunx shadcn` |
| `ui/components/`     | 跨 feature 组合组件与窄门面深模块（`code-view/`、`file-icon/`、`markdown/`、`task-confirmation/`、`thread-dialogs/`） | 手写             |
| `ui/features/<域>/`  | 8 个垂直业务域：`extensions`、`providers`、`settings`、`shell`（组合根）、`terminal`、`threads`、`usage`、`workspace` | 手写             |
| `ui/i18n/`           | 顶层国际化聚合（词条与 `命令失败码` 本地化格式化）                                                                    | 手写             |
| `ui/state/`          | 跨 feature 壳层领域 store（零反向导入）                                                                               | 手写             |
| `ui/lib/`            | `cn` 出口、快捷键注册表、`queryClient`、`executionRoot` 与纯工具（零反向导入）                                        | 手写             |
| `apps/desktop/test/` | 独立测试树与内存 Tauri 桥接桩（与 `ui/` 物理隔离）                                                                    | 手写             |

## 样式与令牌

- `apps/desktop/ui/App.css` 是语义色、绑定 `--ui-font-size` 的受控字阶（`--text-xs`–`--text-3xl`）、Provider 色标、图表/热力图色、Git 语义色与终端 ANSI 16 色的唯一变量来源；纯动效拆分至 `ui/motion.css`。
- 条件类名直接 `import { cn } from "cn"`；禁裸色值与裸 `<button>`，由 `biome.json` 与 `sgconfig.yml`（`ast-grep`）强制校验。

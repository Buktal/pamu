# Pamu 系统架构

Pamu 桌面端的进程拓扑、目录布局、数据所有权与跨层硬边界。单条设计决策与容量推导见 `docs/adr/`，精确查表见 `docs/reference/`。

## 进程与传输

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Host["Tauri 桌面宿主"]
    Host <--> Runtime["Rust Agent Runtime (RuntimeServices)"]
    Host <--> Store["宿主存储 (settings.json / secrets.enc / cache)"]
    Host <--> Shell["托盘 / 通知 / KeepAwake / 诊断包 / 更新器"]
    Runtime <--> DB[("SQLite (agent.sqlite3)")]
    Runtime <--> Subsystems["同级服务 (Files / Git / PR / Worktree / Checkpoint / Terminal / Attachments)"]
    Runtime <--> Ext["扩展控制面 (rmcp 探活) & 用量定价"]
    Runtime <--> Adapters["Provider 适配器（5 原生 + 通用 ACP）"]
    Adapters <--> Agent["外部 Agent CLI / 服务"]
    Adapters -.->|"按会话原生直传"| ExtMcp["外部 MCP 服务"]
```

- 宿主经 `RuntimeServices::open_with_resolver` 一次装配 `AgentRuntime` 与全部同级子系统句柄，共享 `WorkspaceRoots`、`ExecutionRoot` 校验、弱引用生命周期钩子、唯一共享 `reqwest::Client` 出站代理与退出屏障。
- 所有 IPC 命令与事件经 `tauri-specta` v2 Builder 统一注册并生成强类型绑定，统一受 `MainWindow` 提取器守卫；跨语言 DTO、事件名、失败码与常量以 Rust 为唯一来源生成至 `@pamu/contracts`。

## 目录结构

顶层按 `apps/`、`packages/`、`core/`、`xtask/`、`scripts/` 平级组织，生产源码与测试物理隔离（由 `scripts/check-repo-invariants.ts` 与 `sgconfig.yml` 静态守护）。

```text
Pamu/
├─ apps/desktop/
│  ├─ ui/                  # 前端生产源码（零测试文件）：agent/、components/、features/（8 域）、i18n/、state/、lib/
│  ├─ test/                # 独立前端测试树与内存桥接桩
│  └─ src-tauri/           # Rust 宿主：ipc/、commands/、lifecycle/、host_store/、providers/、diagnostics_bundle.rs、updater/、windows/hooks.nsi
├─ packages/
│  ├─ contracts/           # @pamu/contracts（tauri-specta v2 单源生成，禁止手改）
│  ├─ claude-bridge/       # Claude Code TypeScript SDK 桥接包（单锁 Workspace，构建后暂存至 apps/desktop/.stage/）
│  └─ tsconfig/            # @pamu/tsconfig 共享 TypeScript 编译基准配置
├─ core/                   # 宿主无关 Rust 工作区容器
│  ├─ platform/            # OS 进程树托管、共享出站 HTTP 池、原子文件 I/O 与路径边界原语（零内部依赖）
│  ├─ provider-api/        # 适配器契约、多实例、外部 MCP、脱敏原语与交互/用量共享类型（零内部依赖）
│  ├─ runtime/             # 编排核心、SQLite 存储与全部同级子系统（tests/ 为黑盒集成套件）
│  ├─ adapters/            # registry/、claude/、codex/、antigravity/、opencode/、pi/、acp/、support/
│  └─ testing/             # 真实 Runtime 协议回放基座
├─ xtask/                  # 独立 Rust 自动化工具箱（发版预检、打包归集、更新清单验签、变更日志与真实 Runtime 冒烟库生成，不进入发行包）
├─ scripts/                # 构建、静态门禁（design/structure/contracts）、CI 与发布脚本
├─ docker/                 # Linux CI 与冒烟容器镜像
└─ docs/                   # 唯一父索引树形文档目录
```

## 核心边界

| 维度                     | 唯一归属与硬约束                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **IPC 与契约**           | `packages/contracts/bindings.ts`（`tauri-specta` 生成绑定）与 `apps/desktop/ui/agent/bridge.ts` 构成受控的 `@tauri-apps/api/*` 边界，前端由 `bridge.ts` 单点解码结构化 `CommandFailureEnvelope`（`命令失败码` + `Pamu 错误编号`）。`core/` 通过 `ProviderInstanceResolver`、`ExternalMcpResolver` 等端口与 Tauri 解耦。                                                                      |
| **本地数据所有权**       | `AgentRuntime` 独占 `agent.sqlite3`（15 表单一基线 schema v1，单写线程 + `r2d2_sqlite` 读池）；宿主独占 `settings.json`（v1）、OS Keyring + `XChaCha20Poly1305` `secrets.enc` 及 `cache/`。高版本拒开、原件保护与冷替换规则见 ADR 0003 / 0017。                                                                                                                                              |
| **执行根目录与路径安全** | 文件、Git、PR、Worktree、检查点、终端、外部 MCP 路由与前端分桶统一按经后端校验的 `ExecutionRoot = (workspaceId, worktreePath?)` 寻址；`工作区路径边界` 拦穿越、越界符号链接、`.git` 元数据与 NTFS 别名；文件区纯只读预览 + ripgrep 搜索 + 外部编辑器打开。                                                                                                                                   |
| **写租约与进程托管**     | 同 `ExecutionRoot` 内写入轮次与本地 Git 写操作按 FIFO `写租约` 互斥，跨 Worktree 元数据按 `git_common_dir` 串行加锁。常规子进程统一经 `process-wrap` 与 `CancellationToken` / `TaskTracker` 托管（Clippy 禁裸 `Command::new` 与静默吞锁中毒）。                                                                                                                                              |
| **宿主生命周期**         | 启动顺序：`单实例接管 -> Unix RLIMIT_NOFILE（<= 10,240） -> 本地日志与独立 crash.log -> 只读校验 settings.json -> 应用代理 -> 打开 agent.sqlite3 -> 托盘 -> 主窗口（首屏预算 20s）`。存储失败在创建 WebView 前由原生弹窗处置。退出屏障（`ExitCoordinator`）汇总全部在途任务（显式退出 15s；Windows `WM_ENDSESSION` 4s 快速结算）。                                                           |
| **日志与崩溃输出**       | 普通日志走 `tauri-plugin-log` JSONL 轮转（5 MiB × 10 份、启动清 > 7 天、总量 50 MiB）；panic hook 独立写入 `crash.log`（堆栈 64 KiB、单文件 5 MiB、留 2 份），失败降级 stderr。                                                                                                                                                                                                              |
| **扩展、用量与诊断**     | `ExternalMcpProber` 按会话原生直传受信任工作区的外部 MCP，官方 `rmcp` 仅做按需探活。`Usage` 以 Pamu 实时记录为唯一事实源，配合 `models.dev` 动态定价与零轮询带内配额。诊断包纯离线白名单流式直写（≤ 10 MiB）。                                                                                                                                                                               |
| **静态门禁**             | `biome.json`、`sgconfig.yml`（`ast-grep`）、`.gitleaks.toml`、`.dependency-cruiser.cjs`、`knip.json`、`.config/deny.toml`、`cargo-shear`、`package.json`（`remarkConfig` / `commitlint`）、`scripts/check-repo-invariants.ts` 与 `scripts/check-ipc-coverage.ts` 联合守护设计令牌、密钥与隐私泄漏、单向与域隔离依赖、死代码、Rust 供应链安全、离线文档锚点、文件/目录规模与 IPC 运行时覆盖。 |

## 模块文档

- [Agent Runtime 架构](agent-runtime.md)
- [桌面 UI 层架构](ui-layer.md)：前端分层与共享任务确认。

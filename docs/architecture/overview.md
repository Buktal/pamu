# Pamu 系统架构

适用对象：开发者与 AI Coding Agent（改动包边界、模块门面、状态归属或跨层契约前必读）。决策原因见 `docs/adr/`，精确常量与契约查表见 `docs/reference/`。

## 进程与传输拓扑

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Host["Tauri 桌面宿主 (DesktopHost)"]
    Host <--> Runtime["Rust Agent Runtime (RuntimeServices)"]
    Host <--> Store["宿主存储 (settings.json / secrets.enc / cache/)"]
    Host <--> Shell["托盘 / 通知 / KeepAwake / 诊断包 / 更新器"]
    Runtime <--> DB[("SQLite (agent.sqlite3)")]
    Runtime <--> Subsystems["同级子系统 (Files / Git / PR / TextGen / Worktree / Checkpoint / Terminal / Attachments / ScheduledTask)"]
    Runtime <--> Ext["扩展控制面 (rmcp 探活) & 用量定价"]
    Runtime <--> Adapters["Provider 适配器（5 原生 + 通用 ACP）"]
    Adapters <--> Agent["外部 Agent CLI / 服务"]
    Adapters -.->|"按会话原生直传"| ExtMcp["外部 MCP 服务"]
```

- **单一装配根**：宿主经 `RuntimeBuilder::build_services` 一次装配不可变 `AgentRuntime` 与全部同级子系统，共享 `WorkspaceRoots`、`ExecutionRoot` 校验、`ExitBlockerSource`、唯一共享 `reqwest::Client` 出站代理池与退出屏障。
- **跨语言契约单源**：IPC 命令与事件经 `tauri-specta` v2 注册并生成强类型绑定至 `@pamu/contracts`，统一受 `MainWindow` 提取器守卫。

## Workspace 依赖 DAG

自上而下单向依赖，零循环；`core/platform/` 与 `core/provider-api/` 互为零依赖平级叶 crate，`core/runtime/` 零反向依赖 `core/adapters/`。

```mermaid
flowchart TD
    Tauri["apps/desktop/src-tauri/ (pamu)"] --> Runtime["core/runtime/ (pamu-agent-runtime)"]
    Tauri --> Adapters["core/adapters/ (pamu-adapters + 子包)"]
    Adapters --> Support["core/adapters/support/"]
    Runtime --> ProviderApi["core/provider-api/ (pamu-provider-api)"]
    Runtime --> Platform["core/platform/ (pamu-platform)"]
    Adapters --> ProviderApi
    Adapters --> Platform
    Support --> ProviderApi
    Support --> Platform
```

## 目录结构

顶层按 `apps/`、`packages/`、`core/`、`xtask/`、`scripts/` 平级组织，生产源码与测试物理隔离（由 `scripts/check-repo-invariants.ts` 与 `sgconfig.yml` 强制校验）。

```text
Pamu/
├─ apps/desktop/
│  ├─ ui/                  # 前端生产源码（零测试文件）：agent/、components/、features/（9 域）、i18n/、state/、lib/
│  ├─ test/                # 独立前端测试树与内存 Tauri 桥接桩
│  └─ src-tauri/           # Rust 宿主：ipc/、commands/、lifecycle/、host_store/、mcp_host/、providers/、updater/、browser_preview/、host.rs、diagnostics_bundle.rs、windows/hooks.nsi
├─ packages/
│  ├─ contracts/           # @pamu/contracts（tauri-specta v2 单源生成，禁手改）
│  ├─ claude-bridge/       # Claude Code TypeScript SDK 桥接包（构建暂存 apps/desktop/.stage/）
│  └─ tsconfig/            # @pamu/tsconfig 共享 TypeScript 编译基准
├─ core/                   # 宿主无关 Rust 工作区容器
│  ├─ platform/            # OS 进程树托管、跨平台同用户本地 IPC（local_ipc）、共享出站 HTTP 池、原子 I/O 与路径边界原语（叶 crate）
│  ├─ provider-api/        # 适配器契约、多实例、外部 MCP、脱敏原语与共享类型（叶 crate）
│  ├─ runtime/             # 编排核心、SQLite 存储与全部同级子系统（tests/ 为黑盒集成套件）
│  ├─ adapters/            # registry/、claude/、codex/、antigravity/、opencode/、pi/、acp/、support/
│  └─ testing/             # 真实 Runtime 协议回放基座
├─ xtask/                  # 独立 Rust 自动化工具箱（发版预检、打包归集、签名验证、变更日志、冒烟库生成）
├─ scripts/                # 构建、静态门禁、CI 与发布脚本
├─ docker/                 # Linux CI 与冒烟容器镜像
└─ docs/                   # 唯一父索引树形文档目录
```

## 核心边界与归属

| 维度                     | 唯一归属                                                                                                             | 硬不变量                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **IPC 与契约**           | `packages/contracts/bindings.ts`、`apps/desktop/ui/agent/bridge.ts`                                                  | 前端仅允许 `bridge.ts` 导入 `@tauri-apps/api/*`，单点解码 `CommandFailureEnvelope`（`命令失败码` + `Pamu 错误编号`）；`core/` 经 `ProviderInstanceResolver`/`ExternalMcpResolver` 与 Tauri 解耦                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **本地数据所有权**       | `AgentRuntime`（`agent.sqlite3`）、`DesktopHost`（`settings.json`/`secrets.enc`/`cache/`）                           | `agent.sqlite3`（18 张 `STRICT` 表单一基线 v1，含 `threads` 双向 MCP 来源与 `ON DELETE SET NULL` 父关联）单写线程 + `r2d2_sqlite` 读池；`secrets.enc` 采用 OS Keyring + `XChaCha20Poly1305` 与全设置 1:1 `sec_*` 归属校验及重置停服断流钩子；高版本拒开不覆写（ADR 0003 / 0017 / 0021）                                                                                                                                                                                                                                                                                                                                                                      |
| **执行根目录与路径安全** | `WorkspaceRoots`、`core/runtime/src/workspace_files/`                                                                | 文件、Git、PR、Worktree、检查点、终端、外部 MCP、本地 HTML 回环预览服务与前端分桶统一按后端校验的 `ExecutionRoot = (workspaceId, worktreePath?)` 寻址；路径边界拆分为只读层（放行本机非网络 symlink/Windows NTFS Junction 并以已访问规范目录集防成环，拦穿越与 SMB/UNC 网络路径；文件树与检索默认跳过 `.git` 噪音但放行显式 `.git/*` 只读文件）与严格层/破坏性写删层（回环预览 `resolve_contained_workspace_file`、CAS 内联写、文件树增改删、Git、Worktree 拆除与检查点删除严拒跟随越界链接与 NTFS 别名）；文件区提供轻量内联文本编辑（截断/`.git`/符号链接保持只读）与外部 IDE 打开，本地 HTML 回环预览响应强制附加严控出站网络的 `Content-Security-Policy` |
| **并发执行与进程托管**   | `core/runtime/src/runtime/`、`core/platform/`                                                                        | 跨对话与本地 Git 写默认并发，仅本地 `git` CLI 写子进程按仓库短锁串行，检查点恢复按执行根目录原子互斥。常规子进程统一经 `process-wrap` 与 `CancellationToken`/`TaskTracker` 托管（禁裸 `Command::new` 与静默吞锁中毒）                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **日志与崩溃输出**       | `apps/desktop/src-tauri/src/lifecycle/`                                                                              | 普通日志走 `tauri-plugin-log` JSONL 轮转（1 活跃 + 9 归档，单文件 `5 MiB`、启动清 `> 7` 天、总量 `50 MiB`）；`panic_hook` 独立写 `crash.log`（堆栈 `64 KiB`、`5 MiB × 2` 份），失败降级 stderr                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **扩展、用量与诊断**     | `extensions/`、`usage/`、`diagnostics_bundle/`                                                                       | 外部 MCP 按会话原生直传，`rmcp` 仅按需探活；`Usage` 以 Pamu 实时记录为唯一事实源 + `models.dev` 动态定价与零轮询带内配额；诊断包纯离线白名单流式直写（`≤ 10 MiB`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **静态门禁**             | `biome.json`、`sgconfig.yml`、`.gitleaks.toml`、`knip.json`、`.config/deny.toml`、`scripts/check-repo-invariants.ts` | 联合守护设计令牌、密钥与私有路径隔离、分层依赖与零循环、死代码、供应链安全、离线文档锚点、规模上限与 100% 运行时 IPC 覆盖                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## 宿主启动与退出序列

- **启动**：`单实例接管 → Unix RLIMIT_NOFILE（<= 10,240） → 本地日志与 crash.log → 只读校验 settings.json → 应用代理 → 打开 agent.sqlite3 → 托盘 → 主窗口（首屏预算 20s）`。开库失败在创建 WebView 前由宿主原生弹窗处置。
- **退出**：`ExitCoordinator` 汇总需要确认的活跃任务（活跃线程、待审批、在途 Worktree 创建、检查点恢复、远端交付与上下文压缩；排除空闲终端 PTY、短时本地 Git 写与定时任务预检等待）；退出结算期仍优雅回收全部 PTY 与受管子进程树，显式退出预算 `15s`（优雅窗口 `9s`），Windows `WM_ENDSESSION` `4s` 快速结算。

## 模块文档

- [Agent Runtime 架构](agent-runtime.md)：`core/` 包边界、Provider 适配矩阵、核心编排不变量与 9 个同级子系统。
- [桌面 UI 层架构](ui-layer.md)：前端分层依赖、状态四层分离、技术栈安全规则与共享任务确认。

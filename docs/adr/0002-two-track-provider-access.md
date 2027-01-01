# ADR 0002 · 原生集成 Provider 与通用 ACP 接入

- **Status**: Revised
- **Scope**: `core/provider-api/`、`core/adapters/`
- **Context**: 需兼顾主流 CLI 深度原生能力、长尾 Agent 低维护接入与同 Provider 多账号/多连接隔离。

## Decision & Invariants

- **实例级路由**：Runtime 全链路按 `instanceId` 路由（非 Provider 类型），同 Provider 允许并存多隔离实例。UI 层所有已配置实例平级展示、均支持删除（不区隔「内置 / 扩展」分组），并通过每实例结构化 `custom_models`（显示名、视觉能力、思考强度档位）及 `hidden_models` / `favorite_models` 管理模型选择器偏好。
- **原生轨道（5 家）**：
  - Claude Code：Node.js `>= 18.14` 运行 `packages/claude-bridge/` SDK 桥接。
  - Codex：`codex app-server` stdio JSON-RPC。
  - OpenCode：仅 `2.x` 原生 HTTP/SSE + 登录态探活（拒收 `1.x`）。
  - Pi：`pi --mode rpc` + 内嵌审批扩展 + 登录态探活。
  - Google Antigravity：`agy` 复用 `pamu-adapter-acp` 实现专属 `AcpFlavor`（零重复解包探活、全平台发现、每实例 profile 目录隔离与凭据清洗、4 种认证及应用内 OAuth、模型目录、权限映射、ACP 表单扩展 `question`、按需额度读取）。
- **共享底座与一等端点预设**：`core/adapters/support/` 收口 `PATH` 发现、SemVer 比较、时间解析与推理强度（`reasoning_effort` / `thinking`）映射。一等 API Key、Base URL 与端点预设统一映射至加密 `env_vars` / `InstanceSecretStore`（SSOT）。
- **通用 ACP 轨道（1 入口）**：单一 `acp` Provider（无默认实例），支持 `local`（可执行文件 + 字面参数数组）与 `registry`（官方清单校验 + 原渠道引导）。保守基线起步，`initialize` 握手动态协商能力；CLI 就绪与 `agent`/`terminal`/`env_var` 三类标准认证解耦；未知 `session/update` 静默容错。
- **能力诚实**：对外声明真实 `ProviderCapabilities`（含原生轮中引导 `steer`：`claude`/`codex`/`opencode`/`pi` 声明支持，`antigravity`/`acp` 声明不支持并由前端回退至打断并立即发送）；UI 与编排层仅消费能力字段，禁止 Provider 名称硬编码分支。
- **无状态辅助文本生成接缝**：`ProviderAdapter::generate_text` 提供零工具、零会话落盘、受超时与输出上界约束的一次性文本生成入口，运行在空临时目录内（Codex `exec --ephemeral -s read-only`、Claude `-p --output-format json`、Pi `--mode rpc --no-session --no-tools`、OpenCode 临时会话并在结束后无条件 `DELETE`、ACP/Antigravity 临时无工具会话），供 Git 提交说明与 PR 草稿复用。

## Rejected & Trade-offs

- **Rejected**: 随包捆绑 Node 运行时或无 SDK 自研 Claude 协议栈；固定厂商静态 ACP 声明表与逐厂商特判；虚报能力。
- **Trade-off**: 通用 ACP 能力受握手与标准扩展约束；不支持压缩/分叉/用量上报者诚实禁用对应交互。

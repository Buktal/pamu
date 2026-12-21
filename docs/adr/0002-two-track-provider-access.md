# 原生集成 Provider 与通用 ACP 接入

状态：已修订

## 背景

Pamu 需同时支持主流 Agent CLI 的深度原生能力与长尾 Agent 的低维护接入，并支持同一 Provider 多账号或多连接并存。

## 决策

- **实例级路由**：运行时路由均以 Provider 实例（而非 Provider 类型）为单位，允许同一 Provider 并存多个隔离实例。
- **原生集成轨道（5 家）**：
  - 原生协议（4 家）：Claude Code（SDK 桥接，运行时门槛 `Node.js >= 18.14`，不随包捆绑运行时、不自研无 SDK 协议栈）；Codex（`app-server` stdio）；OpenCode（仅支持 `2.x` 原生 HTTP/SSE 并探测登录态，不兼容 `1.x`）；Pi（`pi --mode rpc` + 内嵌扩展并探测登录态）。
  - 专属 ACP Flavor（1 家）：Google Antigravity（`agy`）复用共享 ACP 底座并封装独立 Flavor，覆盖零重复解包探活、全平台路径发现、每实例独立 profile 目录隔离与凭据清洗、4 种认证方式及应用内登录/登出流、模型目录、权限模式映射、ACP 表单扩展问答（`question`）与按需额度读取。
- **共享底座与一等端点预设**：跨适配器统一收口 `PATH` 发现、语义化版本比较、时间解析与思考深度（`reasoning_effort` / `thinking`）映射。实例配置界面提供一等 API Key、自定义 Base URL 与端点路由预设，统一映射至加密 `env_vars` / `InstanceSecretStore` 凭据引用（单一事实源）。
- **通用 ACP 轨道（1 个入口）**：不维护固定厂商静态声明表，提供单一通用 ACP Provider（无默认实例），支持按需创建任意多个实例，来源分为 `local`（可执行文件与字面参数数组）与 `registry`（官方 ACP Registry 校验发现、复用本机 CLI、原渠道命令引导）。采用保守基线起步，`initialize` 握手后动态协商能力；CLI 可用性与 `agent` / `terminal` / `env_var` 三类标准认证解耦；未知 `session/update` 通知静默容错；禁止硬编码虚报能力或编写逐厂商特判。
- **能力诚实原则**：各 Provider 对外声明真实 `ProviderCapabilities`；界面与编排层仅消费能力声明，不硬编码 Provider 名称分支。

## 权衡

- **收益**：兼具深度生态整合与低成本长尾扩展，消除跨适配器重复实现与裸环境变量配置门槛。
- **代价**：通用 ACP 能力受限于握手与标准扩展声明；不支持分叉、压缩或用量上报的 Agent 诚实降级并禁用对应交互。

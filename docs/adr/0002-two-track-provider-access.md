# 原生集成 Provider 与通用 ACP 接入

状态：已修订（保留 5 家原生集成与通用 ACP 双轨定位，抽取共享底座并补齐配置短板）

Pamu 的 Provider 接入体系分为两类，所有运行时路由均以**Provider 实例**（而非 Provider 类型）为单位，支持单 Provider 多账号/多连接实例并存：

- **原生集成轨道（5 家）**：
  - **原生协议（4 家）**：Claude Code（SDK 桥接，运行时门槛放宽至 SDK 实际下限 `Node.js >= 18.14`，不随包捆绑运行时亦不自研无 SDK 协议栈）、Codex（`app-server` stdio）、OpenCode（仅支持 `2.x` 原生 HTTP/SSE 并补齐登录态探测，不兼容 `1.x`）、Pi（`pi --mode rpc` 与内嵌扩展并补齐登录态探测）。
  - **专属 ACP Flavor（1 家）**：Google Antigravity（`agy`）复用共享 ACP 通信底座，封装独立 Flavor 处理零重复解包探活、全平台路径发现、每实例独立 profile 目录隔离与凭据清洗、4 种认证方式与应用内登录/登出流、模型目录、权限模式映射，并通过 ACP 表单交互扩展补齐问答能力（`question`）与按需额度读取。
- **共享底座与一等端点预设**：
  - 跨适配器抽取统一底座，收口 `PATH` 发现、语义化版本比较、时间解析与统一的思考深度（`reasoning_effort` / `thinking`）语义映射；
  - 在 Provider 实例配置界面提供一等 API Key、自定义 Base URL 与端点路由预设控件，并统一映射到实例加密 `env_vars` / `InstanceSecretStore` 凭据引用模型（单一事实源，避免手工拼接裸环境变量与双份凭据漂移）。
- **通用 ACP 轨道（1 个入口）**：
  - 不在代码内维护固定厂商静态声明表，而是提供单一通用 ACP Provider（无默认实例），用户按需创建任意多个实例；
  - 每个实例支持两种来源：**本地自定义命令**（`local`，指定可执行文件与字面参数数组）和**官方 ACP Registry**（`registry`，从官方清单校验发现、优先复用用户系统环境 CLI，并按原渠道命令引导安装）；
  - 通用 ACP 能力采用保守基线并在会话握手（`initialize`）时动态协商，同时将 CLI 可用性与三类标准认证（`agent` / `terminal` / `env_var`）解耦，对未知 `session/update` 扩展通知实施静默容错；禁止用硬编码常量虚报能力，也不为长尾 Agent 编写逐厂商特判补丁分支。

各 Provider 均对外声明真实可执行的能力矩阵（`ProviderCapabilities`），界面与编排层仅消费能力声明而不硬编码 Provider 名称判断。

## 权衡与后果

- 保留 5 家原生集成加单一通用 ACP 多实例入口并抽取公共底座、补齐端点预设与各家探测/交互短板后，既保住深度生态整合又消除了重复实现与配置门槛。
- 通用 ACP 能力严格受限于目标 Agent 在握手与标准扩展中声明的能力集合，对不支持分叉、压缩或用量上报的外部 Agent 诚实降级并禁用对应交互。

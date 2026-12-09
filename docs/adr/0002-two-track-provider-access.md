# 原生集成 Provider 与通用 ACP 接入

状态：已接受（5 家原生集成 + 1 个通用 ACP 多实例入口）

Pamu 的 Provider 接入体系分为两类，所有运行时路由均以**Provider 实例**（而非 Provider 类型）为单位，支持单 Provider 多账号/多连接实例并存：

- **原生集成轨道（5 家）**：
  - **原生协议（4 家）**：Claude Code（SDK 桥接）、Codex（`app-server` stdio）、OpenCode（仅支持 2.x 原生 HTTP/SSE）、Pi（`pi --mode rpc` 与内嵌扩展）。
  - **专属 ACP Flavor（1 家）**：Google Antigravity（`agy`）复用共享 ACP 通信底座，封装独立 Flavor 处理零重复解包探活、全平台路径发现、每实例独立 profile 目录隔离与凭据清洗、4 种认证方式与应用内登录/登出流、模型目录与权限模式映射。
- **通用 ACP 轨道（1 个入口）**：
  - 不在代码内维护固定厂商静态声明表，而是提供单一通用 ACP Provider（无默认实例），用户按需创建任意多个实例。
  - 每个实例支持两种来源：**本地自定义命令**（`local`，指定可执行文件与字面参数数组）和**官方 ACP Registry**（`registry`，从官方清单校验发现、优先复用用户系统环境 CLI，并按标准包管理器安装或提供官网引导）。
  - 通用 ACP 能力采用保守基线并在会话握手（`initialize`）时动态协商，同时将 CLI 可用性与三类标准认证（`agent` / `terminal` / `env_var`）解耦，对未知 `session/update` 扩展通知实施静默容错；禁止用硬编码常量虚报能力，也不为长尾 Agent 编写逐厂商特判补丁分支。

各 Provider 均对外声明真实可执行的能力矩阵（`ProviderCapabilities`），界面与编排层仅消费能力声明而不硬编码 Provider 名称判断。

## 权衡与后果

- 收敛为 5 家原生集成加单一通用 ACP 多实例入口后，消除了大量静态声明表与低质量厂商特判的维护成本，并保持协议边界清晰。
- 通用 ACP 能力严格受限于目标 Agent 在握手与标准扩展中声明的能力集合，对不支持分叉、压缩或用量上报的外部 Agent 诚实降级并禁用对应交互。

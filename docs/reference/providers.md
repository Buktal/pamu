# Provider 能力基线

来源：`packages/contracts/constants.ts`（`DEFAULT_PROVIDER_ACCENT_COLOR` 与 `DEFAULT_PROVIDER_CAPABILITIES`）。

## 静态能力基线

### 执行、附件与热切换

| Provider      | 强调色    | 动态协商 | 流式 / 工具进度 / 中断 / 审批 / 问答 | 原生引导（`steer`） | `resume` | 图片 / PDF | 单附件 / 总量上限   | 目录 / 斜杠 / 热切模型 / 热切权限 |
| ------------- | --------- | -------- | ------------------------------------ | ------------------- | -------- | ---------- | ------------------- | --------------------------------- |
| `claude`      | `orange`  | 否       | 全支持                               | 是                  | 是       | 是 / 是    | `28 MiB` / `28 MiB` | 是 / 是 / 是 / 是                 |
| `codex`       | `emerald` | 否       | 全支持                               | 是                  | 是       | 是 / 否    | `20 MiB` / `50 MiB` | 是 / 否 / 是 / 是                 |
| `antigravity` | `blue`    | 是       | 全支持                               | 否                  | 是       | 是 / 否    | `20 MiB` / `50 MiB` | 是 / 是 / 是 / 是                 |
| `opencode`    | `violet`  | 否       | 全支持                               | 是                  | 是       | 是 / 否    | `10 MiB` / `20 MiB` | 是 / 是 / 是 / 是                 |
| `pi`          | `amber`   | 否       | 全支持                               | 是                  | 是       | 是 / 否    | `10 MiB` / `20 MiB` | 是 / 是 / 是 / 否                 |
| `acp`         | `slate`   | 是       | 缺 `toolProgress`                    | 否                  | 否       | 否 / 否    | `null` / `null`     | 否 / 否 / 否 / 否                 |

### 会话进阶与子 Agent

| Provider      | 压缩 / 自定义指令 | 分叉 / 按轮分叉 | 原生会话列表 | 子 Agent / 单个取消 | 上下文用量 | 外部 MCP         |
| ------------- | ----------------- | --------------- | ------------ | ------------------- | ---------- | ---------------- |
| `claude`      | 是 / 是           | 是 / 是         | 是           | 是 / 是             | 是         | 是               |
| `codex`       | 是 / 否           | 是 / 是         | 是           | 是 / 是             | 是         | 是               |
| `antigravity` | 否 / 否           | 否 / 否         | 否           | 否 / 否             | 否         | 是               |
| `opencode`    | 是 / 否           | 是 / 是         | 是           | 是 / 是             | 是         | 是               |
| `pi`          | 是 / 是           | 是 / 是         | 是           | 是 / 否             | 是         | 否               |
| `acp`         | 否 / 否           | 否 / 否         | 否           | 否 / 否             | 否         | 是（可协商覆盖） |

## 动态能力协商与路由规则

- **实例级路由**：Runtime 全链路按 `instanceId`（非 `ProviderKind`）定位会话与配置，允许同一 Provider 并存多隔离实例。
- **动态协商**：标记 `dynamicCapabilities: true` 的 `antigravity` 与 `acp` 在连接握手（`initialize`）后按实际声明更新能力，未声明能力保持保守禁用。
- **能力驱动 UI**：前端与编排层仅消费 `ProviderCapabilities` 布尔与上界字段，禁止基于 Provider 名称硬编码功能开关。
- **结构化探测与免登录状态**：探测结果通过闭集枚举 `ProviderDiagnosticCode` 输出诊断项，并通过 `ProviderAuthStatus::NotRequired` 表示无需登录的 Provider（视为就绪）。

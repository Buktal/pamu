# 配置文件参考

## `settings.json`（schema v1）

来源：`core/runtime/src/host_contracts/settings.rs`。仅接受 `version: 1`；文件大小上限 `1 MiB`，不存放明文凭据（敏感字段仅存 `sec_*` 引用）。

| 字段（camelCase）              | 类型                                                                                              | 默认值 / 约束                  | 作用                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `version`                      | `number`                                                                                          | `1`                            | Schema 版本号（不兼容版本拒启且零覆写）                                                              |
| `theme`                        | `"system" \| "light" \| "dark"`                                                                   | `"system"`                     | 外观主题模式                                                                                         |
| `language`                     | `"system" \| "zh-cn" \| "en-us"`                                                                  | `"system"`                     | 界面与原生弹窗语言                                                                                   |
| `window`                       | `{ width, height, x, y, maximized } \| null`                                                      | `null`                         | 宿主独占维护的窗口几何（经 `work_area` 夹紧）                                                        |
| `providerInstances`            | `Record<string, ProviderInstanceConfig>`                                                          | 预置 5 家内置实例，上限 `64`   | Provider 实例配置映射                                                                                |
| `defaultProviderInstanceId`    | `string \| null`                                                                                  | `null`                         | 全局默认 Provider 实例 ID                                                                            |
| `onboardingDismissed`          | `boolean`                                                                                         | `false`                        | 首启引导关闭状态                                                                                     |
| `terminalShell`                | `string \| null`                                                                                  | `null`（`≤ 1024` 字符）        | 自定义默认终端 Shell（低于 `PAMU_TERMINAL_SHELL` 优先级）                                            |
| `autoCheckUpdates`             | `boolean`                                                                                         | `true`                         | 启动延迟与每 6 小时静默检查更新开关                                                                  |
| `autoDownloadUpdates`          | `boolean`                                                                                         | `false`                        | 检测到新版本后后台静默下载并验签（不自动安装/重启）开关                                              |
| `autoArchiveEnabled`           | `boolean`                                                                                         | `false`                        | 自动归档长期未活动线程开关                                                                           |
| `autoArchiveAfterDays`         | `number`                                                                                          | `30`（预设 `3/7/14/30/60/90`） | 自动归档保留天数阈值                                                                                 |
| `worktreesDirectory`           | `string \| null`                                                                                  | `null`（`≤ 1024` 字符）        | 受管 Worktree 基准目录（留空用 `<home>`，固定后缀 `.pamu/worktrees`）                                |
| `previousWorktreesDirectories` | `string[]`                                                                                        | `[]`（上限 `16`）              | 历史受管 Worktree 根目录列表（保留识别）                                                             |
| `externalMcpServers`           | `Record<string, ExternalMcpServerConfig>`                                                         | `{}`（上限 `64`）              | 用户级外部 MCP 元数据配置（已移除 `cwd`，始终在当前工作区目录启动；远程 URL 支持 `${env:VAR}` 模板） |
| `closeToTray`                  | `boolean`                                                                                         | `false`                        | 关窗最小化到系统托盘开关                                                                             |
| `uiZoomPercent`                | `number`                                                                                          | `100`（`50`–`250`）            | 整页原生缩放百分比（`Webview::set_zoom`）                                                            |
| `uiFontSize`                   | `number`                                                                                          | `14`（`10`–`36` px）           | 主界面基础字号                                                                                       |
| `codeFontSize`                 | `number`                                                                                          | `13`（`10`–`36` px）           | 代码块、Diff 与只读预览等宽字号                                                                      |
| `preferredExternalEditor`      | `string \| null`                                                                                  | `null`（`≤ 512` 字符）         | 首选外部 IDE / 编辑器命令或绝对路径                                                                  |
| `outboundProxy`                | `{ mode: "system" \| "direct" \| "custom", customUrl?, noProxy?, username?, passwordSecretRef? }` | `mode: "system"`               | 全局出站代理（`customUrl` 支持 `host:port` 且禁内嵌 `user:pass@`；密码入库 `secrets.enc`）           |
| `disabledUserSkills`           | `string[]`                                                                                        | `[]`（上限 `256`）             | 用户全局禁用的技能标识列表                                                                           |
| `workspaceReasoningEfforts`    | `Record<string, string>`                                                                          | `{}`（上限 `256`）             | 按 `<workspaceId>:<instanceId>` 记忆的思考强度                                                       |

## 仓库与工作区配置文件

| 文件                        | 位置与格式                  | 约束与行为                                                                                                                                                                             |
| --------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.worktreeinclude`          | 源仓库根目录 glob 行规则    | 文件 `≤ 64 KiB`、规则 `≤ 256` 行；建 Worktree 时复制被忽略本地文件（上限 `64` 个 / `16 MiB`），不跟随 symlink、不覆写已跟踪文件                                                        |
| `.pamu/worktree-setup.json` | `{ "setupCommand": "..." }` | 文件 `≤ 16 KiB`、命令 `≤ 8,192` 字符；首次触发经工作区一次性确认后可自动在内置终端执行                                                                                                 |
| `.mcp.json`                 | 工作区根目录外部 MCP 声明   | 上限 `64` 个服务；本机工作区默认透传（未解析或超限项仍保留原生加载），始终在当前工作区目录启动，远程 URL 支持 `${env:VAR}` 与 `${VAR}` 模板，支持逐项启停覆盖并与用户全局 MCP 故障隔离 |
| `skills-lock.json`          | 仓库根开发技能锁定清单      | 锁定仓级开发技能（如 `shadcn`）；本地恢复执行 `bunx skills experimental_install`                                                                                                       |

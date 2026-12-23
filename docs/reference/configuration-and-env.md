# 配置项与环境变量

## 环境变量

### 运行期

| 变量                         | 默认 / 行为                   | 作用                                                                        |
| ---------------------------- | ----------------------------- | --------------------------------------------------------------------------- |
| `PAMU_TERMINAL_SHELL`        | 未设                          | 覆盖默认终端 Shell（优先级高于 `settings.json` `terminalShell` 与平台探测） |
| `PAMU_GIT_BINARY`            | 未设                          | 覆盖本机 `git` 可执行文件路径                                               |
| `PAMU_GH_BINARY`             | 未设                          | 覆盖本机 `gh` 可执行文件路径                                                |
| `PAMU_PRICING_CATALOG_URL`   | `https://models.dev/api.json` | 覆盖模型定价目录远端地址                                                    |
| `PAMU_UPDATE_ENDPOINT`       | GitHub Releases `latest.json` | 覆盖自动更新清单端点（仅允许 `https://`）                                   |
| `PAMU_DISABLE_AUTO_UPDATE`   | 未设                          | 设为 `1` / `true` / `yes`（忽略大小写）禁用自动更新                         |
| `PAMU_CLAUDE_DISABLE_BYPASS` | 未设                          | 设为 `1` / `true` / `disable` 禁用 Claude `bypassPermissions` 权限模式      |
| `PAMU_CLAUDE_DISABLE_AUTO`   | 未设                          | 配合上项设为 `1` / `true` / `disable` 同步禁用 Claude `auto` 权限模式       |

### 构建、CI 与发布

| 变量                        | 取值                        | 作用                                                                              |
| --------------------------- | --------------------------- | --------------------------------------------------------------------------------- |
| `PAMU_ENABLE_WINDOWS_SIGN`  | 未设 / `""` / `"0"` / `"1"` | 开启 Windows Authenticode 签名与校验（非法值 fail-closed）                        |
| `PAMU_WINDOWS_PUBLISHER_CN` | 证书 Subject CN             | Windows 签名产物 `SignerCertificate.Subject` 校验期望值                           |
| `PAMU_ENABLE_MAC_SIGN`      | 未设 / `""` / `"0"` / `"1"` | 开启 macOS 签名、公证与 `stapler` 校验（非法值 fail-closed）                      |
| `PAMU_XTASK_BIN`            | 可执行文件路径              | 覆盖发布脚本调用的预编译 `xtask` 二进制路径                                       |
| `PAMU_UPDATE_CONTRACTS`     | `"1"`（默认只读校验）       | 由 `bun run build:contracts` 传入，允许 `export_contracts` 重写 `@pamu/contracts` |
| `PAMU_WORKSPACE_ROOT`       | 由 `.cargo/config.toml` 设  | Cargo 测试定位仓根的单源路径锚点                                                  |

## `settings.json` 字段（schema v1）

来源：`core/runtime/src/host_contracts/settings.rs`。仅接受 `version: 1`；不存放明文凭据（敏感字段仅存 `sec_*` 引用）。

| 字段（camelCase）              | 类型                                                               | 默认值 / 约束                                          |
| ------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `version`                      | `number`                                                           | `1`                                                    |
| `theme`                        | `"system" \| "light" \| "dark"`                                    | `"system"`                                             |
| `language`                     | `"system" \| "zh-cn" \| "en-us"`                                   | `"system"`                                             |
| `window`                       | `{ width, height, x, y, maximized } \| null`                       | `null`（宿主独占维护）                                 |
| `providerInstances`            | `Record<string, ProviderInstanceConfig>`                           | 预置 5 家内置实例，上限 `64`                           |
| `defaultProviderInstanceId`    | `string \| null`                                                   | `null`                                                 |
| `onboardingDismissed`          | `boolean`                                                          | `false`                                                |
| `terminalShell`                | `string \| null`                                                   | `null`（≤ `1024` 字符）                                |
| `autoCheckUpdates`             | `boolean`                                                          | `true`                                                 |
| `worktreesDirectory`           | `string \| null`                                                   | `null`（≤ `1024` 字符，未设用 `<data_dir>/worktrees`） |
| `previousWorktreesDirectories` | `string[]`                                                         | `[]`（上限 `16`）                                      |
| `externalMcpServers`           | `Record<string, ExternalMcpServerConfig>`                          | `{}`（上限 `64`）                                      |
| `closeToTray`                  | `boolean`                                                          | `false`                                                |
| `uiZoomPercent`                | `number`                                                           | `100`（`80`–`150`）                                    |
| `uiFontSize`                   | `number`                                                           | `14`（`12`–`20` px）                                   |
| `codeFontSize`                 | `number`                                                           | `13`（`12`–`20` px）                                   |
| `preferredExternalEditor`      | `string \| null`                                                   | `null`（≤ `512` 字符）                                 |
| `outboundProxy`                | `{ mode: "system" \| "direct" \| "custom", customUrl?, noProxy? }` | `mode: "system"`                                       |
| `disabledUserSkills`           | `string[]`                                                         | `[]`（上限 `256`）                                     |

## 仓库级配置文件

| 文件                        | 约束与行为                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.worktreeinclude`          | 源仓库根目录 glob 规则（文件 ≤ `64 KiB`、规则 ≤ `256` 行）；新建受管 Worktree 时复制被 `.gitignore` 忽略的本地文件（上限 `64` 个 / `16 MiB`），不跟随符号链接、不覆盖已跟踪文件 |
| `.pamu/worktree-setup.json` | `{ "setupCommand": "..." }`（文件 ≤ `16 KiB`、命令 ≤ `2048` 字符）；经 SHA-256 声明摘要信任确认后在内置终端透明执行                                                             |
| `.mcp.json`                 | 工作区级外部 MCP 声明（上限 `64` 个服务）；默认未信任，经 SHA-256 声明摘要确认后按会话原生直传                                                                                  |
| `skills-lock.json`          | 仓级开发技能版本锁定清单（如 `shadcn`），本地恢复可运行 `bunx skills experimental_install`                                                                                      |

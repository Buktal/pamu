# 环境变量参考

汇总仓内生产代码与自动化流水线读取的全部 `PAMU_*` 环境变量（不含适配器子进程内部协议注入变量）。

## 运行期环境变量

| 变量                                       | 默认 / 行为                    | 作用                                                                            |
| ------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------- |
| `PAMU_TERMINAL_SHELL`                      | 未设                           | 覆盖默认终端 Shell（优先级高于 `settings.json` `terminalShell` 与平台自动探测） |
| `PAMU_GIT_BINARY`                          | 未设                           | 覆盖本机 `git` 可执行文件路径                                                   |
| `PAMU_GH_BINARY`                           | 未设                           | 覆盖本机 `gh` 可执行文件路径                                                    |
| `PAMU_GLAB_BINARY`                         | 未设                           | 覆盖本机 `glab` 可执行文件路径                                                  |
| `PAMU_PRICING_CATALOG_URL`                 | `https://models.dev/api.json`  | 覆盖模型定价目录远端地址                                                        |
| `PAMU_SKILLS_REGISTRY_URL`                 | `https://skills.sh/api/search` | 覆盖公开技能目录检索地址（默认仅允许 `https://`，显式覆盖时允许回环地址）       |
| `PAMU_UPDATE_ENDPOINT`                     | GitHub Releases `latest.json`  | 覆盖自动更新清单端点（仅允许 `https://`）                                       |
| `PAMU_DISABLE_AUTO_UPDATE`                 | 未设                           | 设为 `1` / `true` / `yes`（忽略大小写）禁用自动更新                             |
| `PAMU_CLAUDE_DISABLE_BYPASS`               | 未设                           | 设为 `1` / `true` / `disable` 禁用 Claude `bypassPermissions` 权限模式          |
| `PAMU_CLAUDE_DISABLE_AUTO`                 | 未设                           | 配合上项设为 `1` / `true` / `disable` 同步禁用 Claude `auto` 权限模式           |
| `PAMU_PROBE_VERSION_TIMEOUT_SECS`          | `15 s`（上限 `180 s`）         | 覆盖 CLI 版本探测超时秒数                                                       |
| `PAMU_CLAUDE_AUTH_TIMEOUT_SECS`            | `20 s`（上限 `180 s`）         | 覆盖 Claude 登录状态探测超时秒数                                                |
| `PAMU_CODEX_APP_SERVER_PROBE_TIMEOUT_SECS` | `20 s`（上限 `180 s`）         | 覆盖 Codex `app-server` 探测超时秒数                                            |
| `PAMU_CODEX_LOGIN_STATUS_TIMEOUT_SECS`     | `15 s`（上限 `180 s`）         | 覆盖 Codex `login status` 探测超时秒数                                          |
| `PAMU_CODEX_CATALOG_TIMEOUT_SECS`          | `12 s`（上限 `180 s`）         | 覆盖 Codex `model/list` 模型目录探测超时秒数                                    |
| `PAMU_OPENCODE_REMOTE_PROBE_TIMEOUT_SECS`  | `8 s`（上限 `180 s`）          | 覆盖远程 OpenCode 服务探测超时秒数                                              |
| `PAMU_ACP_HANDSHAKE_TIMEOUT_SECS`          | `30 s`（上限 `180 s`）         | 覆盖通用 ACP `initialize` 与会话建连握手超时秒数                                |
| `PAMU_ANTIGRAVITY_HANDSHAKE_TIMEOUT_SECS`  | `90 s`（上限 `180 s`）         | 覆盖 Antigravity ACP 握手与会话建连超时秒数                                     |
| `PAMU_ANTIGRAVITY_VERSION_TIMEOUT_SECS`    | `90 s`（上限 `180 s`）         | 覆盖 Antigravity 版本探测超时秒数                                               |
| `PAMU_ANTIGRAVITY_USAGE_TIMEOUT_SECS`      | `60 s`（上限 `180 s`）         | 覆盖 Antigravity 配额窗口读取超时秒数                                           |
| `PAMU_ANTIGRAVITY_CATALOG_TIMEOUT_SECS`    | `90 s`（上限 `180 s`）         | 覆盖 Antigravity 模型目录探测超时秒数                                           |
| `PAMU_MCP_PROXY_TOKEN`                     | 未设                           | 由 ACP Stdio 自动桥接注入给 `pamu mcp --http-proxy` 的短效 Bearer 鉴权令牌      |
| `PAMU_MCP_SHIM_HEADERS_JSON`               | 未设                           | 由 Pamu 注入给按需启动的 `pamu mcp-compat-shim` 兼容垫片的请求头 JSON           |
| `PAMU_PI_MCP_CONFIG_FILE`                  | 未设                           | 由 Pi 适配器注入给内置扩展的 `0600` 临时 MCP 服务配置文件路径                   |
| `PAMU_ROOT_PATH`                           | Setup 运行时注入               | 由受管 Worktree Setup（交互 PTY 与定时任务无头路径）注入的工作区主目录路径      |
| `PAMU_WORKTREE_PATH`                       | Setup 运行时注入               | 由受管 Worktree Setup 注入的当前受管 Worktree 根目录路径                        |
| `PAMU_BRANCH`                              | Setup 运行时注入               | 由受管 Worktree Setup 注入的当前受管 Worktree 检出分支名（分离 HEAD 时为空串）  |
| `PAMU_WORKTREE_BUCKET`                     | Setup 运行时注入               | 由受管 Worktree Setup 注入的当前受管 Worktree `<8-hex>` 桶目录标识              |

## 识别的外部 / 适配器环境变量

| 变量                  | 作用                                                                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MISE_OFFLINE`        | 仅在 CLI 探测子进程（`probe_command` 与独立目录探测）注入 `1`，避免探测触发网络下载；不影响正常对话                                                                                       |
| `CODEX_SQLITE_HOME`   | Codex 影子目录模式下默认指向基准目录（防止多账号 WAL 冲突）；实例显式设置时优先保留用户值                                                                                                 |
| `CLAUDE_CONFIG_DIR`   | 覆盖 Claude 原生配置、规则、技能与 MCP 发现根目录                                                                                                                                         |
| `CODEX_HOME`          | 覆盖 Codex 原生配置、规则、技能与 MCP 发现根目录                                                                                                                                          |
| `OPENCODE_CONFIG_DIR` | 覆盖 OpenCode 原生配置、规则、技能与 MCP 发现根目录（优先级高于 `XDG_CONFIG_HOME`）                                                                                                       |
| `XDG_CONFIG_HOME`     | 作为 OpenCode 原生配置目录回退前缀（`<XDG_CONFIG_HOME>/opencode`）                                                                                                                        |
| `PI_CODING_AGENT_DIR` | 覆盖 Pi 原生规则与技能发现根目录                                                                                                                                                          |
| `PATH`                | macOS/Linux 图形启动后台登录 Shell 采集（`3 s` 上界）合并用户 `PATH` 至 CLI 发现与派生子进程，不覆盖显式终端前置路径                                                                      |
| `SSL_CERT_FILE`       | macOS/Linux 登录 Shell 采集并在未显式设置时继承；启用自定义 `.pem` 根证书时向派生子进程指向宿主合并的 `cache/ca-bundle.pem`（系统根证书 + 自定义 `.pem`），绝不覆盖 Provider 实例显式配置 |
| `SSL_CERT_DIR`        | macOS/Linux 登录 Shell 采集并在进程未显式设置时向派生子进程继承                                                                                                                           |
| `NODE_EXTRA_CA_CERTS` | macOS/Linux 登录 Shell 采集并在未显式设置时继承；启用自定义 `.pem` 根证书时向派生子进程直接指向用户 `.pem` 文件，绝不覆盖 Provider 实例显式配置                                           |
| `SSH_AUTH_SOCK`       | macOS/Linux 登录 Shell 采集并在进程未显式设置时向派生子进程继承（保障图形冷启下的 Git/SSH 代理连通）                                                                                      |

## 构建、CI 与发布环境变量

| 变量                        | 取值                         | 作用                                                                               |
| --------------------------- | ---------------------------- | ---------------------------------------------------------------------------------- |
| `PAMU_ENABLE_WINDOWS_SIGN`  | 未设 / `""` / `"0"` / `"1"`  | 开启 Windows Authenticode 签名与校验（非法值中止构建）                             |
| `PAMU_WINDOWS_PUBLISHER_CN` | 证书 Subject CN              | Windows 签名产物 `SignerCertificate.Subject` 校验期望值                            |
| `PAMU_ENABLE_MAC_SIGN`      | 未设 / `""` / `"0"` / `"1"`  | 开启 macOS 签名、公证与 `stapler` 校验（非法值中止构建）                           |
| `PAMU_UPDATE_CONTRACTS`     | `"1"`（默认只读校验）        | 由 `mise run contracts-build` 传入，允许 `export_contracts` 重写 `@pamu/contracts` |
| `PAMU_WORKSPACE_ROOT`       | 由 `.cargo/config.toml` 设置 | Cargo 测试定位仓库根目录的单源路径锚点                                             |

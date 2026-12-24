# 环境变量参考

汇总仓内生产代码与自动化流水线读取的全部 `PAMU_*` 环境变量（不含适配器子进程内部协议注入变量）。

## 运行期环境变量

| 变量                         | 默认 / 行为                   | 作用                                                                            |
| ---------------------------- | ----------------------------- | ------------------------------------------------------------------------------- |
| `PAMU_TERMINAL_SHELL`        | 未设                          | 覆盖默认终端 Shell（优先级高于 `settings.json` `terminalShell` 与平台自动探测） |
| `PAMU_GIT_BINARY`            | 未设                          | 覆盖本机 `git` 可执行文件路径                                                   |
| `PAMU_GH_BINARY`             | 未设                          | 覆盖本机 `gh` 可执行文件路径                                                    |
| `PAMU_PRICING_CATALOG_URL`   | `https://models.dev/api.json` | 覆盖模型定价目录远端地址                                                        |
| `PAMU_UPDATE_ENDPOINT`       | GitHub Releases `latest.json` | 覆盖自动更新清单端点（仅允许 `https://`）                                       |
| `PAMU_DISABLE_AUTO_UPDATE`   | 未设                          | 设为 `1` / `true` / `yes`（忽略大小写）禁用自动更新                             |
| `PAMU_CLAUDE_DISABLE_BYPASS` | 未设                          | 设为 `1` / `true` / `disable` 禁用 Claude `bypassPermissions` 权限模式          |
| `PAMU_CLAUDE_DISABLE_AUTO`   | 未设                          | 配合上项设为 `1` / `true` / `disable` 同步禁用 Claude `auto` 权限模式           |

## 构建、CI 与发布环境变量

| 变量                        | 取值                         | 作用                                                                               |
| --------------------------- | ---------------------------- | ---------------------------------------------------------------------------------- |
| `PAMU_ENABLE_WINDOWS_SIGN`  | 未设 / `""` / `"0"` / `"1"`  | 开启 Windows Authenticode 签名与校验（非法值中止构建）                             |
| `PAMU_WINDOWS_PUBLISHER_CN` | 证书 Subject CN              | Windows 签名产物 `SignerCertificate.Subject` 校验期望值                            |
| `PAMU_ENABLE_MAC_SIGN`      | 未设 / `""` / `"0"` / `"1"`  | 开启 macOS 签名、公证与 `stapler` 校验（非法值中止构建）                           |
| `PAMU_XTASK_BIN`            | 可执行文件路径               | 覆盖发布脚本调用的预编译 `xtask` 二进制路径                                        |
| `PAMU_UPDATE_CONTRACTS`     | `"1"`（默认只读校验）        | 由 `mise run contracts-build` 传入，允许 `export_contracts` 重写 `@pamu/contracts` |
| `PAMU_WORKSPACE_ROOT`       | 由 `.cargo/config.toml` 设置 | Cargo 测试定位仓库根目录的单源路径锚点                                             |

# Pamu 用户指南：安装、配置与排障

欢迎使用 Pamu（早期预览版 `0.x`）。本文帮助你完成安装校验、连接本机 AI 编程工具、日常快捷操作、自动更新、常见问题排查与安全卸载。

## 1. 下载与安装

前往 [GitHub Releases](https://github.com/Buktal/pamu/releases/latest) 下载对应系统的安装包及同版本校验文件 `SHA256SUMS`。

| 平台                      | 安装包                          | 安装方式                                                                         | 应用内更新   |
| ------------------------- | ------------------------------- | -------------------------------------------------------------------------------- | ------------ |
| Windows x64               | `Pamu_<version>_x64-setup.exe`  | 运行安装向导（支持含中文/空格路径与覆盖升级；缺少 WebView2 时按提示补装）        | 支持         |
| macOS（Apple Silicon）    | `Pamu_<version>_aarch64.dmg`    | 打开 `.dmg`，将 `Pamu.app` 拖入「应用程序」后启动                                | 支持         |
| macOS（Intel）            | `Pamu_<version>_x64.dmg`        | 同上                                                                             | 支持         |
| Ubuntu x64（`.deb`）      | `Pamu_<version>_amd64.deb`      | `sudo apt install ./Pamu_<version>_amd64.deb`（已验证 Ubuntu 24.04 / 26.04 LTS） | 手动下载新版 |
| Ubuntu x64（`.AppImage`） | `Pamu_<version>_amd64.AppImage` | `chmod +x ./Pamu_<version>_amd64.AppImage && ./Pamu_<version>_amd64.AppImage`    | 支持         |

### 校验安装包（`SHA256SUMS`）

下载后可核对文件是否完整无篡改：

- **Windows（PowerShell）**：`Get-FileHash .\Pamu_<version>_x64-setup.exe -Algorithm SHA256`，与 `SHA256SUMS` 对应行比对（不区分大小写）。
- **macOS（终端）**：`shasum -a 256 Pamu_<version>_aarch64.dmg` 或 `shasum -a 256 -c SHA256SUMS --ignore-missing`。
- **Ubuntu / Linux（终端）**：`sha256sum -c SHA256SUMS --ignore-missing`。

### 首次打开的系统安全提示（Early Preview）

早期预览版暂未购买商业 Windows / macOS 代码签名证书，首次打开时系统可能出现提示：

- **Windows**：点击「**更多信息**」→「**仍要运行**」。
- **macOS**（任选一种方式）：
  - 打开「**系统设置 → 隐私与安全性**」，点击底部 Pamu 记录旁的「**仍要打开**」；
  - 将 `Pamu.app` 放入 `/Applications` 后，在终端运行 `xattr -dr com.apple.quarantine /Applications/Pamu.app`。

> 应用内自动更新始终会校验发布方的数字签名；任何被篡改或签名不匹配的更新包都会被直接拒装。

## 2. 连接你的 AI 编程工具（Provider）

Pamu 直接使用你电脑上已经安装并登录的 AI 编程命令行工具，不中转你的对话，也不转售额度。可在首次启动引导页或「**设置 → 智能体市场**」添加和管理。

| 工具                   | 使用前提                                  | 登录 / 密钥方式                                                                                                 |
| ---------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Claude Code**        | **Node.js 18.14+** 与 `claude` CLI        | 运行 `claude auth login`，或配置 `ANTHROPIC_API_KEY`；支持多账号目录隔离                                        |
| **Codex**              | `codex` CLI                               | ChatGPT 登录或配置 `OPENAI_API_KEY`；支持多实例独立配置目录                                                     |
| **Google Antigravity** | `agy` CLI                                 | 在「**设置 → 智能体市场**」实例详情中选择登录方式（Google 个人 / 企业 OAuth、Gemini API Key 或 Agent Platform） |
| **OpenCode 2.x**       | 仅支持 2.x 版本                           | 本机在终端登录；也可填写已有远端 OpenCode 2.x 服务地址与密码                                                    |
| **Pi**                 | `pi` CLI                                  | 在终端或实例的敏感环境变量中配置模型密钥                                                                        |
| **通用 ACP**           | 官方目录条目，或本机兼容 ACP 的自定义命令 | 按命令自身要求或标准认证流程完成登录                                                                            |

### 三个实用说明

- **官方命令引导，安全移除**：Pamu 优先识别系统已安装的工具；缺失或需要升级/卸载时，界面会直接显示官方命令，方便你一键复制（在「探索市场」安装或升级时也可发送到内置终端运行）。移除某个智能体只会删除 Pamu 里的配置，**不会**卸载本机命令行工具或删除历史对话。
- **多账号与加密保存**：同一类工具最多可添加 64 个独立实例。标记为「敏感」的密钥和密码会通过系统钥匙串保护的主密钥加密存储在本地 `secrets.enc` 中，界面不回显明文。
- **找不到已安装的命令？**：如果工具装在版本管理器目录等非标准位置，可以在实例设置里手动填入可执行文件路径，点击「**保存并检测**」。

## 3. 快速上手与常用设置

1. **打开本地目录**：点击左侧栏「**打开本地目录**」选择 Git 仓库或普通文件夹，再点击「**新对话**」开始对话。也可前往「**设置 → 常规**」一键安装终端命令 `pamu`（免管理员权限），安装后可在任意本地项目目录运行 `pamu .` 或 `pamu <目录>` 直接唤起窗口并打开工作区（仅支持本机目录，自动拒绝网络共享路径）。
2. **选择合适的权限模式**：
   - **只读**：AI 只能阅读和分析代码，不能修改文件或执行写入命令，最适合初次浏览项目。
   - **变更前确认（默认）**：每次修改或执行敏感操作前都会请求你批准。
   - **自动编辑**：自动允许文件修改，高风险命令仍需你确认。
   - **完全访问**：放宽审批限制，仅建议在你明确了解风险时开启。
3. **5 个最常用快捷键**（macOS 将 `Ctrl` 换为 `⌘`）：
   - `Ctrl+K`：打开命令面板（快速搜索对话、切换工作区、执行命令）
   - `Ctrl+N`：新对话
   - `Ctrl+B`：展开或收起左侧栏
   - `Ctrl+J`：展开或收起底部内置终端
   - `Ctrl+,`：打开全局设置
4. **网络受限时配置代理**：前往「**设置 → 常规 → 全局网络代理**」，可选择跟随系统代理、直连或自定义 HTTP / SOCKS5 代理地址，保存后立即对应用和子工具生效。
5. **进阶工作台能力**：
   - **定时任务**：从左侧栏「**定时任务**」创建一次性、固定间隔或每周固定时间任务（支持 `/` 命令、`$` 技能、`@` 文件引用与可选前置检查命令）。Windows 与 Linux 用户如需在关闭主窗口后继续执行任务，请在「**设置 → 常规**」开启「**关闭窗口时最小化到系统托盘**」。
   - **调用轨迹与侧聊**：在对话顶栏切换「**对话 | 轨迹**」可查看每轮耗时、Token、缓存命中率、工具步骤与错误编号；在消息或右侧 Markdown 预览中选中文字可点击「**引用**」或「**侧聊提问**」（侧聊继承父对话初始权限模式，且可随时自由切换）。
   - **只读文档、图片标注与网页预览**：右侧面板支持预览 `PDF`、`Word`、`Excel`、`PPT`（最多 25 MiB），以及图片放大与标注后直接加入当前输入框；工作区 `.html` / `.htm` 文件和本地开发地址可直接在右侧内置网页预览打开，并支持拾取页面元素引用至对话。
   - **外部 MCP 工具与 OAuth 登录**：前往「**设置 → MCP 服务器**」，可通过表单或「**JSON / 智能粘贴**」（支持 JSON、`claude mcp add`、`codex mcp add`、远程链接或启动命令）添加本地与远程 MCP 服务，也可从工作区 `.mcp.json` 或已有工具配置导入。Streamable HTTP 远程服务支持「**账号登录 (OAuth)**」，直接在服务行点击「**登录**」完成浏览器授权，并可随时「**重新登录**」或「**退出登录**」；所有密钥加密保存，编辑 JSON 时自动掩码保护。连接异常时可点击「**测试连接**」与「**排查建议**」定位原因。
   - **本地 MCP 服务（供外部工具调用 Pamu）**：前往「**设置 → 本地 MCP 服务**」开启「**启用本地 MCP 服务**」，可选择 Google Antigravity、Claude Code、Codex 或 Cursor 一键「**复制配置**」或「**写入配置**」（自动保留原注释并生成 `.bak` 备份；若已在「**设置 → 常规**」安装终端命令 `pamu` 且无外部同名命令冲突，将自动输出可移植的 `"pamu"` 命令名，否则回退为完整安装路径），让本机外部 AI 工具通过标准 MCP 调用 Pamu 中的智能体与工作区；任务结果中附带的 `pamu://thread/<对话 ID>` 链接可直接点开定位至对应对话验收。如需面向容器、WSL 或局域网接入，可按需开启「**可选 HTTP 接入**」（选择「**局域网（0.0.0.0）**」时会强制校验访问令牌）。在「**调用策略**」卡片可设定「**默认执行智能体**」、「**最高权限上限**」、「**写任务默认使用独立工作副本**」与「**启用内部智能体协同**」，外部触发的高风险操作审批仍统一在 Pamu 界面处理。
   - **`pamu://` 快速跳转链接**：安装 Pamu 后支持通过系统协议链接一键打开指定本地目录（`pamu://workspace/open?path=<本地绝对路径>`）、直达已有对话（`pamu://thread/<对话 ID>`，已归档对话将以只读预览打开）或在指定工作区预填新对话草稿（`pamu://new-thread?workspace=<工作区 ID 或本地路径>&prompt=<文本>`，提示词上限 `8 KiB`）。为保障安全，来自外部的打开目录与预填链接会自动拦截网络共享路径与不安全字符，并先弹出默认聚焦「**取消**」的确认框；确认后仅预填输入框，绝不会自动发送消息。

## 4. 自动更新

- **检查更新**：应用启动 15 秒后及持续运行时每 6 小时会自动静默检查一次（可在「**设置 → 关于**」开关）；默认仅在界面提示而不自动下载。如需在后台静默下载并校验更新，可开启「**设置 → 关于 → 自动下载更新**」（不会自动安装或重启，需要手动确认重启安装）。也可点击顶栏「**帮助与关于 → 检查更新**」手动触发。
- **安装更新**（Windows、macOS、Ubuntu `.AppImage`）：在更新弹窗点击「**下载更新**」→ 验证签名通过 → 点击「**重启并安装更新**」。若当前仍有运行中的对话、审批、工作副本创建、检查点恢复、远端推送或上下文压缩，Pamu 会先弹出安全退出确认框，等你确认后再重启升级（空闲终端与短时本地 Git 操作不会拦截）。
- **Ubuntu `.deb`**：由于 `.deb` 包不支持应用内直接覆盖，发现新版后请按提示下载新版安装包并运行 `sudo apt install ./Pamu_<version>_amd64.deb` 升级（如需应用内自动更新，可改用 `.AppImage`）。
- **失败保护**：断网、超时或签名验证不通过都不会改动现有安装，界面会保留 `Pamu 错误编号` 和重试按钮。

## 5. 常见问题与排障反馈

### 常见问题速查

- **提示找不到 CLI 或检测失败**：确认该命令在系统终端可直接运行；若安装在自定义目录，前往「**设置 → 智能体市场**」填写完整路径并点击「**保存并检测**」。
- **提示无法解密本地凭据**：通常是系统钥匙串里的主密钥缺失或 `secrets.enc` 损坏。可前往「**设置 → 数据与备份 → 清除已保存凭据**」，清除已保存的 API 密钥、外部 MCP 与代理凭据（并自动停用本地 MCP 的 HTTP 接入），清除后重新填写即可；你的历史对话与代码文件不受影响。
- **需要联网却超时**：前往「**设置 → 常规 → 全局网络代理**」检查代理地址是否正确，并按需填写 `NO_PROXY` 排除内网地址。
- **为什么新对话默认需要确认？**：在允许协助编码的同时防止 AI 未经批准误改文件或执行命令；如需纯粹浏览项目可切换为「只读」。首次选择或提交消息后，后续新建对话会沿用你最近一次选择的权限模式。

### 导出诊断包并提交反馈

1. **记录版本号与 `Pamu 错误编号`**：
   - 版本号：在「**帮助与关于 → 关于 Pamu**」或「**设置 → 关于**」一键复制。
   - `Pamu 错误编号`：会显示在失败卡片、更新报错或启动故障提示中。
2. **离线导出诊断包（`.zip`）**：
   - 点击「**帮助与关于 → 导出诊断包**」或「**设置 → 关于 → 导出诊断包**」。
   - **纯离线、保护隐私**：诊断包仅保存到本地，不会自动上传。它只包含脱敏后的基础环境、设置摘要和运行日志，**绝对不会**包含你的代码文件、对话历史数据库（`agent.sqlite3`）、加密凭据库（`secrets.enc`）或终端内容；导出时会自动抹掉密钥、密码与个人路径（大小上限 **10 MiB**，超出自动截取较旧日志）。导出完成后会自动在文件管理器中定位，你可以先解压自行检查。
3. **提交反馈**：
   - 遇错反馈：[GitHub Bug 报告表单](https://github.com/Buktal/pamu/issues/new?template=bug_report.yml)（请附上 `Pamu 错误编号` 与脱敏后的 `.zip` 诊断包）。
   - 功能建议：[GitHub Discussions · Ideas](https://github.com/Buktal/pamu/discussions/categories/ideas)。

## 6. 卸载与清理本地数据

> **安全承诺**：无论卸载还是在应用内重置，Pamu **绝不会**修改或删除你自己的代码仓库与外部 AI 工具的配置目录（如 `~/.claude`、`~/.codex`），且默认**保留** Pamu 创建的独立分支目录（默认位于 `~/.pamu/worktrees/`），防止误删尚未提交的代码。

- **Windows**：在「**系统设置 → 应用 → 已安装的应用**」中卸载（自动移除 Pamu 自身注册的开机自启项与用户级 `PATH` 条目，不影响其他应用或自定义环境变量）。如需一并清理应用数据，可在卸载向导中勾选「**删除应用数据**」（或传 `/DELETEAPPDATA`），仅会清理 `%USERPROFILE%\.pamu\data` 下的自有文件与 `%LOCALAPPDATA%\pamu-webview` 缓存，并保留 `%USERPROFILE%\.pamu\worktrees` 与 `%USERPROFILE%\.pamu\dev`。
- **macOS**：完全退出 Pamu 后将 `/Applications/Pamu.app` 移入废纸篓；如需清理本地数据，可执行：

  ```bash
  PAMU_DATA="$HOME/.pamu/data"
  rm -f "$PAMU_DATA"/agent.sqlite3* "$PAMU_DATA"/settings.json* "$PAMU_DATA"/secrets.enc "$PAMU_DATA"/running "$PAMU_DATA"/.pamu-backup-* "$PAMU_DATA"/*.tmp
  rm -rf "$PAMU_DATA"/{antigravity-tmp,attachments,backups,cache,logs,providers} \
    "$HOME/Library/Application Support/pamu" \
    "$HOME/Library/Caches/pamu" \
    "$HOME/Library/WebKit/win.buktal.pamu"
  # 确认没有未提交改动后，再按需删除 worktrees 与钥匙串主密钥：
  # rm -rf "$HOME/.pamu/worktrees" && rmdir "$PAMU_DATA" "$HOME/.pamu" 2>/dev/null || true
  # security delete-generic-password -s win.buktal.pamu -a master-key-v1
  ```

- **Ubuntu / Linux**：完全退出后执行 `sudo apt remove pamu`（或直接删除 `.AppImage`）；如需清理本地数据，可执行：

  ```bash
  PAMU_DATA="$HOME/.pamu/data"
  PAMU_LOCAL="${XDG_DATA_HOME:-$HOME/.local/share}/pamu"
  PAMU_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/pamu"
  rm -f "$PAMU_DATA"/agent.sqlite3* "$PAMU_DATA"/settings.json* "$PAMU_DATA"/secrets.enc "$PAMU_DATA"/running "$PAMU_DATA"/.pamu-backup-* "$PAMU_DATA"/*.tmp
  rm -rf "$PAMU_DATA"/{antigravity-tmp,attachments,backups,cache,logs,providers} "$PAMU_LOCAL" "$PAMU_CACHE"
  # 确认没有未提交改动后，再按需删除 worktrees 与系统钥匙串主密钥：
  # rm -rf "$HOME/.pamu/worktrees" && rmdir "$PAMU_DATA" "$HOME/.pamu" 2>/dev/null || true
  # secret-tool clear service win.buktal.pamu username master-key-v1
  ```

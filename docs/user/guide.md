# 安装、Provider 配置与排障指南

本文面向 Pamu Early Preview 用户，按顺序说明三平台安装与校验、首次运行系统放行、Provider 接入、应用内自动更新以及遇错反馈流程。

## 1. 下载与安装

前往 [GitHub Releases（最新版本）](https://github.com/Buktal/pamu/releases/latest) 下载对应平台的安装包与同版本 `SHA256SUMS` 校验清单：

| 平台                      | 安装包文件                      | 安装方式                                                                                                           | 应用内自动更新      |
| ------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Windows x64               | `Pamu_<version>_x64-setup.exe`  | 双击运行 NSIS 安装向导（仅当前用户安装，支持自选目录含中文与空格，也支持原地覆盖升级；缺少 WebView2 时按提示补装） | 支持                |
| macOS Apple Silicon       | `Pamu_<version>_aarch64.dmg`    | 打开 `.dmg`，将 `Pamu.app` 拖入「应用程序（Applications）」后从 Finder 启动                                        | 支持                |
| macOS Intel               | `Pamu_<version>_x64.dmg`        | 打开 `.dmg`，将 `Pamu.app` 拖入「应用程序（Applications）」后从 Finder 启动                                        | 支持                |
| Ubuntu x64（`.deb`）      | `Pamu_<version>_amd64.deb`      | `sudo apt install ./Pamu_<version>_amd64.deb`（在 Ubuntu 24.04 / 26.04 LTS 验证）                                  | 手动下载新版 `.deb` |
| Ubuntu x64（`.AppImage`） | `Pamu_<version>_amd64.AppImage` | `chmod +x ./Pamu_<version>_amd64.AppImage && ./Pamu_<version>_amd64.AppImage`                                      | 支持                |

### 使用 `SHA256SUMS` 校验下载文件完整性

安装前建议将下载文件与同版本 Release 中的 `SHA256SUMS` 核对一致：

- **Windows（PowerShell）**：

  ```powershell
  Get-FileHash .\Pamu_<version>_x64-setup.exe -Algorithm SHA256
  ```

  将输出的十六进制哈希（不区分大小写）与 `SHA256SUMS` 中对应文件名一行比对。

- **macOS（Terminal）**：

  ```bash
  shasum -a 256 Pamu_<version>_aarch64.dmg
  # 若同时下载了 SHA256SUMS，可直接批量校验：
  shasum -a 256 -c SHA256SUMS --ignore-missing
  ```

- **Ubuntu / Linux（Terminal）**：

  ```bash
  sha256sum -c SHA256SUMS --ignore-missing
  ```

## 2. Early Preview 首次运行系统放行指引

Early Preview 阶段暂未启用商业 Windows Authenticode 与 macOS Developer ID / 公证证书，操作系统在首次运行安装包或应用时会弹出未知发布者拦截提示：

- **Windows SmartScreen**：
  1. 双击 `*-setup.exe` 出现「Windows 已保护你的电脑」窗口。
  2. 点击「**更多信息**」，确认应用名称后点击「**仍要运行**」。
- **macOS Gatekeeper**：
  - **方式一（系统设置）**：首次双击打开被拦截后，前往「**系统设置 → 隐私与安全性**」，在页面下方找到 Pamu 拦截记录，点击「**仍要打开**」并验证密码。
  - **方式二（终端移除隔离属性）**：将 `Pamu.app` 拖入 `/Applications` 后，在终端执行：

    ```bash
    xattr -dr com.apple.quarantine /Applications/Pamu.app
    ```

- **关于更新包密码学验签**：尽管商业 OS 证书尚未开启，Pamu 的应用内自动更新仍强制使用 Tauri v2 **Ed25519** 签名校验（公钥固定内置在客户端中）。任何签名不匹配或被篡改的更新包都会被直接拒绝安装，现有安装不会被修改。

## 3. Provider 准备与接入

Pamu 直接调用本机已安装并登录的 Agent，不中转或转售 Token。首次启动时可在「连接本地 Coding Agent」引导页检测状态，也可随时在主侧栏的「**智能体市场**」统一管理与配置。

| Provider                                     | 运行前提与接入说明                                                                                                             | 认证方式                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Claude Code**                              | 需本机安装 **Node.js 18.14+**（供 Claude SDK 桥接进程使用）与 `claude` CLI                                                     | 终端执行 `claude auth login`，或在环境配置 `ANTHROPIC_API_KEY`；多实例支持独立 `CLAUDE_CONFIG_DIR`                                               |
| **Codex**                                    | 需本机 `codex` CLI（`codex app-server`）                                                                                       | 终端完成 ChatGPT 登录或配置 `OPENAI_API_KEY`；多实例支持独立 `CODEX_HOME` 或仅隔离认证的 Shadow 目录                                             |
| **Google Antigravity**                       | 专属 ACP CLI（`agy acp`）                                                                                                      | 在主侧栏「**智能体市场**」对应实例详情中选择认证方式（Google 个人 OAuth、企业 GCP OAuth、Gemini API Key 或 Agent Platform）并应用内隔离登录/登出 |
| **OpenCode 2.x**                             | 原生 HTTP/SSE（仅支持 2.x）；留空服务地址时由 Pamu 按需托管本机 `opencode serve`，也可填写远端服务 URL                         | 本机模式通过终端登录；远端模式填写服务 URL 与 Basic Auth 密码                                                                                    |
| **Pi**                                       | 本机 `pi` CLI（`pi --mode rpc` + 内嵌审批扩展）；支持自定义启动参数（不可覆盖保留参数 `--mode` / `--extension` / `--session`） | 终端或实例敏感环境变量中配置对应模型提供方密钥                                                                                                   |
| **通用 ACP（官方 ACP Registry 与本地命令）** | 支持官方 ACP Registry 目录条目，或接入任意兼容 Agent Client Protocol 的本地可执行命令与逐行字面参数（不做 Shell 拆分）         | 由目标命令自行管理或使用官方 ACP 声明的 `agent` / `terminal` / `env_var` 认证；能力在初始化握手阶段动态协商                                      |

### 常用配置提示

- **CLI 发现与官方原渠道命令引导**：
  - **优先复用本机 CLI**：Pamu 优先探测并复用用户本机已安装的 CLI，不维护私有副本，也不在后台运行自动安装/卸载器。
  - **官方原渠道命令引导**：未安装、检测到可升级版本或需卸载时，在「**智能体市场**」提供官方原渠道安装、升级或卸载命令引导（可复制命令或在内置终端执行）与官网链接，避免重复安装产生冲突副本。
  - **移除实例与本机隔离**：「从 Pamu 移除实例」仅移除 Pamu 配置，不会触碰本机 CLI、外部配置文件与 Pamu 历史线程。
- **多实例与独立凭据**：点击「**添加实例**」可为同一 Provider 创建多个隔离的 `Provider 实例`（最多 64 个），用于区分个人/工作账号或本机/远端服务。开启「敏感」开关的环境变量与远端密码通过 OS Keyring 主密钥以 `XChaCha20Poly1305` 加密写入 `Pamu 用户数据目录` 下的 `secrets.enc` 文件，保存后界面绝不回显明文。
- **手动指定可执行文件路径**：若 CLI 安装在版本管理器目录中导致自动探测未命中，可在对应 `Provider 实例` 中填写或浏览选择可执行文件路径，再点击「**保存并检测**」。

## 4. 应用内自动更新

1. **自动检查与手动检查**：应用启动 15 秒后默认静默检查一次新版本，仅在发现更新时在顶栏提示，绝不静默后台下载或强制重启。可在「**设置 → 关于与诊断**」开关「**启动时自动检查更新**」，或通过顶栏「**帮助与关于 → 检查更新**」手动检查。
2. **下载、验签与安全退出升级**：
   - 适用于 **Windows NSIS**、**macOS `.app`** 与 **Ubuntu `.AppImage`**。
   - 在更新弹窗查看精炼版本说明后点击「**下载更新**」；下载完成并通过 Ed25519 签名校验后，点击「**重启并安装更新**」。
   - 若存在在途轮次、待处理交互请求、运行中内置终端、在途本地 Git 写操作或远端交付、Worktree 创建、检查点恢复、上下文压缩或在途外部 MCP 工具调用，Pamu 会先弹出安全退出确认，完成限时结算并回收派生子进程后再交接安装。
3. **Ubuntu `.deb` 更新方式**：通过 `apt` / `.deb` 安装的包不支持应用内覆写升级。发现新版本时，Pamu 会自动降级为在「**设置 → 关于与诊断**」展示更新说明与「**前往下载安装包**」入口；下载新版 `.deb` 后执行 `sudo apt install ./Pamu_<version>_amd64.deb` 即可原地覆盖升级。如需应用内自动更新，可改用 `.AppImage`。
4. **失败保护**：网络中断、下载超时或签名校验失败时不会改动现有安装，界面会保留 `Pamu 错误编号` 与重试入口。

## 5. 遇错排查与反馈提交

遇到安装失败、CLI 探测异常、轮次报错或更新失败时，请按以下步骤收集最小且无隐私泄露的诊断信息并提交反馈：

### 步骤 1：获取 `Pamu 错误编号` 与版本号

- **`Pamu 错误编号`**：在**轮次失败卡**（`轮次执行失败` / `失败详情`）、**更新失败提示条**、**启动故障弹窗**或本地日志（顶栏「**帮助与关于 → 打开日志目录**」）中均可看到 UUID 格式错误编号（如 `550e8400-e29b-41d4-a716-446655440000`）。
- **一键复制版本号**：打开顶栏「**帮助与关于 → 关于 Pamu**」弹窗，或进入「**设置 → 关于与诊断**」，直接点击版本号即可复制到剪贴板。

### 步骤 2：离线导出脱敏 `诊断包`（`.zip`）

1. 通过顶栏「**帮助与关于 → 导出诊断包**」或「**设置 → 关于与诊断 → 导出诊断包**」打开「导出离线诊断包」弹窗。
2. 核对弹窗展示的隐私保障、白名单与体积策略：
   - **仅收录白名单文件**：`manifest.json`、`environment.json`、`settings.redacted.json`、`providers.redacted.json`、`external_mcp.redacted.json` 与脱敏后的本地轮转日志 `logs/*.jsonl`。
   - **严格硬排除**：绝不收录 `secrets.enc`（加密凭据存储）、`agent.sqlite3*`（线程历史库）、工作区源码与终端滚动历史。
   - **自动脱敏与体积上限**：自动清理已知凭据、Bearer / JWT / API Key 与 URL 密码，将用户主目录替换为 `~`、已登记工作区路径替换为 `<workspace-N>`；归档体积严格不超过 **10 MiB**（超限时按时间顺序截断较旧日志并在 `manifest.json` 标注）。
3. 确认后点击「**导出诊断包 (.zip)**」，直接流式离线写入本地并在系统文件管理器中定位（无内容预览环节，可在文件管理器中解压核验）。

### 步骤 3：提交 Bug 报告或功能建议

- **提交 Bug 报告**：
  - 在诊断包保存成功提示中点击「**前往 GitHub 反馈问题**」，或在顶栏「**帮助与关于 → 反馈问题**」、轮次失败卡「**反馈问题**」、更新失败条「**反馈问题**」点击直达 [GitHub Bug 报告表单](https://github.com/Buktal/pamu/issues/new?template=bug_report.yml)。
  - 应用生成的预填链接仅包含非敏感结构化元信息（模板、Pamu 版本、操作系统与安装形态、故障区域及可选 `Pamu 错误编号`），绝不会将本机路径、用户名、工作区名称、凭据、原始错误堆栈或线程正文写入 URL。
  - 在表单中补充复现步骤与预期/实际行为，并将步骤 2 保存的 `.zip` `诊断包` 手动拖入附件上传区后提交。
- **提出功能建议**：点击顶栏「**帮助与关于 → 功能建议**」或直接访问 [GitHub Discussions · Ideas](https://github.com/Buktal/pamu/discussions/categories/ideas)。

## 6. 卸载与清理本地数据

Pamu 严格区分应用自有数据与你的代码工作区及外部 CLI 环境：任何卸载或应用内数据重置操作均**绝不会触碰**用户工作区仓库，也**绝不会触碰**外部 CLI 本体及其配置/凭据目录（如 `~/.claude`、`~/.codex`），且默认保留受管 Worktree 目录（`worktrees/`）以防误删未提交代码。

- **Windows（NSIS 安装包）**：
  1. 在「**系统设置 → 应用 → 已安装的应用**」卸载 Pamu。
  2. 如需同步清除 Pamu 应用数据，可在卸载向导中勾选「**删除应用数据**」（或静默参数 `/DELETEAPPDATA`）。官方卸载钩子仅清理 `%APPDATA%\win.buktal.pamu` 与 `%LOCALAPPDATA%\win.buktal.pamu` 下由 Pamu 拥有的数据库、设置、加密凭据、缓存、日志与 WebView2 目录，自动保留 `%APPDATA%\win.buktal.pamu\worktrees\`。
  3. 仅当你确认不再需要受管 Worktree 中的任何文件时，再手动删除 `worktrees\` 目录。
- **macOS**：
  1. 先完全退出 Pamu，再将 `/Applications/Pamu.app` 移入废纸篓。
  2. 按需在终端清理 Pamu 自有应用数据、缓存与日志（以下命令仅清理 Pamu 自有文件，保留 `worktrees/`）：

     ```bash
     PAMU_DATA="$HOME/Library/Application Support/win.buktal.pamu"
     rm -f "$PAMU_DATA"/agent.sqlite3* "$PAMU_DATA"/settings.json* "$PAMU_DATA"/secrets.enc "$PAMU_DATA"/running "$PAMU_DATA"/.pamu-backup-* "$PAMU_DATA"/*.tmp
     rm -rf "$PAMU_DATA"/{attachments,backups,cache,logs,providers} \
       "$HOME/Library/Caches/win.buktal.pamu" \
       "$HOME/Library/Logs/win.buktal.pamu" \
       "$HOME/Library/WebKit/win.buktal.pamu"
     # 如需一并删除受管 Worktree（请先确认无未提交改动）：
     # rm -rf "$PAMU_DATA/worktrees" && rmdir "$PAMU_DATA" 2>/dev/null || true
     # 如需同时清除钥匙串中的主密钥条目：
     # security delete-generic-password -s win.buktal.pamu -a master-key-v1
     ```

- **Ubuntu / Linux**：
  1. 先完全退出 Pamu，然后卸载程序：`.deb` 安装执行 `sudo apt remove pamu`，`.AppImage` 直接删除对应文件。
  2. 按需在终端清理 Pamu 自有 XDG 数据、配置与缓存目录（保留 `worktrees/`）：

     ```bash
     PAMU_DATA="${XDG_DATA_HOME:-$HOME/.local/share}/win.buktal.pamu"
     PAMU_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/win.buktal.pamu"
     PAMU_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/win.buktal.pamu"
     rm -f "$PAMU_DATA"/agent.sqlite3* "$PAMU_DATA"/settings.json* "$PAMU_DATA"/secrets.enc "$PAMU_DATA"/running "$PAMU_DATA"/.pamu-backup-* "$PAMU_DATA"/*.tmp
     rm -rf "$PAMU_DATA"/{attachments,backups,cache,logs,providers} "$PAMU_CONFIG" "$PAMU_CACHE"
     # 如需一并删除受管 Worktree（请先确认无未提交改动）：
     # rm -rf "$PAMU_DATA/worktrees" && rmdir "$PAMU_DATA" 2>/dev/null || true
     # 如需同时清除 Secret Service 中的主密钥条目：
     # secret-tool clear service win.buktal.pamu username master-key-v1
     ```

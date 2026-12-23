# 三平台实机回归矩阵与留档手册

Pamu 桌面端发布前人工实机回归清单，覆盖 **Windows x64（NSIS / WebView2）**、**macOS arm64 & x64（DMG / WKWebView）** 与 **Ubuntu 24.04 & 26.04 x64（`.deb` & `.AppImage` / WebKitGTK）**。

## 1. 自动化前置门禁

实机回归前须全部通过：

1. `bun run check:all` 全绿（Biome、设计令牌、结构门禁、Rustfmt、`@pamu/contracts` 同步、Claude 桥构建、TS 类型检查与单测、Clippy `-D warnings` 与全量 Rust 测试含 `soak_and_regression`）。
2. [.github/workflows/desktop-packages.yml](../../.github/workflows/desktop-packages.yml) 通过（空白安装、中文空格路径、覆盖安装、当前数据库基线启动、高版本与损坏库拒开及原件字节保护、Windows `/DELETEAPPDATA` 卸载保留 `worktrees\`）。每次启动须使用独立日志或清空前次活跃日志，勿以旧 `ready` 判定；原生弹窗中的显式隔离动作留待实机回归验收。
3. 开启 OS 签名时：Windows `Get-AuthenticodeSignature` 为 `Valid`，macOS 通过 [doctor-macos-release.sh](../../scripts/packaging/doctor-macos-release.sh)。

## 2. 实机回归矩阵

每项均须验证**正常路径**与**故障/边界路径**；遇错附 `Pamu 错误编号` 与脱敏诊断包。

| 编号    | 回归域                 | 正常路径预期                                                                                                                                 | 故障 / 边界样本                                                                                                                              | Win | macOS | Ubuntu |
| ------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --- | ----- | ------ |
| **R01** | 空白安装与首启         | 校验 `SHA256SUMS` 后安装；图形入口启动并生成 `agent.sqlite3`（WAL）与 `pamu.log`；二次启动唤起主窗不双开                                     | Windows 验中文空格自选目录与缺 WebView2 引导；Ubuntu 分别验 `.deb` 与 `.AppImage` 图形启动                                                   | [ ] | [ ]   | [ ]    |
| **R02** | 版本保护与损坏恢复     | 覆盖安装后工作区、线程与 `composer_drafts` 可读；快照恢复前生成 `pre-restore` 安全点并完成冷替换重启                                         | 注入高版本库拒开提示升级且原件字节不变；注入损坏库经原生弹窗隔离为 `corrupt` 原件并重建新库，隔离失败保留主库与旁路原件                      | [ ] | [ ]   | [ ]    |
| **R03** | 应用内更新与回退       | 指向含合法 Ed25519 `.sig` 的 `latest.json` 完成检查、下载、退出屏障交接与升级（`.deb` 降级显示手动下载指引）                                 | 断网中断、撤回版本与篡改 `.sig` 验签失败，原安装零修改并展示 `Pamu 错误编号` 与重试入口                                                      | [ ] | [ ]   | [ ]    |
| **R04** | 快照、卸载与数据边界   | 「设置 → 数据与存储」导出快照，验证恢复与重置二次确认及冷重启，再运行系统卸载                                                                | 受管 `worktrees/`（含 Windows `hooks.nsi` 保护）、用户工作区代码与外部 CLI 目录（`~/.claude`、`~/.codex` 等）完好无损                        | [ ] | [ ]   | [ ]    |
| **R05** | 渲染、缩放与滚动       | 浅/深/跟随系统无首帧闪烁；跨屏重启遵守 `work_area`；`Ctrl+=`/`-`/`0` 缩放持久化；整轮虚拟滚动与 `<CodeView>` 流畅                            | 断网无外部 CDN 报错；切换 DPI（100% / 125% / 150% / 200%）布局与 Toast 不截断、不抖动                                                        | [ ] | [ ]   | [ ]    |
| **R06** | 中文 IME               | 微软拼音（Win）、原生拼音（macOS）、IBus/Fcitx5（Ubuntu）在 Lexical 输入框（顿号组合态不误变 `/`）、重命名、`Mod+K` 与问答输入正常           | 选词阶段 `Enter` / `Escape` / 方向键仅由输入法消费，不误发送、不关弹窗、不触发全局快捷键                                                     | [ ] | [ ]   | [ ]    |
| **R07** | 键盘导航与无障碍       | 纯键盘 `Tab` / `Shift+Tab` / `Esc` / 方向键遍历侧栏、`Mod+K`、设置页、工作区面板、审批卡与弹窗，焦点环清晰                                   | 关闭模态框后焦点合理回退；浅/深主题主要文案与错误提示对比度清晰                                                                              | [ ] | [ ]   | [ ]    |
| **R08** | IPC、凭据、代理与扩展  | 外链仅经系统浏览器打开；OS `keyring` + `XChaCha20Poly1305` `secrets.enc` 读写正常；全局出站代理生效；`.mcp.json` 与 Setup 脚本经摘要审查放行 | CSP 与 6 ACL 生效；拦截越界路径与未授权扩展/Setup（改脚本即 `stale_digest`）；并发 OpenCode 工作区 MCP 不串台；无密钥环环境 Fail-Closed 报错 | [ ] | [ ]   | [ ]    |
| **R09** | 托盘、进程回收与退出   | `closeToTray` 开启时 Win/Linux 关窗驻留托盘（macOS 退全屏隐藏）；点击失焦通知激活主窗；侧栏状态点准确；退出确认弹窗限时结算                  | Linux 无托盘环境平滑降级；退出后任务管理器 / `ps` 无残留子进程与 PTY；Windows 注销快速结算与强杀重开对账 `interrupted` 正常                  | [ ] | [ ]   | [ ]    |
| **R10** | 离线与动态源降级       | 断网冷启：历史线程、FTS5（含可选归档）、Grep、只读预览与外部 IDE 打开、本地 Git 及快照备份均可用                                             | Provider / ACP 目录回退本地缓存；用量定价未曾联网显示 `unknown`，曾联网回退 `models.dev` 缓存且 20 万行查询不卡实时流                        | [ ] | [ ]   | [ ]    |
| **R11** | 休眠、KeepAwake 与唤醒 | 活跃轮次期间 KeepAwake 阻止空闲休眠（终态后 60 秒释放）；休眠 5 分钟以上唤醒后界面与新轮次正常                                               | 唤醒后流断开或终端异常时明确提示错误与重试/恢复入口，不静默丢消息或重复计费                                                                  | [ ] | [ ]   | [ ]    |
| **R12** | 长线程、诊断包与上界   | 200+ 轮长历史滚动与单轮复制流畅；双 Worktree（含 `.worktreeinclude`）并行；超原 1 GiB 仍可写入                                               | 单文件预览 > 8 MiB 截断至 256 KiB 并提示外部 IDE 打开；附件 > 50 MiB 拒收；快照 > 5 份淘汰留最新；诊断包 `.zip` > 10 MiB 截旧日志            | [ ] | [ ]   | [ ]    |
| **R13** | 关于页与诊断包抽检     | 「设置 → 关于与诊断」可查版本、检查更新、打开 Releases、反馈问题与本地日志目录                                                               | 导出离线 `.zip` 并在文件管理器定位，抽检确认零凭据、零源码、零 `agent.sqlite3` 与零 `secrets.enc`                                            | [ ] | [ ]   | [ ]    |

## 3. 留档模板

每个 Release Candidate 验收完成后，粘贴至对应 GitHub Release / Issue 评论：

```markdown
### 三平台实机回归记录（Pamu vX.Y.Z · Commit `<sha>`）

- **自动化前置门禁**：`bun run check:all` [PASS/FAIL] · `desktop-packages.yml` [run-url]
- **Windows x64**（OS 版本 / WebView2 版本）：R01–R13 [全通 / 异常项与错误编号]
- **macOS arm64 / x64**（OS 版本 / 签名状态）：R01–R13 [全通 / 异常项与错误编号]
- **Ubuntu 24.04 / 26.04 x64**（桌面环境 / IME 框架）：R01–R13 [全通 / 异常项与错误编号]
- **阻断缺陷与处理结论**：[无 / 关联 Issue 编号]
```

# ADR 0009 · 离线脱敏诊断包、三平台签名门禁与自动更新

- **Status**: Revised
- **Scope**: `core/runtime/src/diagnostics_bundle/`、`apps/desktop/src-tauri/src/updater/`、`.github/workflows/release.yml`
- **Context**: 排障须离线流式脱敏零隐私泄露；更新须强验签并受退出屏障保护；OS 签名须可审计且不阻断无证书预览构建。

## Decision & Invariants

- **离线流式诊断包与本地根因日志**：纯离线直写 `.zip`（不联网）。白名单：`manifest.json`、`environment.json`、`settings.redacted.json`、`providers.redacted.json`、`external_mcp.redacted.json` 与脱敏 `logs/`；硬排除 `secrets.enc`、`agent.sqlite3`、工作区源码与终端滚动历史。本地 `pamu.log` 通过结构化 `kv` 记录有界脱敏 `detail`（`MAX_IPC_ERROR_DETAIL_BYTES = 1024`，家目录归一 `~`）；导出诊断包时由 `BundleRedactor` 基于已知密钥列表与 `<workspace-N>` 二次全量清洗。超 **10 MiB** 按时间截断旧日志并在 `manifest.json` 标注；`redact_secrets_with_values` 脱敏，CLI 参数先经 `tokenize_cli_args` 拆词再脱敏；`secrets.enc` 存在但不可读时 Fail-Closed 拒导；主目录归一 `~`，已登记工作区归一 `<workspace-N>`。导出后定位至文件管理器。
- **精简 `tauri-plugin-updater`**：模块收敛为 `updater/{mod,policy,service,state}.rs`。强制 Ed25519 验签（公钥入 `tauri.conf.json`，私钥仅存 Secret `TAURI_SIGNING_PRIVATE_KEY`），默认 HTTPS `latest.json`。启动延迟 `15 s` + **6 小时周期检查**（受 `autoCheckUpdates` 控制）；可选开关 `autoDownloadUpdates`（默认 `false`）在检测到支持应用内更新的新版本时自动后台静默下载验签并停留在 `downloaded` 就绪态，**不**在后台无人值守强杀重启，仅等待用户显式点击「重启并更新」。「重启并更新」先经 `5 s` 超时复核远端清单以作废已撤回版本（仅临时网络错误放行已验签缓存包），先完成前端草稿落盘再与 `ExitCoordinator::try_begin_data_action()` 互斥走退出屏障（ADR 0017），交接前显式卸载托盘图标。文案与原生弹窗双语化并带 `Pamu 错误编号`。
- **三平台分发与签名门禁**：Ubuntu `.deb` 首装引导手动下载新版，`.AppImage` 支持应用内更新。`PAMU_ENABLE_WINDOWS_SIGN=1` / `PAMU_ENABLE_MAC_SIGN=1` 开启且缺任一 Secret 即 Fail-Closed 中止；未开启不阻断常规 CI 与预览包。

## Rejected & Trade-offs

- **Rejected**: 内存 10 MiB 预览缓存、二分裁切与逐文件预览弹窗；10 态更新状态机、双层 async trait 与生产 HTTP 回环分支。
- **Trade-off**: 诊断包核验需在文件管理器解压 `.zip` 查看。

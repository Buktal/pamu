# 离线脱敏诊断包、三平台签名门禁与 Tauri v2 自动更新

状态：已修订（精简重型更新状态机与诊断包内存预览缓存，保留强验签与流式离线脱敏边界）

桌面端版本升级与离线排障闭环须同时满足三项约束：诊断数据纯离线流式脱敏且零凭据、源码与敏感路径泄露；更新包下载与安装经密码学验签并受安全退出屏障保护；平台代码签名在 CI 中可审计且不阻断未配置外部证书阶段的预览构建。

因此确立三项跨层架构决策：

- **严格白名单、10 MiB 有界且流式脱敏直写的 `诊断包`**：诊断包由宿主在本地纯离线流式生成标准 `.zip` 归档（绝不联网上传，遵守 ADR 0003），仅收录 `manifest.json`、`environment.json`、`settings.redacted.json`、`providers.redacted.json`（及按 ADR 0015 纳入的 `external_mcp.redacted.json`）与脱敏后的本地 JSONL 轮转日志 `logs/`，硬排除 `secrets.enc`、`agent.sqlite3`、工作区源码与终端滚动历史。废除 10 MiB 内存预览缓存、探活摘要缓存、二分预算裁切与逐文件展开预览弹窗，改为在导出入口清晰列明包含与排除清单，点击导出后直接流式脱敏写入 `.zip`（超 **10 MiB** 时按时间顺序截断旧日志并在 `manifest.json` 标注），导出完成后在系统文件管理器定位归档供用户核验；脱敏管线复用 `redact_secrets_with_values` 并按白名单清理非凭据字段，将用户主目录归一为 `~`、已登记工作区绝对路径归一为 `<workspace-N>`。
- **基于 Tauri v2 `tauri-plugin-updater` 的精简更新服务与安全退出屏障**：更新底座采用 Tauri v2 官方 `tauri-plugin-updater`（强制 Ed25519 验签，公钥写入 `tauri.conf.json`，私钥仅存 GitHub Secrets `TAURI_SIGNING_PRIVATE_KEY`），默认消费 GitHub Releases 静态 `latest.json`（仅允许 HTTPS）。废除过度封装的 10 态复杂状态机、双层 async trait 抽象及生产代码中明文 HTTP 回环测试分支，收敛为直包官方插件的精简更新模块（`updater/{mod,policy,service}.rs`），并消除安装期已验签字节的多倍内存拷贝。同时补齐启动后延迟检查与 **6 小时周期后台检查**（受 `autoCheckUpdates` 控制）及版本撤回状态作废；点击「重启并安装更新」须先通过统一安全退出屏障（ADR 0017，结算在途任务并回收 Agent 与 PTY 进程树）再交接安装；网络中断或验签失败均保持现有安装完好并保留 `Pamu 错误编号` 与重试入口。
- **三平台分级分发与显式 fail-closed 签名门禁**：Ubuntu 保留 `.deb` 作为包管理器首装分发，同时提供 `.AppImage` 承载 Tauri v2 应用内自动更新（从 `.deb` 运行时在关于页引导手动下载新版 `.deb`）。发布流水线强制执行 Tauri Ed25519 更新签名并生成多平台 `latest.json`；Windows Authenticode 签名与 macOS Developer ID 签名/公证/`stapler` 校验均由显式环境变量 `PAMU_ENABLE_WINDOWS_SIGN=1` 与 `PAMU_ENABLE_MAC_SIGN=1` 门控——开关启用时缺任一证书 Secret 立即 Fail-Closed 中止构建，未启用前不阻断无外部证书的常规 CI 与早期预览构建。

## 权衡与后果

- 取消诊断包内存预览缓存与逐文件展开窗后，大幅降低排障构建代码量与内存峰值；用户可通过文件管理器直接定位并解压查看最终 `.zip` 内容，兼顾可审阅性与简洁实现。
- 将更新服务收敛为精简实现并补齐周期检查，避免长期后台驻留托盘时错过更新或因版本撤回残留过期下载状态；代价是不再保留应用内独立的复杂 10 态调试面板。
- OS 级代码签名采用显式开关 Fail-Closed 门控而非硬编码阻断所有构建，保证无证书环境可独立验证打包链路，同时确保正式开启签名发布时不会产出未签名或未公证安装包。

# 离线脱敏诊断包、三平台签名门禁与 Tauri v2 自动更新

状态：已修订

## 背景

版本升级与离线排障须满足三项约束：诊断数据纯离线流式脱敏且零隐私泄露；更新下载与安装强制密码学验签并受退出屏障保护；OS 代码签名在 CI 可审计且不阻断无证书阶段的预览构建。

## 决策

- **离线流式脱敏诊断包**：纯离线流式生成 `.zip`（不联网上传，遵守 ADR 0003）。白名单仅含 `manifest.json`、`environment.json`、`settings.redacted.json`、`providers.redacted.json`、`external_mcp.redacted.json`（ADR 0015）与脱敏轮转日志 `logs/`；硬排除 `secrets.enc`、`agent.sqlite3`、工作区源码与终端滚动历史。不设内存预览缓存、探活摘要缓存、二分裁切或逐文件预览弹窗；导出入口列明包含/排除清单，直写 `.zip`（超 **10 MiB** 按时间顺序截断旧日志并在 `manifest.json` 标注），完成后在文件管理器定位供核验。脱敏复用 `redact_secrets_with_values`，CLI 启动参数须经 `shlex` 拆词后再脱敏（防止带引号凭据泄露）；若 `secrets.enc` 存在但无法读取（如主密钥不可用），Fail-Closed 拒绝导出未脱敏日志而非静默以空凭据列表放行；主目录归一为 `~`，已登记工作区路径归一为 `<workspace-N>`。
- **精简 `tauri-plugin-updater` 更新服务**：模块收敛为 `updater/{mod,policy,service,state}.rs`（无 10 态过度封装、双层 async trait 或生产 HTTP 回环分支，避免验签字节多倍拷贝）。强制 Ed25519 验签（公钥写入 `tauri.conf.json`，私钥仅存 GitHub Secrets `TAURI_SIGNING_PRIVATE_KEY`），默认消费 GitHub Releases 静态 `latest.json`（仅允许 HTTPS）。支持启动延迟检查与 **6 小时周期后台检查**（受 `autoCheckUpdates` 控制）及撤回版本状态作废；「重启并安装更新」须先在 5 秒超时内复核远端清单以拦截已撤回版本（仅在临时离线/网络错误时允许继续安装已验签缓存包），与 `ExitCoordinator::try_begin_data_action()` 互斥后走退出屏障（ADR 0017），并在交接安装前显式卸载系统托盘图标；网络中断、验签或安装失败不改动现有安装，面向用户的状态文案与原生弹窗均按用户语言双语本地化，保留 `Pamu 错误编号` 与重试入口。
- **三平台分发与显式签名门禁**：Ubuntu 保留 `.deb` 首装与 `.AppImage` 应用内更新（`.deb` 在关于页引导手动下载新版）。发布流水线强制 Tauri Ed25519 更新签名并生成多平台 `latest.json`。Windows Authenticode 与 macOS Developer ID 签名/公证/`stapler` 由 `PAMU_ENABLE_WINDOWS_SIGN=1` 与 `PAMU_ENABLE_MAC_SIGN=1` 门控：开启且缺任一 Secret 立即 Fail-Closed 中止构建；未开启时不阻断常规 CI 与早期预览构建。

## 权衡

- **收益**：大幅降低诊断包与更新模块代码量及内存峰值；周期检查防止后台驻留漏更或残留过期下载；兼容无证书 CI 验证并确保正式签名发布不漏签。
- **代价**：不提供应用内诊断包预览与独立 10 态更新调试面板，核验内容需在文件管理器解压 `.zip`。

# 发布、代码签名与坏版本撤回手册

适用对象：项目维护者与发版负责人 · 触发时机：配置签名密钥、执行版本发布、发布后抽检与坏版本应急撤回（架构决策见 ADR 0009）。

## 1. 发布前快速核对表

- [ ] 四处版本号已同步为同一三段 SemVer（无前导 `v`）：[package.json](../../package.json)、[apps/desktop/package.json](../../apps/desktop/package.json)、[apps/desktop/src-tauri/tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json)、[apps/desktop/src-tauri/Cargo.toml](../../apps/desktop/src-tauri/Cargo.toml)。
- [ ] `mise run check:all` 全绿，且目标提交的 [desktop-packages.yml](../../.github/workflows/desktop-packages.yml) 四平台打包冒烟已通过。
- [ ] GitHub Secrets 中已配置 `TAURI_SIGNING_PRIVATE_KEY`（与 `tauri.conf.json` 内公钥配对）。
- [ ] 若开启商业 OS 代码签名，对应平台的证书与公证 Secrets 全部就绪。
- [ ] 若发布 `1.0.0` 或重要里程碑，已完成三平台实机回归签收。

## 2. 生成 Ed25519 更新签名密钥

Pamu 使用 `tauri-plugin-updater` 强制校验更新包签名。公钥提交至 [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) 的 `plugins.updater.pubkey`；私钥仅存离线密钥库与 GitHub Secrets，禁止入库。

1. 生成密钥对：

   ```bash
   bun run tauri signer generate -- -w ~/.tauri/pamu-updater.key
   ```

2. 将私钥全文写入 GitHub Secret `TAURI_SIGNING_PRIVATE_KEY`，口令写入 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（正式发布建议设强口令）。
3. 将 `~/.tauri/pamu-updater.key.pub` 填入 `tauri.conf.json` 的 `plugins.updater.pubkey`。
4. **轮换提醒**：直接替换公钥会导致旧版客户端校验新版 `.sig` 时拒绝安装；轮换前须先发布过渡版本或提前公告手动重装说明。

## 3. Secrets、签名开关与产物映射

[.github/workflows/release.yml](../../.github/workflows/release.yml) 在编译前自动通过 `xtask` 预检（`preflight-release` / `check-release-signing`）核验目标 Release Tag 不重复、版本对齐与签名凭据；缺失或配置非法时会立即 Fail-Fast 中止构建。

### 3.1 必填项

| 名称                                 | 类型     | 说明                                                |
| ------------------------------------ | -------- | --------------------------------------------------- |
| `TAURI_SIGNING_PRIVATE_KEY`          | Secret   | Ed25519 私钥，缺失即在 `preflight` 阶段中止         |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret   | 私钥口令（可选）                                    |
| `plugins.updater.pubkey`             | 仓库配置 | `tauri.conf.json` 中的 base64 minisign Ed25519 公钥 |

### 3.2 OS 代码签名开关（Repository Variables）

开关仅接受未设置、`""`、`"0"`（关闭，仅产 Ed25519 更新签名包）或 `"1"`（开启并强制校验）；`"true"` / `"yes"` 等其他值会直接报错中止。

| 开关                       | 开启所需凭据（任选一套完整方案）                                                                                                                                                                                                                                                                                                                              | 构建后校验                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `PAMU_ENABLE_WINDOWS_SIGN` | **A（PFX）**：`WINDOWS_CERTIFICATE`（base64 `.pfx`）+ `WINDOWS_CERTIFICATE_PASSWORD`<br>**B（本机指纹）**：`WINDOWS_CERT_THUMBPRINT`<br>**C（Azure Trusted Signing）**：`AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET`、`AZURE_TRUSTED_SIGNING_ENDPOINT`、`AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`、`AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME` | `Get-AuthenticodeSignature` 验证 `pamu.exe` 与 `*-setup.exe` 为 `Valid`                                  |
| `PAMU_ENABLE_MAC_SIGN`     | **证书**：`APPLE_CERTIFICATE`（base64 `.p12`）、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`<br>**公证（二选一）**：ASC API（`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`）或 Apple ID（`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`）                                                                                                  | [doctor-macos-release.sh](../../scripts/release/doctor-macos-release.sh) 验证签名、Gatekeeper 与公证票据 |

### 3.3 平台产物与 `latest.json` 映射

| 平台        | 首装产物              | 应用内更新产物与签名                         | `latest.json` 键 |
| ----------- | --------------------- | -------------------------------------------- | ---------------- |
| Windows x64 | `*-setup.exe`（NSIS） | `*-setup.exe` + `.sig`                       | `windows-x86_64` |
| macOS arm64 | `*_aarch64.dmg`       | `Pamu_<version>_aarch64.app.tar.gz` + `.sig` | `darwin-aarch64` |
| macOS x64   | `*_x64.dmg`           | `Pamu_<version>_x64.app.tar.gz` + `.sig`     | `darwin-x86_64`  |
| Ubuntu x64  | `*_amd64.deb`         | `*_amd64.AppImage` + `.sig`                  | `linux-x86_64`   |

Ubuntu `.deb` 不支持应用内覆写更新；客户端检测到新版本后会在「设置 → 关于」提示用户手动下载新版 `.deb`。

## 4. 本地预检命令

```bash
# 校验四处版本号对齐、公钥格式与签名开关
cargo xtask check-release-signing --mode release --expected-version 0.1.0

# macOS 维护机验收已签名与公证的产物
PAMU_ENABLE_MAC_SIGN=1 bash scripts/release/doctor-macos-release.sh arm64 /path/to/Pamu.app /path/to/Pamu_0.1.0_aarch64.dmg

# 指向自定义 HTTPS 镜像验证更新链路（拒绝明文 HTTP）
PAMU_UPDATE_ENDPOINT=https://updates.example.com/pamu/latest.json pamu
```

## 5. 执行正式发布

### 5.1 版本号与发布说明规则

- **三段 SemVer、非 Prerelease**：Early Preview 统一使用 `0.1.0`、`0.1.1`、`0.2.0` 等三段版本号（不加 `-alpha` / `-preview` 后缀），以非 Prerelease 发布，保证 `/releases/latest/download/latest.json` 正常指向最新版本；仅在版本号含 `-` 时流水线才会附加 `--prerelease`。
- **Release 标题**：固定为 `Pamu vX.Y.Z`。
- **发布说明结构**：`publish` 阶段由 `git-cliff` 依据 [.config/cliff.toml](../../.config/cliff.toml) 生成 `release-notes.md`，同步写入 Release 正文与 `latest.json` 的 `notes`：
  - `<details>` 之前仅放版本号、变更计数与精炼摘要（优先取 annotated tag 正文并剥离 PGP 签名；否则提取最多 7 条 Conventional Commits），桌面更新弹窗在此截断。
  - `<details><summary>Full changelog</summary>...</details>` 内及下方保留完整提交列表、对比链接与安装/反馈页脚。

### 5.2 首次对外发布前公开访问核验

确认仓库允许**未认证 HTTPS 匿名访问**，避免客户端请求 `latest.json` 返回 404：

- `https://github.com/Buktal/pamu/releases/latest/download/latest.json` 可匿名返回有效 JSON
- `https://github.com/Buktal/pamu/releases/latest` 可匿名打开并下载安装包
- [安装与排障指南](https://github.com/Buktal/pamu/blob/main/docs/user/guide.md)、Bug 报告表单与 Discussions `Ideas` 分类可对外访问

### 5.3 触发流水线与阶段说明

1. 推荐先通过 GitHub Actions `workflow_dispatch` 传入 `tag: vX.Y.Z` 与 `draft: true` 生成草稿 Release 核验（若需在打包冒烟完成前测试草稿签名或发布说明，可额外显式勾选 `skip_packaging_gate: true` 仅跳过四平台打包门禁；正式发布或推送 tag 严禁绕过）；确认无误后再直接推送 annotated tag：

   ```bash
   git tag -a vX.Y.Z -m "- 本版本核心更新摘要"
   git push origin vX.Y.Z
   ```

2. 流水线共 4 个阶段：
   - **`preflight`**：经 `xtask` 与 [verify-release-checks.sh](../../scripts/release/verify-release-checks.sh) 校验目标 GitHub Release Tag 未发布（秒级 Fail-Fast）、四处版本号、`CI Gate` 状态、[desktop-packages.yml](../../.github/workflows/desktop-packages.yml) 四平台打包与冒烟检查（主干由 `CI` 通过后经 `workflow_run` 独立触发，产生 `Package windows-x64`、`Package macos (arm64 + x64)`、`Package ubuntu-x64`、`Smoke Ubuntu (24.04 + 26.04)` 检查，同时兼容历史提交的 `Desktop packages / ...` 复用工作流前缀；仅 `workflow_dispatch` 且 `draft: true` 时允许通过 `skip_packaging_gate: true` 跳过）、Secrets 与签名开关，并上传运行内 Linux `xtask` 二进制产物供后续阶段复用。
   - **`build-frontend-assets`**：单次构建并上传前端与 Claude 桥接共享产物。
   - **三平台构建**（`build-windows`、`build-macos`、`build-ubuntu`）：下载共享产物后并行编译（macOS 在单台 `macos-15` runner 上以 `MACOSX_DEPLOYMENT_TARGET=12.0` 串行构建并验收 `arm64` 与 `x64`），执行 OS 签名/公证验证、Ed25519 更新签名与分平台 `SHA256SUMS`（Ubuntu 复用 `preflight` 上传的 `xtask` 产物收集发布资产；Windows `artifact-signing-cli` 由 `.config/mise.lock` 统一锁定版本与 SHA-256）。
   - **`publish`**：复用 `preflight` 上传的 `xtask` 执行单遍 `prepare-release` 核对校验和、进程内 Ed25519 验签并生成 `release-notes.md`、`latest.json` 与汇总 `SHA256SUMS` → 执行 `actions/attest-build-provenance` 生成构建来源证明 → 经 `gh release create` 以 `Pamu vX.Y.Z` 发布。

3. **发布后验收成功标志**：执行下方命令返回 HTTP 200 且满足：JSON 内 `version` 等于刚发布的 `X.Y.Z`、`pub_date` 与 `notes` 非空、`platforms` 下全部 4 个键（`windows-x86_64`、`darwin-aarch64`、`darwin-x86_64`、`linux-x86_64`）均包含可匿名下载的 `url` 与非空 `signature`：

   ```bash
   curl -fsSL https://github.com/Buktal/pamu/releases/latest/download/latest.json
   ```

## 6. 坏版本撤回与私钥泄露应急

1. **切断自动更新分发**：将问题 Release 转为 Draft（若未广泛传播且无依赖，同步删除坏 tag）。GitHub 的 `/releases/latest/download/latest.json` 会立即回指上一个已发布的非 Prerelease 版本：

   ```bash
   gh release edit vX.Y.Z --draft
   ```

2. **确认回退生效**：重新执行 `curl -fsSL https://github.com/Buktal/pamu/releases/latest/download/latest.json`，确认 `version` 已回到上一个健康版本。
3. **前滚修复（严禁复用版本号）**：绝不在同一 `vX.Y.Z` 上替换安装包；修复后递增补丁号发布 `vX.Y.(Z+1)`。
4. **怀疑私钥泄露**：立即撤销泄露的 GitHub Secret 并吊销商业代码签名证书；按第 2 节重新生成 Ed25519 密钥对并更新 `tauri.conf.json` 公钥，发公告引导用户校验 `SHA256SUMS` 后手动重装新版。

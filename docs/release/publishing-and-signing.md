# 发布、代码签名与坏版本撤回手册

维护者发布 Pamu 桌面端的标准操作手册（架构决策见 ADR 0009）。

## 1. 生成 Ed25519 更新签名密钥

Pamu 使用 `tauri-plugin-updater` 强制验签。公钥提交至 [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) 的 `plugins.updater.pubkey`；私钥仅存离线密钥库与 GitHub Secrets，禁止入库。

1. 生成密钥对：

   ```bash
   bun run tauri signer generate -- -w ~/.tauri/pamu-updater.key
   ```

2. 将私钥全文写入 Secret `TAURI_SIGNING_PRIVATE_KEY`，口令写入 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（无口令可留空，正式发布建议设强口令）。
3. 将 `~/.tauri/pamu-updater.key.pub` 填入 `tauri.conf.json` 的 `plugins.updater.pubkey`。
4. **轮换提醒**：直接替换公钥会导致旧版客户端校验新版 `.sig` 时 fail-closed 拒装，轮换前须先规划过渡版本或发布手动重装公告。

## 2. Secrets、签名开关与产物映射

[.github/workflows/release.yml](../../.github/workflows/release.yml) 在构建前运行 [scripts/release/check-release-signing.mjs](../../scripts/release/check-release-signing.mjs) 执行 fail-closed 预检。

### 2.1 必填项

| 名称                                 | 类型     | 说明                                                |
| ------------------------------------ | -------- | --------------------------------------------------- |
| `TAURI_SIGNING_PRIVATE_KEY`          | Secret   | Ed25519 私钥，缺失即在 `preflight` 中止             |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret   | 私钥口令（可选）                                    |
| `plugins.updater.pubkey`             | 仓库配置 | `tauri.conf.json` 内的 base64 minisign Ed25519 公钥 |

### 2.2 OS 代码签名开关（Repository Variables）

仅接受未设置、`""`、`"0"`（关闭，仅产 Ed25519 更新签名包）或 `"1"`（开启并强制校验）；`"true"` / `"yes"` 等值直接 fail-closed 报错。

| 开关                       | 开启所需凭据（任一完整方案）                                                                                                                                                                                                                                                                                                                                  | 构建后校验                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAMU_ENABLE_WINDOWS_SIGN` | **A（PFX）**：`WINDOWS_CERTIFICATE`（base64 `.pfx`）+ `WINDOWS_CERTIFICATE_PASSWORD`<br>**B（本机指纹）**：`WINDOWS_CERT_THUMBPRINT`<br>**C（Azure Trusted Signing）**：`AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET`、`AZURE_TRUSTED_SIGNING_ENDPOINT`、`AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`、`AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME` | `Get-AuthenticodeSignature` 验证 `pamu.exe` 与 `*-setup.exe` 为 `Valid`                                                                                               |
| `PAMU_ENABLE_MAC_SIGN`     | **证书**：`APPLE_CERTIFICATE`（base64 `.p12`）、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`<br>**公证（二选一）**：ASC API（`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`）或 Apple ID（`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`）                                                                                                  | [doctor-macos-release.sh](../../scripts/release/doctor-macos-release.sh) 验证 `codesign --verify --deep --strict`、`spctl -a -vv -t exec` 与 `xcrun stapler validate` |

### 2.3 平台产物与 `latest.json` 映射

| 平台        | 首装产物              | 应用内更新产物与签名                         | `latest.json` 键 |
| ----------- | --------------------- | -------------------------------------------- | ---------------- |
| Windows x64 | `*-setup.exe`（NSIS） | `*-setup.exe` + `.sig`                       | `windows-x86_64` |
| macOS arm64 | `*_aarch64.dmg`       | `Pamu_<version>_aarch64.app.tar.gz` + `.sig` | `darwin-aarch64` |
| macOS x64   | `*_x64.dmg`           | `Pamu_<version>_x64.app.tar.gz` + `.sig`     | `darwin-x86_64`  |
| Ubuntu x64  | `*_amd64.deb`         | `*_amd64.AppImage` + `.sig`                  | `linux-x86_64`   |

Ubuntu `.deb` 不支持应用内覆写更新，客户端检测到新版时在「设置 → 关于与诊断」降级展示说明与官方下载链接。

## 3. 本地预检

```bash
# 校验版本号对齐、公钥格式与签名开关
node scripts/release/check-release-signing.mjs --mode release --expected-version 0.1.0

# macOS 维护机验收已签名与公证产物
PAMU_ENABLE_MAC_SIGN=1 bash scripts/release/doctor-macos-release.sh /path/to/Pamu.app /path/to/Pamu_0.1.0_aarch64.dmg

# 指向自定义 HTTPS 镜像验证更新链路（拒绝明文 HTTP）
PAMU_UPDATE_ENDPOINT=https://updates.example.com/pamu/latest.json pamu
```

## 4. 正式发布

### 4.1 版本与发布说明规则

- **三段 SemVer、非 Prerelease**：Early Preview 统一使用 `0.1.0`、`0.1.1`、`0.2.0` 等标准三段版本号，不加 `-alpha` / `-preview` 后缀，以**非 Prerelease** 发布，确保 `/releases/latest/download/latest.json` 正常指向最新版本；`release.yml` 仅在版本号含 `-` 时附加 `--prerelease`。
- **Release 标题**：固定为 `Pamu vX.Y.Z`。
- **结构化 `<details>` 说明**：`publish` 阶段由 `git-cliff` 依据 [.config/cliff.toml](../../.config/cliff.toml) 生成 `release-notes.md`，同时写入 GitHub Release 正文与 `latest.json` 的 `notes`：
  - `<details>` 前仅放版本号、变更计数与精炼摘要（优先取 annotated tag 正文并剥离 PGP 签名；否则从 Conventional Commits 提取最多 7 条）。桌面更新弹窗在 `<details>` 边界截断。
  - `<details><summary>Full changelog</summary>...</details>` 内及下方保留完整提交、`Full Changelog` 对比链接与安装/反馈页脚。

### 4.2 首次对外发布前核验

确保目标仓库允许**未认证 HTTPS 公开访问**，避免匿名请求 `latest.json` 返回 404：

- `https://github.com/Buktal/pamu/releases/latest/download/latest.json` 可匿名返回有效 JSON
- `https://github.com/Buktal/pamu/releases/latest` 可匿名打开并下载安装包
- [安装与排障指南](https://github.com/Buktal/pamu/blob/main/docs/user/guide.md)、Bug 报告模板与 Discussions `Ideas` 分类对外可访问

### 4.3 执行步骤

1. 同步更新四处版本号为同一三段 SemVer（无前导 `v`）：
   - [package.json](../../package.json)
   - [apps/desktop/package.json](../../apps/desktop/package.json)
   - [apps/desktop/src-tauri/tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json)
   - [apps/desktop/src-tauri/Cargo.toml](../../apps/desktop/src-tauri/Cargo.toml)
2. 确认 `bun run check:ci` 全绿且 [desktop-packages.yml](../../.github/workflows/desktop-packages.yml) 四平台打包冒烟通过。
3. 触发 [.github/workflows/release.yml](../../.github/workflows/release.yml)：
   - 推荐先通过 `workflow_dispatch` 传入 `tag: vX.Y.Z` 与 `draft: true` 生成草稿 Release 核验；
   - 或直接推送 annotated tag：

     ```bash
     git tag -a vX.Y.Z -m "- 本版本核心更新摘要"
     git push origin vX.Y.Z
     ```

4. 流水线三阶段：`preflight`（tag、四处版本号、`CI Gate`、Secrets 与签名开关预检）→ `build`（四平台编译、OS 签名/公证验证、Ed25519 签名与分平台 `SHA256SUMS`）→ `publish`（核对 `SHA256SUMS`，运行 `git-cliff`（[.config/cliff.toml](../../.config/cliff.toml)）与 [build-update-manifest.mjs](../../scripts/release/build-update-manifest.mjs) 生成 `release-notes.md`、`latest.json` 与汇总 `SHA256SUMS`，以 `Pamu vX.Y.Z` 发布）。
5. 发布后匿名抽检，核对 `version`、`pub_date`、`notes` 与四组 `platforms.*.url` / `platforms.*.signature` 均有效可下载：

   ```bash
   curl -fsSL https://github.com/Buktal/pamu/releases/latest/download/latest.json
   ```

## 5. 坏版本撤回与私钥泄露应急

1. **切断自动更新分发**：将问题 Release 转为 Draft（若尚未广泛传播且无依赖，同步删除坏 tag），GitHub 的 `/releases/latest/download/latest.json` 会立刻回指上一个 Published 的非 Prerelease 版本。

   ```bash
   gh release edit vX.Y.Z --draft
   ```

2. **确认回退生效**：重新执行 `curl -fsSL https://github.com/Buktal/pamu/releases/latest/download/latest.json`，确认 `version` 已回到上一个健康版本。
3. **前滚修复（禁止复用版本号）**：严禁在同一 `vX.Y.Z` 上替换资产；修复后递增补丁号发布 `vX.Y.(Z+1)`。
4. **怀疑私钥泄露**：立即撤销泄露的 GitHub Secret 并吊销商业代码签名证书；按第 1 节重新生成 Ed25519 密钥对并更新 `tauri.conf.json` 公钥，发公告引导用户校验 `SHA256SUMS` 后手动安装新版。

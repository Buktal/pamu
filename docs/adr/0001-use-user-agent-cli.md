# ADR 0001 · Agent CLI 发现优先与原渠道命令引导

- **Status**: Revised
- **Scope**: `core/adapters/`、`apps/desktop/src-tauri/src/providers/`
- **Context**: 外部 CLI 包管理渠道与代理环境跨平台差异大，宿主维护私有副本或后台安装卸载器脆性高且易冲突。

## Decision & Invariants

- **PATH 优先、零私有副本**：安装包不捆绑外部 Agent 运行时，数据目录不存平行 CLI 副本。5 家原生与 ACP Registry 条目统一优先扫描系统 `PATH`（Win 过滤 `Microsoft\WindowsApps` 执行别名并解析 `.cmd`/`.bat`/symlink），支持自定义可执行路径。
- **macOS/Linux 登录 Shell 环境继承**：macOS 与 Linux 图形冷启阶段在后台异步执行有界超时（`3 s`）的登录 Shell 采集，强制关闭交互 stdin（`/dev/null`，防止 Oh-My-Zsh 等提示阻塞）并以哨兵分隔 `env -0`（兼容 `fish`、`nu` 等非 POSIX Shell 及回退 POSIX 登录 Shell）提取白名单关键变量（`PATH`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`、`SSH_AUTH_SOCK`）至进程内无锁快照；解析失败或超时优雅回退且绝不阻塞主窗口首屏就绪。
- **企业自定义 `.pem` 根证书子进程安全透传**：启用自定义 `.pem` 根证书后，向派生外部 CLI 自动注入 `NODE_EXTRA_CA_CERTS`（直接指向用户 `.pem`）与 `SSL_CERT_FILE`（指向宿主合并「系统根证书 + 自定义 `.pem`」生成的缓存合并包 `cache/ca-bundle.pem`，严禁直接指向单张企业证书以防破坏公网 HTTPS 校验），且绝不覆盖 Provider 实例环境变量中显式配置的同名变量。
- **ACP 清单缓存**：`cache/acp-registry.json` 离线缓存官方 ACP Registry 元数据，强制格式校验与硬上界（`<= 1 MiB`、`<= 512` 条）。
- **原渠道命令引导**：缺失 CLI、升级（含 OpenCode `2.x` 官方入口）或卸载时展示官方原渠道标准命令（设置状态行提供紧凑一键复制，智能体市场命令弹窗支持复制或在内置终端透明执行）。
- **管理入口收敛**：实例 CRUD、ACP 目录发现与创建统一收口于「设置 → 智能体市场」；主侧栏不设独立多视图商店。
- **安全移除**：移除实例仅删 Pamu 配置并保留历史线程只读，绝不卸载本机 CLI 或删其外部配置目录。

## Rejected & Trade-offs

- **Rejected**: 私有 CLI 副本；跨包管理器后台非交互安装/升级/卸载引擎；16 路径遮蔽诊断（脆性高且违背可见可控边界）。
- **Trade-off**: 多版本 `PATH` 碰撞由用户经自定义路径或终端自行排查。

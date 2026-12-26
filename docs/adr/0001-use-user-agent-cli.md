# ADR 0001 · Agent CLI 发现优先与原渠道命令引导

- **Status**: Revised
- **Scope**: `core/adapters/`、`apps/desktop/src-tauri/src/providers/`
- **Context**: 外部 CLI 包管理渠道与代理环境跨平台差异大，宿主维护私有副本或后台安装卸载器脆性高且易冲突。

## Decision & Invariants

- **PATH 优先、零私有副本**：安装包不捆绑外部 Agent 运行时，数据目录不存平行 CLI 副本。5 家原生与 ACP Registry 条目统一优先扫描系统 `PATH`（Win 过滤 `Microsoft\WindowsApps` 执行别名并解析 `.cmd`/`.bat`/symlink），支持自定义可执行路径。
- **ACP 清单缓存**：`cache/acp-registry.json` 离线缓存官方 ACP Registry 元数据，强制格式校验与硬上界（`<= 1 MiB`、`<= 512` 条）。
- **原渠道命令引导**：缺失 CLI、升级（含 OpenCode `2.x` 官方入口）或卸载时展示官方原渠道标准命令（设置状态行提供紧凑一键复制，智能体市场命令弹窗支持复制或在内置终端透明执行）。
- **管理入口收敛**：实例 CRUD、ACP 目录发现与创建统一收口于「设置 → 智能体市场」；主侧栏不设独立多视图商店。
- **安全移除**：移除实例仅删 Pamu 配置并保留历史线程只读，绝不卸载本机 CLI 或删其外部配置目录。

## Rejected & Trade-offs

- **Rejected**: 私有 CLI 副本；跨包管理器后台非交互安装/升级/卸载引擎；16 路径遮蔽诊断（脆性高且违背可见可控边界）。
- **Trade-off**: 多版本 `PATH` 碰撞由用户经自定义路径或终端自行排查。

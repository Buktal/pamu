# Pamu 文档中心

按读者与用途分层的文档总入口：每类目录严格遵循对应受众的最佳写作风格，并保持从本页可达的唯一父索引树。

## 目录与风格约定

| 目录                 | 主要受众              | 写作风格与目标                                                 |
| -------------------- | --------------------- | -------------------------------------------------------------- |
| `docs/user/`         | 终端用户              | 友好直白、零内部黑话、与界面真实菜单完全一致的操作指南         |
| `docs/release/`      | 维护者与发版 QA       | 可复制执行的运维手册与可勾选的真机验收清单                     |
| `docs/architecture/` | 开发者与 AI Agent     | 拓扑图、依赖 DAG、归属表与核验过的仓内路径蓝图                 |
| `docs/reference/`    | 开发者、进阶用户与 AI | 单一主题精确查表，与源码及 `@pamu/contracts` 自动同步校验      |
| `docs/adr/`          | AI Coding Agent       | 高密度技术决策与不变量账本（电报式、零寒暄、直指原语与否决项） |
| `docs/agents/`       | AI Coding Agent       | 触发条件、命令模板、标签路由与可检查完成标准                   |

## 用户指南（面向终端用户）

- [Pamu 用户指南：安装、配置与排障](user/guide.md)

## 规划与发布（面向维护者与贡献者）

- [Pamu 桌面端路线图](ROADMAP.md)
- [发布、代码签名与坏版本撤回手册](release/publishing-and-signing.md)
- [三平台实机回归矩阵与留档手册](release/platform-regression-matrix.md)

## 架构与技术参考（面向开发者与 AI）

- [Pamu 系统架构](architecture/overview.md)：进程拓扑、依赖 DAG、目录布局与跨层硬边界。
- [Pamu 技术参考](reference/README.md)：IPC 协议、配置、环境变量、上界超时、Provider 能力、快捷键与目录布局查表。

## AI Coding 规范与决策（面向 AI Agent）

- [架构决策记录（ADR 0001–0019）](adr/README.md)：按触发域直达对应决策与不变量。
- [领域文档协议](agents/domain.md)
- [GitHub Issues & Wayfinder 操作规约](agents/issue-tracker.md)
- [Triage 标签路由表](agents/triage-labels.md)

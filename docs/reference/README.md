# Pamu 技术参考

按单一主题组织的精确技术事实表，数值与标识符均以仓内源码及 `@pamu/contracts` 为唯一来源，并由 `scripts/test/docs.test.ts` 自动校验同步。

- [IPC 协议与命令失败码](ipc-protocol.md) — 双前缀命令约定、12 个事件通道与 172 个 `CommandFailureCode`（源：`packages/contracts/bindings.ts`、`constants.ts`）。
- [配置文件参考](configuration.md) — `settings.json` schema v1 全部 19 个字段与仓库级配置文件约束（源：`core/runtime/src/host_contracts/settings.rs`）。
- [环境变量参考](environment-variables.md) — 运行期、构建、CI 与发布使用的全部 `PAMU_*` 环境变量。
- [容量上界与超时参数](limits-and-timeouts.md) — 按子系统分组的硬上界、超时常量与默认远端端点（源：`packages/contracts/constants.ts`）。
- [Provider 能力基线](providers.md) — 6 个内置 Provider 类型的默认强调色、静态能力矩阵与动态协商规则（源：`packages/contracts/constants.ts`）。
- [键盘快捷键](shortcuts.md) — 快捷键作用域优先级与全部 15 项快捷键 ID（源：`apps/desktop/ui/lib/shortcuts.ts`）。
- [本地数据与目录布局](data-layout.md) — 三平台标准目录、`win.buktal.pamu` 数据文件清单与 OS 凭据库条目。

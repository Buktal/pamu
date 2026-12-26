# ADR 0004 · 轮次项合批流式持久化与工具输出上界分层

- **Status**: Revised
- **Scope**: `core/runtime/`、`apps/desktop/ui/components/`
- **Context**: 逐条直写 SQLite 或在 `ThreadSnapshot` 内联全量历史工具输出会导致写抖动与数十 MiB 切线程 IPC 尖峰。

## Decision & Invariants

- **单流合批与检查点**：维持单一单调 `seq` `ThreadEvent` 流。内存持活跃轮次态，前沿立即推送 + `24 ms`（`16–33 ms`，~40 Hz）合批窗口；仅在轮次项边界、约 `2 s` 检查点、终态结算与退出时落库（FTS5 仅随正文变更更新）。流式期 `ThreadSnapshot` 合并内存活跃态与 SQLite，保障 `seq` 连续。
- **单次 ANSI 解析与截断**：仅 Rust 侧 `vte` 单次解析工具/命令输出（规整 `\r`/`\b`/CSI 清行与跨块转义），输出轻量样式段并留 **64 KiB UTF-8 安全尾部** + `truncated`；前端直渲 `<span>`（零二次解析）。结构化工具入参/结果、思考正文与失败原始详情留 **2 MiB UTF-8 安全头部**（防 OOM 安全上界，常规长思考与工具载荷零截断）。
- **轻量快照与按需展开**：`ThreadSnapshot` 内已完成工具项与思考项仅带元数据、预览（`<= 4 KiB`）及 `hasMoreDetail`/`truncated`；展开调 `get_turn_item_detail` 拉取完整留存负载。
- **高亮与 Markdown**：代码预览与 Markdown 共用 `@pierre/diffs` Shiki Worker 池（裁剪主流语言/主题子集）；显式静态配置禁用单波浪线删除线；按需懒加载 `@streamdown/mermaid`。

## Rejected & Trade-offs

- **Rejected**: 双流序号对账；前后端双解析 ANSI（`ansi-to-react`）；主线程独立 Shiki 实例；依赖压缩后反射修改 Markdown 插件。
- **Trade-off**: 进程强杀最多丢失最近 ~2s 未刷盘尾部输出，重启后由轮次对账与原生会话恢复接续。

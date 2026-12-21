# 线程硬删除、FTS5 检索与有界草稿持久化

状态：已修订

## 背景

线程历史存储需同时满足：按工作区快速检索与确定性分页、删除线程可即时释放磁盘空间，以及未发送草稿跨重启与更新可靠保留而不因机械配额锁死工作台。

## 决策

- **硬删除与确定性分页**：删除线程前先中止在途轮次与待处理交互、释放子进程，再于事务内硬删除本地线程（不动 Provider CLI 原生历史）并分批执行 `PRAGMA incremental_vacuum`。基线建表启用 `PRAGMA auto_vacuum = INCREMENTAL;`、`turns.thread_id ON DELETE CASCADE` 与 `idx_turns_thread_ordinal(thread_id, ordinal DESC)`（按 `ordinal` 而非 `rowid` 分页）；正文与失败详情统一由 `turn_items` 与 `failure_json` 承担，不设冗余 `turns.response` / `turns.error` 列。
- **FTS5 `trigram` 与短词有界降级**：基于 `rusqlite` 内置 FTS5 建立无内容 `trigram` 倒排索引，覆盖线程标题、用户提问与 `turn_items` 助手回复正文（排除工具输出与思考正文）。`thread_search_docs` 配 `AFTER DELETE` 触发器联动清理 `thread_search_fts`（`contentless_delete=1`）。查询 ≥ 3 字符走 FTS5；1–2 字符降级为有界子串扫描（最多 20,000 条最新消息，经读连接池执行）；检索栏支持可选包含已归档线程开关。
- **无硬只读配额锁死**：不设 `1 GiB` 硬只读锁死门禁（无 `ensure_writable_quota` 及配额事件流）。设置页按需展示数据库与附件占用并提供清理建议；物理磁盘满统一由 `SQLITE_FULL` 经结构化 `命令失败码` 诚实暴露。
- **有界草稿表（`composer_drafts`）**：持久化 Lexical 对话输入框草稿（`text` + `rich_doc_json`），上限 64 线程 LRU、单条 256 KiB UTF-8 安全截断、300 ms 防抖写入，随线程硬删除级联清理。

## 权衡

- **收益**：空间即时回收、已删敏感历史不残留，重度附件场景不中断编码，草稿跨重启与自动更新零丢失且表体积有界。
- **代价**：不提供软删除与本地删除撤销（undo）；误删防护由归档管理与删除前确认弹窗承担。

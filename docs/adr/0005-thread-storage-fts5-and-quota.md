# ADR 0005 · 线程硬删除、FTS5 检索与有界草稿持久化

- **Status**: Revised
- **Scope**: `core/runtime/src/storage/`
- **Context**: 线程历史需同时保证确定性分页、删除即释空间、快检索及跨重启保留草稿而不被机械配额锁死。

## Decision & Invariants

- **硬删除与分页**：删线程先中止在途轮次/交互并释放子进程，再事务内硬删本地记录（不动 Provider 原生历史）并分批 `PRAGMA incremental_vacuum`。基线启用 `auto_vacuum = INCREMENTAL`、`turns.id` 全局主键 + `UNIQUE (thread_id, ordinal)` 与 `turns.thread_id ON DELETE CASCADE`（按 `ordinal` 单列游标分页）；正文与失败统一归纯 3NF `turn_items`（主键 `(turn_id, id)` + `UNIQUE (turn_id, ordinal)`）与 `failure_json`。
- **FTS5 与短词降级**：无内容 `trigram` 倒排索引（`contentless_delete=1`、`tokenize='trigram remove_diacritics 1'`、`automerge = 8` + `thread_search_docs` `AFTER DELETE` 触发器），仅覆盖标题、用户提问与助手回复正文（排除工具输出与思考）。查询 `>= 3` 字符走 FTS5；`1–2` 字符在读连接池按分支静态 SQL 执行有界子串扫描（最新 `20,000` 条）。支持可选包含已归档线程开关。
- **无硬只读配额锁死**：设置页按需展示库/附件占用与清理建议；物理磁盘满由 `SQLITE_FULL` 经结构化 `命令失败码` 暴露。
- **有界草稿表**：`thread_drafts` 存 Lexical `prompt`、`rich_prompt_json`、`references_json` 与 `skills_json`（不保存宿主机 `resolved_path`，去重且上限 `MAX_TURN_SKILLS = 16`；`64` 线程 LRU、`256 KiB` UTF-8 截断并按 `prompt → references_json → skills_json → rich_prompt_json` 顺序分配预算以确保超限剥离富文本时技能不丢失、`300 ms` 防抖、随线程硬删级联）。

## Rejected & Trade-offs

- **Rejected**: `rowid` 分页；冗余 `turns.response`/`turns.error` 列；`1 GiB` 硬只读配额门禁（`ensure_writable_quota` 及配额事件流）。
- **Trade-off**: 无软删除与本地撤销，误删防护由归档与删除前确认弹窗承担。

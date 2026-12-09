# 线程硬删除、FTS5 检索与有界草稿持久化

状态：已修订（废除 1 GiB 硬只读锁死门禁，新增有界草稿持久化与归档搜索开关）

本地线程历史需同时满足三项长期约束：大量线程与长历史可按工作区快速检索和分页回溯、删除线程可预期且能真实腾出磁盘空间、以及未发送草稿跨重启与更新可靠保留而不因机械配额锁死工作台。

因此在 `agent.sqlite3`（Rust Runtime 独占写入）中采用三项相互支撑的存储设计：

- **硬删除、数据库级联与索引分页（`auto_vacuum = INCREMENTAL`）**：Pamu 删除线程时先中止在途轮次与待处理交互请求、释放子进程，再在事务内硬删除本地线程（不删除 Provider CLI 原生历史文件），随后执行分批 `PRAGMA incremental_vacuum` 归还空闲页。1.0 单基线建表前启用 `PRAGMA auto_vacuum = INCREMENTAL;`，为 `turns.thread_id` 补齐 `ON DELETE CASCADE`，新建 `idx_turns_thread_ordinal(thread_id, ordinal DESC)` 使历史分页基于确定性 `ordinal` 而非隐式 SQLite `rowid`，并删除历史双写冗余列 `turns.response` 与 `turns.error`（正文与失败详情统一由 `turn_items` 与 `failure_json` 承担）。
- **SQLite FTS5 `trigram` 与短词有界扫描降级**：复用 `rusqlite` 内置 FTS5 建立无内容 `trigram` 倒排索引，覆盖线程标题、用户提问与 `turn_items` 助手回复正文（排除庞大易噪的原始工具输出与思考正文），并在 `thread_search_docs` 建立 `AFTER DELETE` 触发器以在级联删除时自动清理 `thread_search_fts`（`contentless_delete=1`）。查询长度 ≥ 3 字符走 FTS5 索引；1–2 字符（常见中文短词）自动降级为有扫描上界（最多 20,000 条最新消息）的子串匹配，配合读连接池避免阻塞并发；检索栏同步支持按需包含已归档线程的可选开关。
- **废除 1 GiB 硬只读锁死并落地有界草稿表（`composer_drafts`）**：废除 `ensure_writable_quota` 阻断门禁、残留配额计算及实时配额事件流，不再以 1 GiB 阈值强制锁死新建线程或发送轮次，改在设置页按需统计展示数据库与附件磁盘占用并提供温和清理建议（物理磁盘空间耗尽时统一由 `SQLITE_FULL` 经结构化 `命令失败码` 诚实暴露，绝不做防御性伪兜底）；在 `agent.sqlite3` 新增有界 `composer_drafts` 表持久化 Lexical 对话输入框草稿（`text` + `rich_doc_json`、64 线程 LRU 上限、单条 256 KiB UTF-8 安全截断、300 ms 防抖写入、随线程硬删除级联清理）。

## 权衡与后果

- 放弃软删除与删除后本地撤销（undo），换取空间可即时回收且避免已删除敏感历史残留在本地库中；误删防护由「归档管理」可逆整理态配合删除前影响确认弹窗承担。
- 取消 1 GiB 硬只读锁死门禁后，重度附件场景不再误伤中断正常编码，磁盘空间清理权完全交还用户控制。
- 有界 `composer_drafts` 落盘使应用重启与自动更新重启时未发送内容零丢失，同时以 64 条与 256 KiB 上界避免草稿表无界膨胀。

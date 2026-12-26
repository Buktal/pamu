# ADR 0016 · 单源用量统计、动态定价与带内限流状态

- **Status**: Revised
- **Scope**: `core/runtime/src/usage/`、`core/runtime/src/storage/usage/`、`apps/desktop/ui/features/usage/`、`apps/desktop/ui/features/providers/`
- **Context**: 用量统计须零外部私有日志爬虫、精确到纳美元、删线程不丢账、查询走索引，并接通零轮询带内配额窗口。

## Decision & Invariants

- **Pamu 单源事实表（`usage_records`）**：主键 `turn_id`，含 `workspace_id`、五类非重叠 Token 分桶（`input`/`output`/`cache_read`/`cache_write`/`reasoning`）、真实 `model_id`、可选实报 `reported_cost_nanodollars`（`INTEGER`）与 `duration_ms`；轮次终态幂等落库（同步 `turns.model_id`）。
- **动态定价与三态可信度**：流式同步 `models.dev` 至 `cache/model-pricing.json`（TTL `24 h`、冷却 `60 s`、超时 `15 s`、共用 `reqwest::Client` 与出站代理）。三态 `CostConfidence`：`known`（非零实报）、`estimated`（命中目录分项估算并单列缓存节省）、`unknown`（离线未同步/未收录/本地模型，绝不伪装 `$0`）。单价存「`i64` 纳美元 / 每 1M tokens」，计算经 `i128` 乘 token 数再整除 `1_000_000`，避免低价截断。
- **留账、滚存与范围索引**：`usage_records.thread_id` 用 `ON DELETE SET NULL` + `thread_title_snapshot`，删线程保留账务。明细保留 `90` 天且 `<= 200,000` 条；超限按本地自然日零点原子滚存至 `usage_daily_rollups`（按 `(local_date, workspace_id, provider_id, instance_id, model_id)` 聚合，`workspace_id` 统一为 16B `BLOB`，无归属时存全零 UUID `Uuid::nil()`）。禁止 SQL 对 `completed_at` 套 `date(...)`；由 Rust 算本地 `[start_ms, end_ms)` 命中 `idx_usage_records_completed`。
- **带内 `quota_windows`**：零轮询捕获持久化 Claude `rate_limit_event` 与 Codex `account/rateLimits/updated` 并节流推送；被动 `quota_windows` 与近期轮次故障诊断仅在存在数据时于「智能体市场 → 状态与连接」卡片内按需呈现（健康态零冗余展示），使「用量统计」保持纯粹的 Token 与费用分析职责。用 `jiff` 解析限流重置文本；严格区分缺记录/未知、`rate_limit`（耗尽）与 `network`/`auth`（故障），配人工重试与切实例入口。
- **可视化与上界**：`recharts` 平滑多模型每日趋势折线图与模型/智能体环形分布图均经 `React.lazy` 懒加载；`UsageDailyPoint` 携带按日按模型 Token 汇总（`models`），后端线程排行保持 Top `100` 上界。

## Rejected & Trade-offs

- **Rejected**: 15 分钟后台扫盘爬虫与外部 CLI 私有日志解析；冗余 `id`/`dedup_key`/`origin` 列；1.0 静态兜底价表与手工价表覆盖；后台主动轮询配额。
- **Trade-off**: 不计绕开 Pamu 在终端直跑 CLI 的用量；首次离线前与未收录模型显示 `unknown`。

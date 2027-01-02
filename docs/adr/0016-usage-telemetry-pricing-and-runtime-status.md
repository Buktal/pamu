# ADR 0016 · 单源用量统计、动态定价与带内限流状态

- **Status**: Revised
- **Scope**: `core/provider-api/src/instances/`、`core/provider-api/src/usage.rs`、`core/runtime/src/usage/`、`core/runtime/src/storage/usage/`、`core/adapters/codex/`、`core/adapters/claude/`、`packages/claude-bridge/`、`apps/desktop/ui/features/usage/`、`apps/desktop/ui/features/providers/`、`apps/desktop/ui/features/threads/composer-catalog/`
- **Context**: 用量统计须零外部私有日志爬虫、精确到纳美元、删线程不丢账、查询走索引，为本机免费模型、自定义单价模型与折扣中转站提供简洁正交的定价覆写能力，并接通零后台轮询的带内与手动按需配额窗口。

## Decision & Invariants

- **Pamu 单源事实表（`usage_records`）**：主键 `turn_id`，含 `workspace_id`、五类非重叠 Token 分桶（`input`/`output`/`cache_read`/`cache_write`/`reasoning`）、真实 `model_id`、可选实报 `reported_cost_nanodollars`（`INTEGER`）与 `duration_ms`；轮次终态幂等落库（同步 `turns.model_id`）。
- **动态定价、正交覆写与三态可信度**：
  - 流式同步 `models.dev` 至 `cache/model-pricing.json`（TTL `24 h`、冷却 `60 s`、超时 `60 s`、共用 `reqwest::Client` 并启用 `gzip` 压缩与出站代理）。对显式配置为 `free` 或自定义单价的模型，以及指向本机回环端点（`127.0.0.1` / `localhost` / `::1`）的 Provider 实例，停止触发无效未定价目录重拉。
  - **正交三态模型定价与定点数实例倍率（1.1）**：自定义模型配置 `CustomModelConfig.pricing` 支持正交三态：`catalog`（默认跟随远端目录）、`free`（显式 `$0`）与 `custom`（手填每百万 Token 输入/输出及可选缓存读写单价，内部以 `i64` 纳美元持久化，零 `f64` 以保持配置结构 `Eq` 派生）；单个 `ProviderInstanceConfig` 支持可选计费倍率 `costMultiplierBps`（定点数万分比整数 `100..=1_000_000`，对应用户输入的 `0.01..=100.0`，缺省 `None` 等价 `10_000` 即 `1.0x`，保持 `Eq` 且零浮点误差）。
  - **四级覆写优先级与精确 `i128` 运算**：全量明细、看板、线程摘要、调用轨迹与热力图查询及滚存路径均打通 `instance_id` 并按严格四级优先级结算：① `free` 模式恒结算为 `0`（`CostConfidence::Estimated`，优先覆写中转站/CLI 实报牌价，缓存节省额为 `0`）；② `custom` 模式按 `custom * multiplier` 结算（`Estimated`，覆写该实例实报牌价）；③ `catalog` 模式且 `multiplier != 1.0`（`bps != 10_000`）时，若存在 `reported_cost > 0` 则按 `reported_cost * multiplier` 结算（`Estimated`），否则命中目录按 `catalog * multiplier` 结算（`Estimated`），未收录且无实报仍严格保持 `CostConfidence::Unknown`（绝不伪装 `$0`）；④ `catalog` 模式且 `multiplier == 1.0`（`None` 或 `10_000`）维持基线逻辑（非零实报为 `Known`，命中目录为 `Estimated`，未收录/离线未同步保持 `Unknown`，绝不伪装 `$0`）。缓存节省额按有效倍率同比缩放（`free` 为 `0`）；单价存「`i64` 纳美元 / 每 1M tokens」，计算全程在 `i128` 内完成单次整除，避免低价截断与浮点漂移。
- **留账、不可变冻结滚存与范围索引**：`usage_records.thread_id` 用 `ON DELETE SET NULL` + `thread_title_snapshot`，删线程保留账务。明细保留 `90` 天且 `<= 200,000` 条；超限按本地自然日零点原子滚存至 `usage_daily_rollups`（按 `(local_date, workspace_id, provider_id, instance_id, model_id)` 聚合，`workspace_id` 统一为 16B `BLOB`，无归属时存全零 UUID `Uuid::nil()`）。定价覆写与实例倍率仅动态作用于未滚存明细表 `usage_records` 及未来日滚存，绝不回溯改写已冻结的历史 `usage_daily_rollups` 行。禁止 SQL 对 `completed_at` 套 `date(...)`；由 Rust 算本地 `[start_ms, end_ms)` 命中 `idx_usage_records_completed`。
- **带内与按需 `quota_windows`**：零后台轮询捕获并持久化 Claude `rate_limit_event` 与 Codex `account/rateLimits/updated` 并节流推送；仅在用户手动触发重检/刷新时经官方协议零 Token 按需更新既有有界配额缓存（Codex 经临时 `codex app-server` `account/rateLimits/read` 读取主限额并忽略非主子限额；Claude 经运行时能力探测调用官方 SDK/CLI `get_usage` 控制请求，实验接口缺失、变更或超时时优雅回退 `.claude.json` 本地缓存读取；Antigravity 经 `agy usage --json`）。缓存的 `quota_windows` 与近期轮次故障诊断仅在存在数据时于「智能体市场 → 状态与连接」卡片及线程上下文浮层按需呈现，同时允许在首页与线程内 Provider 实例切换器中仅对有缓存数据的实例紧凑展示剩余额度与重置倒计时（无数据零占位、健康态零噪音），并在活跃实例任一主窗口占用率 `>= 90%` 时给出克制的非阻断切换提示，使「用量统计」保持纯粹的 Token 与费用分析职责。用 `jiff` 解析限流重置文本；严格区分缺记录/未知、`rate_limit`（耗尽）与 `network`/`auth`（故障），配人工重试与切实例入口。
- **可视化与上界**：`recharts` 平滑多模型每日趋势折线图与模型/智能体环形分布图均经 `React.lazy` 懒加载；`UsageDailyPoint` 携带按日按模型 Token 汇总（`models`），后端线程排行保持 Top `100` 上界。

## Rejected & Trade-offs

- **Rejected**: 15 分钟后台扫盘爬虫与外部 CLI 私有日志解析；冗余 `id`/`dedup_key`/`origin` 列；随安装包携带静态兜底价表；以 `f64` 持久化倍率或单价；回溯改写已冻结历史 `usage_daily_rollups`；将未配置单价的未收录模型伪装为 `$0`；后台定时主动轮询配额与非公开网页/私有 OAuth 余额抓取。
- **Trade-off**: 不计绕开 Pamu 在终端直跑 CLI 的用量；首次离线前与未配置覆写的未收录模型保持 `unknown`；修改定价覆写或倍率后仅实时重算保留期内的 `usage_records` 明细及未来滚存，已冻结历史滚存保持历史入账口径不变。

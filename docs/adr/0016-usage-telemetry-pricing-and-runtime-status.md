# 应用内用量统计、动态模型定价与带内限流状态

状态：已修订

## 背景

用量统计与运行状态需基于 Pamu 内真实执行记录提供精确账务汇总，以动态远端定价给出诚实成本估算，在删线程不丢账的前提下限制明细体积，并接通被动带内限流窗口与人工恢复入口。

## 决策

- **单一应用内事实表（`usage_records`）**：不设 15 分钟后台扫描器、外部 CLI 私有日志解析器或游标表。全部事实仅源于 Pamu 内真实轮次，落入 `agent.sqlite3` 的 `usage_records`（含 `workspace_id`，以 `turn_id` 为主键，无冗余 `id`、`dedup_key`、`origin` 列）：6 家适配器统一归一化五类非重叠 Token 分桶（`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`reasoning_tokens`）、真实 `model_id`、可选实报 `reported_cost_nanodollars`（`INTEGER`）与 `duration_ms`，轮次终态幂等落库（同步写入 `turns.model_id`）。
- **动态模型定价与三态可信度**：从 `models.dev` 经流式反序列化同步至 `<data_dir>/cache/model-pricing.json` 原子缓存（TTL **24 小时**、失败冷却 **60 秒**、超时 **15 秒**、复用全局唯一 `reqwest::Client` 与出站代理）；无随包静态兜底价表，1.0 不设用户手工价表覆盖。三态 `CostConfidence`：`known`（非零有效实报）、`estimated`（命中目录分项估算并单列缓存节省金额）、`unknown`（首次离线未同步前、未收录或本地自定义模型，绝不伪装为 `$0`）。保留原始五类 Token 与 `model_id` 供定价更新后自动补算；单价按「`i64` 纳美元 / 每 1M tokens」存储，计算时经 `i128` 乘 token 数再整除 `1_000_000`，聚合金额以 `i64` 纳美元累计，消除低价模型截断误差。
- **删线程保留、自然日滚存与索引化查询**：`usage_records.thread_id` 采用 `ON DELETE SET NULL`（保留 `thread_title_snapshot`），删线程不丢账单。明细保留最近 **90 天**且上限 **200,000 条**；超限按本地自然日零点原子滚存至 `usage_daily_rollups`（按 `(date_local, workspace_id, provider, instance_id, model_id)` 聚合，`INTEGER` 纳美元，无 `origin`）并裁剪已滚存明细。拆分时间范围仪表盘与 365 天热力图查询；禁止 SQL 对 `completed_at` 套 `date(...)` 绕过索引，改由 Rust 计算本地时区 `[start_ms, end_ms)` 命中 `idx_usage_records_completed_at` 范围索引。
- **带内 `quota_windows` 与故障分类**：零轮询实时捕获并持久化 Claude SDK `rate_limit_event` 与 Codex `account/rateLimits/updated` 配额窗口并节流推送前端；「运行状态」页支持用户点击手动刷新时按需读取本地缓存（如 `.claude.json`）与执行 `agy usage --json`；禁止后台主动定时轮询与无人值守自动续跑。使用成熟时间库解析限流重置文本（修复非 UTC 时区倒计时偏差），界面严格区分缺记录/未知、`rate_limit`（额度耗尽）与 `network` / `auth`（连接/认证故障），提供显式人工重试与切换实例入口。
- **可视化与上界**：设置页「数据与统计 → 使用统计」经 `React.lazy` 懒加载 `recharts` 每日堆叠趋势图（不进冷启动主包）；输入框上下文环 Popover 下半区与失败恢复条呈现摘要与恢复操作。上界：`usage_records` **90 天 / 200,000 条**；定价冷却 **60 秒** / TTL **24 小时** / 超时 **15 秒**；按线程排行 Top **100**。

## 权衡

- **收益**：消除外部私有日志格式漂移、滚存翻倍缺陷与后台周期扫盘 I/O；降低静态价表与覆盖表单维护成本。
- **代价**：不统计用户在系统终端绕开 Pamu 单独执行 CLI 的用量；首次纯离线前与未收录/本地免费模型暂显示 `unknown` 或按同名官方价估算（待联网同步自动补全）。

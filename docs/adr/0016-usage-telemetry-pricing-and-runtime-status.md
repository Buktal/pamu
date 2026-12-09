# 用量统计统一单表归集、动态模型定价与显式运行状态恢复

状态：已接受（衔接并扩展 ADR 0002、ADR 0003、ADR 0005、ADR 0010 与 ADR 0014）

本地用量统计与运行状态闭环须统一归集 Pamu 内与本机外部 CLI 的模型和 Token 消耗并保证同一轮次零重复计量，引入不依赖客户端发版的远端动态模型定价目录与三态诚信成本估算，落地删线程不丢账的日用量滚存上界策略，并在界面明确区分缺记录/未知、额度耗尽与连接/认证故障，提供显式人工恢复入口。

确立以下五项跨层架构决策：

- **单一权威事实表、双来源标记与严格零重复计量（`usage_records`）**：
  - 全部用量事实统一落入 `agent.sqlite3`（线性升级至 `CURRENT_SCHEMA_VERSION = 9`，禁止向后兼容）的单一明细表 `usage_records`，绝不维护两套并行统计库；每条记录显式标记 `origin: "pamu" | "external_cli"`，界面通过单表筛选器支持 `全部 / 仅 Pamu / 仅外部 CLI` 切换。
  - **Pamu 实时归集（`origin = "pamu"`）**：全部 6 家 Provider 适配器（Claude Code、Codex、OpenCode 2.x、Pi、Antigravity 与通用 ACP）统一将上游用量归一化为五类非重叠语义的 Token 分桶（`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`reasoning_tokens`，消除各协议将缓存/推理计入总输入或总输出造成的重复计费）、观测到的真实 `model_id`、可选实报费用 `provider_reported_cost_usd` 与耗时 `duration_ms`，经新事件 `ProviderEvent::TurnUsageRecorded` 在轮次终态按 `turn_id` 幂等落库（同时补齐 `turns.model_id` 持久化）。
  - **外部 CLI 增量归集（`origin = "external_cli"`）**：后台与手动刷新增量扫描本机具有公开本地会话日志的 4 家工具目录（Claude `~/.claude/projects/*.jsonl`、Codex `~/.codex/sessions/*.jsonl[.zst]`、OpenCode 本地 SQLite 与 Pi `~/.pi/agent/sessions/*.jsonl`；Antigravity 与通用 ACP 无统一公开本地明细格式，仅统计 Pamu 内执行）；每个文件在 `usage_scan_cursors` 持久化 `(file_path, byte_offset, tail_fingerprint, parser_state)` 游标，严格流式增量读取。
  - **零双算去重不变量**：每条 `usage_records` 持有确定性唯一 `dedup_key`；外部扫描若命中已归属 Pamu 线程（`threads` / `thread_session_bindings` 中已存在的 `(provider, native_session)`）或已落库 `dedup_key`，直接跳过外部侧重复条目并保留权威的 `origin = "pamu"` 记录，保证同一批轮次无论按日期、线程、模型还是 Provider 聚合绝不重复计量。
- **远端动态模型定价目录与三态诚信成本口径**：
  - 为避免每次上游发布新模型都必须发布新版客户端，成本估算采用远端公开定价目录（LiteLLM `model_prices_and_context_window.json`，支持环境变量覆写测试端点）同步至 `<data_dir>/cache/model-pricing.json` 原子磁盘缓存：TTL **24 小时**、失败冷却 **60 秒**、单次超时 **15 秒**、响应体硬上限 **16 MiB**；离线或拉取失败优雅回退上次合法磁盘缓存；遇到价表未收录的可定价新模型时按冷却策略自动触发一次刷新，并在设置页提供手动「立即同步价表」按钮（不引入复杂的本地手工价表编辑器）。
  - 全部单条记录与聚合汇总严格遵守三态成本可信度（`CostConfidence`）：① **`known`（已知实报）**：优先采用 Provider 真实回报的非零有效费用（如 Claude `costUSD`、Pi `cost.total`、ACP `cost`）；② **`estimated`（估算）**：无实报费用且命中定价目录时，按分项单价计算费用并单列缓存命中节省金额；③ **`unknown`（未知）**：缺定价或本地自定义私有模型时，诚实标示为未知并记录未定价条数/Token 数，**绝不伪装为 `$0`**。
  - 明细表始终保留原始五类 Token 分桶与 `model_id`，查询展示与滚存前动态结合最新定价目录解析成本，确保新模型上线初期暂标「未知」的历史轮次在次日价表同步后自动升级为「估算」。
- **删线程保留统计、日用量滚存与游标 Fail-Closed 保护**：
  - `usage_records.thread_id` 采用 `ON DELETE SET NULL`（同步留存 `thread_title_snapshot`），确保用户删除旧线程或清理 1 GiB 历史存储配额时历史用量账单不会突然蒸发；如需清空统计，通过设置页显式「重置本地用量统计」操作完成。
  - 为显形约束长期数据库增长，明细表 `usage_records` 默认保留最近 **90 天**且受 **200,000 条**硬上限约束：超出保留期或触及条目上限时，按本地自然日零点边界原子执行「先按最新价表补算未定价行 → 合并写入 `usage_daily_rollups`（按 `date, origin, provider, instance_id, model_id` 聚合）→ 删除已滚存旧明细」事务，保证年度热力图与长期月度趋势永久完整且库体积有界。
  - **防重扫翻倍不变量**：外部日志增量扫描前必须先成功读取 `usage_scan_cursors`；若游标读取异常则 Fail-Closed 中止本轮扫描（绝不回退空表重扫），防止已滚存清理的旧明细被重复导入造成历史统计翻倍。
- **运行状态分类、显式人工恢复与主动额度探测延期边界**：
  - 扩展 `ProviderFailure` / `FailureDetail` 可选携带上游解析出的 `reset_at_ms`（额度重置时间戳）与 `retry_after_ms`；各适配器在 429 / usage limit 失败时尽量提取结构化重置时间（含 Codex 文本 `Try again at ...` 兜底解析）。
  - 界面明确区分三类状态并提供直达人工恢复入口：① **缺记录 / 未知**（中性占位展示，不误报错误）；② **额度耗尽（`rate_limit`）**（展示重置倒计时或手动重试提示，提供「立即重试」与「切换其他 Provider 实例继续」）；③ **连接 / 认证故障（`network` / `auth`）**（展示 `Pamu 错误编号`，提供「一键重试」「重新探测连接」与「前往智能体市场检查登录/配置」）。首期**不做**无人值守到点自动发消息续跑。
  - **主动远端套餐额度轮询延期裁决**：本期**不发起**面向 Claude / Codex / Antigravity 官方账号 API 的后台主动套餐剩余额度轮询（5 小时/每周百分比查询）。架构上在契约与运行状态面板预留可选 `quota_windows` 扩展槽；**可测触发条件**：当真实用户在多账号日常高频切换中明确反馈需要「在撞 429 前主动预览各账号 5 小时/每周剩余额度」时，再按独立迭代接入原生额度探测与自动/手动查询开关。
- **双入口用量 UI 与全量显形容量上界**：
  - **设置页「数据与统计 → 使用统计」**：顶部支持 `全部 / 仅 Pamu / 仅外部 CLI` 来源切换与 `应用用量 / 运行状态` 双视图——「应用用量」含顶部汇总条、年度热力图、时间范围切换（`今日 / 近 7 日 / 近 30 日 / 全部`）、按需懒加载 `recharts` 每日趋势图及按 Provider 实例 / 模型 / 线程聚合明细（清晰标识已知/估算/未知与价表同步状态）；「运行状态」汇总全部已启用 Provider 实例的连接状态、最近故障与一键重探/排障入口。
  - **输入框上下文环 Popover 与会话内恢复横幅**：在 `ContextUsageButton` 浮层下半区补充本线程累计 Token、估算成本（带可信度标注）与「查看全部统计 >」入口；仅在线程遭遇额度耗尽或连接/认证故障时于输入区上方与失败卡浮现针对性恢复条，不向顶栏新增常驻状态杂项。
  - 显形容量与执行上界汇总：
    - `usage_records` 明细保留：**90 天** / 硬上限 **200,000 条**（超限按最早完整自然日零点对齐原子滚存至 `usage_daily_rollups` 并裁剪）；
    - 外部 CLI 日志增量扫描：并发上限 **4**、单轮超时 **30 秒**、流式分块 **256 KiB**、单条损坏行隔离跳过并计诊断；
    - 远端模型定价目录缓存：响应体上限 **16 MiB**、请求超时 **15 秒**、缓存 TTL **24 小时**、失败冷却 **60 秒**；
    - 聚合查询返回明细上限：按线程排行默认 Top **100**、按模型/Provider 全量返回（受合理去重基数约束）。

## 权衡与后果

- 将 Pamu 实时轮次与本机外部 CLI 日志归入同一张 `usage_records` 并以 `origin` 区分，既满足「一份数据无双算」又支持按 Pamu/外部视角自由过滤；代价是外部扫描必须严格维护游标 Fail-Closed 保护与 `(provider, native_session)` 归属校验，避免已滚存或已入库轮次被重复计量。
- 采用远端开放定价目录 + 本地原子缓存并在查询与滚存时动态计算估算费用，彻底解耦了客户端发版节奏与新模型发布周期，同时保留原始分桶使未知模型在价表更新后自动可算；代价是首次纯离线环境下未实报成本的轮次会诚实显示为「未知」直至首次联网同步成功。
- 本期延期主动远端套餐额度轮询并拒绝无人值守自动续跑，避免了代理网络环境下的静默直连风险与离席自动扣费/触发写入隐患，同时通过预留 `quota_windows` 契约槽确保后续按需接入时零破坏性迁移。

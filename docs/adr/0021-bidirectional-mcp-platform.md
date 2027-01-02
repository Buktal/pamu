# ADR 0021 · 本地双向 MCP 平台、安全本地管道与双监听器隔离

- **Status**: Revised
- **Scope**: `core/platform/src/local_ipc/`、`core/platform/src/paths.rs`、`core/runtime/src/storage/`、`core/runtime/src/worktrees/`、`core/runtime/src/host_contracts/`、`apps/desktop/src-tauri/`、`apps/desktop/ui/`
- **Context**: 外部 AI 编程客户端需通过标准 MCP 安全调用 Pamu 的多 Provider 实例、受管 Worktree、工作区检查点、用量统计与桌面审批台；Pamu 内部异构 Provider 亦需统一总线进行跨模型受管 Worktree 委派与精选工作台操作；同时用户受管远端外部 MCP 需托管 OAuth 2.1 登录且不向外部暴露任何内部网关。

## Decision & Invariants

### 单一 Rust 协议核与供应链边界

- 复用工作区既有 `rmcp`（保持 `default-features = false` 并以 `jiff` 为 Pamu 唯一时间库），采用无宏动态工具路由承载同一内存 `Arc` 协议核与三身份调用上下文（外部客户端 / 内部主线程 / 内部子 Agent）。
- 启用 `rmcp` `auth` 特性实现出站 OAuth 2.1 时，在 `.config/deny.toml` 中仅为其传递依赖 `oauth2` 增设 `chrono` 包装豁免；Pamu 自身源码零 `chrono`。

### 两段式宿主启动与无窗后台生命周期

- 单二进制入口早于桌面单实例插件分流无窗 Stdio 重连桥与 `--background` 模式，Windows 保持无控制台子系统（零闪烁黑框）。
- 宿主启动拆分为服务装配阶段（设置、凭据库、SQLite、托盘与本地 MCP 宿主服务）与主窗口懒创建阶段：`--background` 模式不创建 WebView 且不触发 20 s 首屏看门狗；单实例回调忽略二次 `--background` 参数，避免多客户端并发拉起抢焦点。
- 后台模式遇到密钥环锁定或开库故障禁止弹出阻塞模态框，改向本地管道返回明确可操作错误；若由 `--background` 启动且从未打开主窗口，在全部本地管道断开、零活跃任务且未开外部 HTTP 持续 15 min 后经统一退出屏障优雅退出（与开机登录自启专属参数 `--autostart` 严格隔离，后者禁用 15 min 空闲自动退出）。

### 跨平台同用户安全本地管道（`core/platform/src/local_ipc/`）

- 在全仓唯一允许受审 FFI 的叶 crate（`pamu-platform`，`unsafe_code = "deny"`）实现跨平台同用户本地 IPC 原语，零新增第三方依赖（启用 `tokio/net` 与 Windows `Win32_Security` / `Win32_Security_Authorization` / `Win32_System_Pipes`）：
  - **端点隔离**：管道/套接字名称哈希以 SHA-256 绑定 `(user_identity, app_identifier, canonical_data_dir)`，彻底隔离开发版（`win.buktal.pamu.dev`）与正式版（`win.buktal.pamu`）及多数据目录。
  - **Windows Named Pipe**：通过当前进程令牌 SID 构造受保护 DACL（`D:P(A;;GA;;;<SID>)`）并启用 `reject_remote_clients(true)`；`accept()` 在返回已连接句柄之前先创建下一个 `first_pipe_instance(false)` 管道实例，消除并发客户端命中 `ERROR_FILE_NOT_FOUND` 竞态；客户端对瞬时 `ERROR_PIPE_BUSY` 执行有界指数退避重试。
  - **Unix Domain Socket**：目录强校验非 symlink、同 UID 且权限 `0700`（数据目录路径超长时按同哈希安全回退至每 UID 临时目录以守住 macOS 104 B `SUN_LEN` 上限）；绑定前探活已有 `.sock`——存活返回 `AddrInUse`，拒绝连接则清理崩溃残留 `.sock`；`accept()` 与 `connect()` 均双向强校验 `peer_cred().uid() == geteuid()`。
- 无窗 Stdio 桥使用 NDJSON 行感知透明转发至 `rmcp`（零自造内部 RPC 协议，诊断仅输出 stderr），管道未就绪时静默拉起 `--background`（50 ms → 500 ms 指数退避，总预算 15 s）；宿主重启断连时先对全部在途请求立返 JSON-RPC `-32000`（绝不静默重放有副作用写入调用），再重连并重放缓存的 `initialize` 与 `notifications/initialized`。HTTP/Stdio 桥接与兼容垫片（`--http` / `--sse`）均采用有界并发 `Semaphore` 转发请求（消除服务端反向请求死锁），并缓存 `initialize` 与 `notifications/initialized` 帧；收到上游会话 404 时在单飞重握手锁与代际计数保护下自动重握手重建会话（绝不静默重放有副作用工具调用）。

### 物理双 HTTP 监听器与 `SessionAuthGuard`

- 同一内存协议核挂载至两个物理独立的 HTTP 监听器：
  - **监听器 A（内部私密回环面）**：硬锁 `127.0.0.1:0` 懒启动、无用户关闭开关，独占服务内部线程 `/mcp` 与出站 OAuth 2.1 网关 `/mcp/up/<id>`；其会话空闲超时对齐 24 小时内部令牌寿命（`INTERNAL_TOKEN_IDLE_TTL`）。
  - **监听器 B（外部可选接入面）**：默认关闭，按 `settings.json` `localMcp` 绑定 `127.0.0.1:<port>` 或 `0.0.0.0:<port>`（端口范围 `1024..=65535`，非回环绑定无高熵加密访问令牌引用直接拒启；绑定或鉴权失败时同步停掉旧监听并清理脏端口与活跃状态），物理不存在 `/mcp/up/<id>` 且拒收内部线程令牌。
- 所有生成的本地 HTTP URL 一律显式使用 `http://127.0.0.1:<port>/...`（避免 Windows `localhost` IPv6 解析超时）。
- `SessionAuthGuard` 强绑定 `Mcp-Session-Id` 至签发凭据（跨令牌 `403`）、限定 `MAX_LOCAL_MCP_HTTP_SESSIONS = 64`、区分活跃 POST 与被动 GET SSE 计数（外部 30 min / 内部 24 h 空闲驱逐仅要求零活跃 POST，可淘汰长期无 POST 的被动 GET SSE 会话；64 路非过期活跃 SSE 场景仍返回 `503`）、按凭据追踪无状态在途取消令牌，并施加并发 `Semaphore(64)`、`4 MiB` 请求体上限、`NO_PROXY` 回环注入与退出屏障子取消令牌。
- 无条件拒绝任何携带浏览器 `Origin` 头的请求（`403`）并维持 Loopback 模式严格 `Host` 白名单（仅 `127.0.0.1` / `localhost` / `::1`）；强认证 LAN 模式在通过高熵 Bearer 认证后，除私有/回环/链路本地 IP 外放行 RFC 6598 CGNAT（`100.64/10` 网段）与受限局域网主机名（单标签本地主机名以及 `.local`/`.lan`/`.internal`/`.home.arpa`/`.ts.net`，拒绝任意公网域名）。

### 数据模型演进、公共 Worktree 回收与密文重置联动

- `agent.sqlite3` 维持 18 张 `STRICT` 表单一基线 v1（见 ADR 0003），`threads` 表原地新增三列与部分索引 `idx_threads_mcp_parent`：
  - `origin TEXT NOT NULL DEFAULT 'desktop' CHECK (origin IN ('desktop', 'scheduled_task', 'mcp_external', 'mcp_internal'))`
  - `mcp_caller_label TEXT`（非空且 `<= 128` 字符，`MAX_MCP_CALLER_LABEL_CHARS`）
  - `mcp_parent_thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL`（严禁 `CASCADE` 且禁止自指，确保删除父线程时保留已完成子线程与其受管 Worktree 成果，由运行时先中止活跃子轮次）。
- 在 `<data_dir>/mcp-scratch/` 提供 `0700`（Unix）非 symlink 永远为空的只读目录原语，承载无工作区 `pamu_ask` 以满足执行根目录非空约束并实现物理零文件权限。
- 将「零脏改动且零新提交临时受管 Worktree 自动回收」（`is_ephemeral_worktree_untouched` + `maybe_reclaim_ephemeral_worktree`）收口至 `ManagedWorktreeService`，定时任务与 MCP 委派单源复用（见 ADR 0011 / 0020）。
- `DesktopSettings` 新增 `localMcp` 持久化块（`httpAuthTokenSecretRef` 纳入全设置 1:1 `sec_*` 归属校验与容错恢复）；`reset_credentials_vault_with_hook` 与外部 MCP 配置变更均在 `settings.lock_mutation()` 锁内通过同步钩子单次完成 OAuth 撤销、停流与关闭 `localMcp.httpEnabled`，后置 `HostConfigEffects` 仅执行异步监听句柄收尾与运行时通知，严禁解锁后重复触发 `on_vault_reset()` 或 `notify_server_changed()` 竞态。

### 工具面、权限治理与出站 OAuth 升级

- 首批暴露 5 个核心编排工具（`pamu_list_agents`、`pamu_ask` 单轮无状态只读并自动归档、`pamu_delegate` 强制已注册工作区 Fail-Closed + `idempotency_key` + 非 Git 自动收窄至 `ask` 且新建与续跑均遵守显式 `use_worktree: false` + `thread_busy` 保护、`pamu_wait_tasks` 硬钳 `<= 150 s` 与 15 s 进度心跳、`pamu_task_control` 分页裁剪 `<= 8 KiB`）及握手 `ServerInfo::instructions`；伴随 OS 级 `pamu://` 安全深链注册落地（见 ADR 0010），本地 MCP 任务响应（`pamu_ask`、`pamu_delegate`、`pamu_wait_tasks`、`pamu_task_control` 与工作区检查点线程查询）面向主线程按需附带已校验的 `deep_link`（`pamu://thread/<id>`）回跳链接且严守 `<= 8 KiB` 回执上限；二期面向内部线程增挂 4–6 个精选工作台工具（定时任务、Worktree/检查点与经宿主 Trait 注入的轻量只读网页预览）。
- 不设跨无关线程与受管 Worktree 的全局长持调度锁：`pamu_delegate` 在创建受管 Worktree 前按 `idempotency_key` 执行进行中占位（`InFlight` 唤醒 + RAII 失败清理守卫）防并发重试重复建树，并按目标 `existing_thread_id` 提供轻量每线程续跑互斥。
- 全链路复用 4 档 `PermissionMode`：外部最大权限模式（默认 `auto_edit`）仅约束外部 MCP 客户端，内部线程沿用其自身 `PermissionMode` 天花板；高危审批与全 Provider Elicitation 统一回流桌面交互停靠区；外部 `ask` 模式旁路工作区命令 `Allow` 规则但无条件遵守 `Deny` 规则；重型历史查询套 `Semaphore(2)` 护航 SQLite 4 连接只读池；内部子线程锁死递归深度 `<= 1` 且禁操作自身及祖先线程。
- 出站外部 MCP（见 ADR 0015）保持无 OAuth 服务原生直传，仅对用户受管 OAuth 2.1 服务经监听器 A `/mcp/up/<id>` 最后一跳注入令牌（`.mcp.json` 严禁读取凭据库），统一 20 s 共享探活截止时间，并为 Google Antigravity 提供入站洁净 Schema、网关清洗与按需单服务兼容三层防护。
- 出站 OAuth 2.1 网关 `/mcp/up/<id>` 拆分普通请求并发信号量（POST 与 GET 握手）与独立 GET SSE 并发槽（`MAX_GATEWAY_SSE_STREAMS = 64`），防止长连 SSE 饿死普通工具调用；OAuth 管理器主动刷新缓冲对齐底层 SDK `min(30, expires_in / 2).max(1)` 秒公式并按服务缓存发现元数据，登出不展开 URL 环境变量，交互登录在发现/注册/回调/换码全阶段响应取消；出站 OAuth HTTP 客户端通过自定义 DNS 解析器校验全部解析 IP 并豁免有效出站代理主机（同时覆盖 `Custom` 与 `System` 系统代理模式），使用禁自动重定向客户端手动执行最多 5 跳（`MAX_OAUTH_REDIRECTS = 5`）`GET`/`HEAD` 重定向且逐跳复核 `OAuthAddressPolicy` 并跨源剥离 `Authorization`/`Cookie` 请求头。

## Rejected & Trade-offs

- **Rejected**: 外部客户端与内部自调共用单一 HTTP 监听器（混淆安全暴露面且开关外部监听会中断内部线程）；`mcp_parent_thread_id` 采用 `ON DELETE CASCADE`（绕过受管 Worktree 清理并误删已完成代码成果）；自造本地管道私有二进制 RPC 协议（重复造轮子，直接承载 `rmcp` NDJSON 流更简洁）；无条件将全部出站外部 MCP 经本地网关二次代理（破坏 ADR 0015 原生直传与零额外跳数优势）。
- **Trade-off**: 外部 Stdio 断连重连不静默重放已下发在途写请求而返回 `-32000`，以显式幂等重试换取绝不重复改盘的确定性；多机远程守护进程留待后续版本。

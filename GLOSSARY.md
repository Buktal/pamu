# Pamu 领域词汇表

Pamu 是在本地工作区内组织由 Agent 驱动线程的桌面工作台。

## 双层词汇约定（代码架构层 vs 大众界面层）

Pamu 采用双层词汇策略：代码标识符、IPC 契约、数据库、ADR 与技术文档统一使用下方 **Layer A（代码架构层）** 精确术语；面向终端用户的界面文案（`apps/desktop/ui/**/i18n.ts`、`apps/desktop/ui/i18n/errors.ts` 与用户指南）统一采用 **Layer B（大众界面层）** 通俗表达，不在界面中暴露底层工程术语。

| Layer A（代码 / 架构 / ADR）           | Layer B（大众界面 zh-CN） | Layer B（大众界面 en-US） |
| -------------------------------------- | ------------------------- | ------------------------- |
| Thread（线程）                         | 对话                      | Chat                      |
| Side Chat Thread（侧聊线程）           | 侧聊                      | Side chat                 |
| Turn（轮次）                           | 回复 / 任务               | Reply / Task              |
| Provider（运行时）                     | 智能体 / 账号配置         | Agent / Account           |
| Managed Worktree（受管 Worktree）      | 工作副本（Worktree）      | Worktree copy             |
| Execution Root（执行根目录）           | 当前目录                  | Current folder            |
| Native Session（原生会话）             | 外部对话                  | External chat             |
| Project Rule（项目规则）               | 规则                      | Rules                     |
| Scheduled Task（定时任务）             | 定时任务                  | Scheduled task            |
| Scheduled Task Run（定时任务运行记录） | 运行记录                  | Run history               |
| Call Trace（调用轨迹）                 | 调用轨迹 / 轨迹           | Call trace / Trace        |

## 工作区与线程

**工作区（Workspace）**:
与本地目录或代码仓库绑定的顶层隔离单元，用于归属和组织线程及其配置。
_Avoid_: 项目（Project）、仓库（Repo）、目录（Folder）

**受管 Worktree（Managed Worktree）**:
归属单个本机 Git 工作区、由 Pamu 在受管根目录下创建与维护的独立 Git 工作树，用作线程的隔离执行目录而非独立工作区。
_Avoid_: 工作树工作区（Worktree Workspace）、副本目录、沙箱目录

**执行根目录（Execution Root）**:
线程、文件浏览与只读预览、本地 Git 操作及集成终端实际作用的物理根目录，为工作区主目录或所绑定的受管 Worktree 目录。
_Avoid_: 当前目录（CWD）、目标路径、工作根目录

**工作区路径边界（Workspace Path Boundary）**:
区分「只读访问」与「破坏性写入或删除」两层的访问边界：只读浏览、预览、检索、规则与技能发现允许跟随本机非网络路径的符号链接与 Windows NTFS Junction（以已访问规范目录集防成环），文件树与检索默认跳过 `.git` 噪音目录但放行显式只读文件访问；写入与删除操作严格拒绝跟随指向工作区外的链接。
_Avoid_: 目录沙箱、路径白名单、安全路径检查

**终端会话（Terminal Session）**:
归属单个工作区与执行根目录、由用户显式启动并由桌面宿主托管生命周期与有界滚动历史的本地交互式 PTY 实例。
_Avoid_: 终端标签（Terminal Tab）、Shell 窗口、命令行会话（CLI Session）

**线程（Thread）**:
Pamu 在工作区内管理的持久执行单元；持有当前活跃 Provider 实例绑定，并按有界上限驻留各实例的原生会话游标以支持往返切换时的增量恢复，也可从既有线程分叉或由外部原生会话导入。
_Avoid_: 会话（Session）、对话（Conversation）、任务（Task）、聊天（Chat）

**侧聊线程（Side Chat Thread）**:
归属单个父线程、仅在右侧面板可关闭页签中展开的轻量辅助线程；继承父线程执行根目录、Provider 实例与初始权限模式，允许自由切换权限模式，不计入主列表、归档与全局检索，随父线程硬删除同步清理。
_Avoid_: 副会话、嵌套会话、子对话

**归档线程（Archived Thread）**:
从工作区主列表移出、在只读归档视图中保存的线程。
_Avoid_: 已关闭线程、历史线程、隐藏线程

## 执行与交互

**轮次（Turn）**:
线程内从一次用户输入或 Provider 继续执行触发、直至到达终态的单次执行周期。
_Avoid_: 消息（Message）、请求（Request）、回合（Round）

**轮次项（Turn Item）**:
轮次内按时间顺序产生的一条结构化执行记录，包括回复正文、思考过程、工具调用、计划更新或失败记录。
_Avoid_: 消息块（Message Block）、事件（Event）、片段（Chunk）

**工具调用（Tool Call）**:
Agent 在轮次内发起的一次外部或内置操作，包含执行状态、摘要、入参与输出。
_Avoid_: 函数调用（Function Call）、命令（Command）、动作（Action）

**执行计划（Execution Plan）**:
线程内由 Provider 持续维护的结构化任务步骤清单，反映跨轮次演进的步骤状态。
_Avoid_: 待办列表（Todo List）、路线图（Roadmap）、Checklist

**交互请求（Interaction Request）**:
原生会话在执行中向用户发起的阻塞式待办事项，包括工具审批、选择题和文本输入。
_Avoid_: 审批弹窗、提问（Prompt）、确认框（Confirm）

**失败详情（Failure Detail）**:
轮次级失败的结构化诊断记录，区别于单个工具调用自身的错误输出。
_Avoid_: 错误日志、异常堆栈、工具报错

**权限模式（Permission Mode）**:
控制线程内轮次读写边界与审批门禁的策略档位，区分为只读与分级授权写入。
_Avoid_: 沙箱模式、安全级别、运行模式

**工作区引用（Workspace Reference）**:
输入框中指向工作区内文件或目录的结构化内联令牌；界面可在路径当前不存在时给出非阻断提示，始终允许直接提交并透传给底层 Agent。
_Avoid_: 文件标签、@提及、路径链接

**轮次附件（Turn Attachment）**:
随单次轮次提交的本地文件、图片或超长剪贴板文本，经受管暂存认领后归属线程并随线程硬删除同步清理。
_Avoid_: 上传文件、临时文件、媒体卡片

**工作区检查点（Workspace Checkpoint）**:
面向可能写入的轮次、在执行根目录内经隐藏 Git 引用与临时隔离索引零污染捕获的执行前后工作树快照，用于审查单轮改动并按逐文件冲突预览范围安全恢复文件。
_Avoid_: 快照备份、版本回滚点、历史存档

**远端交付（Remote Delivery）**:
在执行根目录内经推送前核对、受控 Git 推送（复用用户原生 Git/SSH 凭据）以及拉取请求创建或接续，将本地提交交付至远端代码托管平台的受控协作流程。
_Avoid_: 远端同步、云端发布、代码上传

**拉取请求（Pull Request）**:
面向远端代码托管平台分支合并审查的协作对象，在 Pamu 中聚合其状态、审查结论与去重分组的 CI 检查结果，并与本地线程建立可反查定位的持久关联。
_Avoid_: 合并工单、代码评审单、PR 卡片

**上下文压缩（Context Compaction）**:
在不中断线程的前提下，由底层 Provider 将既有线程上下文折叠为更紧凑摘要的维护操作。
_Avoid_: 清理上下文、对话重置、总结消息

**线程分叉（Thread Fork）**:
从已有线程的末尾或指定历史轮次派生出独立子线程的操作，继承截至分叉点的线程上下文与血缘来源，不改动工作区磁盘文件。
_Avoid_: 复制会话、分支对话、克隆线程

**上下文交接（Context Handoff）**:
线程切换至不同 Provider 实例并继续执行时，按策略决定复用活跃原生会话、恢复驻留原生会话游标并补发增量历史、生成全量确定性摘要或全新开启。交接正文保留非空已完成、已中断及已失败轮次与技能引用路径脚注，并与本轮用户输入结构化分离传递（不改写用户原话或系统提示词，纯控制命令轮次延迟消费），仅在会扫描全文触发符的适配器电文出口做局部转义。
_Avoid_: 历史迁移、上下文注入、提示词拼接

**子 Agent（Subagent）**:
由底层 Provider 在轮次执行期间原生派生的协作子任务单元，归属于父线程与父轮次，在父时间线以单行摘要呈现并在右侧工作区面板的只读详情页签中展开有界子轨迹（活跃与已结束项同步汇聚至输入区上方状态胶囊，对原生支持取消的 Provider 为活跃项提供停止控制，其余保持只读），并将交互请求冒泡至父线程。
_Avoid_: 后台任务、子会话、Worker

**轮次导航条（Turn Navigator）**:
多轮宽屏线程时间线侧边的轻量刻度条，按真实用户轮次提供悬停预览与快速滚动定位，不映射流式中间事件。
_Avoid_: 小地图（Minimap）、缩略图、目录树（Outline）

**定时任务（Scheduled Task）**:
归属单个工作区、按既定时间计划或用户手动触发自动发起轮次的持久自动化单元，保存指令及内联引用、目标 Provider 实例与权限配置、会话延续方式与可选前置检查条件。
_Avoid_: 计划作业（Cron Job）、后台脚本、自动化工作流（Workflow）

**定时任务运行记录（Scheduled Task Run）**:
定时任务单次按计划或手动触发产生的一条结构化执行台账，记录触发来源、前置检查或跳过原因、终态结果及所关联的线程与轮次。
_Avoid_: 调度日志（Cron Log）、任务流水、触发事件

**调用轨迹（Call Trace）**:
面向单条线程的全流程执行可观测视图，按时间顺序汇聚各轮次的用户输入、思考过程、工具调用、子 Agent 子轨迹、失败诊断以及逐轮耗时与用量指标。
_Avoid_: 调用链（Call Chain）、执行日志（Execution Log）、调用栈（Call Stack）

## 运行时与接入

**Provider**:
Pamu 接入的一类外部 Agent 运行时，分为原生集成（Claude Code、Codex、Google Antigravity、OpenCode 2.x、Pi）与通用 ACP 两类。
_Avoid_: 引擎（Engine）、后端（Backend）、模型（Model）、Driver

**Provider 实例（Provider Instance）**:
某个 Provider 的具体配置实体，包含显示名、启用状态、连接参数、账号隔离目录与环境变量；同一 Provider 可存在多个独立实例。
_Avoid_: Provider 账号、连接（Connection）、Profile

**运行状态（Runtime Status）**:
面向用户呈现的 Provider 实例与线程可执行健康态，明确区分正常、缺记录或未知、额度耗尽及连接或认证故障，并为异常状态提供显式人工恢复入口。
_Avoid_: 在线状态、监控面板、健康探针

**原生会话（Native Session）**:
由外部 Provider 自身维护的底层会话及其历史，通过所属 Provider 实例与原生标识定位。
_Avoid_: 远端会话、底层线程、Provider 线程

**原生会话绑定（Native Session Binding）**:
线程与某个 Provider 实例下原生会话之间的持久归属记录；同一实例下的原生会话在未删除线程间跨活跃绑定与驻留游标全局唯一归属，既防止多线程并发改写同一外部原生会话，也支持同一线程内往返恢复驻留原生会话。
_Avoid_: 会话映射、会话关联、Session Link

**智能体市场（Agent Marketplace）**:
收敛于设置与 Provider 管理内的统一入口，承接原生集成 Provider 与官方 ACP 目录智能体的发现、实例配置、认证接入与原渠道安装升级卸载命令引导，不设主侧栏独立一级工作台或跨包管理器自动卸载。
_Avoid_: 插件商店（Plugin Store）、模型与 Provider 页、扩展中心

**ACP 目录条目（ACP Registry Entry）**:
来自官方 ACP Registry 清单并经格式、版本与同源资源校验的外部兼容智能体元数据记录，用于发现本机 CLI、按需创建通用 ACP 实例以及展示分发与官网引导信息。
_Avoid_: 远程插件、ACP 模板、目录项

## 规则、技能与扩展

**项目规则（Project Rule）**:
存放于工作区目录树或用户全局配置中的声明式指导文件，由底层 Provider 原生发现与遵循；Pamu 仅作只读发现、生效归因与经外部编辑器打开（含用户全局规则文件），绝不代为拼接至轮次提示词。
_Avoid_: 系统提示词（System Prompt）、提示词注入、全局指令集

**技能（Skill）**:
以技能说明文件声明或由 Provider 原生提供的可复用领域操作规范，以工作区 `<execution_root>/.agents/skills` 与用户全局 `~/.agents/skills` 为规范单一事实源，按兼容范围与可调用标记在工作区与用户全局作用域之间按同名覆盖关系组织；支持有界安全的本地目录与 `.zip` 导入、按显式 CLI 矩阵防重复同步（经内容哈希归属守卫保护用户手改内容）、清理受管同步副本并移入操作系统回收站的安全卸载、外部编辑器打开、单条禁用以及双触发入口统一插入原子技能引用胶囊，并由各适配器在不修改系统提示词的前提下编译为原生技能调用。
_Avoid_: 插件（Plugin）、扩展包（Extension Pack）、提示词模板

**外部 MCP（External MCP）**:
由用户配置或工作区声明、运行于 Pamu 之外的独立模型上下文协议（MCP）服务；对具备原生 MCP 能力的 Provider 经按会话配置原生直传，支持按工作区独立启用/禁用覆盖及经标准 MCP 客户端按需探活。
_Avoid_: 内置工具、Agent 插件、远端函数

**本地 MCP 服务（Local MCP Service）**:
由 Pamu 同进程承载的双向模型上下文协议（MCP）平台，经跨平台同用户安全本地管道（Stdio 重连桥）与物理隔离的双 HTTP 监听器，对外向本机或授权外部 AI 客户端开放受控编排工具，对内为 Pamu 线程提供跨模型受管 Worktree 委派、精选工作台能力与出站 OAuth 2.1 令牌注入网关。
_Avoid_: 内置 MCP 插件、本地 RPC 代理、远程守护进程

## 用量统计

**用量记录（Usage Record）**:
单次在 Pamu 内执行的线程轮次经幂等归集的一条标准化消耗事实，记录所属时间、工作区、Provider 实例、模型标识、五类 Token 分桶与可选实报成本。
_Avoid_: 账单流水（Billing Log）、请求日志（Request Log）、埋点事件

**成本可信度（Cost Confidence）**:
对一条用量记录或汇总金额的定价来源可信分级，严格区分为已知实报（`known`，未覆写且按 `1.0x` 结算的非零实报）、估算（`estimated`，命中目录、显式免费 `$0`、自定义单价或经实例倍率折算）与未知（`unknown`，未配置定价覆写的未收录或离线缺价记录），绝不将未配置的缺价记录伪装为零成本。
_Avoid_: 计费状态、价格精度、账单状态

**模型定价目录（Model Pricing Catalog）**:
从公开远端定价源动态同步并在本地缓存的模型单价映射（不随安装包携带静态副本），按每百万 Token 给出输入、输出与缓存读写单价，并在 1.1 起与自定义模型正交三态定价覆写（`catalog` / `free` / `custom`）及 Provider 实例定点数计费倍率（`costMultiplierBps`）协同结算明细记录与未来日滚存；未配置单价覆写的未收录模型严格保持 `CostConfidence::Unknown`（绝不伪装 `$0`），已冻结的历史日用量滚存不被回溯改写。
_Avoid_: 价目表配置、费率插件、静态价格表

**日用量滚存（Daily Usage Rollup）**:
将超出明细保留期的完整自然日用量记录按日期、Provider 实例与模型合并保存的长期聚合条目，用于在限制明细体积的同时保留历史趋势且不因删除线程而丢失统计。
_Avoid_: 历史归档表、冷备份、统计缓存

## 存储与运行环境

**实例凭据存储（Instance Secret Store）**:
依托操作系统凭据库保护主密钥、本地以认证加密文件存放 Provider 实例与外部 MCP 敏感凭据的受限存储区，设置文件仅保存不透明引用标识而不存明文。
_Avoid_: 密码本、Token 缓存、密钥配置

**Pamu 安装目录（Install Directory）**:
单次安装中存放 Pamu 程序与随包资源的目录。
_Avoid_: 应用目录、运行目录、工作目录

**Pamu 用户数据目录（User Data Directory）**:
操作系统用户存放 Pamu 持久数据的目录，包含线程历史与应用设置。
_Avoid_: 缓存目录、配置目录、本地目录

**Pamu 错误编号（Error ID）**:
单次故障的跨层诊断标识，在界面、桌面宿主与本地日志中共用。
_Avoid_: 错误码（Error Code）、状态码、日志编号

**命令失败码（Command Failure Code）**:
后端命令失败时随结构化错误返回的稳定机器代号，用于前端分支判断与本地化提示，区别于标识单次故障的 Pamu 错误编号。
_Avoid_: 错误编号（Error ID）、报错文案、状态码

**诊断包（Diagnostic Bundle）**:
由桌面宿主按严格白名单离线流式脱敏生成的本地 `.zip` 排障归档，不包含凭据、线程历史库或工作区源码。
_Avoid_: 日志压缩包、错误上报包、反馈附件包

**退出屏障（Exit Barrier）**:
桌面宿主在窗口关闭、显式退出、更新重启与数据恢复或重置前统一执行的单一状态机门禁，用于汇总并确认真正运行中或不可逆的活跃任务（不含空闲终端会话、短时本地 Git 写入与定时任务等待），并在退出结算期有序回收全部受管子进程、终端 PTY 与句柄。
_Avoid_: 关窗拦截器、退出弹窗、关闭钩子

**数据库快照（Database Snapshot）**:
通过数据库在线备份机制生成、经完整性校验后原子发布的本地线程数据库一致性二进制副本，不含应用设置与实例凭据。
_Avoid_: SQL 导出文件、云同步包、数据镜像

**损坏隔离件（Corrupt Quarantine）**:
将损坏的本地存储文件连同其关联旁路文件统一改名并保留在原目录中的受保护原件副本，用于在恢复或重建新库时确保用户原始数据不被静默删除。
_Avoid_: 坏库备份、废文件、回收站副本

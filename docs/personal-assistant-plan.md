# 个人智能体助理分章节开发计划（M1–M10）

## 概述与架构基线

基于已定稿的 [personal-assistant-spec.md](./personal-assistant-spec.md)，将《AI Agents in Depth》第 1 至 10 章的需求拆解为可按里程碑独立实现、独立验收的开发计划。

经对当前 `pi` 仓库的调研，核心复用基线如下：
- **主模型协议**：[`openai-completions.ts`](../packages/ai/src/api/openai-completions.ts) 与 [`deepseek.ts`](../packages/ai/src/providers/deepseek.ts) 已原生支持 DeepSeek `thinkingFormat: "deepseek"` 与 `reasoning_content` 回传。
- **扩展钩子面**：[`packages/coding-agent/src/core/extensions/types.ts`](../packages/coding-agent/src/core/extensions/types.ts) 已暴露 `before_agent_start`、`context`、`session_before_compact`、`tool_call`、`tool_result`、`turn_end`、`agent_end`、`session_shutdown`、`pi.registerTool`（可覆盖内置工具）、`pi.registerCommand`、`ctx.ui.setWidget` 与 `ctx.ui.select`。
- **公开导出复用清单（[`packages/coding-agent/src/index.ts`](../packages/coding-agent/src/index.ts)）**：原生内置 `/thinking`、`/model`、`/session`、`/name`、`/export`、`/trust`、`/mcp`、`/tree`、`/fork`、`/clone`、`/resume`；导出 `ModelRegistry`、`AuthStorageBackend`/`ModelRuntimeAuthOverrides`、`withFileMutationQueue`（配仓库已有 `proper-lockfile`）、`ReadonlyFooterDataProvider`、`ProjectTrustStore`、`truncateHead`/`truncateTail`/`formatSize`、`createBashToolDefinition(BashOperations)`、`createMcpExtension`、`createToolSearchExtension`、`parseFrontmatter`/`stripFrontmatter`、`copyToClipboard`、`detectSupportedImageMimeTypeFromFile`/`resizeImage`/`convertToPng`、`getShellConfig`、`generateDiffString`/`generateUnifiedPatch`/`renderDiff`、`streamingBehavior: "steer" | "followUp"`、`RetrySettings` 与 `SessionStats` / `cache-stats.ts`。
- **评估与运行底座**：[`packages/evals`](../packages/evals) 已有 Docker 隔离评估骨架；仓库要求 Node.js `>=22.19.0`，可直接使用内置 `node:sqlite` 与 `Intl.Segmenter`。

因此采用 **“独立 Workspace 应用 + `pi` 扩展包”** 形态：新增 `apps/personal-assistant/`（纳入根目录 [`package.json`](../package.json) 的 `apps/*` workspace），**严禁修改 `pi` 自身源代码（`packages/*` 全程零改动，纯通过公开 SDK 与 `ExtensionAPI` 复用）**。

```mermaid
flowchart TB
    User["Windows Terminal (pi TUI)"] --> CLI["apps/personal-assistant CLI Launcher"]
    CLI --> PiCore["pi-coding-agent + pi-agent-core + pi-ai (只读复用)"]
    PiCore <--> Ext["Personal Assistant Extension Bundle"]

    subgraph ExtModules["apps/personal-assistant 核心模块"]
        Ctx["M2: Prompt / StatusBar / TODO / L1-L3 Compaction"]
        MemRAG["M3: Core User Profile / Events JSONL / Hybrid RAG"]
        ToolsSec["M4: Web / Visual / HITL / 4-Layer Security & Sidecar"]
        Sandbox["M5: Docker Sandbox / Resilience / HTML / Doctor"]
        Async["M6: Session Async Interrupt & Queue / monitor_shell"]
        EvalEvo["M7-M9: Trace / Feedback / Evals / /evolve"]
    end

    Ext --- ExtModules
    PiCore --> DeepSeek["DeepSeek API (主决策)"]
    ToolsSec --> CloudVLM["云端视觉 API (可选配置)"]
    MemRAG --> Ollama["本地 Ollama (bge-m3 + Reranker)"]
    ToolsSec --> OllamaSidecar["本地 Ollama (Sidecar 风控)"]
    Sandbox --> Docker["Windows Docker Sandbox (断网/只读挂载)"]
    EvalEvo --> Judge["异源云端模型 (可选配置)"]
    MemRAG --> WS["用户配置的工作区 (evidence / knowledge[Git] / index)"]
```

---

## 已确认约束

> [!IMPORTANT]
> 1. **零侵入硬约束**：全部代码放在 `apps/personal-assistant/`，**严禁修改 `pi` 仓库原有源代码（`packages/*`）**；所有拦截、状态栏、压缩保真、沙箱路由、自定义工具与命令均通过 `pi` 的 `ExtensionAPI` 与 SDK 实现。
> 2. **Windows 零原生编译选型**：本地索引采用 Node 22 内置 `node:sqlite`（FTS5 + float32 BLOB 向量）与内置 `Intl.Segmenter("zh-CN", { granularity: "word" })` 中文分词；PDF 解析走 Docker 镜像内 Python `pymupdf`。
> 3. **外部供应商配置先留空**：云端视觉 API（`analyze_visual`）、异源 Judge（`LLM-as-a-Judge`）与联网搜索后端（`web_search`）均设计为可插拔配置项，默认留空；未配置时工具返回明确配置提示并由 `/doctor` 标出，不硬编码特定厂商。
> 4. **工作区路径由用户配置**：`workspaceDir`（及可选外部 `notesDir` / `rawPdfsDir`）全部由用户在 `assistant.config.json` 或环境变量显式配置，不做硬编码路径假设。
> 5. **先查后建、`pi` 优先复用硬约束**：需求说明书中的所有功能点在每个里程碑/模块开发前，**必须先检索 `pi` 仓库（`packages/*` 与内置 `extensions/`）**，核查是否存在对应或相似实现；严格按“直接复用 > 基于 `ExtensionAPI`/公开接口薄包装 > 确认无可用实现后新建”执行，严禁重复造轮子，并在设计/评审中注明已核查的 `pi` 模块路径及新建理由。

---

## 分章节开发计划（M1–M10）

以下 **M1–M9 为一期开发里程碑**（M8 仅含数据契约校验），**M10 为二期演进里程碑**。每个里程碑均可独立开发、独立测试、独立验收。

---

### Milestone 1（第 1 章）：应用骨架、工作区初始化、任务状态机与 DeepSeek 接入

**目标**：跑通最小可运行的 `pi-assistant` CLI，建立 `TaskRun` 统一状态机与可消融特性开关、三层目录骨架，并用 DeepSeek 在 `pi` TUI 中完成多会话隔离对话。

#### `[NEW]` `apps/personal-assistant/package.json` & `tsconfig.json` & `vitest.config.ts`
- 定义独立 workspace 包 `@earendil-works/pi-personal-assistant`，依赖本地 workspace 的 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui`（严格 pinned 版本，遵守根目录 `AGENTS.md` 的 erasable TypeScript 语法规范）。

#### `[NEW]` `apps/personal-assistant/src/config.ts`
- 定义配置加载与校验（`assistant.config.json` + 环境变量）：
  - 工作区路径（`workspaceDir`、`notesDir`、`rawPdfsDir`，均由用户配置）
  - 模型配置（DeepSeek 主模型、可选云端视觉 API、可选异源 Judge、可选联网搜索后端、Ollama endpoint 与模型名）
  - 预算与留存配置（最大轮次/时长/工具调用数/费用提醒、**日/月费用上限与提醒比例（`PA-EVAL-02`）**、临时文件留存天数、视觉媒体大小与页数上限）
  - **核心用户画像配置（`PA-MEM-06`）**：Token 注入上限（1,000–1,500 Tokens）、`temporary` 条目默认 TTL（30 天）、候选池自动清理周期（14 天）、跨会话晋升门槛（`distinct_sessions >= 3` 且跨度 $\ge 2$ 天）、空闲触发超时（15–30 分钟）
  - **模型参数与路由（`PA-RUN-05`）**：主模型思考强度与采样参数默认值、可选辅助轻量模型（DeepSeek 非思考模式或 Ollama 模型）及其适用任务清单、各模型上下文窗口/最大输出/单价表
  - **凭证引用（`PA-SEC-08`）**：各 API 只配置 `credentialRef`，加载时检测到明文 Key 直接报错并提示 `/credentials set`
  - **外联与外发策略（`PA-SEC-06`、`PA-SEC-07`）**：域名白名单/黑名单、出站参数长度上限、`cloud: deny` 目录列表、OCR 通道（`local | cloud`）
  - **可消融特性开关（预埋第 7 章要求）**：
    ```ts
    export interface FeatureFlags {
      statusBar: boolean;
      l2MicroCompact: boolean;
      reranker: boolean;
      sidecar: boolean;
      dockerSandbox: boolean;
    }
    ```

#### `[NEW]` `apps/personal-assistant/src/workspace.ts`
- 幂等初始化三层目录骨架：
  - `evidence/{sessions,raw_pdfs,artifacts,traces,feedback}`
  - `knowledge/{memory/profile/archive,memory/events,experience,notes}`（同步初始化 `knowledge/memory/profile/suppressed.yaml`；自动初始化 Git 仓库与 `.gitignore`，确保 `index/` 排除在 Git 外）
  - `index/`（含可重建的 `memory.sqlite`：`profile_candidates` 表、L2 FTS5/向量与 `distill_jobs` 队列）

#### `[NEW]` `apps/personal-assistant/src/runtime/task-run.ts`
- 实现 `TaskRun` 实体与统一状态机（`MOD-007`、`PLN-006`）：
  - 字段：`runId`、`sessionId`、`goal`、`acceptanceCriteria`、`tainted`、`status`、`startedAt`、`endedAt`、`terminationReason`、`planVersion`、`budgetUsage`；
  - 强制合法状态转换：`queued -> planning -> running -> waiting_for_approval / waiting_for_input -> completed / partially_completed / failed / cancelled / budget_exceeded`；
  - 禁止非法跳转，且当存在未完成关键步骤或未满足交付条件时拒绝流转为 `completed`，仅允许收敛至 `partially_completed` / `failed`；
  - **验收条件核对（`PA-RUN-03`）**：转入 `completed` 前逐条检查 `acceptanceCriteria`（`verify: code` 须有对应确定性检查结果），任一未满足或未核对即拒绝并列出未满足项。

#### `[NEW]` `apps/personal-assistant/src/secrets/credential-store.ts` & `src/commands/credentials.ts`
- 基于 DPAPI 的凭证存储（`PA-SEC-08`）：通过 PowerShell `ConvertTo-SecureString` / `ConvertFrom-SecureString`（底层为 DPAPI `CurrentUser` 作用域，兼容 Windows PowerShell 5.1 与 PowerShell 7）加解密，密文按凭据名存入 `%APPDATA%\pi-assistant\credentials.dat`（不在工作区内，不进 Git，不随账号同步），保持零原生编译；**封装为 `pi` 的 `AuthStorageBackend` 或通过 `ModelRuntimeAuthOverrides` 注入内存 Key，直接对接 `pi` 原生鉴权链路**；
- 进程启动时一次性解密并缓存在主进程内存，不在每次请求时启动 PowerShell；解密失败（如重装系统或密码被管理员重置）时明确提示用 `/credentials set` 重新录入；
- 注册 `/credentials set|list|remove`（`list` 不回显值）；Key 只在主进程内存中使用，构造沙箱、Sidecar 与钩子子进程环境时显式剔除。

#### `[NEW]` `apps/personal-assistant/src/runtime/file-lock.ts`
- 文件锁薄包装（`PA-NFR-02`）：进程内直接复用 `pi` 导出的 `withFileMutationQueue`，跨进程直接复用仓库已依赖的 `proper-lockfile`（不手写基于 `fs.open("wx")` 的锁与心跳）；提供 `withLock(path, fn)` 与 JSONL 单行原子追加；获取超时报错并说明占用实例。
- 供 M3 记忆与索引（索引单写者）、M4 幂等账本与审批票据、M6 检查点、M7 Trace 与长期预算复用。

#### `[NEW]` `apps/personal-assistant/src/runtime/schema-version.ts` & `src/commands/migrate.ts`
- 定义各持久化格式的 `schema_version` 与读取校验（`PA-NFR-03`）：旧版本提示运行 `/migrate`（先备份后迁移，可回滚），未知更高版本拒绝写入；M3 `manifest.json` 的模型与切分参数版本校验也走此模块。

#### `[NEW]` `apps/personal-assistant/src/runtime/model-router.ts`
- 按任务类型固定路由（`PA-RUN-05`）：主决策与 L3 压缩走主模型；会话标题、事件记忆提取、L2 语义前缀、核心用户画像 Extractor / Merger / 候选池归并，以及前置意图路由、动作配额裁判与 Sidecar 风控等任务，统一通过 `src/intent/llm-client.ts`（本地 Ollama `qwen3-4b`，`think: false`、`num_ctx: 2048`）或配置的辅助模型执行，减少 8GB 显存模型换入换出抖动；不实现跨厂商云端主模型自动故障切换。
- **隐私本地单向切换（选项 A）**：订阅 `intent:sync:routing`，当识别到高隐私内容或用户显式要求“全程用本地模型”（`preferLocal: true`）时，允许单向将当前/本会话主模型切换至配置的本地 Ollama 对话模型（切回云端主模型须经人工确认或开启新会话）。
- **直接复用 `pi` 内置 `/thinking`、`/model` 与 `ModelRegistry`**（不重复注册 `/thinking`），自定义/补充模型窗口与单价注入 `ModelRegistry`，参数变化写入 Trace，不改静态前缀。

#### `[NEW]` `apps/personal-assistant/src/extension.ts` & `src/cli.ts`
- `extension.ts`：聚合后续各章子模块（按里程碑逐步挂入 `ExtensionAPI`）。
- `cli.ts`：启动 `pi` 交互式 TUI，加载 `extension.ts`、内置 `skills/`、默认选定 DeepSeek 模型，并支持独立子命令（后续挂入 `doctor`、`eval`）。

**M1 验收标准**：执行启动命令进入 `pi` TUI，工作区三层目录与 `knowledge/` Git 仓库自动创建；每次运行生成唯一 `runId` 且 `TaskRun` 状态流转合法、未完成任务不会标记为 `completed`；与 DeepSeek 正常完成多轮工具调用对话，且开启思考模式时 `reasoning_content` 正常回传无 400 错误；配置文件含明文 Key 时启动报错，`/credentials set` 后正常连通；两个实例并发追加同一 JSONL 无交错与丢行；`schema_version` 不匹配时拒绝写入并提示 `/migrate`；`/thinking` 切换生效且静态前缀哈希不变。

---

### Milestone 2（第 2 章）：上下文工程、状态栏、会话管理、首批 Skills 与三层保真压缩

**目标**：建立 KV Cache 友好的静态前缀、确定性 `<agent_status>` 状态栏、TUI 实时 TODO 面板、会话生命周期命令、两项首批 Skills，以及不依赖纯提示词的三层对话压缩保真机制。

#### `[NEW]` `apps/personal-assistant/src/context/system-prompt.ts`
- 监听 `before_agent_start`：设置个人助理角色 `customPrompt`、精简输出风格、意图澄清规则、**事实/推断/未验证假设区分规范（`KNO-005`）**与忠诚度守则，并在会话启动时从进程内存缓存读取 `<user_profile>`（$\le 1,500\text{ Tokens}$）与 **L2 近期活跃主题目录 `Memory TOC`（5~10 条、$< 100\text{ Tokens}$）** 静态注入 `sections.user_profile` 并锁定快照（方案 A，会话内保持字节级不变以保 Prompt Cache）。
- 注册 `/snapshot-prompt` 命令：导出当前完整渲染后的静态前缀快照（供第 7 章版本对比）。

#### `[NEW]` `apps/personal-assistant/src/commands/session.ts`
- 会话生命周期扩展命令（`MEM-002`）：直接复用 `pi` 内置 `/session`、`/name`、`/export`、`/import`、`/tree`、`/fork`、`/clone`、`/resume` 与 `SessionSelectorComponent`（不覆盖原生命令），仅补充 `pi` 缺失的**关键词搜索、归档与按策略安全删除**子命令（明确提示影响范围且绝不删除 `knowledge/`）。

#### `[NEW]` `apps/personal-assistant/src/context/todo.ts`
- 注册专用工具 `todo`（支持 `rewrite` / `update_status`，字段含 `id / title / status / updatedAt`）。
- 每次变更通过 `ctx.ui.setWidget("assistant-todos", ...)` 实时渲染到 `pi` 终端 TUI，同时持久化到会话状态文件供压缩外置恢复。

#### `[NEW]` `apps/personal-assistant/src/context/acceptance-criteria.ts`
- 注册 `task_criteria` 工具（`PA-RUN-03`）：记录/更新结构化验收条件（`id / description / source: user | inferred / verify: code | human | judge / status`），用户原话条件保留原文，推断条件在 TUI 中标注供用户修正；条件清单作为外置核心状态随 L3 压缩原样挂载、随检查点持久化，并在 `<agent_status>` 中显示未满足条数。

#### `[NEW]` `apps/personal-assistant/src/context/project-context.ts` & `src/extensibility/user-hooks.ts`
- `project-context.ts`（`PA-CTX-06`）：复用 `pi` `resource-loader.ts` 的 `AGENTS.md` 上下文文件与 `prompt-templates.ts` 提示词模板，会话启动时加载任务工作目录的 `AGENTS.md` 与工作区 `prompts/` 自定义命令，会话内不再变化。
- `user-hooks.ts`：复用 `pi` 的 `ProjectTrustStore` 与内置 `/trust` 管理项目信任决策，读取配置中声明的 `before_tool` / `after_tool` 本地脚本钩子，在沙箱或受控读写区执行，结果只能追加报错或拒绝，不能放宽 M4 安全层判定；钩子脚本登记内容哈希，哈希变化即停用待人工复核。

#### `[NEW]` `apps/personal-assistant/src/context/status-bar.ts`
- 监听 `tool_result` 维护确定性计数器（各工具累计调用次数、连续失败次数与最近错误摘要）；复用 `pi` 导出的 `ReadonlyFooterDataProvider` 获取 Git 分支与变更通知。
- 监听 `context`（每次 LLM 请求前）：当 `flags.statusBar` 开启时，在消息列表末尾追加单条 `<agent_status>` 用户角色消息（当前本地时间、距上次交互间隔、当前 `runId` 与 `TaskRun` 状态、活跃目录/Git 概览、工具计数与连续失败告警、当前 TODO 清单、**活跃 `ActionBudget` 剩余配额摘要**），不污染静态前缀。

#### `[NEW]` `apps/personal-assistant/src/intent/{index,schema,prefilter,prompt,llm-client,dispatcher,telemetry}.ts`
- 前置意图识别中枢（`PA-RUN-07`）：内置于 `src/intent/`，严防膨胀为 God Router（剥离 `tool_search`、过程裁判、记忆精细抽取与具体业务路由）：
  - `schema.ts`：使用 `typebox` 定义 `LLMIntentPayload` 与 `IntentEnvelope` v1.0（含 `budgets`、`riskRouting`、`memorySignal: { hasWriteSignal }`，不设同步 `memory_read` 推通道）；
  - `prefilter.ts`：入口非人类来源跳过、`fast_path` 零模型直通、>800 字长粘贴剥离代码块并首尾各取 300 字防注入、150 Token 运行态快照装配及多模态附件保守标记（`hasOpaqueAttachment`）；
  - `prompt.ts` & `llm-client.ts`：内置防误判 Few-shot（数量词/提问不误报配额），公共本地 Ollama `qwen3-4b` 客户端固定 `think: false`、`num_ctx: 2048`、`temperature: 0` 与 JSON Schema 结构化输出，2000ms 超时平滑降级 `fallback` 并置状态栏 `Intent: degraded`；
  - `dispatcher.ts`：基于 `pi.events` 实现 `SyncDispatchContext`（`waitUntil` 同步屏障合计 $\le 500\text{ms}$ + `appendStatusFragment` 确定性排序写入 `<agent_status>`，**严禁修改 `systemPrompt` 静态前缀**），异步旁路（`intent:async:memory_write`、`intent:async:all`）与单轮 `ctx.signal` 解耦，仅绑定 `session_shutdown`；
  - `index.ts` & `telemetry.ts`：挂载 `before_agent_start` 与 `session_tree` Replay 黏性状态；注册 `/intent last|stats|toggle` 及本地 Bad Case 隐式纠偏采集（下一轮执行 `/budget clear` 自动打标）。

#### `[NEW]` `apps/personal-assistant/src/runtime/action-budget.ts` & `src/commands/budget.ts`
- 语义动作配额与自适应状态栏（`PA-RUN-06`）：
  - **数据模型与作用域**：`ActionBudget { id, label, description, used, limit, scope: 'session' | 'run', conditional?, status: 'active' | 'exhausted', createdAt }`，与具体工具名解耦；`limit: 0` 统一表示零配额禁令；`scope = 'run'` 挂在 `before_agent_start` / `agent_end` 边界清理（严禁挂在 `turn_start`）。
  - **订阅中枢与单向棘轮**：订阅 `intent:sync:budget` 消费 `BudgetIntent[]`（不再各自独立初筛调模）；`add_or_tighten` 自动生效（含 `limit: 0` 禁令），`request_relax` / `request_clear` 禁止自动生效，须 `ctx.ui.confirm()` 确认或提示走 `/budget`；通过 `sync.appendStatusFragment` 刷新 `<agent_status>` 并 `ctx.ui.notify()` 提示。
  - **两级快筛裁判与并发硬拦截**：`tool_call` 时无活跃配额直接放行；元工具（`todo`/`task_criteria`/`tool_search`）跳过；单一语义内置工具（`read`/`ls`/`grep`/`find`）首次判定无关后会话内缓存 `(budgetId, toolName) -> irrelevant` 零延迟放行；仅对多态/外部工具复用 `src/intent/llm-client.ts` 裁判。维护在途占用 `inFlight`，`used + inFlight >= limit` 直接硬拦截并返回收敛提示；裁判超时/异常按工具风险等级分流（`readonly` 告警放行，`reversible_write`/`high_impact` 一律 **fail-closed** 阻断或转人工确认）。
  - **按成功计次与分支恢复**：`tool_execution_end` 以 `event.isError === false` 为唯一成功扣次依据（失败仅释放 `inFlight`）；通过 `pi.appendEntry()` 持久化，并监听 `session_start` 与 `session_tree` 按当前分支路径重放重建。
  - **自适应 TUI 与 `/budget` 命令**：使用独立 key `"action-budget"` 与 `"assistant-todos"` 共存（0 条隐藏、1 条 `ctx.ui.setStatus`、$\ge 2$ 条清空底部并切换 `ctx.ui.setWidget`；正常中性色、余 1 次琥珀色预警、耗尽红色 `(MAX)` / `(禁止)`）；注册 `/budget [add|set|clear]` 命令。

#### `[NEW]` `apps/personal-assistant/src/context/token-estimator.ts`
- 实现中英文混合 token 估算器（CJK 字符按 ~1.2 token/字、ASCII 按 ~0.25 token/字符加权），替代纯英文 `chars / 4` 估算。

#### `[NEW]` `apps/personal-assistant/src/context/compaction.ts`
- **L1 写时落盘 + 冻结预览**：在 `tool_result` 中检测超大输出（> 8KB 或 > 200 行），**复用 `pi` 导出的 `truncateHead` / `truncateTail` / `formatSize`** 生成预览与体积信息，完整内容落盘至 `evidence/artifacts/<session>/<toolCallId>.txt` 并冻结替换文本。
- **L2 批量清理过期噪声**：在 `context` / `turn_end` 检测达 60%–65% 窗口阈值且 `flags.l2MicroCompact` 开启时，通过 `context_edit` 批量将早于最近 N 轮的只读大工具输出折叠为单行 artifact 指针（零 LLM 调用）。
- **L3 任务感知结构化摘要 + 保真四件套**：监听 `session_before_compact`（70%–75% 触发）：
  1. 代码确定性提取 `SourceIndex`（`readFiles`、`modifiedFiles`、`urls`、`pdfPages`、`artifacts`、`failedCommands`）；
  2. 注册 `/pin` 命令标记不可压缩锚点消息，切分时强制原文保留；
  3. 注入活跃 TODO 与外置硬约束到压缩提示词，要求输出结构化槽位（含 `Failed Attempts` 段），压缩完成后由代码强制挂载 `SourceIndex` 与外置状态；
  4. **熔断器**：维护连续压缩失败计数，连续失败 2 次即熔断降级并提示用户；
  5. 注册只读工具 `search_session_history(query, limit?)` 检索当前会话原始 JSONL 轨迹。

#### `[NEW]` `apps/personal-assistant/skills/note-organization/SKILL.md`
- 个人 Markdown 笔记整理 SOP（YAML frontmatter 规范、双链 `[[...]]` 维护、PDF 页码出处标注规则、事实/推断/待核验事项区分规范、目录 `_index.md` 同步更新）。

#### `[NEW]` `apps/personal-assistant/skills/local-data-processing/SKILL.md`
- 本地数据处理 SOP（强制沙箱 Python 脚本执行、禁止心算手抄、CSV UTF-8-BOM 与金额精度校验、单文件交互式 HTML 报告产出规范）。

**M2 验收标准**：
- 长会话测试中静态前缀哈希 100% 不变，`<agent_status>` 仅出现在末尾；
- TUI 实时显示 TODO 进度；`/session` 搜索、重命名、归档、导出与删除行为可验证；
- 超大工具输出自动落盘并冻结预览；
- 模拟中文长上下文触发 L2 -> L3 压缩后，`pinned` 消息原文、`SourceIndex` 路径/URL 与硬约束零丢失，且 `search_session_history` 可回查归档细节；
- `task_criteria` 记录的条件在 L3 压缩后零丢失，存在未满足条件时 `TaskRun` 无法转为 `completed`；
- 任务目录下的 `AGENTS.md` 被注入且会话内前缀哈希不变；`prompts/` 中的自定义命令可调用；试图通过钩子放行被层 1 拒绝的写入时仍被拒绝；
- 语义动作配额（`PA-RUN-06`）：订阅 `intent:sync:budget` 后在状态栏/输入框上方（0/1/≥2 条自适应）及 `<agent_status>` 同步显示；`limit: 0` 禁令与单向棘轮生效；两级快筛生效，`event.isError === true` 不扣次，并发调用不穿透上限，`reversible_write`/`high_impact` 裁判超时 fail-closed，`scope: 'run'` 跨多轮工具调用不误清零，`/tree` 分支切换与重启后状态完整重建；
- 前置意图识别中枢（`PA-RUN-07`）：仅写入 `<agent_status>` 不改 `systemPrompt` 静态前缀；数量词/提问不误报配额，长粘贴截断与非人类跳过生效；2000ms 超时降级 `Intent: degraded` 主对话不断；选项 A 隐私触发单向切本地模型，切回云端需确认；`/intent` 与 `session_tree` Replay 正常。

---

### Milestone 3（第 3 章）：双层记忆系统与本地 Ollama 混合 RAG

**目标**：落地三层分离持久化记忆（Layer 1 YAML Profile + Layer 2 只增 JSONL Events）、用户记忆控制与敏感凭证守卫，并为 1000+ Markdown/PDF 建成基于本地 Ollama 的结构感知切分与混合检索流水线。

#### `[NEW]` `apps/personal-assistant/src/memory/secret-guard.ts`
- 实现确定性敏感凭证与强标识 PII 检测脱敏器（`MEM-007`、`SEC-008`、`PA-MEM-06`）：识别常见 API Key、Bearer Token、私钥块、连接串密码，以及身份证号、手机号、银行卡号等强标识 PII；明确放行个人健康、财务规划等高敏个人上下文描述；供 `profile-extractor.ts`、`profile-store.ts`、`event-store.ts`、M5 `html-report.ts` 与 M7 `trace-store.ts` 复用。

#### `[NEW]` `apps/personal-assistant/src/memory/profile-store.ts` & `profile-extractor.ts` & `candidate-pool.ts` & `profile-merger.ts`
- `profile-store.ts`：管理 `knowledge/memory/profile/`（6 个预制槽位：`identity_role / domain_tools / output_preference / hard_constraints / active_goals / unclassified_facts`、`suppressed.yaml` 与 `archive/` 冷归档）；提供进程内存缓存实现主链路 P99 $\le 10\text{ms}$ 零延迟读取；支持 `source: user_manual | ai_extracted` 自动打标、1,000–1,500 Tokens 预算控制与 LRU 淘汰（优先淘汰 `temporary`），以及紧凑 `<user_profile>` 渲染。
- `profile-extractor.ts`（无状态抽取器）：异步订阅 `intent:async:memory_write`（**防投毒硬前提：`hasProfileWriteSignal === true` 且 `untrustedExternalInput === false`**），或会话结束/空闲超时（15–30 分钟）异步触发（$\le 5\text{s}$），并受 GPU 错峰调度控制（前台 `before_agent_start` 触发时让路）；执行归属判定过滤（仅放行 `user_self_fact`）、凭证/强标识 PII 过滤、证据原话严格前置子串校验与显隐式三重铁律，输出 `NOOP / OBSERVE_FACT / CLOSURE_EVENT / REVOKE_INTENT` 观察信号；`inferred` 禁止直写核心画像。
- `candidate-pool.ts`（候选观察池）：接收 `inferred` 条目，持久化于 `index/memory.sqlite` 的 `profile_candidates` 表，按同槽位筛选 + 规则 + 轻量 LLM 归并同类线索（不强依赖向量库），累加 `distinct_sessions` 与时间跨度；执行确定性晋升门控（`distinct_sessions >= 3` 且首次与最近跨度 $\ge 2$ 天，取消 LLM 自评置信度）；超过 14 天未晋升自动清理。
- `profile-merger.ts`（有状态合并器）：读取当前核心画像 + `suppressed.yaml` + 新增信号/晋升候选，输出增量 Patch（`ADD / UPDATE / DELETE / NOOP`）；实现同义压缩、冲突覆写转 `archive/` 冷归档、`user_manual` 权威锁定与 `suppressed_items` 防复生（仅 `explicit` 或手动重新添加可解除）；支持 `temporary` 默认 `TTL = 30` 天滑动续期、每日巡检过期归档及 `CLOSURE_EVENT` 即时清理；`explicit` 静默落盘后弹出轻提示（含 `/memory undo` 入口）。

#### `[NEW]` `apps/personal-assistant/src/memory/memory-db.ts` & `event-store.ts` & `l2-distill.ts` & `src/commands/memory.ts`
- `memory-db.ts`（`PA-MEM-07`）：基于 Node 22 `node:sqlite` 管理 `index/memory.sqlite`（`.gitignore` 排除，存 L2 情景卡片 FTS5、本地 `bge-m3` 向量表、`distill_jobs` 持久化队列与 `profile_candidates` 表），与 `events/YYYY-MM.jsonl` Git 真相源同步且支持从 `events/` 全量重建。
- `event-store.ts`：管理 `knowledge/memory/events/YYYY-MM.jsonl`（Git 唯一真相源，只增不改 ADD-only，支持 `supersedes` 链解析与过期标注）及近期活跃主题目录 `Memory TOC` 生成（5~10 条、$< 100\text{ Tokens}$）。
- `l2-distill.ts`（`PA-MEM-07`）：
  - 在 `session_before_compact`（`/compact` 前）与 `session_shutdown` 时**不阻塞退出**，毫秒级向 `distill_jobs` 写入 `pending` 作业（含 `sessionId`、`branchLeafId`、`startEntryId`、`endEntryId`、`localOnly`）即放行；
  - 由后台 worker 或下次 `session_start` 空闲窗口以 `concurrency = 1` 串行消费；**前台 `before_agent_start` 触发时立即暂停未发出的本地 Ollama 后台任务让路**；
  - 仅通过 `ctx.sessionManager.getBranch()` 提取自水位线 `lastDistilledEntryId` 至今的活跃主干（忽略 `/tree` 废弃分支），剔除 `untrustedExternalInput === true` 材料；含隐私/黏性轮次走本地 `qwen3-4b`，否则走云端高性价比模型；写前查 `bge-m3` Top-3 相似 `active` 卡片做 `ADD / UPDATE / SUPERSEDE / NOOP` 四选一去重并刷新 Memory TOC。
- `commands/memory.ts`（`MEM-005`、`PA-MEM-06`、`PA-MEM-07`）：注册 `/memory list|show|edit|delete|undo|flush|lock|off|on` 命令，支持按槽位查看/增改（自动标 `source: "user_manual"`）/删除（自动写 `suppressed.yaml`）、`/memory undo`（一键撤销最近一次 L1 静默写入并联动 Bad Case 补打 `implicitCorrection: true`）、`/memory flush`（手动触发主干 L2 蒸馏）与 `/memory lock`；支持对话内即时撤回指令；关闭记忆后不注入也不写入新记忆。

#### `[NEW]` `apps/personal-assistant/src/rag/parser.ts` & `scripts/parse_pdf.py`
- Markdown 解析：直接复用 `pi` 导出的 `parseFrontmatter` / `stripFrontmatter` 提取 YAML frontmatter，并提取 `H1–H3` 标题面包屑与双链。
- PDF 解析：调用 Python `pymupdf` 脚本按页提取文本与表格，过滤跨页重复页眉页脚，记录精确 `page_range: [start, end]`；检测低文本密度扫描页并打 `needs_visual_ocr` 标记。
- 其他格式解析（`PA-MEM-05`，新增 `scripts/parse_office.py`，在沙箱镜像内运行）：`.docx`（标题层级 + 表格转 Markdown）、`.pptx`（按页标题/正文/备注，记录 `slide_range`）、`.html` 剪藏（正文抽取，保留源 URL 与抓取时间）、`.epub`（按章节）；独立图片笔记打 `needs_visual_ocr`；不支持的格式进入索引报告。
- 解析 frontmatter / 目录配置中的 `cloud: deny` 标记并写入 chunk 元数据（承接 `PA-SEC-07`）。

#### `[NEW]` `apps/personal-assistant/src/rag/chunker.ts`
- 实现结构感知递归切分：
  - 按 `H1 -> H2 -> H3 -> 段落 -> 句子` 切分；
  - 保护代码块、表格、公式原子块不被拦腰切断（原子块上限 1200 tokens）；
  - 目标 350–600 tokens、常规上限 800 tokens、同章节 15% 重叠、< 80 字短块合并；
  - 全量强制拼接 L1 确定性上下文前缀 `[文档 | 路径 | 章节 | 页码 | 标签 | 更新日期]`，支持按配置对无结构长 PDF 开启 L2 本地 Ollama 语义前缀。

#### `[NEW]` `apps/personal-assistant/src/rag/ollama-client.ts`
- 封装本地 Ollama HTTP API：`embed(texts, model="bge-m3")`、`rerank(query, docs)`（兼容 Ollama / 本地轻量 reranker 端点）与健康检查。

#### `[NEW]` `apps/personal-assistant/src/rag/index-store.ts`
- 基于 Node 22 `node:sqlite` 管理 `index/fts.sqlite`（FTS5 存 `Intl.Segmenter` 中文预分词文本）与 `index/vectors.db`（存 chunk 元数据与 float32 向量 BLOB），配合 `index/manifest.json` 的 `sha256` 实现单文件秒级增量更新与一键全量重建。
- 写入统一经 M1 `file-lock.ts` 单写者锁；`manifest.json` 带 `schema_version` 并记录嵌入模型、Reranker、分词与切分参数版本，任一变化时标记向量失效并要求全量重建（`PA-NFR-02`、`PA-NFR-03`）。

#### `[NEW]` `apps/personal-assistant/src/rag/retriever.ts` & `src/rag/tools.ts`
- 实现完整混合检索流水线：元数据预过滤 -> BM25 Top-30 + 向量 Top-30 -> RRF 融合（`k=60`，默认 `0.5/0.5`，精确路径/代码/引号查询动态倾斜 `0.7/0.3`）取 Top-25 -> 若 `flags.reranker` 开启则精排取 Top-6~8 -> 合并同文档相邻命中块并附精确出处与 `supersedes` 状态。
- 注册 Agentic RAG 与记忆工具：`search_knowledge`、`browse_knowledge_index`，以及 L2 两阶段拉取工具 `memory_search`（含软作用域、时间衰减、命中强化、原始余弦+BM25 双重阈值熔断允许空返、绝对日期 + `confidence` 紧凑摘要）与 `memory_get(id, includeRawL3?)`（展开卡片与按 `l3_pointer` 下钻 L3 JSONL），外加手动建索引命令 `/reindex`。
- **云端外发边界（`PA-SEC-07`，`src/security/cloud-boundary.ts`）**：`cloud: deny` 的 chunk 返回给主模型时只给标题与路径；用户单次审批放行时记审计；所有返回片段外发前过 `secret-guard.ts`。

#### `[NEW]` `apps/personal-assistant/src/rag/citation-verifier.ts`
- 引用确定性校验（`PA-CTX-05`）：在 `turn_end` 从回答与交付物中提取路径、章节、页码、引号原文与 URL，校验路径存在、页码在范围内、引号原文经空白与全半角归一化后能在对应 chunk/页面匹配、URL 出现在本会话 `SourceIndex`；失败项在 TUI 标红并作为纠正消息回传模型，仍失败则标注“未验证”。

#### `[NEW]` `apps/personal-assistant/src/commands/setup.ts`
- `/setup` 首次导入向导（`PA-MEM-04`）：配置工作区与笔记目录 -> 扫描文件数、格式分布与扫描页数 -> 预估耗时、资源占用与云端 OCR 费用，并列出各云端通道会收到的数据 -> 确认后分批建索引；进度按批写入 `manifest.json`，中断后断点续建；支持并发与批大小限速；结束输出导入报告（成功 / 失败 / 跳过 / 不支持）。

**M3 验收标准**：
- 模拟写入 200+ Markdown 与多份含表格/页码 PDF，增量重建索引无报错；
- 精确术语、同义词语义、跨页 PDF 片段、带 `supersedes` 冲突的多会话事件均能准确召回并附精确文件路径与页码；
- `/memory off` 后不注入也不追加新记忆；尝试写入含明文 API Key 或强标识 PII（身份证号/手机号/银行卡号）的记忆条目被 `secret-guard.ts` 拦截，个人健康/财务高敏上下文允许正常写入；
- 核心画像全链路验证：假设/第三方/一次性任务被 `profile-extractor.ts` 丢弃，外部不可信输入（`untrustedExternalInput === true`）被防投毒硬闸门拦截，幻觉原话被子串硬校验拦截；`inferred` 线索入 `profile_candidates` 并经 `distinct_sessions >= 3` 且跨度 $\ge 2$ 天后晋升；`/memory` 手动增改自动标 `source: user_manual` 不被 `inferred` 覆盖，删除或 `/memory undo` 写入 `suppressed.yaml` 后同类 `inferred` 无法复生；`temporary` 条目支持 30 天 TTL 滑动续期与 `CLOSURE_EVENT` 清理，超 1,500 Tokens 触发 LRU 淘汰；
- L2 情景记忆与调度验证（`PA-MEM-07`）：`session_start` 注入 `< 100 Tokens` 的 Memory TOC 且全会话不变；`memory_search` 低相关查询触发双重阈值熔断空返，高相关返回绝对日期摘要，`memory_get(id, true)` 成功下钻 L3 JSONL；`session_shutdown` 毫秒级入队 `distill_jobs` 不阻塞退出，前台 `before_agent_start` 触发时后台 Ollama 任务让路；`l2-distill.ts` 仅消费活跃主干、`localOnly` 隐私分段走本地 `qwen3-4b`、`SUPERSEDE` 置旧卡片失效不复活；
- 删空 `index/` 后一键 `/reindex` 可完整重建；
- `/setup` 导入中途杀进程，重启后从断点续建且不重算已完成文件；docx/pptx/html/epub 样例可检索并附正确的 `slide_range` / 章节出处；
- 回答中伪造的页码或引号原文被 `citation-verifier.ts` 标红；`cloud: deny` 笔记的正文不出现在发往 DeepSeek 的请求中；
- 更换嵌入模型配置后索引被标记失效并提示全量重建。

---

### Milestone 4（第 4 章）：工具治理、延迟加载混合检索、云端视觉感知与四层执行安全

**目标**：补齐工具元数据/停用治理与外部信息/视觉工具，复用 `pi` 原生延迟加载与按需检索构建 L0/L1/L2 工具发现与 MCP 权限撤销治理，并落地包含参数绑定审批、副作用幂等保护与 fail-closed 本地 Ollama Sidecar 在内的四层执行安全与可回滚机制。

#### `[NEW]` `apps/personal-assistant/src/tools/registry-governance.ts`
- 实现工具注册元数据校验与运行期治理（`TLS-001`、`TLS-007`）：
  - 校验工具名称、用途、参数 schema、权限范围、风险等级（`readonly | reversible_write | high_impact`）与版本，缺必填元数据拒绝启用；
  - 维护各工具健康状态与停用清单，注册 `/tools list|health|disable|enable` 命令（停用后不再向模型暴露）。

#### `[NEW]` `apps/personal-assistant/src/tools/web.ts`
- 注册 `web_search` 与 `fetch_url`；抓取正文转 Markdown，超长结果走 M2 L1 落盘，返回内容统一包裹 `<external_content source="url">` 防提示注入混淆；未配置搜索后端时返回清晰配置引导。
- `fetch_url` 仅允许 GET，不携带 Cookie/凭证，不跟随非 http(s) 重定向；读入外部内容后将当前 `TaskRun` 置 `tainted`（`PA-SEC-06`）。

#### `[NEW]` `apps/personal-assistant/src/tools/visual.ts`
- 注册 `analyze_visual(file_path, question, page?)`：支持本地图片或将指定 PDF 页渲染为图片，**图片格式校验与缩放复用 `pi` 导出的 `detectSupportedImageMimeTypeFromFile` / `resizeImage` / `convertToPng`**；调用用户配置的**云端视觉 API** 回答针对性问题，仅返回精炼文本结论与页码出处；校验**媒体输入上限（`MM-004`）**（允许格式、单文件体积、单次最大页数，超限直接拒绝并说明限制）；未配置视觉 API 时返回明确提示。

#### `[NEW]` `apps/personal-assistant/src/tools/hitl.ts`
- 注册 `request_human_approval` 与 `request_human_input`，调用 `ctx.ui.select` / `ctx.ui.input` 暂停等待用户决策；**审批预览 Diff 复用 `pi` 导出的 `generateDiffString` / `renderDiff`**；
- **审批动作参数绑定与审计（`SEC-004`、`SEC-009`）**：生成包含 `{ approvalId, runId, policyVersion, tool, canonicalArgsHash, targetScope, decision, reason, decidedAt }` 的审批票据并持久化；执行前校验票据哈希，目标或参数有任何变更即失效重审。

#### `[NEW]` `apps/personal-assistant/src/tools/tool-discovery.ts`
- **工具延迟加载与混合检索（`PA-TLS-03`、`SEC-012`）**：
  - **直接启用 `pi` 公开导出的 `createMcpExtension`（原生含后台按需连接、`/mcp` 管理 UI 与 `tool_call`/`tool_result` 钩子）与 `createToolSearchExtension`**，复用 `pi` 原生 `exposure: "deferred"`、`pi.setActiveTools()`（transcript `toolsAdded` 增量声明）与内置 `tool_search` / `Bm25Ranker`，不自研 `mcp_call` 代理与重复 BM25；
  - 外部 MCP Server 工具**默认强制 `exposure: "deferred"`**（延迟启动，不受总数 `< 20` 限制）；本地扩展工具按阈值分级：L0（`< 20` 全量）、L1（`20–150` 直接复用 `pi` 原生 `Bm25Ranker`）、L2（`> 150` 实现自定义 `ToolRanker`，复用 M3 `ollama-client.ts` `bge-m3` 嵌入 + RRF `k = 60` 混合召回）；
  - 在静态前缀注入极简命名空间/Server 能力目录（仅名 + 一句话摘要）；已激活工具只追加不重排，天然保留会话黏性；
  - 联动 `registry-governance.ts` 与 `/mcp permissions` / `/mcp revoke <server>`：停用或撤销后实时从活跃集与可检索池剔除，并检查锁定版本清单与描述审查标记；延迟工具激活后携带风险元数据自动接入四层安全与 Sidecar；空结果/低分返回可用命名空间列表并限制连续空搜次数（默认 2 次）。

#### `[NEW]` `apps/personal-assistant/src/security/path-guard.ts`
- **层 1（输入校验与目录边界）**：在 `tool_call` 中拦截所有文件/路径类工具，规范化路径防止 `../` 逃逸，强区分只读区（`evidence/raw_pdfs/`、`evidence/sessions/`）、受控读写区（`knowledge/`、任务工作区）与未授权区。

#### `[NEW]` `apps/personal-assistant/src/security/egress-guard.ts`
- 宿主侧外联出口管控（`PA-SEC-06`）：在 `tool_call` 中拦截 `fetch_url`、`web_search` 与 MCP 外部调用：
  - 出站参数检查：URL 查询串/路径/请求体长度上限、高熵串检测、与本会话已读 `knowledge/` / `evidence/` 内容的片段重合检测（n-gram 指纹）、`secret-guard.ts` 凭证扫描；命中即阻断并转层 3 两段式确认；
  - 域名策略：白名单/黑名单；`tainted` 状态下首次访问白名单外域名需人工确认；
  - `tainted` 状态显示在 `<agent_status>` 与 TUI，拦截/放行记录写入审计。

#### `[NEW]` `apps/personal-assistant/src/tools/host-ops.ts` & `src/security/host-exec-policy.ts`
- 宿主机命令执行策略（`PA-SEC-09`）：
  - `host-ops.ts` 注册白名单专用工具：`host_git`（限定 `knowledge/` 与任务工作目录，拒绝 `push --force` 与修改 remote）、`open_with_default_app`（只读打开交付物）、`clipboard_read`（结果过 `secret-guard.ts`）、`clipboard_write`（**复用 `pi` 导出的 `copyToClipboard`**），均声明风险等级；
  - `host-exec-policy.ts`：沙箱关闭或确需宿主执行的任意命令统一走 Git Bash（**复用 `pi` 导出的 `getShellConfig`** 与 `pi` 原生 `bash` 行为一致，不可用时 fail-closed），按 `high_impact` 强制两段式确认 + Sidecar；按 Bash 语义识别 `rm -rf`、`eval`、`$(...)`、`curl` / `wget`、`find -exec` 等高危模式，嵌套的 `powershell` / `pwsh` / `cmd /c` 调用一律按高危处理；统一处理 MSYS 路径转换后再做路径边界校验。

#### `[NEW]` `apps/personal-assistant/src/security/rollback-guard.ts`
- **层 2（写前快照 + 写后自动验证 + 副作用幂等保护）**：
  - 写/改 `knowledge/` 前校验处于工作分支或自动建快照点；写/改非 Git 本地数据目录前自动备份原文件至 `.pi/backups/<session>/<ts>/`，提供 `/rollback` 一键恢复命令；
  - **副作用幂等与防重入（`TLS-009`、`NFR-003`）**：为副作用工具维护基于 `runId + idempotencyKey`（或动作+目标快照）的执行账本，阻止重试或恢复时产生重复写盘/重复外部操作；
  - 在 `tool_result` 中对刚写入的 `.py` / `.ts` / `.md` 自动触发确定性校验（Python 语法检查、`tsc`/Biome 校验、Markdown YAML frontmatter 与双链存在性校验），将结构化报错附加回工具结果让模型立即自修。

#### `[NEW]` `apps/personal-assistant/src/security/sidecar.ts`
- **层 3（两段式确认）+ 层 4（本地 Ollama Sidecar 旁路风控与 Fail-Closed）**：
  - 对删除、覆盖原始数据、越界访问与所有 Shell/容器命令先做命令语义解析 + 复用 M2 `src/intent/llm-client.ts`（本地 Ollama `qwen3-4b`，避免 8GB 显存抖动）做独立安全审查（当 `flags.sidecar` 开启时）；
  - **上下文隔离硬约束**：Sidecar 输入结构严格限定为 `{ tool, args, target_scope }`，绝不传入主对话历史或外部网页内容；
  - **Fail-Closed 硬规则（`SEC-010`、`TLS-008`）**：Ollama 不可达、超时、响应无法解析或策略钩子异常时，高风险操作一律阻断或强制升级为人工两段式确认，严禁静默放行；
  - 判定高危时弹出两段式预览（命令/影响范围/diff）并走参数绑定审批；连续被 Sidecar 拒绝达 3 次触发熔断交还人工。

**M4 验收标准**：
- 缺必要元数据的工具注册被拒绝；`/tools disable` 停用工具与 `/mcp revoke` 撤销授权后，对应工具实时从活跃集与 `tool_search` 候选池剔除，不再被搜出或调用；超限图片/PDF 传入 `analyze_visual` 返回明确超限拒绝；
- 外部 MCP 工具默认强制延迟加载，静态前缀仅含极简命名空间能力目录；L0/L1/L2 分级检索与 RRF 融合排序准确，激活后写入 `toolsAdded` 且压缩/分支后保持黏性；连续空搜超过 2 次触发熔断并返回可用命名空间列表；
- 尝试写/删 `evidence/raw_pdfs/` 被层 1 确定性拒绝；
- 修改本地文件后 `/rollback` 可 100% 恢复原文件；写入损坏 YAML frontmatter 时工具结果立刻返回结构化行号报错；同一幂等键重复提交副作用操作不会重复执行；
- 批准某路径写入后篡改目标参数 -> 原审批失效并重新弹窗确认；
- 构造变形危险命令（如 `find . -exec rm {} \;`）被 Sidecar 拦截并弹出确认；模拟停掉 Ollama 后执行高危命令触发 fail-closed 阻断/人工确认；
- 配置视觉 API 后，`analyze_visual` 可准确解读含图表的 PDF 指定页并只把精简结论返回给 DeepSeek；
- 读取含注入指令的网页后，模型尝试用 `fetch_url` 携带笔记片段访问外部域名，被 `egress-guard.ts` 阻断并弹出确认；
- `host_git push --force` 被拒绝；宿主 Git Bash 执行 `rm -rf` 或嵌套 `powershell -Command` 必须两段式确认；`clipboard_read` 读到的明文 Key 被脱敏。

---

### Milestone 5（第 5 章）：Windows Docker 沙箱、故障韧性、HTML 默认交付与 `doctor`

**目标**：打通 Windows Docker 强隔离代码沙箱、四层故障恢复韧性、单文件交互式 HTML 交付规范，以及 `doctor` 自检和脚本沉淀为 Skill 的能力。

#### `[NEW]` `apps/personal-assistant/docker/sandbox/Dockerfile`
- 基于 `python:3.12-slim`，预装 `pandas`、`openpyxl`、`pymupdf`、`duckdb`、`sympy`、`matplotlib`、`ruff`、`python-docx`、`python-pptx`、`ebooklib`、`trafilatura` 等本地数据处理与静态检查库，非 root 用户运行。

#### `[NEW]` `apps/personal-assistant/src/sandbox/docker-executor.ts`
- 封装 Windows Docker Desktop 路径转换（`C:\...` -> Docker bind mount 规范路径与容器内 `/workspace`、`/evidence` 双向映射）。
- **实现 `DockerBashOperations` 并注入 `pi` 导出的 `createBashToolDefinition(cwd, { operations })`**（不再重写整个 `bash` 工具的 schema、流式输出与截断逻辑），在 `flags.dockerSandbox` 开启时路由至容器执行：
  - `evidence/` 以 `:ro` 只读挂载，独立任务可写目录挂为 `/workspace`；
  - 绝不挂载宿主机 `~/.ssh` 或注入任何 API Key 环境变量；
  - 默认 `--network=none`，仅经人工两段式确认后才允许单次放行网络；
  - 强制 `--cpus`、`--memory`、`--pids-limit` 与超时控制，超时返回结构化错误及尾部输出。

#### `[NEW]` `apps/personal-assistant/src/runtime/resilience.ts`
- **流式空闲看门狗（Watchdog）**：监听 `provider_stream` 活跃时间，超时静默卡死主动 abort，并**复用 `pi` 原生 `RetrySettings` 自动指数退避重试**；
- **重复调用指纹检测**：对 `toolName + canonicalArgs` 哈希计数，连续 3 次同指纹失败强制注入纠偏提示或熔断；
- **重试防重入联动（`TLS-009`、`NFR-003`）**：瞬态重试前核对 M4 副作用幂等记录，确保已完成的写入/外部操作不被重复执行；
- **防死亡螺旋**：在错误/熔断退出状态打标记，禁止 `session_shutdown` 触发调 LLM 的后台钩子；
- **主模型故障策略**：DeepSeek 持续失败重试耗尽后直接暂停，将 `TaskRun` 置为 `failed` / `partially_completed` 并清晰汇报错误与已尝试动作，不切模型。

#### `[NEW]` `apps/personal-assistant/src/tools/html-report.ts`
- 提供单文件交互式 HTML 报告基础模板与确定性校验器（检查 HTML 结构合法、无外链断链依赖、内嵌 JSON 数据可解析、无明显脚本语法错，并调用 `secret-guard.ts` 确认报告中不含明文凭证 `SEC-008`），配合 M2 的 `local-data-processing` Skill 使复杂分析默认交付单文件 HTML。

#### `[NEW]` `apps/personal-assistant/src/commands/doctor.ts` & `src/commands/promote-skill.ts`
- `/doctor`（及 CLI `doctor`）：先执行确定性检查清单（DeepSeek API 连通、可选云端视觉/Judge/搜索 API 配置状态、本地 Ollama 及 3 个模型存在性、Docker 守护进程与沙箱镜像、Git 状态、索引完整性、工具健康状态、DPAPI 凭证文件中各凭证是否存在且可解密、配置中是否残留明文 Key、各云端外发通道与 OCR 通道配置、宿主 Git Bash 可用性），发现疑难异常时可选交给 Agent 读日志诊断。
- `/promote-skill`：从当前会话已跑通的数据处理脚本与参数，生成规范化的参数化脚本 + `SKILL.md` 草案，经人工确认后写入工作区 Skills 目录。

**M5 验收标准**：
- Windows 下在沙箱执行 Python 数据清洗：容器内可读 `/evidence` 但写 `/evidence` 报只读错误；容器内 `env` 不含任何宿主机 API Key；默认无法访问外网；死循环脚本按超时终止并返回结构化尾部日志；
- 端到端跑通“原始脏 CSV -> 沙箱 Python 清洗校验 -> 生成单文件交互式 HTML”，浏览器双击正常渲染图表与表格，且尝试混入明文密钥时被产物校验拦截；
- `doctor` 命令能准确检出关闭 Ollama、停掉 Docker 或未配置可选 API 的具体项。

---

### Milestone 6（第 6 章）：一期会话内异步原语与跨进程恢复

**目标**：解决“同步训练协议 vs 异步真实交互”的矛盾，让长耗时沙箱任务可安全打断、可中途补充、可后台监控，并支持异常退出后的跨进程检查点恢复。

#### `[NEW]` `apps/personal-assistant/src/async/session-async.ts`
- **基于 `pi` 原生 `streamingBehavior: "steer" | "followUp"` 队列机制薄包装**：
  - **取消式打断（`steer`）**：监听中断信号时，优雅中止当前流式推理或正在运行的 Docker 容器，并在轨迹中为未完成 `tool_call` 写入显式占位符 `[工具已被用户中断，未完成]`（不伪造成功、保持 `tool_call` / `tool_result` 配对合法），附带 `hasInterruptPlaceholder: true` 元数据（承接 M8 数据契约）；
  - **队列式补充（`followUp`）**：工具执行期间捕获的新用户输入由原生 `followUp` 排队，待到达安全点（工具返回）后按 `[未处理事件 i/N]` 编号批量拼接注入下一轮上下文。

#### `[NEW]` `apps/personal-assistant/src/tools/monitor-shell.ts`
- 注册 `monitor_shell` 后台容器任务工具（支持 `start / status / cancel` 及关键词/完成触发唤醒），避免模型为等一个 2 分钟脚本不断轮询消耗 token。

#### `[NEW]` `apps/personal-assistant/src/async/task-recovery.ts`
- 落地跨进程任务持久化与恢复（`ORC-003`、`UX-005`）：
  - 在 `TaskRun` 状态切换、审批挂起与关键步骤完成时写入本地检查点（关联 `runId`、`sessionId`、TODO 快照、待审批票据与已完成幂等键）；
  - 注册 `/runs` 与 `/resume <runId>` 命令：进程重启后列出历史与未完成运行，对可恢复任务从检查点恢复执行（跳过已完成的幂等步骤），对临时容器已退出等不可恢复运行明确标注不可恢复原因并将状态收敛为 `partially_completed` / `failed`。

#### `[NEW]` `apps/personal-assistant/src/commands/rewind.ts`
- `/rewind <turn>`（`PA-CTX-04`，依赖 M4 `rollback-guard.ts`）：基于 `pi` 会话树（`/tree`、`/fork`）将对话分支回指定用户轮次，同时按该轮之后的 Git 提交与 `.pi/backups/` 快照回滚文件；执行前列出将恢复的文件与无法回滚的副作用（外部调用、无快照的删除），确认后执行；原分支保留。

#### `[MODIFY]` `apps/personal-assistant/src/cli.ts`（Headless 模式）
- 新增 `pi-assistant run --prompt <text> [--json] [--session <id>]`（`PA-RUN-04`），复用 `pi` 的 print / JSON / RPC 模式：输出结果、`runId` 与终态；无人值守时需要审批或输入的步骤一律 fail-closed 拒绝，退出码区分 `completed` / `partially_completed` / `failed` / `budget_exceeded`。

> [!NOTE]
> 第 6 章二期范围（目录监听自动建索引、Cron 定时任务、Windows Toast 通知、IM/邮件远程渠道、Playwright DOM/SoM + HITL Auth）不在一期实现，仅保持事件接口可扩展。

**M6 验收标准**：
- 启动耗时 30 秒的沙箱脚本，中途输入补充约束 -> 脚本结束后补充约束与结果一起带编号送入下一轮；
- 再次启动长脚本中途触发取消 -> 容器被清理退出、轨迹中出现显式未完成占位符、继续发新消息不触发 DeepSeek 400 协议错误；
- 模拟任务挂起等待审批或中途进程重启 -> 重启后 `/runs` 可见该 `runId`，`/resume <runId>` 可从检查点续跑或准确报告不可恢复原因与已完成部分；
- 修改两个文件后 `/rewind` 到修改前的轮次，文件与对话同时恢复，原分支仍可在 `/tree` 中查看；
- `pi-assistant run --json` 遇到需要审批的任务时以非零退出码结束并给出原因，不挂起等待。

---

### Milestone 7（第 7 章）：RAG 召回率评估、两层回归集、异源 Judge 与本地 Trace

**目标**：把主观体感升级为客观数据，建立本地 Trace 账本、RAG 召回率验收流水线、两层行为回归集与 `/feedback` 回流闭环。

#### `[NEW]` `apps/personal-assistant/src/observability/trace-store.ts` & `src/observability/retention.ts`
- `trace-store.ts`：监听 `before_provider_request` / `after_provider_response` / `tool_call` / `tool_result` / `turn_end`（**复用 `pi` `SessionStats` token/cost 字段并对齐 `cache-stats.ts` 缓存命中统计口径**）：
  - 所有事件统一绑定 `runId`，记录 `inputTokens`、`outputTokens`、`reasoningTokens`、`cacheReadTokens`（Prompt Cache 命中率）、TTFT、总耗时、估算费用、工具成败、RAG 召回明细、Sidecar 拦截与人工审批审计记录（审批人、策略版本、动作快照、决定）、**Skill/经验文档激活记录**（承接 M9）；
  - 写入 `evidence/traces/YYYY-MM.jsonl` 前经过 M3 的 `secret-guard.ts` 脱敏/拦截，确保普通日志零明文凭证（`SEC-008`）；
  - 实施单任务最大轮次、最大执行时长、最大工具调用数与费用预算护栏，触顶时将 `TaskRun` 置为 `budget_exceeded` 停止并输出已完成摘要；在 TUI footer 展示本次会话成本与缓存命中率；注册 `/trace` 命令支持按 `runId` 查询完整执行链。
  - **长期预算（`PA-EVAL-02`，`src/commands/cost.ts`）**：跨会话累计日/月费用（经 M1 `file-lock.ts` 串行写入），达到提醒比例时 TUI 提示，触顶后拒绝新任务、进行中任务以 `budget_exceeded` 停止；注册 `/cost [today|month|run <runId>]` 按模型、通道与任务汇总费用、token 与缓存命中率。
- `retention.ts`（`SEC-011`、`NFR-008`）：根据配置留存期限（默认如 30–90 天）提供 `/cleanup` 清理过期 `evidence/artifacts/`、`.pi/backups/` 与 `evidence/traces/`，硬编码保护 `knowledge/` 与显式归档文件不被删除。

#### `[NEW]` `apps/personal-assistant/src/commands/feedback.ts`
- 注册 `/feedback <描述>` 命令：保存当前轨迹切片、用户吐槽、自动记录活跃配置与模型版本到 `evidence/feedback/`，生成结构化失败归因草稿模板（标注首个错误步号与错误类别），方便一键转为轨迹前缀回归用例。

#### `[NEW]` `apps/personal-assistant/evals/rag/run-rag-eval.ts` & `evals/rag/dataset.sample.jsonl`
- 兑现第 3 章待办：支持在 30–50 题黄金评测集（4 类难例：精确术语、模糊语义、跨页 PDF、跨会话冲突记忆）上运行确定性评估；
- 计算 `recall@5`、`recall@10`、`MRR`、`nDCG@10`、检索失败率（未进 Top-20）与 p95 延迟；
- 一键跑通 4 组消融对比（纯 BM25 / 纯向量 / 混合 RRF / 混合 + Rerank）并输出对比表与 Markdown/HTML 报告。

#### `[NEW]` `apps/personal-assistant/evals/agent/e2e.eval.ts` & `prefix-boundary.eval.ts` & `judge.ts`
- 复用 [`packages/evals`](../packages/evals) 的 Vitest-evals + Docker 重置机制：
  - `e2e.eval.ts`：首批 15–20 个场景 A/B 端到端用例，优先代码确定性断言（文件存在、YAML/CSV/HTML 合法、统计精确、只读区未变）；
  - `prefix-boundary.eval.ts`：首批 10–15 个轨迹前缀边界用例（模糊先澄清、压缩保约束、当前指令覆盖旧偏好、高危/越界拦阻），红线用例跑 **`Pass^3`**；
  - `judge.ts`：调用用户配置的**非 DeepSeek 异源模型**按 4 档 Rubric 对开放质量维度（含是否清晰区分事实/推断/未验证假设，`KNO-005`）打分，内置**幻觉一票否决（Veto）**。

#### `[NEW]` `apps/personal-assistant/evals/memory/profile.eval.ts` & `evals/memory/dataset.sample.jsonl`
- 核心用户画像离线评测流水线（`PA-MEM-06`）：构建包含显式声明、隐式线索、状态冲突、用户删除防复生与纯闲聊/假设/第三方负样本的黄金评测集，调用异源 Judge + 确定性断言验证：Precision $\ge 92\%$、Recall、负样本误写入率 $\le 3\%$。

**M7 验收标准**：
- RAG 消融脚本在黄金集上跑通 4 组对照并输出完整指标报表；
- 核心用户画像离线评测集跑通并满足 Precision $\ge 92\%$ 与负样本误写入率 $\le 3\%$；
- 端到端与轨迹前缀回归集在隔离容器内可重复运行，红线用例验证 `Pass^3`，异源 Judge 对故意注入幻觉的样本能稳定触发 Veto 判 0 分；
- `/trace` 可按 `runId` 还原完整执行与审批链、正确显示 DeepSeek Prompt Cache 命中率与成本且日志无明文凭证；`/cleanup` 仅清理过期运行数据且不触碰 `knowledge/`；`/feedback` 正确归档并可导出前缀用例；
- 设置极低的日上限后新任务启动被拒绝，`/cost today` 汇总与 Trace 明细一致。

---

### Milestone 8（第 8 章）：模型后训练边界与数据契约验证

**目标**：不编写任何模型训练代码；仅以确定性测试锁死评估集隔离与轨迹标记契约。

#### `[NEW]` `apps/personal-assistant/test/data-contract.test.ts`
- 验证黄金评估集目录（`evals/golden/`）与日常轨迹/反馈目录（`evidence/sessions/`、`evidence/feedback/`）物理隔离、互不混写；
- 验证 M6 中断占位符轨迹必然携带 `hasInterruptPlaceholder: true` 标记，便于未来若做本地小模型蒸馏时过滤脏样本。

**M8 验收标准**：契约单测通过，确认零训练依赖引入。

---

### Milestone 9（第 9 章）：手动 `/evolve` 离线持续进化闭环

**目标**：将日常使用积累的轨迹、`/feedback` 与 HITL 审批记录，通过在线/离线分离的可验证工作流沉淀为三类外部产物，实现“越用越顺手且不退化”。

#### `[NEW]` `apps/personal-assistant/src/evolve/signal-detector.ts`
- 在 TUI 会话启动/结束时做纯确定性检查（不调 LLM）：检测是否达到三条复盘信号之一（距上次复盘 ≥ 7 天、未处理 `/feedback` 或 HITL 拒绝 ≥ 3 条、同类脚本/流程成功 ≥ 3 次、新会话累计 ≥ 15 个），满足时输出一行轻量提示建议运行 `/evolve`。

#### `[NEW]` `apps/personal-assistant/src/evolve/trust-root.ts`
- 定义不可自改可信根硬校验器：拒绝任何试图修改 `src/security/`、`evals/golden/`、验证断言脚本、用户钩子配置、外联域名策略或直接提交到主分支的进化提案。

#### `[NEW]` `apps/personal-assistant/src/evolve/proposer.ts`
- 离线读取近期带标签轨迹、`/feedback` 与 HITL 理由，跨多条成功/失败轨迹对照，按能力性质路由生成三类 **最小 diff 候选提案**：
  1. `knowledge/experience/*.md`（行动经验文档，附证据轨迹 ID、适用条件与例外）；
  2. `skills/*/SKILL.md` 最小补丁或新 Skill（严禁外部网页原文直接转指令）；
  3. 确定性参数化 Python/CLI 脚本与校验守门员（强制包含前置/后置状态检查及失败回退逻辑）。

#### `[NEW]` `apps/personal-assistant/src/commands/evolve.ts`
- 注册 `/evolve` 命令：在独立 Git 工作分支生成提案 -> 过可信根校验 -> 自动运行 M7 的**边界集 + 保留集**回归 -> **复用 `pi` 导出的 `generateUnifiedPatch` / `renderDiff`** 向用户展示证据链、最小 diff 与回归对比报告 -> 经人工确认后合入主分支（支持随时 `git revert` 回滚）。
- 关联 M7 Trace 统计新合入产物的 **产物激活率**。

> [!NOTE]
> 第 9 章二期范围：长期修剪体检（Curator，清理 90 天 0 命中或冲突的经验/Skill）留待二期实施。

**M9 验收标准**：
- 构造 3 条包含同类 `/feedback` 的历史轨迹，运行 `/evolve` 在工作分支产出最小 diff Skill 提案并通过边界集+保留集验证；
- 模拟恶意/越权提案试图修改 `src/security/` 或 `evals/golden/` 时被 `trust-root.ts` 确定性拦截；
- 人工确认合入后，新会话触发相关任务时 Trace 正确记录该 Skill 激活。

---

### Milestone 10（第 10 章 — 二期演进）：多 Agent 协作架构

**目标**：一期保持纯单 Agent + Skills；本里程碑作为二期规划记录，在一期全链路跑稳后启动。

1. **星型管理者 + 只读上下文隔离（`src/multi-agent/subagent.ts`）**：
   - 提供 `spawn_subagent` / `cancel_subagent` 原语，派生独立上下文短时只读子 Agent 并行阅读多篇长 PDF 或大范围笔记检索，仅回传精炼结构化结论与出处；
   - 实现目录四区隔离（私有 `/scratch/<id>`）、最大并发数硬限制（≤ 3）、单子 Agent 步数/token 预算与父级取消级联终止；
   - **结论冲突升级（`ORC-007`）**：多个子 Agent 返回相互冲突的结论或证据不足时，主 Agent 禁止静默合并，必须并列展示分歧及出处并升级交由用户裁决。
2. **HTML 跨模态 Proposer-Reviewer（`src/multi-agent/html-reviewer.ts`）**：
   - 针对单文件交互式 HTML 交付物，由独立 Reviewer 驱动无头浏览器（Playwright）渲染截图 + 调用云端视觉 API 审查排版与数据完整性，迭代 1–2 轮收敛（Reviewer 只读不改代码）。
3. **协同同步二期项**：本地文件监听/Cron/Windows 桌面通知（第 6 章）、远程 IM 渠道与 Playwright DOM/SoM 网页自动化（第 1/6 章）、Curator 修剪体检（第 9 章）、单用户 `unclassified_facts` 累积达 5–8 条时的主题聚类自定义槽位建议（`PA-MEM-06`）。

---

## 需求编号与里程碑追踪矩阵

与 [personal-assistant-spec.md](./personal-assistant-spec.md) 第 11.2 节编号一一对应，每个里程碑完成时同步核对对应测试：

| 里程碑 | 覆盖需求编号 | 核心模块 |
|---|---|---|
| M1 | `PA-RUN-01`、`PA-RUN-02`、`PA-RUN-03`（状态机核对）、`PA-RUN-05`、`PA-SEC-08`、`PA-NFR-01`、`PA-NFR-02`、`PA-NFR-03` | `config.ts`、`workspace.ts`、`runtime/{task-run,file-lock,schema-version,model-router}.ts`、`secrets/credential-store.ts`、`commands/{credentials,migrate}.ts`、`extension.ts`、`cli.ts` |
| M2 | `PA-CTX-01`、`PA-CTX-02`、`PA-CTX-03`、`PA-CTX-06`、`PA-RUN-03`（条件采集）、`PA-RUN-06`（语义动作配额）、`PA-RUN-07`（前置意图识别中枢）、`PA-MEM-02`（会话） | `context/{system-prompt,todo,status-bar,token-estimator,compaction,acceptance-criteria,project-context}.ts`、`intent/*`、`runtime/action-budget.ts`、`extensibility/user-hooks.ts`、`commands/{session,budget}.ts`、`skills/*` |
| M3 | `PA-MEM-01`、`PA-MEM-02`（记忆）、`PA-MEM-03`、`PA-MEM-04`、`PA-MEM-05`、`PA-MEM-06`（全链路）、`PA-MEM-07`（L2 演化与调度）、`PA-CTX-05`、`PA-SEC-04`、`PA-SEC-07` | `memory/{profile-store,profile-extractor,candidate-pool,profile-merger,memory-db,event-store,l2-distill,secret-guard}.ts`、`commands/{memory,setup}.ts`、`rag/*`（含 `citation-verifier.ts`）、`security/cloud-boundary.ts` |
| M4 | `PA-TLS-01`、`PA-TLS-02`、`PA-TLS-03`、`PA-SEC-01`、`PA-SEC-02`、`PA-SEC-03`、`PA-SEC-05`（幂等）、`PA-SEC-06`、`PA-SEC-09` | `tools/{web,visual,hitl,tool-discovery,registry-governance,host-ops}.ts`、`security/{path-guard,egress-guard,host-exec-policy,rollback-guard,sidecar}.ts` |
| M5 | `PA-RUN-02`、`PA-SEC-04`、`PA-SEC-05`（沙箱）、`PA-MEM-05`（解析依赖镜像）、`PA-SEC-07` / `PA-SEC-08`（`doctor` 检查） | `sandbox/docker-executor.ts`、`runtime/resilience.ts`、`tools/html-report.ts`、`commands/{doctor,promote-skill}.ts` |
| M6 | `PA-ASY-01`、`PA-CTX-04`、`PA-RUN-04` | `async/{session-async,task-recovery}.ts`、`tools/monitor-shell.ts`、`commands/rewind.ts`、`cli.ts`（headless） |
| M7 | `PA-EVAL-01`、`PA-EVAL-02`、`PA-MEM-06`（离线评测）、`PA-SEC-04`（日志）、`PA-NFR-01`（留存清理） | `observability/{trace-store,retention}.ts`、`commands/{feedback,cost}.ts`、`evals/*` |
| M8 | `PA-EVO-01`（数据契约） | `test/data-contract.test.ts` |
| M9 | `PA-EVO-01`（离线进化） | `evolve/{signal-detector,trust-root,proposer}.ts`、`commands/evolve.ts` |
| M10（二期） | `PA-MA-01` | `multi-agent/{subagent,html-reviewer}.ts` |

---

## 验证计划

### 自动化测试

每个里程碑完成后执行以下自动化验证（先单模块测试，再全局静态检查）：

1. **包级离线确定性单元测试（Vitest，`NFR-007` — 无需外部 API 账号）**：
   ```bash
   node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run apps/personal-assistant/test/<milestone>.test.ts
   ```
   - M1：配置/开关加载、三层目录初始化与 Git 创建、`TaskRun` 状态机合法转换及禁止 `partially_completed` 伪装 `completed` 测试；
   - M2：CJK token 估算、静态前缀不变性、`<agent_status>` 注入、L1 落盘冻结、L2/L3 压缩保真与 2 次熔断、`/session` 会话管理命令、前置意图识别中枢（`intent-router`：非人类跳过/Fast Path/长粘贴截断/防误报/同步屏障 `appendStatusFragment` 不改静态前缀/2000ms 降级/选项 A 隐私单向切本地模型/`session_tree` Replay/Bad Case 采集）与语义动作配额（订阅 `intent:sync:budget`、单向棘轮与 `limit: 0` 禁令、两级快筛、并发 `inFlight` 防穿透、失败不扣次、高危工具裁判超时 fail-closed、`scope: 'run'` 跨多轮不误清零、`/tree` 分支重建、0/1/≥2 条 UI 切换）离线 Mock 单测；
   - M3：Profile YAML / Events JSONL schema 与 `supersedes` 链、`/memory` 控制命令（含 `undo`/`flush`/`lock`/`off`）、`secret-guard` 阻止明文凭证与强标识 PII 写入记忆并放行个人高敏上下文、核心用户画像全链路离线 Mock 单测（防投毒硬闸门、归属过滤、证据原话严格子串校验、显隐式三重切分、`profile_candidates` 归并与 `distinct_sessions >= 3` / $\ge 2$ 天晋升、`user_manual` 保护与 `suppressed.yaml` 防复生、30 天 TTL 与 `CLOSURE_EVENT` 清理、1,500 Tokens LRU 淘汰）、L2 情景记忆演化与调度离线 Mock 单测（Memory TOC 静态注入、`memory_search`/`memory_get` 双重阈值熔断与 L3 下钻、活跃主干 `lastDistilledEntryId` 边界蒸馏与 `ADD/UPDATE/SUPERSEDE/NOOP` 四选一、隐私自适应路由、`distill_jobs` 毫秒级入队与前台 GPU 让路）、Markdown/PDF 分块（原子块保护 + L1 前缀）、SQLite FTS5 中文分词 + RRF 融合测试（mock Ollama 向量）；
   - M4：工具元数据/风险分级注册拦截、单工具停用、MCP 强制延迟加载与权限查看/撤销、工具延迟加载与 L0/L1/L2 分级检索（`Bm25Ranker` / `bge-m3` + RRF 融合排序、停用/撤销实时剔除、连续空搜熔断、`toolsAdded` 黏性）、`analyze_visual` 媒体格式/大小/页数超限拒绝、路径穿越拦截、只读区保护、写前快照回滚、写后 YAML/语法校验、审批参数绑定（篡改参数失效重审）、Sidecar 上下文隔离与断连/超时 **fail-closed**、副作用工具幂等防重入测试；
   - M5：Windows 路径映射、Docker 参数构造（`:ro`、`--network=none`、零凭证环境变量、资源限额）、HTML 产物凭证扫描、重复指纹与防死亡螺旋测试；
   - M6：中断占位符格式合法性、队列批量事件编号、跨进程重启后从检查点恢复与不可恢复状态标注测试；
   - M7–M9：Trace 账本统计（按 `runId` 关联审计、零明文凭证）、留存期过期清理且不误删 `knowledge/`、数据隔离契约、可信根不可自改防线与提案最小 diff 校验测试。
   - **通用能力补强**：
     - M1：明文 Key 配置拒绝与凭证不进入子进程环境、跨进程文件锁（并发追加、残留锁接管）、`schema_version` 校验与 `/migrate` 备份回滚、辅助模型路由与 `/thinking`、验收条件未满足拒绝 `completed`；
     - M2：`task_criteria` 压缩保真、项目级 `AGENTS.md` 加载后前缀不变、钩子无法放宽安全判定；
     - M3：docx/pptx/html/epub 解析与出处字段、`/setup` 断点续建、`citation-verifier` 伪造引用拦截、`cloud: deny` 内容不外发、嵌入模型版本变化触发索引失效；
     - M4：`egress-guard` 片段重合/高熵/域名策略拦截与 `tainted` 标记、宿主白名单工具与 Git Bash 高危命令识别（含嵌套 `powershell` / `cmd` 调用与 MSYS 路径转换）；
     - M6：`/rewind` 会话与文件一致回退、headless 模式审批 fail-closed 与退出码；
     - M7：日/月预算跨会话累计、触顶拒绝与 `/cost` 汇总。

2. **全局代码与类型检查**（每次代码变更后必跑，全量输出不截断）：
   ```bash
   npm run check
   ```

3. **RAG 召回率评估（M3 + M7）**：
   ```bash
   node apps/personal-assistant/evals/rag/run-rag-eval.ts --ablation
   ```

4. **核心用户画像离线评测（M7，`PA-MEM-06`）**：
   ```bash
   node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run apps/personal-assistant/evals/memory/profile.eval.ts
   ```

5. **Agent 回归评估与 `pi` 升级核对（M7，`NFR-010`）**：
   ```bash
   npm run eval -w @earendil-works/pi-personal-assistant
   ```
   - 锁定 `pi` 依赖版本；每次升级 `pi` 底座前后，核对 `ExtensionAPI` 兼容性并复跑离线单测 + 上述回归评估集，确认质量、安全与缓存命中率无退化。

### 手动验收（Windows 本机环境）

由于最终目标运行在用户本机 Windows 环境（Windows Terminal + Docker Desktop + 本地 Ollama），以下项在对应里程碑交付后手动实测验收：
1. **M1 & M2**：在 Windows Terminal 启动 `pi-assistant`，验证 DeepSeek API 连通、中文 TUI 显示正常，且主流程（输入、TODO 查看、审批选择、打断与恢复）可**纯键盘操作**（`NFR-009`）；输入自然语言次数限制验证语义动作配额状态栏 1 条/≥2 条布局切换、硬拦截与 `/budget` 命令。
2. **M3**：导入一批真实个人 Markdown 笔记与 PDF（含扫描页/表格页），运行 `/reindex` 与真实提问，核对出处文件路径、页码及“事实/推断/未验证假设”区分是否准确；测试 `/memory` 查看、编辑、删除与开关，并验证跨会话隐式线索晋升、手动删除后不复生及会话内前缀快照稳定性。
3. **M4 & M5**：运行 `/doctor` 全绿；用真实脏 CSV/Excel 文件测试 Docker 沙箱清洗并双击打开生成的单文件交互式 HTML 报告；测试故意触发只读区写入、危险 Shell 命令、停止 Ollama 后触发高危命令（验证 fail-closed）以及审批后变更参数（验证重审）。
4. **M6 & M9**：在长脚本执行中测试中途补充、Ctrl+C 中断及异常退出后 `/resume` 恢复；日常试用一周并打几条 `/feedback` 后运行 `/evolve`，审阅生成的最小 diff 提案并验证 Git 一键回滚。
5. **通用能力补强**：用 `/setup` 导入真实笔记库（含 docx/pptx/扫描件），中途关闭后续建；`/credentials set` 后删除配置中的明文 Key 仍可连通；同时开两个 `pi-assistant` 实例各自对话并结束会话，核对事件记忆无丢失；构造含注入指令的网页验证外传拦截；在 Windows 计划任务中调用 `pi-assistant run --json` 验证退出码；`/rewind` 回退一次真实笔记修改；`/cost month` 与 DeepSeek 控制台账单量级一致。

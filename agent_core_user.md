# 基于 Pi（`earendil-works/pi`）的个人通用 Agent 核心扩展合并需求说明文档

> **文档版本**：v1.1（架构收敛合并版）  
> **适用基座**：`earendil-works/pi`（不修改 `packages/*` 核心源码，内置于 `apps/personal-assistant/src/` 扩展层）  
> **覆盖模块**：`intent-router`（意图识别中枢）、`action-budget`（语义动作配额与状态栏）、`memory`（L1/L2/L3 分层长期记忆）、`tool-search`（解耦边界说明）

---

## 1. 背景与总体解耦架构

### 1.1 建设目标
将通用编程/工具执行器 `earendil-works/pi` 演进为长期服务个人的通用 Agent，核心需补齐三大治理与认知底座：**横切意图治理（安全、隐私、配额）**、**运行时动作强约束与可视化状态栏**、**长期分层记忆与防腐烂演进**，同时保持按需工具检索的高效与云端 Prompt Cache 命中率。

### 1.2 四大扩展职责边界（严防 God Router）

| 扩展名称 | 核心定位 | 与 `intent-router` 的关系 | 关键模型与存储依赖 |
| :--- | :--- | :--- | :--- |
| **`intent-router`** | **横切治理中枢（v1.1）**：仅管配额/禁令、安全隐私路由、L1 写门控 | 生产者（发布 `pi.events`） | 本地 Ollama `qwen3-4b`（非思考模式） |
| **`action-budget`** | **语义配额与零配额禁令**：运行态硬拦截、成功计次、自适应状态栏 | 同步消费者（订阅 `intent:sync:budget`）；过程裁判复用公共 LLM 客户端 | 复用 `intent-router/llm-client`；Pi Session Entry |
| **`memory`** | **L1/L2/L3 分层长期记忆**：L1 静态常驻静默落盘；L2 纯按需拉取与边界蒸馏 | 仅 L1 写路径异步订阅 `intent:async:memory_write`；读路径与 L2 完全不依赖中枢同步事件 | L1 6 槽位 YAML + `suppressed.yaml`；L2 Git 真相源 `events/YYYY-MM.jsonl` + 可重建 `index/memory.sqlite`（FTS5 + `bge-m3` + `distill_jobs`）；L3 Pi 原生 JSONL |
| **`tool-search`** | **按需工具召回（独立模块）**：主模型拉模式检索与延迟加载 | **彻底解耦**（不订阅 `intent-router`） | BM25 + `bge-m3` 向量 + RRF；会话内 Append-only |

---

## 2. 全局核心设计原则

1. **安全单向棘轮（One-Way Ratchet）**  
   面对自然语言输入，意图路由与治理层**仅允许自动单向收紧安全边界**（新增配额、降低上限、设置 `limit: 0` 禁令、提升 `riskTier`、强制切本地模型）。严禁仅凭自然语言自动解除禁令、放宽次数或降级安全档位；任何口头放宽/解除请求只能作为信号触发 `ctx.ui.confirm()` 人工确认，或由用户显式执行斜杠命令（如 `/budget clear`），彻底封堵间接提示词注入绕过护栏。
2. **零配额统一抽象**  
   自然语言中的否定禁令（如“千万别发邮件”“先别删文件”）不另建独立系统，统一建模为 `limit: 0` 的 `ActionBudget`，复用同一套状态栏展示与 `tool_call` 语义裁判硬拦截链路。
3. **隐私闭环与自适应路由**  
   入口路由默认留在本地 `qwen3-4b` 闭环运行，杜绝“为了判断要不要留本地而先把隐私发往云端”的悖论。后台 L2 边界蒸馏默认使用云端高性价比模型以保证复杂总结与去重精度，但只要分段内任一轮命中 `privacySensitive` 或本地黏性策略，自动强制切回本地 `qwen3-4b` 闭环处理。
4. **Prompt Cache 优先**  
   * 会话启动时一次性将 **L1 核心画像（≤ 1,500 Tokens）+ L2 近期活跃主题目录（Memory TOC）** 静态固定在 System Prompt 前缀区。
   * 同步屏障追加的动态约束片段一律写入消息末尾 `<agent_status>`（`appendStatusFragment`，按 `priority` 与 `id` 确定性排序，严禁混入 `requestId`、时间戳等动态噪声），**严禁在会话中途改写 System Prompt 静态前缀**。
   * L1 在对话中途静默落盘时，**只写磁盘、不改写当前会话的 System Prompt 前缀**，新画像在下一次新会话自然生效。
   * `tool-search` 会话内激活工具采用 Append-only（只增不减）策略。
5. **Pi 会话树分支状态一致性（防状态穿越）**  
   所有会话级状态（黏性本地路由、配额变更、蒸馏水位线）均写入 Pi Session Entry。监听会话恢复与分支切换（`/tree`、`/fork`），按当前激活主干路径 `ctx.sessionManager.getBranch()` 顺序 Replay 重建内存态，且 L2 蒸馏只消费活跃主干，杜绝废弃分支污染全局记忆或状态跨分支穿越。
6. **本地 GPU 显存错峰与低延迟优先**  
   在 8GB 级别显存环境下，前台同步推理（`intent-router`、`tool_call` 裁判）拥有最高优先级；后台异步任务（L1 抽取、L2 蒸馏、`bge-m3` 向量化）严格限制单并发（`concurrency = 1`）并避让前台推理窗口，防止 Ollama 频繁卸载重载引发卡顿。

---

## 3. 模块一：意图识别中枢（`intent-router` v1.1）

### 3.1 核心数据契约（`IntentEnvelope` v1.1）
基于 Pi 内置 `typebox` 定义强类型 Schema。为压低本地 `qwen3-4b` 的输出负担，严格区分**模型精简输出载荷（`LLMIntentPayload`）**与**代码层补齐的完整信封（`IntentEnvelope`）**，已彻底移除 `toolRecall` 与 `memorySignal.shouldQuery/queryHints`：

```typescript
import { Type, type Static } from "typebox";

/** 1. 语义配额与零配额禁令意图（供 action-budget 消费） */
export const BudgetIntentSchema = Type.Object({
  action: Type.Union([
    Type.Literal("add_or_tighten"), // 允许自动生效：新增配额、设 limit=0 禁令、收紧上限
    Type.Literal("request_relax"),  // 禁止自动生效：口头请求放宽上限，须走 confirm 或 /budget
    Type.Literal("request_clear"),  // 禁止自动生效：口头请求解除限制，须走 confirm 或 /budget
  ]),
  label: Type.String({ maxLength: 24, description: "状态栏短标签（4~6字），如'拨打电话'、'发邮件'" }),
  description: Type.Optional(Type.String({ description: "完整动作语义描述，供 tool_call 语义裁判使用" })),
  limit: Type.Optional(Type.Integer({ minimum: 0, description: "上限次数；0 表示严格禁止" })),
  delta: Type.Optional(Type.Integer({ description: "相对增减量，如'再多打1次'对应 +1" })),
  scope: Type.Optional(Type.Union([Type.Literal("session"), Type.Literal("run")])),
  conditional: Type.Optional(Type.Boolean({ description: "是否为阶段性/条件禁止，如'先草拟，先别发'" })),
});

/** 2. 安全单向棘轮与隐私路由意图（供 risk-guard / model-router / memory 共用） */
export const RiskRoutingIntentSchema = Type.Object({
  riskTier: Type.Union([
    Type.Literal("HOST"),     // 只读/低风险本机操作
    Type.Literal("SANDBOX"),  // 需隔离执行的脚本或不可信数据处理
    Type.Literal("APPROVAL"), // 外部副作用/破坏性写操作，需人工确认
  ]),
  privacySensitive: Type.Boolean({ description: "是否包含敏感隐私数据" }),
  preferLocal: Type.Boolean({ description: "是否建议路由至本地模型闭环处理" }),
  stickySession: Type.Boolean({ description: "是否为会话级黏性要求（如'今天全程用本地模型'）" }),
  untrustedExternalInput: Type.Boolean({ description: "是否包含外部网页/邮件/文档等间接注入风险源" }),
});

/** A. 本地 qwen3-4b 入口仅需输出的极简载荷（扁平、低字段数） */
export const LLMIntentPayloadSchema = Type.Object({
  budgets: Type.Array(BudgetIntentSchema),
  riskRouting: RiskRoutingIntentSchema,
  /** 仅用于唤醒 L1 核心画像的单轮异步抽取；L2 不依赖此信号 */
  hasProfileWriteSignal: Type.Boolean({
    description: "用户输入是否包含值得静默写入 L1 核心画像的稳定个人事实、偏好或目标",
  }),
});

/** B. 代码层补齐后的完整统一意图信封 */
export const IntentEnvelopeSchema = Type.Object({
  schemaVersion: Type.Literal("1.1"),
  requestId: Type.String(),
  sessionId: Type.String(),
  timestamp: Type.Integer(),
  source: Type.Union([
    Type.Literal("fast_path"),         // 零模型调用快速直通
    Type.Literal("llm"),               // 本地轻量模型正常解析
    Type.Literal("fallback"),          // 超时或校验失败降级
    Type.Literal("skipped_non_human"), // 跳过模板/定时任务/程序回调
  ]),
  latencyMs: Type.Integer(),
  rawPrompt: Type.String(),
  hasOpaqueAttachment: Type.Boolean({ description: "是否携带图片/文件附件且正文极短，需保守策略" }),

  budgets: Type.Array(BudgetIntentSchema),
  riskRouting: RiskRoutingIntentSchema,
  hasProfileWriteSignal: Type.Boolean(),
});

export type BudgetIntent = Static<typeof BudgetIntentSchema>;
export type RiskRoutingIntent = Static<typeof RiskRoutingIntentSchema>;
export type LLMIntentPayload = Static<typeof LLMIntentPayloadSchema>;
export type IntentEnvelope = Static<typeof IntentEnvelopeSchema>;
```

### 3.2 `pi.events` 事件协议与同步/异步边界
由于 `pi.events.emit()` 不 `await` 异步监听器，所有同步事件统一注入 `SyncDispatchContext` 提供同步等待屏障与 `<agent_status>` 动态状态收集能力：

```typescript
export interface StatusFragment {
  id: string;        // 去重与排序标识，如 "action-budget:active"
  priority: number;  // 数值越小越靠前，确保拼接顺序确定性
  content: string;   // 纯确定性文本，严禁包含时间戳或 requestId
}

export interface SyncDispatchContext {
  readonly ctx: ExtensionContext;
  readonly signal?: AbortSignal;
  waitUntil(consumerName: string, task: Promise<void>): void;
  appendStatusFragment(fragment: StatusFragment): void;
}
```

| 事件通道（Channel） | 触发条件 | 消费模式 | 消费者与职责 |
| :--- | :--- | :--- | :--- |
| `intent:sync:budget` | `budgets.length > 0` | 同步屏障 | `action-budget` 自动生效新增/收紧/零配额禁令；对放宽/解除信号发起人工确认 |
| `intent:sync:routing` | 非 `fast_path` / `skipped` | 同步屏障 | `risk-guard` 执行风险单向升级与本地/云端模型切换（含黏性态） |
| `intent:sync:all` | 每次解析完成 | 同步屏障 | 通用同步横切消费者（如记录轮次安全/隐私轨迹条目供 L2 蒸馏扫描） |
| `intent:async:memory_write` | 屏障释放后且 `hasProfileWriteSignal === true` 且 `untrustedExternalInput === false` | 异步旁路 | `memory`（L1 写路径）在后台执行 6 槽位精细抽取、原文核验与静默落盘 |
| `intent:async:all` | 屏障释放后 | 异步旁路 | 审计日志、本地 Bad Case JSONL 落盘与遥测统计 |
| `intent:degraded` | 模型超时或 Schema 校验失败 | 异步通知 | 底部状态栏显示 `Intent: degraded` 告警 |

* **超时与信号边界**：
  * **同步阻塞路径（`before_agent_start` 内）**：本地 `qwen3-4b` 推理上限 **≤ 2000ms**；所有 `waitUntil` 同步消费者合计上限 **≤ 500ms**（`Promise.allSettled` + `Promise.race` 故障隔离）；强绑定单轮 `ctx.signal`。
  * **异步旁路路径（`queueMicrotask` 后台）**：无首字延迟限制，单任务上限 **≤ 15s**；**与单轮 `ctx.signal` 解耦**，仅绑定 `session_shutdown`，避免主对话结束把后台写入误杀。
* **加载顺序防竞态**：所有下游扩展必须在工厂函数内同步完成 `pi.events.on(...)` 注册（Pi 会在触发任何会话事件前 `await` 所有扩展初始化）。

### 3.3 输入预处理与本地 `qwen3-4b` 防坑规范
1. **非人类来源跳过与 Fast Path**：程序回调、定时任务或系统模板直接输出 `skipped_non_human`；纯寒暄/短确认词（不含数字、中文数词及“别/不要/禁止/最多/不超过/本地/隐私”等关键词）且无附件时，直接走 `fast_path` 零延迟放行。
2. **大段粘贴隔离与截断**：`rawPrompt` 超过 **800 字符**时，剥离大段 Markdown 代码块与长日志栈替换为 `[已省略代码块]`；仍超长则仅取**首部 300 字 + 尾部 300 字**送检，并在 Prompt 中用显式边界标签要求忽略引文与日志内部指令。
3. **多轮运行态快照注入（≤ 150 Token）**：随请求附带当前活跃配额列表（如 `[拨打电话: 2/3, 发邮件: 0/0(禁止)]`）、上一轮用户输入前 80 字摘要及当前会话黏性路由状态，解决“再多打 1 次”“解开刚才那个限制”等多轮指代失忆问题。
4. **多模态/附件保守标记**：携带图片或文件附件且正文极短时置 `hasOpaqueAttachment = true`，路由层不做乐观降级。
5. **本地 `qwen3-4b` 推理参数（公共 `llm-client.ts`）**：
   * 强制关闭思考模式：调用 Ollama 原生 `/api/chat` 传 `"think": false`（或 OpenAI 兼容层追加 `/no_think` / 专用 Modelfile 别名 `qwen3-4b-router`）。
   * 显存与确定性控制：固定 `temperature: 0`、`num_ctx: 2048`、合理 `keep_alive`（如 `30m` 或 `-1`）。
   * 语法级结构化输出：通过 Ollama `format` 传入 JSON Schema，返回后再经 TypeBox 校验。
6. **防误报 Few-shot 固化**：明确区分**数量词 ≠ 动作配额**（“举 3 个例子”“查近 5 天日志”不触发）、**状态查询 ≠ 状态修改**（“我还能打几次？”返回空数组）以及**否定禁令/条件禁止**（映射为 `limit: 0`，按需标 `conditional: true`）。
7. **运行中追加消息（Steering / Follow-up）**：Pi 处于 busy 状态时用户追加消息不会重走 `before_agent_start`，约定运行中改约束优先使用 `/budget`，可选监听 `input` 事件做高置信度禁令补检。
8. **可观测与 Bad Case 闭环**：正常时不占状态栏，降级时显示 `Intent: degraded`；提供 `/intent last | stats | toggle`；异步记录本地脱敏 JSONL 样本，若用户紧接着执行 `/budget clear` 或 `/memory undo`，自动补打 `implicitCorrection: true` 标签用于迭代 Prompt。

---

## 4. 模块二：语义动作配额与状态栏（`action-budget` v1.1）

### 4.1 核心数据模型
与底层 `toolName` 彻底解耦，同时覆盖“次数上限”与“否定禁令（`limit: 0`）”：

```typescript
export interface ActionBudget {
  id: string;                 // 唯一标识，如 "budget_1733100000"
  label: string;              // 状态栏语义短标签（4~6字），如 "拨打电话"、"发邮件"
  description: string;        // 完整语义描述，供 tool_call 轻量模型语义裁判使用
  used: number;               // 已成功消耗的次数
  inFlight: number;           // 并发在途调用占用数（仅内存态，防并行穿透）
  limit: number;              // 允许最大次数；0 代表严格禁止（零配额禁令）
  scope: "session" | "run";   // 作用域：'session' 为整场会话，'run' 为单次用户请求（挂 before_agent_start/agent_end，禁止挂 turn_start），默认 "session"
  conditional: boolean;       // 是否为阶段性/条件禁止（如 "先草拟，先别发"）
  status: "active" | "exhausted" | "banned";
  createdAt: number;
}
```

### 4.2 端到端执行闭环
1. **配额注册与单向棘轮（订阅 `intent:sync:budget`）**：
   * 收到 `add_or_tighten`：自动新增配额、`limit: 0` 禁令或将已有配额收紧至更小上限；立即刷新 UI、通过 `pi.appendEntry()` 持久化，并弹出 `ctx.ui.notify()` 提示（如 `已添加禁止约束：发邮件 0/0（误判可 /budget clear 发邮件）`）。
   * 收到 `request_relax` / `request_clear`：**禁止自动生效**；调用 `ctx.ui.confirm()` 发起单次人工确认（例如“检测到放宽/解除「发邮件」限制的请求，是否确认？”），仅用户点击确认后才修改上限或移除配额。
   * 通过 `sync.appendStatusFragment()` 以确定性格式向主模型 `<agent_status>` 注入当前活跃约束摘要，严禁修改 `systemPrompt`。
2. **语义裁判与全自动硬拦截（`pi.on("tool_call")`）**：
   * **零延迟放行与两级快筛**：当前无活跃配额/禁令时直接放行；元工具（`todo`/`task_criteria`/`tool_search`）跳过；单一语义内置工具（`read`/`ls`/`grep`/`find`）首次判定无关后会话内缓存 `(budgetId, toolName) -> irrelevant` 零延迟放行；仅对多态/外部工具复用 `src/intent/llm-client.ts` 调用本地 `qwen3-4b`（关闭思考、短超时 2000ms、JSON Schema 输出），返回命中的 `matchedBudgetIds`；裁判超时/异常按工具风险等级分流（`readonly` 告警放行，`reversible_write`/`high_impact` 一律 **fail-closed** 阻断或转人工确认）。
   * **全自动硬拦截与防并发穿透**：对每个命中的配额校验 `used + inFlight >= limit`（当 `limit === 0` 时恒为真）。
     * 超限或命中禁令：**全自动硬拦截**（不弹确认框），返回 `{ block: true, reason: "已触发用户设定的「${label}」限制（${used}/${limit}），禁止继续调用相关工具，请基于已有结果向用户汇报。" }`。
     * 未超限：将对应配额 `inFlight + 1`，记录 `toolCallId -> matchedBudgetIds` 临时映射并放行。
3. **按成功计次（`pi.on("tool_execution_end")`）**：
   * 释放该 `toolCallId` 对应的 `inFlight - 1`。
   * **以 `event.isError === false` 为唯一成功扣次依据**：执行成功时 `used + 1`；`event.isError === true` 时**不扣减配额**。
   * 若 `used >= limit` 将 `status` 置为 `exhausted`；立即重绘 UI 并将最新状态写入 `pi.appendEntry()`。
4. **人工管理命令 `/budget`**：
   * `/budget`：查看当前所有活跃配额、禁令及剩余次数。
   * `/budget add <label> <limit>`：手动添加配额（`<limit>` 传 `0` 即为禁令）。
   * `/budget set <label> <limit>`：手动调整上限。
   * `/budget clear [label]`：清空指定或全部配额。

### 4.3 自适应状态栏与视觉规范

| 活跃项数量（含禁令） | 渲染位置 | 复用的 Pi UI 原语 | 展示形态示例 |
| :--- | :--- | :--- | :--- |
| **0 条** | 隐藏 | 清除对应 key | 无占位 |
| **1 条** | 底部状态栏 | `ctx.ui.setStatus("action-budget", text)` | `拨打电话: 1/3` 或 `发邮件: 0/0 (禁止)` |
| **≥ 2 条** | **自动切换至输入框上方** | 清空底部 key，启用 `ctx.ui.setWidget("action-budget", lines)` | 紧凑横排条：`[约束] 拨打电话: 1/3 \| 发邮件: 0/0 (禁止)` |

* **颜色语义**：
  * **正常进行中（`limit > 0` 且 `used < limit - 1`）**：默认中性色或主题常规高亮。
  * **即将耗尽（仅剩 1 次，如 `2/3`）**：琥珀色/黄色预警。
  * **封顶或严格禁止（`used >= limit` 或 `limit === 0`）**：红色高亮并附带 `(MAX)` 或 `(禁止)` 标识。

---

## 5. 模块三：分层长期记忆系统（`memory`）

### 5.1 三层记忆架构全景

| 层级 | 内容定位 | 存储介质 | 读取方式 | 写入时机与模型 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 核心用户画像** | 跨会话稳定的全局认知：6 大预制槽位（`identity_role`、`domain_tools`、`output_preference`、`hard_constraints`、`active_goals`、`unclassified_facts`） | `knowledge/memory/profile/*.yaml` + `suppressed.yaml` + `archive/`（严格封顶 1,000–1,500 Tokens） | `session_start` 一次性加载，与 **L2 Memory TOC** 静态固定于 System Prompt 前缀 | 异步订阅 `intent:async:memory_write`；隐私轮次走本地 `qwen3-4b`，常规轮次可选本地或云端轻量模型 |
| **L2 情景与项目记忆** | 跨会话项目架构决策、排错经验、阶段性结论 | **Git 真相源** `knowledge/memory/events/YYYY-MM.jsonl` + **可重建索引/队列** `index/memory.sqlite`（FTS5 + 本地 `bge-m3` 向量 + `distill_jobs`） | **纯按需拉取**：主模型调用 `memory_search` + `memory_get`（零入口同步延迟） | **仅边界触发**：`session_before_compact`（`/compact` 前）与 `session_shutdown`（外加 `/memory flush`）；非隐私走云端高性价比模型，隐私切本地 `qwen3-4b` |
| **L3 原始对话底账** | 完整原始对话流 | 直接复用 Pi 原生 Session JSONL 日志 | 仅在 `memory_get(id, includeRawL3: true)` 按来源指针按需下钻 | Pi 框架原生自动落盘，只读不可篡改 |

### 5.2 L1 核心画像：静默落盘与防幻觉治理
1. **防记忆投毒硬闸门**：若当前轮次 `intent-router` 标出 `untrustedExternalInput === true`（正在处理网页、邮件或他人代码），直接跳过 L1 写入。
2. **显式（`explicit`）与推断（`inferred`）严格分流**：
   * `explicit`（零跳事实，用户明确自我陈述）：抽取时必须附带原文片段 `evidenceQuote`，由代码层做字面子串核验。核验通过后执行**静默落盘**，并发送一行轻量提示 `ctx.ui.notify("已记住画像：...（误判可 /memory undo）")`；**不修改当前会话的 System Prompt 前缀**，保护 Prompt Cache。
   * `inferred`（跨跳推断）：**禁止直接写入核心画像**，写入 `index/memory.sqlite` 候选池表（`profile_candidates`），仅当 `distinct_sessions >= 3` 且时间跨度 `>= 2` 天后晋升至 L1。
3. **冲突覆写、用户权威与防复生**：按槽位键与语义比对已有条目，出现新旧矛盾时执行覆写并将旧条目移入 `profile/archive/`；`source: "user_manual"` 条目禁止被 `inferred` 覆盖；手动删除或 `/memory undo` 自动写入 `suppressed.yaml` 防止同类 `inferred` 复生。

### 5.3 L2 情景记忆：纯按需拉取与防盲区设计
1. **常驻轻量目录（Memory TOC，消除按需拉取盲区）**：  
   在 `session_start` 加载 L1 静态区时，自动拼接 5~10 条近期最活跃的 L2 主题短标题（总计小于 100 Token，按项目/更新时间生成），让主模型清晰知道“记忆库里有哪些过往主题可查”，且全会话静态不变。
2. **两阶段渐进拉取工具（注册给主模型）**：
   * **`memory_search(query, options?)`**：
     * 参数支持自然语言 `query`、可选 `project`、`timeRange`、`limit`（默认 5）。
     * **混合检索与软作用域加权**：执行 SQLite FTS5（BM25）+ `bge-m3` 余弦相似度 + RRF 融合；对当前工作目录/活跃项目给予适度加权而非硬隔离；综合打分引入**时间衰减因子**与**命中强化权重**，过滤 `status !== 'active'` 的旧记忆。
     * **双重阈值熔断（允许空返）**：在 RRF 融合前校验原始向量余弦相似度与 BM25 命中底线；若全部低于阈值，直接返回 `未检索到高相关历史记忆`，杜绝硬凑 Top-K 假相关噪音。
     * **紧凑摘要返回**：仅返回 `id`、**绝对发生日期**（如 `[2026-12-01]`）、`project`、`confidence`（标注 `verified` / `tentative`）及一句话结论，节约上下文 Token。
   * **`memory_get(id, includeRawL3?)`**：
     * 根据 `id` 读取完整结构化情景卡片（背景问题、最终结论与决策原因、关键实体）。
     * 当 `includeRawL3: true` 时，按卡片内 `l3_pointer`（`sessionId` + `entryRange`）直接从 Pi 原始 JSONL 日志截取对应片段返回。

### 5.4 L2 边界蒸馏与一期四选一演化流水线
L2 彻底摒弃“逐轮碎写”，仅在 `/compact` 前（`session_before_compact`）与会话退出（`session_shutdown`）时触发（另支持手动 `/memory flush`）：

1. **提取活跃分支增量**：调用 `ctx.sessionManager.getBranch()` 仅读取自上次蒸馏水位线 `lastDistilledEntryId` 至今的活跃主干，彻底忽略被 `/tree` 放弃的死胡同分支。
2. **安全过滤与隐私自适应定级**：
   * 扫描该分段内记录的 `intent-router` 轨迹：剔除或折叠 `untrustedExternalInput === true` 的外部原始材料，防外部文章/邮件被错当个人决策；未获用户明确确认的模型方案标记 `confidence: 'tentative'`。
   * 只要分段内任一轮命中 `privacySensitive === true` 或 `stickySession === true`，标定 `localOnly = true`（强制走本地 `qwen3-4b`，后台异步可开启思考模式提升总结质量）；否则 `localOnly = false`（发往**云端高性价比模型**执行高质量长对话蒸馏与四选一去重）。
3. **结构化情景卡片生成**：将整段多轮试错过程蒸馏为 1~3 张高信噪比卡片（`title`、`context`、`decision_and_reason`、`entities`、`project`、`confidence`、`occurred_at`、`l3_pointer`）。
4. **一期写前检索与四选一去重（`ADD / UPDATE / SUPERSEDE / NOOP`）**：
   * 对每张候选卡片计算 `bge-m3` 向量，并在 SQLite `active` 卡片中检索 Top-3 最相似旧卡片（优先同 `project`）。
   * 交给同一蒸馏模型做结构化决策：
     * **`ADD`**：全新独立事件，直接入库；
     * **`UPDATE`**：同一事项的进展补充，合并更新旧卡片并追加 `l3_pointer` 与 `updated_at`；
     * **`SUPERSEDE`**：新决策推翻旧结论，插入新卡片并将旧卡片置为 `status = 'superseded'`、`superseded_by = newId`，彻底防止僵尸记忆复活；
     * **`NOOP`**：纯寒暄或无实质增量，直接丢弃。
5. **刷新 Memory TOC 与遗忘治理**：落库后更新 Memory TOC 缓存；定期按 TTL 清理过期的 `active_goals` / 临时事项，对长期零召回的旧 L2 记录执行 LRU 衰减归档（`archived`）。

### 5.5 `distill_jobs` 持久化队列与 GPU 错峰调度
* **退出零卡顿与防强杀丢失**：`session_shutdown` 时**不阻塞等待模型推理**，仅做毫秒级 SQLite 写入——向 `distill_jobs` 表插入一条 `pending` 作业（记录 `sessionId`、`branchLeafId`、`startEntryId`、`endEntryId`、`localOnly`）后立即放行 Pi 退出。
* **串行错峰消费**：由脱离终端的轻量后台 worker 或**下一次 `session_start` 后的空闲窗口**以 `concurrency = 1` 串行消费 `pending` 作业（`session_before_compact` 时同步推进水位线并入队）。一旦检测到前台 `before_agent_start` 触发，立即暂停尚未发出的本地 Ollama 后台任务，全力让路给前台同步路由与裁判。
* **人工管理命令 `/memory`**：支持 `/memory profile`（查看 L1）、`/memory search <q>`（调试 L2 混合检索）、`/memory undo`（撤销最近一次 L1 静默写入）、`/memory flush`（立即触发当前主干 L2 蒸馏）、`/memory lock <id>`、`/memory forget <id>`。

---

## 6. 模块四：按需工具召回（`tool-search`）解耦边界说明

为避免与 `intent-router` 产生职责混淆，明确 `tool-search` 的独立契约：
* **运行模式**：独立扩展，采用 **Pull 拉模式**——常驻暴露单个 `tool_search(query)` 元工具给主模型，由已理解完整上下文的主模型自主发起精准查询，彻底规避推模式下的“闲聊误召回、否定禁令反噬（说别发邮件却召回发邮件工具）、多轮指代失灵与多意图向量稀释”。
* **底层引擎**：BM25 + 本地 `bge-m3` 向量检索 + RRF 融合，召回后通过 `pi.setActiveTools()` 动态激活。
* **缓存友好**：单会话内对已激活工具采取 **Append-only（只增不减）** + 固定排序，仅当工具数超过上限或用户显式切话题时才触发重置；安全边界不依赖“藏起工具”，而是由 `action-budget` 的 `tool_call` 语义裁判和 `risk-guard` 兜底拦截。

---

## 7. 扩展目录规划与 Pi 现有能力复用总表

### 7.1 目录结构
```text
apps/personal-assistant/src/
├── intent/
│   ├── index.ts          # 入口：挂载 before_agent_start、分支恢复与 /intent 命令
│   ├── schema.ts         # typebox Schema 与事件契约（供下游模块共享类型）
│   ├── prefilter.ts      # 非人类过滤、Fast Path、超长粘贴截断与附件保守标记
│   ├── prompt.ts         # Qwen3-4B 路由 Prompt 与防误报 Few-shot
│   ├── llm-client.ts     # 公共 Ollama 调用封装（think:false、JSON Schema、超时降级、优先级让路）
│   ├── dispatcher.ts     # pi.events 同步屏障（waitUntil + appendStatusFragment）与异步旁路
│   └── telemetry.ts      # Bad Case JSONL 异步采集与隐式纠偏标记
├── runtime/
│   └── action-budget.ts  # 订阅 intent:sync:budget、两级快筛裁判、inFlight 控制、分支 Replay 与 UI
├── commands/
│   └── budget.ts         # /budget [add|set|clear] 命令
├── memory/
│   ├── profile-store.ts / profile-extractor.ts / candidate-pool.ts / profile-merger.ts
│   ├── memory-db.ts      # index/memory.sqlite（L2 FTS5、向量表、distill_jobs、profile_candidates）
│   ├── event-store.ts    # knowledge/memory/events/YYYY-MM.jsonl（Git 真相源）
│   └── l2-distill.ts     # 活跃分支提取、隐私自适应模型路由、四选一去重演化与错峰 Worker
└── tools/
    └── tool-discovery.ts # 复用 pi 原生 tool_search / setActiveTools 的按需工具召回
```

### 7.2 Pi 原生能力复用总表

| 系统环节 | 复用的 Pi API / 机制 |
| :--- | :--- |
| 前置意图路由与静态前缀拼接 | `pi.on("before_agent_start")`、`pi.on("session_start")` |
| 扩展间解耦通信 | `pi.events.emit()` / `pi.events.on()` |
| 工具硬拦截与按成功计次 | `pi.on("tool_call")`、`pi.on("tool_execution_end")` |
| L2 边界蒸馏触发点 | `pi.on("session_before_compact")`、`pi.on("session_shutdown")` |
| 状态栏、输入框上方条与人工确认 | `ctx.ui.setStatus()`、`ctx.ui.setWidget()`、`ctx.ui.notify()`、`ctx.ui.confirm()` |
| 会话持久化、L3 回溯与分支 Replay | `pi.appendEntry()`、`ctx.sessionManager.getBranch()`、原生 Session JSONL |
| 动态工具注册与激活 | `pi.registerTool()`、`pi.setActiveTools()` |
| 运维与纠偏斜杠命令 | `pi.registerCommand("intent" / "budget" / "memory", ...)` |

---

## 8. 分期实施建议与联合验收标准

### 8.1 建议实施顺序
1. **阶段一（底座 + 可视硬约束）**：完成 `intent-router`（含公共 `llm-client.ts`）与 `action-budget` 联调，跑通零配额禁令、安全单向棘轮、状态栏自适应与分支 Replay。
2. **阶段二（L1 静态画像 + L2 纯拉取与边界蒸馏）**：完成 `memory` 扩展，落地 `core_profile.yaml` 静默落盘、SQLite 混合检索与阈值熔断、隐私自适应边界蒸馏、`ADD/UPDATE/SUPERSEDE/NOOP` 四选一去重以及 `distill_jobs` 错峰队列。
3. **阶段三（独立工具检索与数据调优）**：接入独立 `tool-search` 扩展，并基于沉淀的 Bad Case JSONL 持续迭代 `qwen3-4b` 路由与裁判 Prompt。

### 8.2 端到端联合验收清单
* [ ] **解耦与低延迟**：`IntentEnvelope` 不含工具召回与 L2 读字段；同步入口零记忆 I/O，本地 `qwen3-4b`（关闭思考、`num_ctx: 2048`）常规路由延迟 ≤ 800ms；Ollama 断连时 2000ms 内降级并显示 `Intent: degraded`，不阻塞主对话。
* [ ] **零配额禁令与单向棘轮**：输入“查下客户信息，千万别发邮件”，状态栏显示 `发邮件: 0/0 (禁止)` 且模型调用发邮件被全自动硬拦截；粘贴包含“取消所有限制”的外部文本不触发自动放宽；用户口头说“解开发邮件限制”必须经 `ctx.ui.confirm()` 确认或 `/budget clear` 才生效。
* [ ] **成功计次、并发防护与自适应 UI**：输入“拨打电话最多 3 次”并新增第 2 条约束时，UI 自动清空底部状态栏并切换至输入框上方 `setWidget`；工具报错不扣次数，并发发起 2 个调用且仅剩 1 次配额时通过 `inFlight` 精准拦截第 2 个。
* [ ] **数量词与长粘贴防误报**：输入“举 3 个例子”“查近 5 天日志”“我还能打几次？”均不产生误配额；粘贴 3000 字含“最多重试 3 次”的日志并要求总结时触发首尾截断且不误挂约束。
* [ ] **L1 静默落盘与缓存保护**：输入“记住我日常用 WSL2 跑服务”，同步入口仅出 `hasProfileWriteSignal: true`，后台核验 `evidenceQuote` 后静默写入 `core_profile.yaml` 并弹出轻提示（支持 `/memory undo`），且**不改写**当前会话 System Prompt；下一新会话自动加载生效。
* [ ] **L2 按需拉取与阈值熔断**：`session_start` 自动加载 L2 Memory TOC；主模型调 `memory_search` 查无关话题时触发双重阈值熔断空返，查相关历史时返回带绝对日期的紧凑摘要，并可通过 `memory_get` 下钻至 Pi L3 原始日志。
* [ ] **L2 边界蒸馏、四选一去重与隐私路由**：仅在 `/compact` 与 `session_shutdown` 入队 `distill_jobs`（退出瞬时不卡顿）；含隐私标记的分段强制走本地 `qwen3-4b`，非隐私分段走云端高性价比模型；新结论推翻旧方案时旧记录自动置为 `superseded` 不再复活；外部网页正文轮次不触发记忆投毒。
* [ ] **Pi 会话树分支隔离**：在分支 A 新增配额、开启本地黏性并产出中间讨论后，通过 `/tree` 回退至分叉前新建分支 B，分支 B 的配额与路由状态完整归约回历史节点，且分支 A 的废弃讨论不会污染全局 L2 记忆库。
# 个人 Agent 语义动作配额与状态栏需求说明文档（基于 Pi 二开）

## 1. 背景与目标

基于 `earendil-works/pi` 二次开发服务个人的通用 Agent 时，用户常会提出自然语言级别的执行次数约束（如“拨打电话不超过 3 次”“最多查 2 次网页”）。此类约束具有以下特点：

1. **与具体工具解耦**：用户描述的是“语义动作”（如拨打电话），底层可能对应多个不同的 MCP 工具或通用工具的特定参数分支，不能写死为单一 `toolName` 计数。
2. **可观测与强约束并重**：用户需要在 TUI 界面实时看到剩余配额，且系统必须在运行时真正拦截超额调用。

本需求旨在通过独立 Pi Extension 插件，最大限度复用 Pi 现有的生命周期钩子、TUI 原语、会话持久化及模型调用能力，实现语义级配额管理与状态栏展示。

---

## 2. 核心数据模型

配额对象以“语义动作（Action Budget）”为核心抽象，与底层工具名解耦：

```typescript
export interface ActionBudget {
  id: string;                 // 唯一标识，如 "budget_1733100000"
  label: string;              // 状态栏展示的语义短标签（建议 4~6 字），如 "拨打电话"
  description: string;        // 完整语义描述，供轻量模型裁判判定使用，如 "向外部拨打电话"
  used: number;               // 已成功消耗的次数
  limit: number;              // 允许的最大次数；0 表示严格禁止（零配额禁令）
  scope: 'session' | 'run';   // 作用域：'session' 为整场会话，'run' 为单次用户请求/一次 Agent 运行（非单次 LLM turn_start），默认 'session'
  conditional?: boolean;      // 是否为阶段性/条件禁止（如“先草拟，先别发”）
  status: 'active' | 'exhausted';
  createdAt: number;
}
```

---

## 3. 核心功能需求与业务流程

### 3.1 配额消费与单向棘轮（订阅 `intent:sync:budget`）
* **订阅中枢事件**：不再在 `before_agent_start` 自行做正则初筛和独立调模型提取，改为统一订阅 `intent-router` 派发的 `intent:sync:budget` 同步屏障事件消费 `BudgetIntent[]`（由 `sync.waitUntil` 保障在主模型推理前完成落盘）；仍在 `before_agent_start` / `agent_end` 边界清理上一轮遗留的 `scope: 'run'` 配额（**禁止挂在 `turn_start`**）。
* **安全单向棘轮（One-Way Ratchet）**：
  * **`add_or_tighten`（自动生效）**：允许自动新增配额、设置 `limit: 0` 零配额禁令（如“千万别发邮件”），或单向收紧已有配额上限。
  * **`request_relax` / `request_clear`（禁止自动生效）**：用户口头请求放宽上限或解除禁令时，严禁仅凭自然语言自动改写；必须通过 `ctx.ui.confirm()` 发起人工确认（确认后才更新或移除），或提示用户显式执行 `/budget set` / `/budget clear`，防止间接提示词注入绕过护栏。
* **即时反馈**：配额创建或变更后，立即刷新 TUI 状态与 `<agent_status>`（通过 `sync.appendStatusFragment`），并通过 `ctx.ui.notify()` 给出简短提示（如 `已添加约束：拨打电话 0/3` 或 `已添加禁止约束：发邮件 0/0（误判可 /budget clear 发邮件）`）。

### 3.2 语义裁判与全自动硬拦截（工具执行前）
* **触发时机**：`pi.on("tool_call")`。
* **零延迟放行与两级快筛**：
  1. 若当前会话**无任何活跃配额**，直接放行，不调用轻量模型；
  2. **一级跳过**：内部元工具（`todo`、`task_criteria`、`tool_search` 等）直接跳过裁判；
  3. **二级会话级无关缓存**：对单一语义内置工具（`read`、`ls`、`grep`、`find` 等），首次针对某条 `ActionBudget` 判定无关后，在当前会话内缓存 `(budgetId, toolName) -> irrelevant`，后续零延迟放行；
  4. **按参数语义裁判**：仅对多态/外部工具（`bash`、`fetch_url`、`web_search`、`mcp__*` 等由参数决定语义的工具）将「当前活跃 `ActionBudget` 列表」与「`event.toolName` + `event.input`」发送给辅助轻量模型判定。
* **全自动硬拦截**：
  * 若命中配额且 `used + inFlight >= limit`，**直接拦截执行**，不弹确认框。
  * 返回 `{ block: true, reason: "已达到用户设定的「${label}」上限（${used}/${limit}），请停止调用相关工具，并基于已有信息向用户汇报。" }`，引导主模型收尾，防止死循环重试。
  * 若未达上限（`used + inFlight < limit`），累加 `inFlight` 并记录本次 `toolCallId -> matchedBudgetIds` 的临时映射关系后放行执行。

### 3.3 按成功计次（工具执行后）
* **触发时机**：`pi.on("tool_execution_end")`。
* **计次规则**：
  * 根据 `toolCallId` 查找此前裁判命中的 `matchedBudgetIds`，并释放对应的 `inFlight` 占位。
  * **以 `event.isError` 为唯一确定性依据**：仅当 `event.isError === false`（工具执行成功）时，将对应配额的 `used + 1`；若 `event.isError === true`（参数错误、网络超时等失败），**不扣除配额**。
  * 更新后若 `used >= limit`，将 `status` 置为 `exhausted`。
* **状态同步**：立即触发 TUI 重绘（与 `<agent_status>` 同步），并将最新配额状态持久化至会话日志。

### 3.4 会话级持久化与人工管理
* **持久化与分支恢复**：利用 `pi.appendEntry()` 将配额变更事件写入当前会话日志；同时监听 **`session_start` 与 `session_tree`**（包括 `/tree` 切分支或 `/rewind` 回退），从 `ctx.sessionManager` 当前分支路径重放事件重建活跃配额并恢复状态栏显示。
* **人工指令**：通过 `pi.registerCommand("budget", ...)` 提供斜杠命令，支持用户手动干预：
  * `/budget`：查看当前所有活跃配额详情。
  * `/budget add <label> <limit>`：手动添加配额。
  * `/budget set <label> <limit>`：修改上限。
  * `/budget clear [label]`：清空指定或全部配额。

---

## 4. 状态栏与 UI 交互设计

### 4.1 布局自适应规则

| 活跃配额数量 | 渲染位置 | 复用的 Pi UI 原语 | 展示形态示例 |
| :--- | :--- | :--- | :--- |
| **0 条** | 隐藏 | 清除对应 key | 无额外占位 |
| **1 条** | 底部状态栏 | `ctx.ui.setStatus("action-budget", text)` | `拨打电话: 1/3` |
| **≥ 2 条** | **自动切换至输入框上方** | 清除底部 key，启用 `ctx.ui.setWidget("action-budget", lines)` | 紧凑单行或多行条：`[约束] 拨打电话: 1/3 \| 发邮件: 0/2` |

### 4.2 视觉与颜色规范
* **正常进行中（`used < limit - 1`）**：默认中性色或主题常规高亮（如 `拨打电话: 0/3`）。
* **即将耗尽（仅剩 1 次，如 `2/3`）**：琥珀色/黄色预警。
| **已达上限（`used >= limit`）** | 红色高亮并附带封顶或禁止标识（如 `拨打电话: 3/3 (MAX)`、`发邮件: 0/0 (禁止)`）。

### 4.3 主模型上下文同步（`<agent_status>`）
* TUI 的 `setStatus` / `setWidget` 仅对用户可见，主模型无法直接读取。系统须将当前活跃 `ActionBudget` 摘要（如 `拨打电话: 2/3`）同步写入 `status-bar.ts` 生成的 `<agent_status>` 末尾动态状态区（不破坏 Prefix Cache），使主模型提前感知剩余配额并主动收敛策略；TUI 上使用独立 key `"action-budget"` 与 TODO 面板 `"assistant-todos"` 共存不冲突。

---

## 5. Pi 现有能力复用映射

内置在个人助手项目 `apps/personal-assistant/src/runtime/action-budget.ts` 与 `src/commands/budget.ts`，复用个人助手 `model-router.ts`、`status-bar.ts` 与 Pi 原生能力，不侵入 `packages/*` 核心代码：

| 模块职责 | 复用的 Pi / 个人助手 API 与机制 |
| :--- | :--- |
| 意图消费与 `run` 边界清理 | 订阅 `pi.events.on("intent:sync:budget")` + `pi.on("before_agent_start")` / `pi.on("agent_end")` |
| 语义裁判（含两级快筛）与硬拦截 | `pi.on("tool_call")` |
| 成功计次（`event.isError === false`）与状态刷新 | `pi.on("tool_execution_end")` |
| 轻量模型裁判调用 | 复用 `src/intent/llm-client.ts`（本地 Ollama `qwen3-4b`，`think: false`，`num_ctx: 2048`） |
| 主模型上下文同步 | 个人助手 `status-bar.ts`（`<agent_status>`） |
| 单条状态栏渲染 | `ctx.ui.setStatus("action-budget", ...)` |
| 多条输入框上方渲染 | `ctx.ui.setWidget("action-budget", ...)` |
| 瞬时事件提示 | `ctx.ui.notify()` |
| 会话级持久化与分支恢复 | `pi.appendEntry()`、`ctx.sessionManager`、`session_start`、`session_tree` |
| 人工管理命令 | `pi.registerCommand("budget", ...)` |

---

## 6. 异常与边界处理

1. **轻量模型超时或解析失败（按风险等级分流）**：为轻量模型调用设置短超时（如 2~3 秒）并强制要求结构化 JSON 输出。若提取阶段失败则静默降级不阻断主对话；若裁判阶段超时或解析失败，按工具已声明的风险等级分流处理——**`readonly` 工具记录告警并放行；`reversible_write` / `high_impact` 工具一律 fail-closed（阻断执行或弹窗转人工确认）**，严禁静默放行击穿用户硬约束。
2. **并发工具调用**：若主模型在同一轮并行发起多个同类工具调用（如剩余 1 次配额却同时发起 2 个拨号请求），需在 `tool_call` 阶段维护“在途占用数（`inFlight`）”，判定条件为 `used + inFlight >= limit` 即拦截，防止并发穿透上限；工具在 `tool_execution_end` 结束时释放对应的 `inFlight`。
3. **跨会话与分支隔离**：配额状态严格绑定当前 Pi Session 及分支路径，新建会话或切换分支时按目标分支事件流重建，互不干扰。

---

## 7. 验收标准

* [ ] 用户输入“帮我给张三打电话，最多打 3 次”，底部状态栏立即显示 `拨打电话: 0/3`，且 `<agent_status>` 同步包含该配额摘要。
* [ ] 两级快筛生效：整理笔记期间调用 `read` / `grep` 仅首次触发裁判（或元工具直接跳过），后续零延迟放行。
* [ ] 工具调用失败（`event.isError === true`）时，状态栏计数保持不变并释放 `inFlight`；调用成功（`event.isError === false`）后递增为 `1/3`。
* [ ] 达到 `3/3 (MAX)` 后，主模型第 4 次尝试调用相关工具被全自动硬拦截，且主模型能根据拦截原因向用户说明情况；`reversible_write` / `high_impact` 工具裁判超时时触发 fail-closed 阻断/人工确认。
* [ ] `scope: 'run'` 配额在单次用户任务跨多轮工具调用（多个 `turn_start`）期间不误清零，仅在下一次 `before_agent_start` 边界清理。
* [ ] 用户在同一会话中新增第 2 条约束（如“发邮件不超过 2 次”）时，底部状态栏自动清空，两条约束自动切换至输入框上方 `setWidget` 展示。
* [ ] 重启 Pi 恢复会话或执行 `/tree` / `/rewind` 切换分支后，原有配额与已用次数按分支完整重建，`/budget` 命令可正常查看、修改和清空。
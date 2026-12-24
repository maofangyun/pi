# 个人智能体助理分章节开发计划（M1–M10）

## 概述与架构基线

基于已定稿的 [personal-assistant-spec.md](./personal-assistant-spec.md)（其中第 0–4 章已完成逐章细化定稿，并与 [personal-assistant-architecture.md](./personal-assistant-architecture.md)、[personal-assistant-data-model.md](./personal-assistant-data-model.md) 对齐），将《AI Agents in Depth》第 1 至 10 章的需求拆解为可按里程碑独立实现、独立验收的开发计划。

> [!NOTE]
> - **分期口径**：原一期（MVP）拆分为 **`1A`（核心可用闭环）**、**`1B`（体验增强）**、**`1C`（加固与进化）** 三个渐进阶段，外加 **二期（扩展演进）**。本文档保留按章划分的 M1–M10 里程碑骨架，并在 M1–M4 中以未标前缀（`1A`）、`[1B]`、`[1C]` 明确标注落地阶段；M5–M9 已同步修正受第 0–4 章变更影响的跨章引用，其余细节待第 5–10 章逐章详审后再细化分期。
> - **存量原型对齐说明**：仓库 `apps/personal-assistant/` 中已有的早期原型文件将按本计划重构；第 0–4 章已取消或迁移的旧模块（如 `src/context/acceptance-criteria.ts`、`src/memory/secret-guard.ts`、`src/security/cloud-boundary.ts`、`src/rag/ollama-client.ts`、`src/commands/rewind.ts`、LLM 侧 `request_human_approval` 工具、`clipboard_read`/`clipboard_write` 分离工具）需在对应里程碑改造时清理移除。

### 一期分阶段交付总览（第 0–4 章已定稿范围）

| 阶段 | 第 1–4 章覆盖核心范围 |
|---|---|
| **`1A`（核心可用闭环）** | 场景 A（本地 MD/TXT/纯文本 PDF 整理，本机 `python3`+`pymupdf` 显式依赖——排除 Windows Store 占位程序并支持 `py -3` 回退，无解析器/加密/扫描/混合 PDF 分级处理）与场景 B（本地数据处理，含无 Docker 宿主受控降级及联网风险告知）；双目录工作模型（`assistant-workspace` 与 `cwd`、Deny-list 绝对优先且写边界封死 `**/.git` 与 `**/.git/**`、统一 Windows 路径规范化与 `project_key = null`、平铺会话重定向 `evidence/sessions/` + `/sessions`）；精简 `TaskRun` 状态机（`todo` 声明 `executionMode: "sequential"` 并合并验收条件与 `verify_cmd`、`verify_cmd` 与 `bash` 共享 `runControlledCommand` 管线、`parentRunId` 继承 `taskId`、`superseded` 收口、`request_human_input` 复用原生 `terminate: true` 确定性收口、审批暂停 `max_duration` 计时、1A 单次运行预算护栏、PID+启动时间孤儿收敛、标准 `endReason`）；TypeBox 分层配置（损坏放行 `/doctor`/`/setup`、工作区禁覆安全根/云端 `baseUrl`/MCP 定义/域名白名单/红线与受信任资料白名单、`tools.disabled` 与 `domainDenylist` 取并集、Hot-Reload / Session-Locked 分层）与 35 项标准错误码 `AssistantErrorCode`；1A 公共 `ollama-client.ts`（`qwen3-4b` + `bge-m3`、`OLLAMA_MAX_LOADED_MODELS >= 2`、4 级调度器、本地直连绕代理、`reason === "quit"` 卸载显存）；独立 `agentDir` 隔离 `~/.pi/agent`、`noExtensions: true` 与禁用内置 `powershell`/`mcp`/`tool-search`/`codemode`/`llama.cpp`；静态前缀 $\le 6,000$ Tokens、`noContextFiles: true` 接管 `AGENTS.md`（直查独立 `agentDir` 下 `ProjectTrustStore.get(cwd) === true`）、5 级指令冲突优先级、四步入口流水线（`input` 搬运图片/剪贴板临时图 + 超长粘贴两级保护、`before_agent_start` 冻结 `display: false` `<agent_status>` $\le 500$ Tokens 含 P3→P1 裁剪、`context` 折叠、`tool_result` 图片守卫）、DeepSeek 四项协议实测（含 `terminate: true` 后 `tool → user`）、`activeSkills[]` 分支持久化与 `/skills`、首批两项 Skills；1A 解耦文件撤销（`state/backups/` $> 20\text{MB}$ 升层 3、托管 `write`/`edit`/`fs_manage` 的按文件单步 `/undo-edit` 与独立 `redo` 槽、`FileStateTracker` 持久化防盲改）；C1 写时落盘（仅豁免 `read`、防 `artifacts/` 套娃）、`SourceIndex` 采集、CJK 估算器、`search_session_history` 与原生 `usage`+overflow 自动 compaction 兜底；四区目录与 `state/writer.lock` 单写锁（被动接管）+ `state.sqlite` WAL（含 `tool_idempotency_ledger` 与 `approval_audits`）；M1 核心用户画像（6 槽 YAML + 损坏降级 + 乐观并发 + 1A 分批抽取 + `profile_revoke` + 30 天候选池 Top-10 粗筛 + `/memory undo` 单条 `mutation_id` 逆向恢复）、M2 情景记忆（Append-Only JSONL + 文件序 Reducer + 双池冻结 `Memory TOC` + 12K 分片边界蒸馏 + `distill_jobs` 死信与 429 独立退避 + `active_sessions` 租约）、程序记忆 `experience/` 全阶段整篇入库与全程强审；单库 `index/knowledge.sqlite`（`FTS5` 去停用词 `OR`+`bm25()` + `sqlite-vec` + 云端 Rerank 3s 回退 + 写后单文件即时 FTS5 并清旧向量 + `source_doc` 同源席位限流 + `_index.md` 标记区维护）；`notes/` 单轮新建 $\le 3$ 免审与 `apply_note_changeset`（`base_sha256` TOCTOU + 失败回滚）；`PA-CTX-05` 锚点后置校验（仅 TUI+Trace/审计）；DPAPI 批量加密凭证与全量 provider 环境变量剥离（`PA-SEC-08`）；分级 `/setup` 与 `/doctor` 一键体检（含活跃工具 Schema 实测 Token 明细）；1A 工具治理（19 本地常驻工具含 `fs_manage`、零侵入 `ToolGovernanceRegistry` 含 Default-Deny/9 列治理总表/`dependsOn` 依赖保护 + `/tools` 分层停用、`read` 非文本短路指引、移除 LLM 侧 `request_human_approval` 改 Harness 内部原语 `requestHumanApproval`、四级幂等与账本建表）、四层执行安全全量落地（层 1 四档读/写边界含扩展红线/项目 `.env` 降第 4 档/写封死 `**/.git`/Windows 路径陷阱与硬链接诚实边界/`ls`/`find`/`grep` 遍历安全覆写；层 2 写前快照 + 零代码执行轻量写后校验，TS/JS 基于 Node 22.13+ `stripTypeScriptTypes` 移除 `vm.Script`；层 3 `runControlledCommand` 统一管线、`executionMode: "sequential"`、`[Esc]` `ctx.abort()`、ULID 参数强绑定票据与同 run 拒绝去重、临界区 TOCTOU 复核与完整预览、`approval_audits` 双写；层 4 防注入上下文隔离 Sidecar、同 run 判定缓存、截断升审、差异化 fail-closed 与 3 次确定性安全硬阻断熔断）及宿主机受控策略（`fs_manage`、`host_git` 显式白名单/无条件中和仓内执行配置/联网仅限已配置 remote 走层 3、`open_with_default_app`、无 Docker 宿主降级 Git Bash fail-closed/严格只读命令白名单四前提/`(run_id, normalized_cwd, script_file_sha256)` 本轮免复审/进程树强杀/Bash 词法拆解与 Windows LOLBins/MSYS 只读映射/`policy_version` 与 $\ge 30$ 条对抗单测）。 |
| **`[1B]`（体验增强）** | `intent-router`（`src/intent/`，单次 `qwen3-4b` 推理、去隐私与黏性状态、收窄 `fast_path` 仅审模板/Skill 参数、首尾 500 字截断、客户端 $\le 1,750$ Token 预算、1200ms/1500ms 屏障、逻辑 `OR` 合并 `untrustedExternalInput`、按 `entry_id` 防 M1 复扫）；仿 Claude Code 的 TUI 当前分支纯键盘历史轮次选择列表（解耦对话回退）；C2 任务感知结构化摘要（DeepSeek 非思考模式、`turn_end`/`agent_before_settle` 同步返回 `CompactionEntryDraft`、`maxSoftTokens = 60_000` 双门限、`isSplitTurn` 两级切分、无收益 $< 15\%$ 冷却防抖、`/pin` 20% 硬帽、`SourceIndex` 展示 $\le 800$ Tokens、2 次熔断与 90% 硬窗兜底）；扫描件/混合 PDF 缺失页云端 OCR（$> 10$ 页成本闸门 + `evidence/parsed_cache/` 按 `sha256` 持久缓存）与 `evidence/raw_docs/` 下 DOCX/PPTX/HTML/EPUB/图片入库；1B 本地工具全量常驻（新增 `clipboard` 读写合并、`web_search` 国内可用默认适配器、`fetch_url` 含受控 `saveTo` 下载 PDF/图片、GBK 编码探测、SPA 提示与会话缓存、`analyze_visual` `MEDIA_LIMIT_EXCEEDED` 量化上限，共 23 个本地常驻；仅配置已授权外部 MCP 时暴露 `tool_search` 且全部 MCP 强制 `deferred`、诚实记录激活触发 DeepSeek 缓存重建）；基于 `@earendil-works/pi-mcp`（禁声明 `sampling`/`elicitation`/`roots`）+ `exposure: "deferred"` + `pi.setActiveTools()` 薄封装全局唯一 `mcp.json`（禁自动加载项目 `.mcp.json`）、真懒连接快照、原始 `schema_sha256` 防 Rug Pull（含 `list_changed` 断连与变更重置人工降标）+ Schema 兼容规范化、`StdioTransport({ inheritEnv: false })` 最小白名单环境 + 定向 DPAPI 注入、自建轻量中英文 BM25 + 人工双语 `searchKeywords`、`/mcp` 治理、激活上限 20 与空搜软熔断；宿主侧外联出口管控（`PA-SEC-06`：`tainted` 活跃分支黏性持久化与全局 `security.trustedRawDocDirs` 降噪 + `tainted` 态 `clipboard(write)` 提级 + `/security untaint`、2MB 64-bit Rabin-Karp 滚动哈希私有指纹回填与三维出站检查、全局白名单/工作区只紧不松/精确主机名放行联动 `host_git` remote 域名报 `DOMAIN_BLOCKED` + `/security domain`、`fetch_url` DNS/IP/变形 IP SSRF 封堵与 IP 固定、与宿主降级免复审及只读白名单硬联动）；跨进程恢复启用 `tool_idempotency_ledger`（崩溃 `in_flight` 收敛 `uncertain` 禁自动重放，由 §6 恢复入口人工跳过或重跑）。 |
| **`[1C]`（加固与进化）** | 自定义用户钩子（`PA-CTX-06`，区分个人全局与外部仓库 `/trust` + `hook_script_hashes` 复核）；`/migrate` 数据格式迁移（`PA-NFR-03`）；多实例后台心跳主从自动接管（`PA-NFR-02`）；第 7–9 章评估体系、长期日/月预算与 `/cost`、`/evolve` 与 Headless 模式（含 `IDEMPOTENCY_UNCERTAIN` / `SIDECAR_FAIL_CLOSED` fail-closed）。 |
| **`[二期]`（扩展演进）** | 场景 C 远程渠道与语义动作配额 `ActionBudget`（`PA-RUN-06`）；场景 D 网页自动化；工具延迟加载 L2（`> 150` 工具，`bge-m3` + RRF `ToolRanker`）与 `external_key` 外部不可逆写幂等键；单用户 `unclassified_facts` 聚类建议自定义槽位；多 Agent 协作与 Curator 修剪。 |

### `pi` 仓库核心复用基线

经对当前 `pi` 仓库的调研，核心复用基线如下：
- **主模型协议**：[`openai-completions.ts`](../packages/ai/src/api/openai-completions.ts) 与 [`deepseek.ts`](../packages/ai/catalog/providers/deepseek.ts) 已原生支持 DeepSeek `thinkingFormat: "deepseek"` 与 `reasoning_content` 回传（1A 实测验证同轮、跨轮、思考/非思考互切以及 `terminate: true` 收口后 `tool → user` 4 项用例；同时已核实 DeepSeek 未开启 `supportsMidConvoToolAdditions`，动态激活工具将折叠回顶层 `params.tools` 触发缓存重建，故 1B 本地工具全量常驻，仅外部 MCP 强制延迟）。
- **扩展钩子面**：[`packages/coding-agent/src/core/extensions/types.ts`](../packages/coding-agent/src/core/extensions/types.ts) 已暴露 `input`、`before_agent_start`、`context`、`message_end`、`turn_end`、`agent_before_settle`（同步返回 `CompactionEntryDraft`）、`session_before_compact`、`session_start`、`session_tree`、`tool_call`（支持 `{ block: true, reason, terminate: true }`）、`tool_result`、`tool_execution_end`、`agent_end`、`session_shutdown`（含 `reason` 分流）、`pi.events`（`EventBus`）、`pi.appendEntry()`、`pi.registerTool`（支持 `executionMode: "sequential"`、`exposure: "deferred"` 与返回值 `terminate: true`）、`pi.registerCommand`、`pi.setActiveTools()`、`ctx.abort()`、`ctx.switchSession`、`ctx.sessionManager.getBranch()`、`ctx.ui.setStatus`/`setWidget`/`select`/`notify`。
- **公开导出与工作区包复用清单（[`packages/coding-agent/src/index.ts`](../packages/coding-agent/src/index.ts) & `@earendil-works/pi-mcp`）**：原生内置 `/thinking`、`/model`、`/session`、`/name`、`/export`、`/import`、`/trust`、`/tree`、`/fork`、`/clone`、`/resume`、`/compact`、`/skill:<name>`；导出 `DefaultResourceLoader`（`agentDir` / `noExtensions: true` / `disabledBuiltinExtensions` / `noContextFiles: true` / `agentsFilesOverride`）、`createAgentSession`（`excludeTools: ["powershell"]`）、`compaction.ts`（`isSplitTurn`）、`ModelRegistry`、`AuthStorageBackend`/`ModelRuntimeAuthOverrides`、`withFileMutationQueue`（配仓库已有 `proper-lockfile`）、`ReadonlyFooterDataProvider`、`ProjectTrustStore`、`truncateHead`/`truncateTail`/`formatSize`、`createBashToolDefinition(BashOperations)`、`createLsToolDefinition`/`createFindToolDefinition`/`createGrepToolDefinition`、`parseFrontmatter`/`stripFrontmatter`、`copyToClipboard`、`detectSupportedImageMimeTypeFromFile`/`resizeImage`/`convertToPng`、`getShellConfig`、`generateDiffString`/`generateUnifiedPatch`/`renderDiff`、`streamingBehavior: "steer" | "followUp"`、`RetrySettings` 与 `SessionStats` / `cache-stats.ts`；1B 关闭 `pi` 默认 `mcp`/`tool-search`/`codemode`/`llama.cpp` 扩展，直接引入工作区包 `@earendil-works/pi-mcp` 复用 `McpClient`、`StdioTransport({ inheritEnv: false, onStderr })`、`StreamableHttpTransport`、`createMcpToolName` 与 `mcpNamespace` 薄封装生命周期与定制中英文 `tool_search`。
- **评估与运行底座**：[`packages/evals`](../packages/evals) 已有 Docker 隔离评估骨架；仓库要求 Node.js `>=22.19.0`，内置 `module.stripTypeScriptTypes`（Node `>=22.13`）、`Intl.Segmenter("zh-CN", { granularity: "word" })` 与 `node:sqlite`（1A 开工第一项实测核查 `sqlite-vec` 预编译 DLL 加载与元数据预过滤支持度）。

因此采用 **“独立 Workspace 应用 + `pi` 扩展包”** 形态：在 `apps/personal-assistant/`（纳入根目录 [`package.json`](../package.json) 的 `apps/*` workspace）落地全部助理能力，**默认保持 `packages/*` 零侵入**。

```mermaid
flowchart TB
    User["Windows Terminal (pi TUI 纯文字入口)"] --> CLI["apps/personal-assistant CLI Launcher"]
    CLI --> PiCore["pi-coding-agent + pi-agent-core + pi-ai (默认零侵入复用)"]
    PiCore <--> Ext["Personal Assistant Extension Bundle"]

    subgraph ExtModules["apps/personal-assistant 核心模块"]
        Ch1["M1 (1A): 分层配置 / 错误码 / 双目录写边界 / 精简 TaskRun / DPAPI / 公共 Ollama 调度"]
        Ch2["M2 (1A+1B): 静态前缀 / 四步入口流水线 / agent_status / todo+验收 / undo-edit / C1-C2 / 1B intent-router"]
        Ch3["M3 (1A+1B): M1画像 / M2情景 / 程序记忆 / 单库混合RAG / PA-CTX-05 / Changeset / setup & doctor"]
        ToolsSec["M4 (1A+1B): 工具治理与总表 / 四层安全与 Sidecar / 宿主策略 / 1B 外联管控与 MCP 延迟"]
        Sandbox["M5: Docker 沙箱 / 故障韧性 / HTML 交付 / doctor 沙箱扩展"]
        Async["M6 (1B+1C): 会话内异步 / monitor_shell / 检查点恢复 / 1C Headless"]
        EvalEvo["M7-M9 (1C): Trace / 日月预算 / RAG与画像评估 / Feedback / evolve"]
    end

    Ext --- ExtModules
    PiCore --> DeepSeek["DeepSeek API (主决策思考 + 云端异步非思考)"]
    Ch3 -.-> CloudRerank["国内第三方云端 Rerank (3s 超时回退 RRF)"]
    ToolsSec -.-> CloudVLM["1B 云端视觉/OCR & 联网搜索 (可选)"]
    Ch1 --> Ollama["本地 Ollama 直连绕代理 (qwen3-4b + bge-m3, <=4.5GB 显存)"]
    Ch3 --> Ollama
    ToolsSec --> Ollama
    Sandbox -.-> Docker["Windows Docker 沙箱 (无 Docker 降级宿主受控)"]
    EvalEvo -.-> Judge["1C 异源云端 Judge (GLM, 可选)"]
    Ch3 --> WS["主工作区四区 (evidence / knowledge[单Git仓] / state / index)"]
    Ch1 --> SysCwd["系统区 APPDATA + 外部受控 cwd"]
```

---

## 已确认约束

> [!IMPORTANT]
> 1. **零侵入与 `packages/*` 修改人工确认红线**：默认全部代码放在 `apps/personal-assistant/`，保持 `packages/*` 零改动；若确因底层协议缺陷或扩展点缺失必须修改 `packages/*` 源码，**严禁静默修改**，必须先给出最小改动方案、影响面与替代评估，**经人工显式确认后方可改动**并独立记录补丁清单。
> 2. **1A 运行时前置核查与本机 PDF 选型**：索引统一使用单库 `index/knowledge.sqlite` + `index/memory_index.sqlite`（`FTS5` 存 `Intl.Segmenter("zh-CN")` 预分词影子列 + `sqlite-vec` 预编译 DLL）；**1A 开工第一项**必须在本机 Windows 实测确认 SQLite 驱动（优先 `node:sqlite`，备选 `better-sqlite3`）对 `FTS5` 与 `loadExtension(sqlite-vec)` 的支持、`sqlite-vec` 元数据预过滤能力（不支持则采用 `30 -> 120` 过采样后过滤）以及 `Intl.Segmenter('zh-CN')`（full-icu）可用性。1A 纯文本 PDF 解析显式依赖本机 `python3` + `pymupdf`（缺失不阻塞启动与 MD/TXT，标 `skipped_missing_parser`）；1B 再扩展多格式解析与云端 OCR（`<= 10` 页成本闸门 + `evidence/parsed_cache/`）。
> 3. **模型拓扑与 8GB 显存约束（外部可选配置留空）**：主决策与异步文本统一走云端 DeepSeek（思考/非思考）；本地 Ollama 仅驻留 `qwen3-4b`（`think: false`、`num_ctx: 2048`）+ `bge-m3`（要求 `OLLAMA_MAX_LOADED_MODELS >= 2`，显存稳控 $\le 4.5\text{GB}$，本地直连强制绕过代理，不部署本地 Reranker 或本地对话模型）；国内第三方云端 Rerank（3s 回退 RRF）、1B 云端视觉/OCR 与联网搜索、1C GLM 异源 Judge 均设计为可插拔配置项，默认留空并由 `/setup`、`/doctor` 透明展示启用状态与数据流向。
> 4. **双目录工作模型与四区目录**：`workspacePath` 在 `%APPDATA%\pi-assistant\assistant.config.json` 配置（支持 CLI `--workspace <dir>` 临时切换），独占四区目录（`evidence/`、`knowledge/` 单 Git 仓 `main` 分支、`state/`、`index/`）；不再支持外部自定义 `notesDir`/`rawPdfsDir` 目录映射；所有启动目录的会话 JSONL 统一平铺重定向至 `evidence/sessions/`；模型常规写入受硬性 Deny-list 绝对优先约束。
> 5. **先查后建、`pi` 优先复用硬约束**：需求说明书中的所有功能点在每个里程碑/模块开发前，**必须先检索 `pi` 仓库（`packages/*` 与内置 `extensions/`）**，严格按“直接复用 > 基于 `ExtensionAPI`/公开接口薄包装 > 确认无可用实现后新建”执行，严禁重复造轮子，并注明已核查的 `pi` 模块路径及新建理由。
> 6. **个人自用安全与隐私边界**：取消 `PA-SEC-04`（所有文本层明文凭证扫描/`[REDACTED]` 脱敏）、强标识 PII 拦截及本地隐私隔离对话模型分流；安全重心聚焦系统自身 API Key 的 Windows DPAPI 加密存储与子进程环境变量全量剥离（`PA-SEC-08`），以及四层执行安全与外联管控。

---

## 分章节开发计划（M1–M10）

以下 **M1–M9 为一期开发里程碑**（其中 M1–M4 已按第 0–4 章规格细化标注 `1A` / `[1B]` / `[1C]` 阶段；M8 仅含数据契约校验），**M10 为二期演进里程碑**。每个里程碑均可独立开发、独立测试、独立验收。

---

### Milestone 1（第 1 章）：应用骨架、双目录与四区工作区、精简状态机、公共 Ollama 调度与配置/凭证契约

**目标**：完成 1A Windows 运行时环境前置核查，跑通最小可运行的 `pi-assistant` CLI，建立 TypeBox 分层配置、标准错误码契约、双目录写边界与四区工作区（含 `state/writer.lock` 与 `state/state.sqlite`）、精简 `TaskRun` 状态机（含 1A 单次运行预算护栏）、DPAPI 凭证存储与 1A 公共 `ollama-client.ts`（4 级调度器），并用 DeepSeek 在 `pi` TUI 中完成平铺多会话对话。

#### `[NEW]` `apps/personal-assistant/package.json` & `tsconfig.json` & `vitest.config.ts`（1A）
- 定义独立 workspace 包 `@earendil-works/pi-personal-assistant`，依赖本地 workspace 的 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui` 及 `[1B]` `@earendil-works/pi-mcp`（严格 pinned 版本，遵守根目录 `AGENTS.md` 的 erasable TypeScript 语法规范）。
- **1A 开工前置环境核查脚本（`scripts/verify-runtime-env.mjs`）**：开工第一项在 Windows 本机实测确认 ① SQLite 驱动（优先 `node:sqlite`，备选 `better-sqlite3`）对 `FTS5` 与 `loadExtension` 加载 `sqlite-vec` 预编译 DLL 的支持；② `sqlite-vec` 对元数据预过滤的支持度（决定 M3 采用原生预过滤或 `30 -> 120` 过采样后过滤）；③ `Intl.Segmenter("zh-CN", { granularity: "word" })`（full-icu）可用性。

#### `[NEW]` `apps/personal-assistant/src/errors.ts`（1A）
- 定义跨模块统一结构化错误契约 `AssistantError { code: AssistantErrorCode, message: string, retryable: boolean, details?: Record<string, unknown> }`，覆盖全部 35 个标准错误码：`CONFIG_INVALID`、`CREDENTIAL_ERROR`、`MODEL_AUTH_ERROR`、`MODEL_TIMEOUT`、`MODEL_RATE_LIMIT`、`CONTEXT_OVERFLOW`、`OLLAMA_UNAVAILABLE`、`INTENT_DEGRADED`、`BUDGET_EXHAUSTED`、`SECURITY_BLOCKED`、`DOMAIN_BLOCKED`、`USER_REJECTED`、`SIDECAR_FAIL_CLOSED`、`SANDBOX_UNAVAILABLE`、`TOOL_DISABLED`、`TOOL_ACTIVATION_LIMIT`、`TOOL_TIMEOUT`、`TOOL_EXECUTION_ERROR`、`MCP_UNAVAILABLE`、`IDEMPOTENCY_UNCERTAIN`、`FILE_STALE_READ`、`PATH_OUT_OF_BOUNDS`、`ENCODING_ERROR`、`COMPACTION_CIRCUIT_OPEN`、`LOCK_TIMEOUT`、`INDEX_CORRUPTED`、`SCHEMA_VERSION_MISMATCH`、`OCR_PAGE_LIMIT_EXCEEDED`、`MEDIA_LIMIT_EXCEEDED`、`GIT_ERROR`、`IO_ERROR`、`NETWORK_ERROR`、`NETWORK_PROXY_ERROR`、`SESSION_NOT_FOUND`、`INTERNAL_ERROR`。
- 提供边界异常归一映射函数（将 `pi` / HTTP / Node / SQLite 底层异常映射为标准错误码，未匹配项落入 `INTERNAL_ERROR` 并保留原始 `cause` 进日志），输出明确恢复指引。

#### `[NEW]` `apps/personal-assistant/src/runtime/path-utils.ts`（1A）
- **全项目唯一 Windows 路径规范化函数**（供层 1 目录边界、`project_key`、`FileStateTracker`、`file_manifest`、`SourceIndex` 与 `PA-CTX-05` 共享）：对已存在路径以 `fs.realpath.native` 解析软链接/junction/8.3 短名（新建文件解析父目录），剥离扩展长度前缀 `\\?\`（`\\?\UNC\` 转为 `//`），统一转正斜杠 `/`、全小写、去尾斜杠（保留盘符根如 `c:/`）。
- **`project_key` 与 `project_label` 计算**：位于 Git 仓内取仓库根规范路径；非 Git 具体业务子目录取 `cwd` 规范路径；位于 `assistant-workspace`（及子目录）、盘符根目录，或非 Git 的 `%USERPROFILE%`/`Desktop`/`Downloads`/`Documents` 等通用目录时置 `project_key = null`（不占 `Memory TOC` 项目池）。
- **双目录写边界与 Deny-list 绝对优先规则**：
  - **硬性 Deny-list（绝对优先于 `cwd` Allow-list）**：模型常规文件工具（`write`/`edit`/`fs_manage`）永久禁止直写 `%APPDATA%\pi-assistant\`、`<ws>/assistant.config.json`、`evidence/**`（`raw_docs/` 与 `artifacts/` 仅可读，1B `fetch_url(saveTo)` 受控下载仅限 `evidence/raw_docs/inbox/`）、`state/**`、`index/**`、**`**/.git` 与 `**/.git/**`**（覆盖 `knowledge/.git/` 与任意 `cwd` 仓库的 `.git` 目录及 worktree/submodule `.git` 指针文件，不误伤 `.gitignore`）、`knowledge/memory/**`、`knowledge/skills/**`、`knowledge/prompts/**`；
  - **高危启动目录降级**：盘符根目录、系统目录（`C:\Windows`、`Program Files`）、`%USERPROFILE%`、`%APPDATA%` 或 `assistant-workspace` 本身及祖先目录启动时，不自动授 `cwd` 整子树默认可写，写入一律升层 3 人工授权；
  - **默认合法写边界**：非高危 `cwd`（走 `/undo-edit` 写前备份与 `FileStateTracker` 保护）+ `knowledge/notes/`（单轮新建 $\le 3$ 免审，已有笔记必经 Diff/Changeset）+ `knowledge/experience/`（新建与修改均强制人审 Diff）；越界统一返回 `PATH_OUT_OF_BOUNDS` 或转层 3。

#### `[NEW]` `apps/personal-assistant/src/config.ts`（1A）
- **TypeBox 强校验的分层配置**：
  - 路径与优先级：`内置默认 < 全局配置 (%APPDATA%\pi-assistant\assistant.config.json) < 工作区覆写 (<ws>/assistant.config.json，Git 仓外) < CLI 参数 (--workspace 等) / 会话内运行态覆写`；
  - **工作区不可覆写红线**：工作区级配置严禁覆写 `workspacePath`（防自指循环）、凭证存储路径、核心安全底线开关、云端模型 `baseUrl`、MCP Server 定义与权限降标/`trustedReadOnly`、`network.domainAllowlist`、`security.extraReadDenyGlobs` 与 `security.trustedRawDocDirs`；`tools.disabled` 与 `network.domainDenylist` 全局与工作区配置取并集（工作区只紧不松）；
  - **配置损坏故障恢复**：语法或 Schema 校验失败报 `CONFIG_INVALID`（标文件与出错字段/行号），拒绝进入常规对话但**放行 `/doctor` 与 `/setup` 进入安全诊断模式**；
  - **两层生效分离（保护 Prompt Cache）**：
    - **即时生效层（Hot-Reload）**：超时、重试、代理（含 `noProxy`）、`/credentials` 变更、云端 Rerank 开关、日志级别、1A 单次运行预算（`max_iterations` 默认 `25`、`max_duration` 默认 `15m`、`cost_or_token_limit` 费用 OR token 任一触顶）/ 1C 日月长期预算、工具停用的 `tool_call` 执行拦截；
    - **下个会话生效层（Session-Locked）**：System Prompt 风格、静态前缀软上限（默认 `6,000` Tokens）、画像/TOC 注入开关与预算（`1,500` / `400` Tokens）、工具停用的 Schema 移除（下个会话复用 `setActiveTools()`）；在 `session_start` 冻结为只读内存快照，运行中修改仅校验落盘并提示“下个会话生效”；
  - **核心配置域**：模型配置（DeepSeek 主决策思考/异步非思考、本地 Ollama `qwen3-4b`/`bge-m3` 及 `keep_alive: "30m"` 与微批 `4–8` 条、国内第三方云端 Rerank 3s 超时、1B 云端视觉/OCR 及页数硬限 `10` 页、1B 联网搜索、1C GLM Judge、各模型窗口/最大输出/单价表）、凭证引用（`credentialRef`，检测到明文 Key 立即报 `CONFIG_INVALID`）、记忆与压缩参数（M1 `content <= 80` / `scope <= 30` Tokens、`temporary` TTL 30 天、候选池清理期 30 天、晋升 `distinct_sessions >= 3` 且跨度 $\ge 2$ 天；M2 TOC 8 席/项目池 5 席；1B C2 `maxSoftTokens` 默认 `60_000`）、可消融 `FeatureFlags`：
    ```ts
    export interface FeatureFlags {
      statusBar: boolean;
      c1Offload: boolean;
      c2Compaction: boolean;
      reranker: boolean;
      sidecar: boolean;
      dockerSandbox: boolean;
    }
    ```

#### `[NEW]` `apps/personal-assistant/src/workspace.ts` & `src/runtime/writer-lock.ts` & `src/runtime/state-db.ts`（1A，`PA-NFR-02`）
- **`workspace.ts`**：幂等初始化**四区分离目录骨架**：
  - `evidence/{sessions,raw_docs,parsed_cache,artifacts,traces,feedback}`（Git 仓外，模型仅对 `raw_docs/`、`artifacts/` 只读）；
  - `knowledge/{memory/profile/archive,memory/events,experience,prompts,skills,notes}`（同步初始化 `suppressed.yaml`、标记区 `notes/_index.md`、单一 Git 仓库 `main` 分支与标准 `knowledge/.gitignore` 排除 `.obsidian/`/`.DS_Store`/`Thumbs.db`/`*.swp`/`~$*`；缺失全局 Git 身份时仅写 `knowledge/.git/config` 局部默认身份 `pi-assistant <assistant@local>`）；
  - `state/{backups}`（Git 仓外，承载 `writer.lock`、`state.sqlite` 与 `cwd` 写前快照）；
  - `index/`（Git 仓外纯派生，承载 `knowledge.sqlite` 与 `memory_index.sqlite`，可随时 `rm -rf` 零损失重建）。
- **`writer-lock.ts`**：
  - 实现 1A 工作区最小单写锁（`state/writer.lock` 记录 `pid` 与进程创建时间 `startedAt`）及**统一进程存活判定函数**（同时校验 PID 存在且创建时间匹配，防 Windows PID 复用误判，供 `TaskRun` 孤儿收敛与 `active_sessions` 租约共用）；
  - 仅持锁实例可执行 M1/M2 落盘、队列消费、Git 提交与索引更新；未持锁实例进入**只读记忆模式**（TUI 提示 `Memory: read-only (另一实例持锁)`，异步写入任务入 `state.sqlite` 队列）；
  - **1A/1B 被动锁接管**：`session_start` 或用户执行显式 `/memory` 写/删/撤销命令前检测原持锁 PID 已退出则自动接管；主实例存活时同步写直接返回 `LOCK_TIMEOUT`（`[1C]` 补后台心跳主从自动接管）；
  - 仅在 `session_shutdown (reason === "quit")` 或退出信号时释放锁；同时薄包装 `pi` `withFileMutationQueue` + `proper-lockfile` 供 `credentials.dat` 并发写与 JSONL 单行原子追加。
- **`state-db.ts`**：
  - 管理 `state/state.sqlite`（强制 **`WAL` 模式 + `busy_timeout = 5000`**），建表对齐 [personal-assistant-data-model.md](./personal-assistant-data-model.md)：`sessions`（含 `project_key`、`archived_at`）、`active_sessions`（`session_id, pid, started_at, updated_at`）、`task_runs`（`TaskRun` 状态/预算/检查点与 `ownerPid`/`ownerStartedAt`）、`profile_candidates`、`profile_mutations`（保留最近 20 条单条 item 逆向快照）、`distill_jobs`（幂等队列与死信）、`distill_watermarks`（M1/M2 独立水位线与已审 `entry_id`）、`runtime_flags`（如持久 `/memory off`）、`tool_idempotency_ledger`（M4 幂等账本，含 `expected_after_sha256`）、`approval_audits`（M4 审批审计表）、`mcp_tool_snapshots`（1B MCP 工具元数据、人工双语 `searchKeywords` 与原始 `schema_sha256` 快照）、`hook_script_hashes`（1C 钩子哈希）；
  - 提供 `PRAGMA integrity_check` 健康校验与损坏备份重建（新建空库并从 `evidence/sessions/` 恢复会话登记与基础水位线，绝不触碰 `knowledge/`）。

#### `[NEW]` `apps/personal-assistant/src/runtime/task-run.ts`（1A，`PA-RUN-01`、`PA-RUN-03`）
- **职责分工**：`todo` 回答“每一步做到了哪”，`TaskRun` 回答“这一轮执行为什么停了”；与 `todo` 无关的运行事件（审批、预算、中止、崩溃、错误）只终止当前运行不改写 `todo`。
- **精简状态机**（取消 `queued`/`planning`/`waiting_for_input`）：
  - `running ⇄ waiting_for_approval`（TUI 审批不设自动超时，**进入 `waiting_for_approval` 期间必须暂停 `max_duration` 计时**；Headless 模式直接 fail-closed）；
  - `waiting_for_approval → cancelled`（用户直接中止整次任务，区别于拒绝单个动作）；
  - `running → completed / partially_completed / failed / cancelled / budget_exceeded`；
  - 单次工具失败或安全拦截默认回传模型自纠（保持 `running`），仅不可恢复故障或连续安全熔断落 `failed`。
- **1A 单次运行预算护栏**：进程内强制校验 `max_iterations`（本 `runId` 内 LLM 推理调用轮数，不含瞬态重试，默认 `25`）、`max_duration`（活跃时长，默认 `15m`）与 `cost_or_token_limit`（费用按含 Prompt Cache 折扣真实计费，与 token 上限取 **OR 任一触顶**）；运行中 `steer`/`followUp` 沿用同一 `runId` 不重置预算；C2 同步压缩与后台异步任务按 `jobId`（附 `sourceSessionId?`、`category`）记 Trace，**不计入**前台单次预算。
- **PID + 启动时间孤儿收敛**：持久化 `ownerPid` 与 `ownerStartedAt`，启动巡检复用 `writer.lock` 进程存活判定，将已退出进程的 `running`/`waiting_for_approval` 孤儿自动收敛为 `failed (endReason: "process_crashed")` 并保留检查点。
- **严格完成口径、`parentRunId` 续跑继承、`superseded` 收口与标准 `endReason` 字典**：
  - 取消“关键/非关键步骤”区分，任务链内所有 `todo` 均参与核验；
  - 上一个 run 结束时任务链仍有未完成或未验证 `todo`（无论上次终态为何，含 `partially_completed`/`budget_exceeded`/`cancelled`/`failed`），经 `parentRunId` 衔接的新 run 自动继承绑定该活跃 `taskId`；
  - 模型开启全新 `taskId` 或用户显式取消旧任务时，由 Harness 将旧 `taskId` 未完成项确定性置为 `cancelled`（`cancel_reason: "superseded"`、`cancelled_by: "system"`）并解除继承，区别于模型自取消（`cancelled_by: "model"` → `cancelled_todo`）；
  - 提问终态确定性判定：`asked_user`（无未结 `todo`）与 `awaiting_user_reply`（有未结 `todo`）严格以本轮调用 `request_human_input` 为触发条件；
  - 统一标准 `endReason` 枚举：
    - `completed`：`all_done | no_todo | asked_user`
    - `partially_completed`：`incomplete_todo | cancelled_todo | verify_failed | awaiting_human_verify | awaiting_user_reply | headless_approval_denied`
    - `failed`：`model_error | tool_error | security_blocked | process_crashed`
    - `cancelled`：`user_aborted`
    - `budget_exceeded`：`cost_or_token_limit | max_iterations | max_duration`

#### `[NEW]` `apps/personal-assistant/src/secrets/credential-store.ts` & `src/commands/credentials.ts`（1A，`PA-SEC-08`）
- 所有云端 API Key（DeepSeek、云端 Rerank、1B 视觉/搜索、1C GLM Judge 等）合并为单一 JSON 映射，使用 Windows 自带 `powershell.exe -NoProfile -NonInteractive` 调用 `[System.Security.Cryptography.ProtectedData]::Protect/Unprotect`（DPAPI `CurrentUser` 作用域，零原生编译），明文/密文统一经 `stdin`/`stdout` 并强制 **UTF-8 / Base64 编码**传输（规避中文 Windows GBK 代码页，严禁出现在命令行参数），落盘至 `%APPDATA%\pi-assistant\credentials.dat`（不在工作区内、不进 Git、不随账号同步）。
- 进程启动时**单次调用 PowerShell 批量解密**缓存于主进程内存；`/credentials set|remove` 写入时通过 `proper-lockfile` 串行加锁，其他存活实例鉴权前检测 `mtime` 自动重新批量解密刷新缓存；解密失败报 `CREDENTIAL_ERROR` 并给出备份旧密文后经 `/setup` 或 `/credentials set` 重录指引。
- 封装为 `pi` 的 `AuthStorageBackend` 或通过 `ModelRuntimeAuthOverrides` 动态注入（不写 `pi` 明文 `auth.json`）；注册 `/credentials set|list|remove`（`list` 不回显值，变更属 Hot-Reload 即时生效）。
- **子进程环境变量全量剥离**：提供统一环境变量清洗函数，按内置已知云端 provider 黑名单（`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GLM_API_KEY`、`ZHIPU_API_KEY`、`RERANK_API_KEY`、`TAVILY_API_KEY` 等）+ 配置涉及自定义键名全量剔除，供沙箱、Sidecar、钩子、Git Bash 与 Python 子进程统一调用。

#### `[NEW]` `apps/personal-assistant/src/runtime/ollama-client.ts` & `src/runtime/model-router.ts`（1A，`PA-RUN-05`）
- **`ollama-client.ts`（1A 公共层，取代旧 `rag/ollama-client.ts` 与 `intent/llm-client.ts`）**：
  - 封装本地 Ollama HTTP 调用，**对 `127.0.0.1` / `localhost` / `::1` 强制直连、始终绕过本机代理**（代理配置仅作用于外部云端通道并支持 `noProxy`）；
  - 统一承载 `qwen3-4b`（固定 `think: false`、`num_ctx: 2048`、`temperature: 0`、JSON Schema 结构化输出；客户端强制执行 **$\le 1,750\text{ Token}$ 安全预算**与超长参数首尾截断；Sidecar 硬超时 3000ms、1B `intent-router` 硬超时 1200ms）与 `bge-m3`（`embed`，后台微批默认可配 `4–8` 条/批，落地前按本机 P95 校准）；
  - 依赖 **`OLLAMA_MAX_LOADED_MODELS >= 2`** 双模型驻留（显存 $\le 4.5\text{GB}$），采用有限长租期（默认 `keep_alive: "30m"`，活跃续租），进程启动后台预热 `qwen3-4b`；**仅进程正常退出（`session_shutdown` `reason === "quit"` 或退出信号）时主动发 `keep_alive: 0` 立即释放显存**（切会话 `/new`/`/resume`/`/fork`/`/reload` 绝不卸载）；
  - **进程内 4 级优先级调度器**：`P1 Sidecar（最高） > P2 intent-router（1B） > P3 前台检索单条 bge-m3 > P4 后台 bge-m3 批量索引/蒸馏微批（最低）`；任意高优前台请求在途立即暂停新发出的后台微批。
- **`model-router.ts`**：
  - 确定性分工路由（移除本地隐私分流、本地 Reranker 与本地对话模型）：
    - 前台主决策走 DeepSeek（默认思考模式；**优先复用同一模型的 `pi` 原生 `/thinking`（`thinkingFormat: "deepseek"`）切换思考/非思考**，兼容 `/model` 独立 ID，思考模式自动过滤 `temperature`/`top_p`；中途切模式在 TUI 提示「可能触发一次 Prompt Cache 重建」；复用 `RetrySettings` 默认最多 3 次指数退避，耗尽停机记 `failed (model_error)`）；
    - 全部异步文本/总结任务（M1 Extractor/Merger/候选归并、M2 蒸馏、1B C2 摘要、会话标题）统一走云端 **DeepSeek 非思考模式**；**前台主模型流式生成期间暂停拉起新后台 DeepSeek 任务，让路或遇 429 走独立延迟退避队列（不消耗 `distill_jobs` `retry_count <= 3` 配额，连续受限超 30m 暂停并告警）**；
    - 精排走国内第三方云端 Rerank（3s 硬超时静默回退 RRF）；1C 评估 Judge 固定走 GLM；1B 视觉/OCR 与联网按需走云端；不做跨厂商主模型自动故障切换；
    - 复用 `pi` `ModelRegistry` 注入自定义/补充模型上下文窗口、最大输出与单价表。

#### `[NEW]` `apps/personal-assistant/src/runtime/schema-version.ts`（1A 预留校验）& `src/commands/migrate.ts`（`[1C]`，`PA-NFR-03`）
- 1A 为所有持久化格式（Profile YAML、Events JSONL、`TaskRun` 检查点、审批票据、Trace、`index_meta`）写入并校验 `schema_version`：遇到未知更高版本拒绝写入报 `SCHEMA_VERSION_MISMATCH`；`index_meta` 中嵌入模型/切分/分词参数变更时标记索引失效并提示 `/reindex` 重建。
- `[1C]` 补齐 `/migrate` 先备份后迁移与回滚命令。

#### `[NEW]` `apps/personal-assistant/src/extension.ts` & `src/cli.ts`（1A）
- `cli.ts`：启动 `pi` 交互式 TUI，支持 `--workspace <dir>` 临时切换工作区；显式传入独立 **`agentDir: "%APPDATA%\\pi-assistant\\pi-agent"`** 彻底隔离原版 `~/.pi/agent`；无论在哪个目录启动，**将所有会话 JSONL 平铺重定向至 `<assistant-workspace>/evidence/sessions/`**；通过 `DefaultResourceLoader` 设置 `noExtensions: true`、`disabledBuiltinExtensions: ["mcp", "tool-search", "codemode", "llama.cpp"]`、`noContextFiles: true`（或 `agentsFilesOverride`）并通过 `createAgentSession` 设置 `excludeTools: ["powershell"]`；配置损坏时放行 `/doctor` 与 `/setup` 进入安全诊断模式；挂入 `extension.ts`、内置 `skills/` 与独立子命令（`doctor`、`eval`）。
- `extension.ts`：聚合各章子模块；在每次 `session_start`（含 `/resume` 切回）按最新 `ctx.cwd` 动态重算 `project_key`、层 1 写边界、`/trust` 门控与 `Memory TOC`，登记 `active_sessions` 租约，冻结 `Session-Locked` 配置与静态前缀，并触发启动期孤儿 `TaskRun` 收敛与漏蒸馏巡检；在 `session_shutdown` 按 `reason` 分流（全 `reason` 入队旧会话增量，仅 `reason === "quit"` 卸载 Ollama 显存、释放 `writer.lock` 与注销租约）。

**M1 验收标准**：
- Windows 运行时环境前置核查脚本通过（确认 `FTS5`、`sqlite-vec` 加载与预过滤策略、`Intl.Segmenter("zh-CN")`）；
- 四区目录与 `knowledge/` 单仓（含标准 `.gitignore` 与局部默认 Git 身份）幂等初始化，所有启动目录会话平铺落入 `evidence/sessions/`；
- 分层配置 TypeBox 校验生效，工作区企图覆写 `workspacePath`/`baseUrl`/安全开关被拒，配置损坏时仍可进入 `/doctor`/`/setup`，`Session-Locked` 变更不破当前会话前缀；
- `TaskRun` 精简状态机合法流转，审批等待暂停 `max_duration` 计时，`waiting_for_approval → cancelled`、1A 单次预算护栏（25 轮/15m/费用 OR token）、`parentRunId` 继承未结 `taskId`、`superseded` 收口与 PID+启动时间孤儿收敛全部可测；
- Deny-list 绝对优先于 `cwd` Allow-list，高危启动目录写入升层 3，`project_key = null` 规则准确；
- DPAPI 单次批量解密、多实例 `mtime` 刷新、配置明文 Key 报错、子进程环境变量全量剥离生效；
- `writer.lock` 多实例只读降级、被动接管与 `reason === "quit"` 才释放锁和显存生效；4 级本地 Ollama 调度器高优抢占后台微批生效，本地直连绕过代理；DeepSeek 多轮对话与 `/thinking` 切换正常。

---

### Milestone 2（第 2 章）：上下文工程、四步入口流水线、解耦式回退、首批 Skills、C1/C2 两层压缩与 `[1B]` `intent-router`

**目标**：建立 KV Cache 友好的静态前缀（$\le 6,000$ Tokens）与 `AGENTS.md` 信任门控、四步确定性入口流水线与 `<agent_status>`（$\le 500$ Tokens）、合并验收条件的 `todo` 工具、1A 解耦文件撤销与 `FileStateTracker`、首批两项 Skills，以及 C1（1A）+ C2（`[1B]`）两层压缩保真体系与 `[1B]` `intent-router`。

#### `[NEW]` `apps/personal-assistant/src/context/token-estimator.ts`（1A）
- 实现中英文混合 CJK 加权 token 估算器（替代纯英文 `chars / 4`），1A 即用于静态前缀（6K）、`<agent_status>`（500）、`<user_profile>`（1,500）、`Memory TOC`（400）、超长粘贴预览（1,000）、M1 单条 `80/30` 与文档切分预算；`[1B]` 复用于 C2 增量估算。

#### `[NEW]` `apps/personal-assistant/src/context/system-prompt.ts` & `src/context/project-context.ts`（1A，`PA-CTX-01`、`PA-CTX-03`、`PA-CTX-06`）
- **`system-prompt.ts`**：
  - 显式通过 `customPrompt` 替换 `pi` 默认 Coding Agent `preamble`，并剔除 `pi` 内置 `docs` 段；
  - 使用 Markdown + XML 双层结构，内置助理定位、**5 级指令冲突仲裁优先级**（`安全底线与硬规则 > 本会话显式用户指令(越新越优先) > [已信任项目 AGENTS.md > 显式 /skill:<name> > 模型自读 Skill] > <user_profile> > 全局默认风格`，外部内容不在序列内）、事实/推断/未验证假设区分规范（`KNO-005`）与整场不变环境常量（OS/Shell/工作区路径）；
  - `session_start` 静态注入 `<user_profile>`（$\le 1,500$ Tokens）与 `<memory_toc>`（$\le 8$ 席、$\le 400$ Tokens）并字节级锁定；
  - **静态前缀软预算 $\le 6,000\text{ Tokens}$**（不含 Tool Definitions），**严禁静默截断**；超限时 `session_start` 弹轻量告警并供 `/doctor` 按分段输出体积明细（核心指令 / `AGENTS.md` / Skill 目录 / 画像 / TOC）；
  - 注册 `/snapshot-prompt` 导出完整渲染静态前缀快照。
- **`project-context.ts`**：
  - **零侵入接管 `AGENTS.md` 加载**：配合 `noContextFiles: true` 关闭 `pi` 祖先递归，改为直查 `ProjectTrustStore.get(cwd) === true`（严禁依赖 `ctx.isProjectTrusted()`，信任真相源为助理独立 `agentDir` 下的 `%APPDATA%\pi-assistant\pi-agent\trust.json`）；仅 `assistant-workspace`（默认信任）与已信任 `cwd` 及同 Git 仓根注入 `AGENTS.md`（可选 `AGENTS.override.md`，不加载 `CLAUDE.md`，绝不越仓根向上递归）；未信任目录跳过注入并提示 `/trust`（下个会话生效）；中途跨入其他目录按普通文件 `read`；
  - **Skills 三方同名优先级与 `activeSkills[]` 分支持久化**：保留 `/skill:<name> [args]`，单个 `SKILL.md` 软上限 $\le 2,000$ Tokens；同名优先级为 **`已信任项目 Skill > knowledge/skills/ > 应用内置默认 Skills`**（覆盖记日志与 `/doctor`）；通过 `pi.appendEntry("active_skills", ...)` 按分支持久化 `activeSkills[]`（LRU 软上限 5，随 `/tree`/`/resume` 重建）；注册 **`/skills [list|off <name>|clear]`**（卸载仅移出 `<agent_status>` 与后续 C2 挂载，不改历史消息保缓存）；
  - **自定义命令与重名保护**：加载 `knowledge/prompts/` 提示词模板；严格保护 `pi` 硬编码/原生与助理内置命令不被覆盖，重名直接拒绝注册并报 `CONFIG_INVALID`。
  - *注：自定义用户钩子（`src/extensibility/user-hooks.ts`）归 `[1C]`，详见 M7/1C 收口说明。*

#### `[NEW]` `apps/personal-assistant/src/context/input-pipeline.ts`（1A，`PA-CTX-01`、`PA-CTX-02`）
- **四步入口流水线 Step ①（`input` 钩子，在 `/skill:<name>` 与提示词模板展开之前）**：
  - 同时检测 `event.images` 与 `event.text` 中 `pi` TUI 剪贴板粘贴写入的 `os.tmpdir()/pi-clipboard-*` 临时图路径，统一搬运/保存至 `evidence/artifacts/<session>/<id>.<ext>`，清空 `images` 并替换为路径文本提示（主模型 `model.input` 不含 `"image"` 时绝不发图片块；1A 提示未启视觉，1B 提示按需调 `analyze_visual`）；
  - 基于**展开前原始用户文本**执行**超长粘贴两级保护（`> 12KB`）**：原文落盘至 `evidence/artifacts/` 并标记确定性规则 `untrustedExternalInput = true`（1B 与 `intent-router` 取逻辑 `OR` 合并，且模型后续 `read` 该落盘件时将当前活跃分支置 `tainted`（经 `pi.appendEntry("taint_state", ...)` 持久化））；主消息体优先对 `> 2KB` 的围栏代码块/引用块按从大到小原位折叠替换为“头尾预览 + 落盘路径”直至回落 `<= 12KB`；纯长文本兜底按约 `1,000 Tokens` 截取首尾并向最近换行/段落边界收缩；内存中暂存原始文本供 1B `intent-router` 使用。
- **`tool_result` 纯文本图片守卫**：主模型不支持图片输入且 `read`/MCP 返回 `image` 块时，剥离图片块（临时图先落盘 `evidence/artifacts/<session>/`）并替换为明确提示文本防幻觉。

#### `[NEW]` `apps/personal-assistant/src/context/status-bar.ts`（1A，`PA-CTX-01`）
- **冻结与角色交替折叠协议**：
  - 在 `before_agent_start`（1B 等待 `intent-router` 同步屏障 `appendStatusFragment` 合并后）组装 `<agent_status>`，以 `role: "custom"`（`customType: "assistant_status"`, `display: false`）紧跟本轮 `user` 持久化（TUI 用户气泡零污染且永久冻结）；
  - 在 `context` 钩子发往 DeepSeek 前确定性将紧邻 `user` 后的 `assistant_status` 折叠拼接至该 `user` 消息正文末尾（保持严格 `user`/`assistant` 角色交替且历史折叠字节级恒定，100% 保护 Prompt Cache）；
  - 同轮多步工具调用中途严禁插入 `user`/`system` 消息，仅在关键状态跳变（连续失败告警、`todo` 变更等）时将**单行轻量状态尾注**直接追加在当步 `tool` 结果末尾。
- **体积硬上限与 P3→P1 四级裁剪（$\le 500\text{ Tokens}$）**：复用 `ReadonlyFooterDataProvider` 获取 Git 分支；不在每轮重复不变环境信息，工具仅输出总次数 + 连续失败/近期异常或 Top-5；超 500 Tokens 时按 P3（工具统计/交互间隔/非紧急项）→ P2（`activeSkills[]`/`cwd`/Git）→ P1（`todo` 优先保 `in_progress` + `FileStateTracker` 新增漂移）顺序裁剪并保持 XML 标签完整，P0（分钟时间、`runId`/状态、全部硬告警如 `tainted`/`Sandbox: off (host-fallback)`/`Intent: degraded`/`Memory: read-only`）永不裁剪。

#### `[NEW]` `apps/personal-assistant/src/context/todo.ts`（1A，`PA-RUN-03`）
- 注册合并验收条件的专用 `todo` 工具（取代原独立 `task_criteria` 工具），**声明 `executionMode: "sequential"`** 防同批读写竞争与审批弹窗冲突；支持 `rewrite` / `update_status`，字段含 `taskId`、`id`、`title`、`status`（`pending | in_progress | completed | cancelled`）、`criteria?`、`verify?: "code" | "human"`、`verify_cmd?`、`verified?`、`verified_by?`、`cancel_reason?`、`cancelled_by?: "model" | "system"`、`updatedAt`。
- **`verify_cmd` 共享安全管线与回归策略**：`verify: "code"` 不可由模型自置 `true`（修改已有条目的 `verify_cmd` 自动清除其 `verified: true`）；标 `completed` 时 Harness 当场通过 M4 共享管线 **`runControlledCommand`** 同步执行持久化条目中的真实 `verify_cmd` 原文（复用命令语义检测、Sidecar `always`、层 3 票据绑定命令原文、断网策略、默认 60s 超时与 C1 截断；退出码 0 置 `verified: true`，非 0/被拒/阻断退回 `in_progress` 并回传错误码与截断输出自纠）；任务链收口前仅当通过后又发生过工作区写操作时经 `runControlledCommand` 串行重跑受影响的 `verify_cmd` 防回归（宿主降级/高危弹层 3 期间暂停 `max_duration` 计时；失败/被拒/阻断/Headless fail-closed 退回 `in_progress` + `verified: false` 并收敛 `partially_completed (verify_failed)`，`[Esc]` 落 `cancelled (user_aborted)`）。
- **`verify: "human"` 跨轮核验**：仅允许模型在收到用户后续新消息后的新轮次置 `verified: true`（记录 `verified_by: "model_inferred_from_user"`），同轮未获用户新回复前禁止自置。
- 通过 `ctx.ui.setWidget("assistant-todos", ...)` 实时渲染到 TUI，`<agent_status>` 紧凑展示进行中/待办项（最多 8 条）+ `done: N`。

#### `[NEW]` `apps/personal-assistant/src/context/file-state-tracker.ts` & `src/commands/undo-edit.ts`（1A 前移，`PA-CTX-04`）
- **解耦式回退（方案 C+ 增强，取代原联动 `/rewind`）**：
  - **`FileStateTracker`**：统一 Windows 路径规范化，以自定义条目持久化至会话 JSONL 随 `entryId` 关联（支持 `/tree` 切分支与跨进程 `/resume` 按分支重放重建）；记录 `{ mtimeMs, size, lastSeenSha256 }`（单文件 `> 20MB` 跳 `sha256` 退化为 `mtimeMs + size`；分段 `read` 仍记整文件指纹）；在 `session_tree` 或新轮次前做两级快检并在 `<agent_status>` 注入新增漂移提醒（`bash` 改动轻提醒）；`edit` 或覆写已存在文件执行**过期读硬拦截**（目标已删报错，哈希不匹配或本分支从未 `read` 过直接返 `FILE_STALE_READ`）。
  - **写前快照与 `/undo-edit` / `/redo-edit`**：仅托管 `knowledge/` 之外的外部受控目录 `cwd`（列表顶部固定说明仅含 `write`/`edit`/`fs_manage`、`knowledge/` 请走 Git 历史回滚、不含 `bash` 改动）；写前备份至 `state/backups/`（单文件 `> 20MB` 跳过备份升级层 3 显式确认）；按文件维度时间倒序单步撤销（记录 `before_sha256`、`after_sha256`、`entryId`、所属分支；新建文件 `before_sha256: null` 撤销即删除，`fs_manage` 删除 `after_sha256: null` 撤销即还原，移动附原/目标路径；恢复前核验磁盘哈希等于 `after_sha256`，被外部改写则拒静默覆写）；**分离 `undo` 历史栈与独立 `redo` 槽防乒乓**（误撤走 `/redo-edit` 恢复，该文件有新写入自动清空 `redo` 槽）；恢复后不刷新 `FileStateTracker` 迫使模型重读。

#### `[NEW]` `apps/personal-assistant/src/context/source-index.ts` & `src/context/compaction.ts`（1A C1+`SourceIndex`+回查；`[1B]` C2+`/pin`，`PA-CTX-02`）
- **1A 基线**：
  - **`SourceIndex` 采集与按分支持久化**：确定性采集已读/改/新建文件、URL、PDF 页码、M2 卡片、artifact 路径、失败命令与用户显式提及路径，持久化于会话 JSONL 并按活跃分支重放，1A 直接服务 `PA-CTX-05` 引用核验；
  - **C1 写时落盘 + 冻结预览**：白名单**仅豁免 `read`**（沿用 `pi` 原生 2000 行 / 50KB 截断），其余全部工具输出（`bash`/`fetch_url`/`web_search`/`grep`/`find`/`ls`/`memory_get(includeRaw)`/`search_session_history`/`mcp__*` 等）超 `> 8KB` 或 `> 200 行` 时，复用 `pi` `truncateHead`/`truncateTail`/`formatSize` 落盘至 `evidence/artifacts/<session>/<id>.txt` 并冻结预览；**防套娃**（对 `evidence/artifacts/` 跑 `bash`/`grep` 超长禁止二次落盘，直接截断提示用 `read(offset, limit)`）；检索类按完整条数截断；
  - **1A 压缩兜底**：保持 `pi` 原生 `usage` + overflow 自动 compaction 兜底；
  - **`search_session_history(query, { includeAllBranches?, regex?, limit? })`**：默认复用 `ctx.sessionManager.getBranch()` 仅沿当前活跃分支检索（`includeAllBranches: true` 才跨分支并标注 `[非当前分支]`），默认字面量匹配且排除 `reasoning_content`/`thinking` 块，`regex: true` 校验语法/限长 $\le 200$/防 ReDoS 超时，默认 Top-10。
- **`[1B]` C2 任务感知结构化摘要 + 保真四件套**：
  - **双门限零侵入同步触发**：`min(contextWindow * 0.70, maxSoftTokens)`（`maxSoftTokens` 默认 `60_000`，可配 `16K–96K`）；在 `turn_end` / `agent_before_settle` 同步 `await` 云端 **DeepSeek 非思考模式**完成 C2 摘要并返回 `CompactionEntryDraft`（同时主动入队 M1/M2 `distill_jobs`），保留 `session_before_compact` 路由手动 `/compact [自定义指令]` 与极端 overflow 兜底（免审批弹窗，不与主循环并发）；
  - **两级原子切分**：优先完整用户轮次边界；单轮超限复用 `pi` `compaction.ts` `isSplitTurn` 落在完整 `assistant(tool_calls) + 全部 tool 结果` 之后，前半段写入 `Progress In Current Turn`；
  - **保真固定区块**：摘要包含 `Goal / Constraints / Decisions / Failed Attempts / Next Steps`；代码确定性在摘要固定区块挂载 `<pinned_requirements>`、展示侧 `SourceIndex`（**上限 $\le 800\text{ Tokens}$**，优先保已改/新建/本轮活跃/失败命令/关键 URL 与 PDF 页，折叠早期只读来源）以及 `todo`/`activeSkills` 压缩时刻快照（不改静态前缀）；
  - **`/pin` & `/unpin`**：支持 `/pin <自定义文本>` 与无参 `/pin` 弹出当前分支历史消息列表按 `entryId` 钉住，按分支隔离持久化；新增总量硬上限 $\le$ 压缩阈值的 **20%**（调小窗口导致既有 `/pin` $> 20\%$ 仅预警不静默丢弃，$> 50\%$ 暂停自动压缩要求先 `/unpin`）；
  - **无收益冷却防抖 & 2 次熔断与硬窗兜底**：单次自动 C2 释放 $< 15\%$ 且仍高于软阈值（低于 90% 硬窗）进入冷却（净增 `max(4_000, softThreshold * 0.15)` 后解冻）；连续失败 2 次报 `COMPACTION_CIRCUIT_OPEN` 熔断降级至 90% 硬窗缩窗兜底（仍超报 `CONTEXT_OVERFLOW`），手动 `/compact` 成功或新会话重置计数。

#### `[NEW]` `apps/personal-assistant/src/commands/session.ts`（1A `/sessions`；`[1B]` 历史轮次列表，`PA-MEM-02`、`PA-CTX-04`）
- **1A**：保留 `pi` 原生 `/resume`（全工作区原始选择器）及 `/session`/`/name`/`/export`/`/import`/`/tree`/`/fork`/`/clone`；新增 **`/sessions`** 命令提供按当前 `project_key` 过滤的关键词搜索、逻辑归档/取消归档（仅在 `state.sqlite` 打 `archived_at` 不挪 JSONL 保 `raw_pointers`，归档时入队未蒸馏收尾）与安全删除（校验 `active_sessions` 租约禁删活跃或他实例占用会话；展示受影响 M2 卡片、M1 引用与 artifacts 体积；确认后精确清理会话 JSONL、artifacts、登记/租约/检查点/队列/水位线与该会话专属 backups，明确保留 `knowledge/`、`parsed_cache/`、`feedback/`、`profile_candidates`、`profile_mutations` 与 `traces/`）。
- **`[1B]`**：新增仿 Claude Code 的 TUI 当前分支纯键盘历史轮次选择列表（选中预览区同步列出该轮之后改动的文件清单，与 `/undo-edit` 解耦）。

#### `[NEW]` `apps/personal-assistant/src/intent/{index,schema,prefilter,prompt,dispatcher,telemetry}.ts`（`[1B]`，`PA-RUN-07`）
- 内置于 `src/intent/`，直接复用 M1 公共层 **`src/runtime/ollama-client.ts`**（不再单独维护 `intent/llm-client.ts`）：
  - `schema.ts`：TypeBox 定义 `LLMIntentPayload` 与 `IntentEnvelope` v1.0（1B 输出 `memorySignal: { hasProfileWriteSignal }` 与 `untrustedExternalInput`——与 1A 确定性规则取逻辑 `OR` 合并；移除 `privacySensitive` 与黏性路由状态机；`budgets` 留二期）；
  - `prefilter.ts`：收窄 `fast_path` 仅过扩展系统命令、无自然语言纯附件与非人类来源（对 `/skill:<name> <args>` 与 `knowledge/prompts/` 模板仅审用户附带参数 `<args>`）；超长粘贴基于原始文本剥离代码块并**首尾各取 500 字**防注入；150 Token 运行态快照 + `hasOpaqueAttachment`；客户端强控 **$\le 1,750\text{ Tokens}$ 预算**（固定模板 $\le 800$ 超限启动即报 `CONFIG_INVALID`、快照 $\le 150$、输入 $\le 550$、输出预留 $\ge 250$）；
  - `dispatcher.ts`：封装 `SyncDispatchContext`（推理硬超时 **1200ms**、其余同步订阅者 `waitUntil` $\le 300\text{ms}$、同步屏障总上限 **$\le 1500\text{ms}$**；`appendStatusFragment` 确定性写入 `<agent_status>`，严禁改写静态前缀）；异步旁路（`intent:async:memory_write`、`intent:async:all`）仅在 `session_shutdown (reason === "quit")` 中止；
  - `index.ts` & `telemetry.ts`：预热未完走 `fallback` 仅标 `Intent: warming`（不弹醒目告警），真超时/异常走 `fallback` 弹醒目告警并标 `Intent: degraded`；已审轮次记录 `entry_id` 避免 M1 批量复扫；注册 `/intent last|stats|toggle` 及 Bad Case 采集（联动 `/memory undo`）。

#### `[NEW]` `apps/personal-assistant/skills/note-organization/SKILL.md` & `skills/local-data-processing/SKILL.md`（1A）
- `note-organization/SKILL.md`：个人 Markdown 笔记整理 SOP（YAML frontmatter 含 `source_doc`、双链 `[[...]]`、统一引用锚点 `[来源: ...]`、事实/推断/待核验区分、`_index.md` 标记区维护与 `apply_note_changeset` 批量整理）。
- `local-data-processing/SKILL.md`：本地数据处理 SOP（强制沙箱 Python 执行及无 Docker 宿主降级告知、禁止心算手抄、CSV UTF-8-BOM 与金额精度校验、单文件交互式 HTML 报告规范）。

**M2 验收标准**：
- **1A**：静态前缀哈希 100% 不变（替换默认 `preamble`/剔除 `docs`、超 6K 告警不截断）；`AGENTS.md` 仅已信任目录/仓根注入（直查 `ProjectTrustStore.get(cwd) === true`）；`prompts/` 禁覆内置命令；`activeSkills[]` 分支持久化与 `/skills` 生效；四步入口流水线正确搬运 `event.images`/剪贴板临时图与两级折叠超长粘贴，`<agent_status>` $\le 500$ Tokens 含 P3→P1 裁剪且 `context` 折叠保角色交替；完成 DeepSeek 四项协议实测（同轮工具链、跨轮剥离与缓存对比、思考↔非思考互切、`terminate: true` 后 `tool → user` 序列）；`todo` 内置 `verify_cmd` 同步验收/写后回归与 `verify: "human"` 跨轮核验生效；`FileStateTracker` 过期读拦截 `FILE_STALE_READ` 与 `/undo-edit`（分离 `redo` 槽、$> 20\text{MB}$ 升层 3、排除 `knowledge/`）可测；C1 仅豁免 `read`、防 `artifacts/` 套娃、`search_session_history` 默认活跃分支+字面量+排除思考块；`/sessions` 搜索/逻辑归档/安全级联删除可验证；
- **`[1B]`**：C2 在 `turn_end`/`agent_before_settle` 同步返回 `CompactionEntryDraft`（`maxSoftTokens = 60_000`），两级 `isSplitTurn` 切分、无收益 $< 15\%$ 冷却、2 次熔断与硬窗兜底、`/pin` 20% 硬帽与展示侧 `SourceIndex <= 800` Tokens 零丢失；`intent-router` 客户端 $\le 1,750$ 预算、仅审模板/Skill 参数、1200ms/1500ms 屏障、`warming`/`degraded` 区分、逻辑 `OR` 合并 `untrustedExternalInput` 与 `entry_id` 去重生效；TUI 当前分支历史轮次选择列表可用。

---

### Milestone 3（第 3 章）：长期记忆体系（M1/M2/程序记忆）、单库混合 RAG、引用锚点校验、变更审批与 `/setup` `/doctor`

**目标**：落地 M1 核心用户画像全链路、M2 Append-Only 情景记忆与物化 Reducer、程序记忆 `experience/` 归口与 `/memory` 全量控制；建成单库 `index/knowledge.sqlite` 结构感知切分与混合 RAG 流水线、写后单文件即时索引、`PA-CTX-05` 锚点后置校验、单仓无分支 `apply_note_changeset` 审批，以及分级 `/setup` 与 `/doctor` 一键体检。

#### `[NEW]` `apps/personal-assistant/src/memory/profile-store.ts` & `profile-extractor.ts` & `candidate-pool.ts` & `profile-merger.ts` & `profile-revoke.ts`（1A，`PA-MEM-06`）
- **`profile-store.ts`**：管理 `knowledge/memory/profile/`（6 个槽位文件 `{slot_key}.yaml` + 含 ULID `id` 的 `suppressed.yaml` + `archive/YYYY.yaml`）；单条含 ULID `item_id`、`content`（CJK $\le 80$ Tokens）、`scope`（CJK $\le 30$ Tokens，AI 抽取硬限、用户编辑仅轻告警）、`locked?: boolean` 等字段；进程内存缓存（P99 $\le 10\text{ms}$）+ `session_start` 微秒级 `mtime` 快检自动重载；**YAML 损坏安全降级**（跳过损坏槽位保留旧缓存或暂空，报 `CONFIG_INVALID` 并暂停 Merger 写该槽）；注入态仅输出 `slot_key + content + scope`（$\le 1,500$ Tokens）。
- **`profile-extractor.ts`**：统一调用云端 **DeepSeek 非思考模式**（砍掉空闲定时器、本地隐私分流与文本层凭证/PII 扫描）；1A 在 `session_shutdown`（全 `reason`）/`/compact` 前/启动期水位线巡检分批扫描（单批 $\le 6,000$ Tokens，与 M2 共用 `distill_jobs` 但独立水位线与已审 `entry_id`）；`[1B]` 订阅 `intent:async:memory_write`（硬前提 `hasProfileWriteSignal && !untrustedExternalInput` 且已审 `entry_id` 去重防复扫）；**`/fork`/`/clone` 继承分叉前已审 `entry_id` 防刷 `distinct_sessions`**；**单轮 `hasExternalSource` 标记**控制跨轮确认（涉外轮禁止带上一条助手消息，跨轮确认一律标 `inferred` 进候选池）；归属过滤仅放行 `user_self_fact`；`evidence_quote` 置前 + 归一化容错匹配；显隐式三重铁律输出 `NOOP / OBSERVE_FACT / CLOSURE_EVENT / REVOKE_INTENT`。
- **`candidate-pool.ts`**：持久化于 `state/state.sqlite` `profile_candidates`；同槽位先经文本/`bge-m3` **粗筛 Top-10 候选**再送云端非思考模型归并；确定性晋升门槛 `distinct_sessions >= 3` 且跨度 $\ge 2$ 天；未晋升自动清理期 **30 天**；命中 `CLOSURE_EVENT` 同步关闭清理对应未晋升线索。
- **`profile-merger.ts`**：进程内串行队列（`concurrency = 1`）+ `state/writer.lock` 保护（未持锁只读入队）；写前磁盘 `sha256` 乐观并发防覆盖手工编辑（冲突重读重试 1 次）；`user_manual` 禁被 `inferred` 覆盖，`locked === true` 禁静默更新与淘汰；`suppressed.yaml` 防复生（同槽位文本相等或 `bge-m3` 余弦 $\ge 0.85$；Ollama 不可用退纯文本且 `inferred` 暂留候选池；用户再次 `explicit` 声明时自动移出抑制表并清向量缓存）；**四级淘汰顺序**（① 过期/临近过期 `temporary` → ② 其余 `temporary` LRU → ③ `unclassified_facts` LRU → ④ `permanent` `inferred` LRU；`user_manual`/`locked`/`hard_constraints` 永不自动淘汰）；按单条 item 生成 `mutation_id` 写入 `state.sqlite` `profile_mutations`（保留最近 20 条）支持多步真逆向 `/memory undo [mutation_id]`（指定历史 ID 前校验当前值一致性，精准处理 `ADD`/`UPDATE`/`DELETE` 的抑制表、归档去重与源候选），并仅对变更路径 `git add -- <paths>` 提交。
- **`profile-revoke.ts`（1A）**：暴露极简只删不写工具 `profile_revoke(slot_key?, keyword?, item_id?, reason)`：精准命中单条同步删并写 `suppressed.yaml`（`reason: "user_revoked"`）+ 清候选池 + 记 `profile_mutations`；模糊命中多条返回候选列表让用户确认；未持锁且主实例存活报 `LOCK_TIMEOUT`；当前活跃分支 `tainted === true`（1B）或本轮 `untrustedExternalInput === true` 时强制转层 3 人工确认防注入清空画像。

#### `[NEW]` `apps/personal-assistant/src/memory/memory-index-db.ts` & `event-store.ts` & `m2-distill.ts` & `src/commands/memory.ts`（1A，`PA-MEM-07`、`PA-MEM-02`）
- **`event-store.ts`**：管理 `knowledge/memory/events/YYYY-MM.jsonl`（Git 唯一真相源，严格只向当月末尾 Append-Only；ULID `id`、`op: "ADD" | "UPDATE" | "SUPERSEDE" | "DELETE"`、`target_id` 一律指向目标卡片根 ID、`project_key`+`project_label`、`expires_at` 与基于 `entry_id` 的 `raw_pointers`）。
- **`memory-index-db.ts`**：管理纯派生 `index/memory_index.sqlite`（`index_meta`、`episode_cards`、`episode_fts`、`episode_vec`、`suppressed_meta`/`suppressed_vec`）；严格按 `YYYY-MM.jsonl` **文件名升序 + 物理行号升序重放**执行确定性物化 Reducer（免疫时钟回拨；`UPDATE` 省略保留 / `[]` 或 `null` 显式清空 / 追溯字段去重追加；`SUPERSEDE` 单条原子事件同事务置旧卡失效并建新根卡；`DELETE` 最小字段墓碑）；提供 `session_start` 单次 SQL 生成双池冻结 **`Memory TOC`**（$\le 8$ 席、$\le 400$ Tokens；当前项目池 5 席不设 30 天门槛、全局近期池 30 天窗口且单外部项目 $\le 2$ 席；超 400 Tokens 先裁全局尾再裁项目尾）。
- **`m2-distill.ts`**：
  - 在 `session_before_compact`（含 1B C2 触发点）、`session_shutdown`（全 `reason` 毫秒级入队）、`/memory flush` 与启动期漏蒸馏巡检（复用 `active_sessions` 租约表跳过他实例活跃会话，空闲 $> 30\text{m}$ 补队）写入 `state/state.sqlite` `distill_jobs`（幂等键 `(session_id, start_entry_id, end_entry_id, job_type)`）；
  - 统一调用云端 **DeepSeek 非思考模式**（无 `localOnly` 本地分流）；按分支维护 `distill_watermarks`（`/fork`/`/clone` 创建非空新会话自动继承分叉叶子 `leafId` 为 M1+M2 初始水位线）；计算与已蒸馏路径最近公共祖先 `e2`，读取 $\le 2\text{K}$ 只读背景 + $\le 10\text{K}$ 待蒸馏增量执行 **12K 分片**依次蒸馏推进水位线；折叠 `untrustedExternalInput` 防投毒；检 Top-3 相似活跃卡执行 `ADD/UPDATE/SUPERSEDE/NOOP`；
  - 持 `writer.lock` 实例以 `concurrency = 1` 串行消费，常规业务失败退避重试 $\le 3$ 次转 `failed` 死信跳过；前台让路或遇 429 走独立延迟退避不耗重试配额；后台 `bge-m3` 微批（`4–8` 条/批）接入 M1 `ollama-client.ts` 4 级调度器让路。
- **`commands/memory.ts`**：注册 M1 命令 `/memory list [--suppressed]`、`/memory show|add|edit|delete|lock|unlock`、`/memory undo [mutation_id]`、`/memory unsuppress <id>`；M2 命令 `/memory events [query]`、`/memory forget <evt_id>`、`/memory flush`、`/memory retry-failed`；**全局持久开关 `/memory off|on`**（写 `state.sqlite` `runtime_flags` 跨实例共享：即时停入队、暂停消费 `distill_jobs`、记 `skipped_memory_off` 单调推进水位线不翻旧账、记忆工具返回关闭提示；下个会话取消静态前缀注入；不增设破坏不可变日志的 `/memory purge`）。

#### `[NEW]` `apps/personal-assistant/src/rag/parser.ts` & `scripts/parse_pdf.py`（1A）+ `[1B]` `scripts/parse_office.py` & `src/rag/ocr-cache.ts`（`PA-MEM-03`、`PA-MEM-05`）
- **1A Markdown / TXT 解析**：复用 `pi` `parseFrontmatter`/`stripFrontmatter` 提取 `title`/`tags`/`date`/`aliases` 及 `source_doc: string | string[]`、标题层级树与双链 `[[...]]`；零依赖确定性解码（BOM → 严格 UTF-8 → 严格 GB18030，二进制或失败报 `ENCODING_ERROR` 记 `failed_corrupted`）。
- **1A 纯文本 PDF 解析（本机 `python3` + `pymupdf`）**：通过 `scripts/parse_pdf.py`（复用统一 Python 3 发现器：配置显式路径 → `py -3` → `PATH` 中排除 Windows Store `WindowsApps\python3.exe` 占位程序的真实解释器）按页提取文本与表格、过滤重复页眉页脚、保留精确 `page_num`/`page_range`（缺失 `python3+pymupdf` 不阻塞启动与 MD/TXT，标 `skipped_missing_parser`）；**1A 前移加密与逐页低文本密度检测**（`< 30` 字/页）：加密标 `skipped_encrypted`，全扫描标 `skipped_needs_ocr`，混合 PDF 文本页照常入库并标 `partial_needs_ocr` 记录待 OCR 页码与正文占位符。
- **`[1B]` 多格式解析与云端 OCR 成本闸门**：扩展支持 `evidence/raw_docs/` 下 `.docx`/`.pptx`（记 `slide_range`）/`.html`（留源 URL）/`.epub`/独立图片与扫描/混合 PDF 缺失页云端 OCR；单次自动云端 OCR 设硬上限 **$\le 10$ 页**（超限暂停报 `OCR_PAGE_LIMIT_EXCEEDED`，支持确认或 `/reindex <path> --pages 1-20` 放行）；**原始转写按源文件 `sha256` 持久缓存至 `evidence/parsed_cache/<sha256>.json`**，`index/` 重建零重复扣费。

#### `[NEW]` `apps/personal-assistant/src/rag/chunker.ts`（1A）
- 结构感知递归切分：`H1 -> H2 -> H3 -> 空行段落 -> 句子`，PDF 强制绑定 `page_num`/`page_range`；
- 原子块（代码/表格/公式）整块上限 1200 Tokens，**超 1200 Tokens 续块拆分**（超大表格按完整行拆且每续块自动重复表头 `[表格续块 i/N]`，超大代码块/公式补围栏语言 `[代码续块 i/N]`）；
- 目标 350–600 / 常规上限 800 / 同章 15% 重叠 / `< 80` 字合并；全量拼接确定性结构前缀 `[文档 | 路径 | 章节 | 页码 | 标签 | 更新]`（零 LLM 成本）；
- **程序记忆 `knowledge/experience/*.md`**：校验必备 frontmatter（`title`/`when_to_use`/`symptoms?`/`tags`/`status`），单篇超 600 字入库不截断但 `/doctor` 告警，**全阶段始终整篇单块入库**（重点索引元数据字段、过滤 `deprecated`、禁止时间衰减）。

#### `[NEW]` `apps/personal-assistant/src/rag/knowledge-db.ts`（1A，替代旧 `index-store.ts`）
- 单库事务管理 `index/knowledge.sqlite`（`index_meta`、`file_manifest`、`chunks`、`chunks_fts` FTS5 存 `Intl.Segmenter` 预分词影子列 `content_segmented`、`chunks_vec` `sqlite-vec`）；
- 仅扫描工作区固定白名单目录（`knowledge/notes/`、`knowledge/experience/`、`evidence/raw_docs/`，排除 `memory/`/`skills/`/`prompts/`/`.git/`，`_index.md` 不切块）；自动维护 `knowledge/notes/_index.md` 标记区 `<!-- auto-index:start/end -->`（保留区外手写内容）；
- `session_start` 后台异步增量扫描 + `/reindex` 手动重建（不启常驻 `fs.watch`，已跳过/失败未改动文件启动扫描略过）；**本会话写后单文件即时索引**：持 `writer.lock` 时经助理工具写入白名单目录文件，立即同步单文件毫秒级 FTS5 + `file_manifest` 并在**同一事务内删除旧 `sqlite-vec` 向量置 `vector_status = "pending"`**，再按 M1 4 级调度器低优异步补算 `bge-m3` 置 `ready`。

#### `[NEW]` `apps/personal-assistant/src/rag/retriever.ts` & `src/rag/tools.ts`（1A）
- **单库混合检索流水线**：FTS5 查询经 `Intl.Segmenter` 去停用词、双引号安全转义后以 **`OR` 连接交由 `bm25()` 排序**（双引号短语与代码/路径标识符高权重）→ 元数据预过滤（不支持原生预过滤则过采样 `30 -> 120` 后过滤）→ FTS5 Top-30 + `sqlite-vec` Top-30（Ollama 离线自动降级纯 FTS5 标 `degraded: "fts_only"`）→ 本地 RRF（`k = 60`）Top-20 → **国内第三方云端 Rerank（3s 硬超时静默回退 RRF）**输出默认 `top_k = 6`（硬上限 `12`）→ 同文档邻块合并 + **单文档及 `source_doc`（单值/数组）同源簇席位限流（最多 `ceil(top_k / 3)` = 2 席）**。
- **工具集**：
  - `search_knowledge(query, type?: "all" | "note" | "raw_doc" | "experience", dir?, tags?, top_k?)`（默认 `"all"`，`experience` 整篇返回标 `[type: experience]`）；
  - `browse_knowledge_index(dir?)`（读 `_index.md` 及 `experience/` $\le 25$ 篇时的全量 `id + when_to_use` 清单）；
  - `memory_search(query, options?)`（`bge-m3` 余弦主底线默认 `0.50` 可配 + 确定性高区分度词法条件绕过 + 回退 RRF 按理论上限 $S_{\max} = \frac{1}{k+1}$ 比例归一化 + $\text{final\_score} = 0.80 \times \text{relevance} + 0.20 \times 0.5^{d/45}$ 软衰减 + 三轨退场 + 离线纯 FTS5 降级）；
  - `memory_get(id, includeRaw?)`（展开物化卡片，`includeRaw: true` 沿 `parentId` 链精准抽取活跃分支原文，删会话平滑返 `{ raw: null, reason: "session_deleted" }`）；
  - 手动重建命令 `/reindex`（1B 支持 `/reindex <file> --pages 1-20` OCR 放行）。

#### `[NEW]` `apps/personal-assistant/src/rag/citation-verifier.ts`（1A，`PA-CTX-05`）
- 流式生成完毕 5ms 内确定性校验统一结构化锚点（`[来源: notes/foo.md]`、`#标题`、`#p12`、`#p12-14`、`memory:evt-xxx`、`https://...`），自动忽略 Markdown 围栏代码块与行内代码，不对语义转述做逐字比对；
- 按统一路径别名映射（`notes/`↔`knowledge/notes/`、`raw_docs/`↔`evidence/raw_docs/`、`experience/`↔`knowledge/experience/`、Windows 大小写不敏感）、标题归一化与跨页范围规则核对当前活跃分支 `SourceIndex`；
- **绝不推翻重跑思考链或改写持久化助手消息**，未命中项仅在 TUI 回复末尾展示醒目的 `[引用核验警告: ...]` 并写入 Trace / `pi.appendEntry` 审计条目。

#### `[NEW]` `apps/personal-assistant/src/tools/note-changeset.ts`（1A，`PA-MEM-01`）
- **单仓无分支更新与分级审批**：`knowledge/` 常驻 `main` 分支，所有提交严格限定路径 `git add -- <paths>`（遇 `.git/index.lock` 退避重试 3 次，失败报 `LOCK_TIMEOUT`）；
  - `knowledge/notes/` 单轮新建 $\le 3$ 篇（Windows 大小写不敏感判重不存在）免弹窗直落盘提交，超 3 篇自动转批量 Changeset；
  - `knowledge/experience/*.md` 无论新建还是修改均强制人工 Diff/Changeset 审批；
  - 已有笔记单文件修改走 `renderDiff` 确认；批量整理注册 **`apply_note_changeset(operations, commitMessage)`**（限定 `notes/` 与 `experience/`，TUI 汇总面板纯键盘切看各文件 `renderDiff` 并支持全部批准/剔除单文件/全部取消；构建预览记录 `base_sha256`，落盘前逐文件 TOCTOU 复核漂移报 `FILE_STALE_READ`；写前临时备份遇 `EBUSY` 等失败整批回滚；成功后打包 1 条限定路径 Git commit 并触发写后单文件即时 FTS5 同步）。

#### `[NEW]` `apps/personal-assistant/src/commands/setup.ts` & `src/commands/doctor.ts`（1A，`PA-MEM-04`、`PA-SEC-07`）
- **`/setup`（分级可跳过、幂等可重入）**：
  - 1A 必填三项：① DeepSeek API Key（DPAPI 加密落盘）；② Ollama 连通性、`OLLAMA_MAX_LOADED_MODELS >= 2` 与 `qwen3-4b`/`bge-m3` 就绪校验（缺失给 `ollama pull` 命令并询问拉取，支持显式跳过降级）；③ 四区目录与 `knowledge/` Git 单仓初始化（检测 `git.exe`/Git Bash、写 `.gitignore`、缺失全局身份写局部默认身份、引导本机 `python3+pymupdf`）；
  - 可选跳过项（云端 Rerank、1B 视觉/OCR、1C GLM Judge、Docker 沙箱 + 无 Docker 场景 B 宿主受控执行及联网风险告知）与云端通道数据流向透明告知；
  - 首次仅扫描工作区白名单目录，基于 `file_manifest` 分批限速断点续建索引并维护 `_index.md`，输出完整导入报告。
- **`/doctor`（1A 一键体检，配置损坏亦放行进入安全诊断模式）**：确定性检查 DeepSeek/Rerank 连通、DPAPI 批量解密与明文残留告警、Ollama 直连绕代理及 `OLLAMA_MAX_LOADED_MODELS >= 2` 双模型驻留、Node.js 版本、`git.exe`/Git Bash/`knowledge/` 局部身份与 `.gitignore`、`python3+pymupdf`（排除 Windows Store 占位程序并支持 `py -3` 回退）、工作区磁盘剩余空间（默认 `< 2GB` 告警）、`Intl.Segmenter('zh-CN')`、`sqlite-vec` 加载与预过滤能力、`index/*.sqlite` 完整性、`state/writer.lock` 残留死锁清理、`state/state.sqlite` `PRAGMA integrity_check` 及损坏备份重建、`distill_jobs` 积压/死信数、静态前缀体积（超 6K 输出分段明细）与活跃工具 Schema 实测 Token 体积明细、M1 损坏槽位与保护项超限、`experience/*.md` 超 600 字告警、Docker 沙箱状态与宿主联网告知，以及 `knowledge/memory/` Git 干净度（`notes/` 未提交仅中性提示），异常输出标准 `AssistantErrorCode` 与修复指引（M5 扩展 Docker 镜像深检）。

**M3 验收标准**：
- **1A**：模拟 200+ Markdown/TXT（含 GB18030、BOM、损坏编码）与纯文本/加密/扫描/混合 PDF 增量入库无报错；写后单文件即时 FTS5 同步且同事务清旧向量防残留；FTS5 去停用词 `OR`+`bm25()` 离线纯 FTS5 降级可用；云端 Rerank 3s 超时静默回退 RRF；`source_doc`（单值/数组）同源簇席位限流与 `experience/` 全阶段整篇入库生效；
- M1 全链路单测通过：分批抽取、单轮 `hasExternalSource` 隔离、`/fork`/`/clone` 继承已审防刷 `distinct_sessions`、归一化原话校验、Top-10 粗筛与 3 会话/2 天晋升、`CLOSURE_EVENT` 清理候选池、写前 `sha256` 乐观并发、YAML 损坏降级、`user_manual`/`locked`/`suppressed.yaml`（ULID）防复生、单条 `mutation_id` 一致性校验 `/memory undo`、1A `profile_revoke` 同步撤回与 `tainted` 升层 3 生效；
- M2 全链路单测通过：Append-Only JSONL 与文件序重放 Reducer（`UPDATE` 显式清空、`SUPERSEDE` 单条原子、`DELETE` 根 ID）、双池冻结 `Memory TOC`（项目池 5 席与超 400T 裁剪序）、`memory_search` 余弦底线+理论上限 RRF 归一化+时间衰减、`memory_get(includeRaw)` 沿 `parentId` 链下钻与删会话 `session_deleted`、12K 分片边界蒸馏、`/fork` 水位线继承、`distill_jobs` 死信与 429 独立退避、`active_sessions` 租约与后台 `bge-m3` 4–8 条微批让路；
- `/memory off` 持久化至 `runtime_flags` 跨实例生效且不翻旧账；`notes/` 单轮新建 $\le 3$ 免审、`experience/` 全程强审、`apply_note_changeset` TOCTOU `FILE_STALE_READ` 与部分写入失败回滚生效；`PA-CTX-05` 路径别名/跨页范围/标题归一化校验准确、忽略代码块且仅 TUI 警告+Trace 不改助手消息；
- 删空 `index/` 后 `/reindex` 零损失重建；`/setup` 断点续建与 `/doctor` 全项体检（含损坏 `state.sqlite` 备份重建）通过；
- **`[1B]`**：docx/pptx/html/epub/图片与扫描/混合 PDF 缺失页 OCR 入库可检，`> 10` 页触发 `OCR_PAGE_LIMIT_EXCEEDED`，删 `index/` 重建命中 `evidence/parsed_cache/` 零重复 OCR 扣费。

---

### Milestone 4（第 4 章）：工具治理总表、四层执行安全、宿主机策略与 `[1B]` 外联管控/MCP 延迟加载

**目标**：建立零侵入工具治理注册表与全量治理总表（1A 19 个本地常驻工具、1B 23 个本地常驻工具全量常驻保 DeepSeek Cache）、`request_human_input` 原生 `terminate: true` 收口与 Harness 内部审批原语 `requestHumanApproval`、`bash`/`verify_cmd` 共享执行管线 `runControlledCommand`、四层执行安全（1A 全量落地）与宿主机受控执行策略；`[1B]` 补齐受控联网/视觉工具、基于 `@earendil-works/pi-mcp` 的薄封装真懒连接 MCP 延迟加载与防 Rug Pull 治理，以及宿主侧外联出口管控（`tainted` 分支黏性、滚动哈希私有指纹与 DNS/IP 级 SSRF 封堵）。

#### `[NEW]` `apps/personal-assistant/src/tools/registry-governance.ts`（1A，`PA-TLS-01`）
- 实现零侵入旁路元数据注册表 `ToolGovernanceRegistry`（TypeBox 强校验，缺必填项启动报 `CONFIG_INVALID`）与 **Default-Deny 铁律**（任何未在注册表登记的未知工具启动禁止激活，`tool_call` 守卫硬拒报 `TOOL_DISABLED`）；
- 固化第 4 章 §4.1.3 的**全量工具 9 列治理属性总表**（1A 19 个 + 1B 5 个本地工具 + 外部 MCP 兜底行），包含 `baseRiskLevel`、确定性动态提级 `resolveRisk`（只升不降，覆盖 `experience/`、已有笔记、自动执行类配置文件 `.gitattributes`/`.gitmodules`/`.vscode/tasks.json`/`.envrc`、项目 `.env`/`.pem`/`.key`、越界、`tainted` 等）、`idempotencyMode`、`sidecarPolicy`、`executionMode`、`headlessPolicy`、`taintSource`、`allowDisable` 与 `dependsOn`；
- 注册 `/tools [status|info <name>|disable|enable]` 命令：停用清单 `tools.disabled` 全局与工作区取并集（工作区只紧不松）；分层生效（`tool_call` 守卫即时拒绝并剔除 1B `tool_search` 候选池，当前会话 Tool Definitions 保持冻结保缓存，下个会话经 `setActiveTools()` 移除 Schema）；保护 `read`、`todo`、`request_human_input` 不可禁用（`allowDisable: false`），停用被 `dependsOn` 依赖的工具（如 `bash`、`search_knowledge`）时在 TUI 提示受影响功能并要求确认；被动汇总就绪态、Schema 估算 Token 与调用/失败统计（复用给 `/doctor`）。

#### `[NEW]` `apps/personal-assistant/src/tools/human-input.ts` & `src/security/approval.ts`（1A，`PA-TLS-01`、`PA-SEC-02`，取代旧 `tools/hitl.ts`）
- **`human-input.ts`**（移除 LLM 侧 `request_human_approval` 工具，仅暴露 `request_human_input`）：
  - 注册 `request_human_input(question, options?, context?)`（`executionMode: "sequential"`），内部绝不 `await` 挂起；
  - 复用 `pi` 原生 **`terminate: true`** 确定性收口：在 `executeToolCalls` 之前派发的 `message_end` 事件预扫描当前 `assistant` 消息全部 `toolCall`，检出 `request_human_input` 后将同批其余全部调用（含只读与第 2 个起重复提问）记入拦截表，在 `tool_call` 统一返回 `{ block: true, reason, terminate: true }`；`request_human_input` 校验参数、置 `calledAskTool = true` 写 Trace 后直接返回 `{ content, details, terminate: true }`，整批零额外 LLM 轮次结束；
  - TUI `renderResult` 完整清晰渲染 `context`、`question` 与 `options`；1C Headless 模式下 fail-closed 终止（`partially_completed (headless_approval_denied)`）。
- **`approval.ts`**（Harness 内部拦截原语 `requestHumanApproval`）：
  - **`canonical_args` 规范化与强绑定 ULID 票据**：对象键递归字典序排序、Unicode NFC、去 `undefined`、路径走 M1 统一 Windows 规范化后算 `canonical_args_sha256`；绑定 `(run_id, tool_call_id, tool_name, target_scope, canonical_args_sha256)`（`target_scope` 枚举：`workspace_notes | workspace_experience | cwd | external_host_path | host_network | external_mcp | host_system`）生成带 `schema_version` 的一次性票据（变参失效，跨进程恢复绝不自动延续旧票据）；
  - **同 `runId` 拒绝防骚扰去重**：用户 `[N]` 拒绝后记录 `(run_id, tool_name, canonical_args_sha256)`，同 run 再次提交完全相同参数直接短路返 `USER_REJECTED` 不重复弹窗；
  - **串行弹窗、完整预览、`[Esc]` `ctx.abort()` 与写入临界区 TOCTOU**：复用 `pi` `generateDiffString`/`renderDiff` 与 `withFileMutationQueue`——所有副作用/高危工具声明 `executionMode: "sequential"`，纯键盘三态 `[Y]`/`[N]`（可附理由）/`[Esc]`（**必须同步调用 `ctx.abort()`** 防并发只读批次中已获批未启动调用逃逸）；支持上下滚动查看完整命令全文、目标脚本全文（高亮本会话新建/修改脚本）、Diff、待推送 Git commit/文件清单或完整剪贴板文本；涉及文件操作在弹窗前记 `pre_state_sha256`，写入临界区毫秒级复核漂移报 `FILE_STALE_READ`；
  - 审计双写 `state/state.sqlite` `approval_audits` 表与 `evidence/traces/`（含 `policy_version`、`trigger_source`、`wait_duration_ms` 供扣除 `max_duration`）；1C Headless 直接记 `headless_denied` fail-closed 阻断。

#### `[NEW]` `apps/personal-assistant/src/tools/safe-fs-tools.ts` & `src/tools/fs-manage.ts`（1A，`PA-SEC-01`、`PA-SEC-09`）
- **`safe-fs-tools.ts`**（零改 `packages/*` 薄覆写 `pi` 内置读/遍历工具）：
  - `read` 前置格式短检（保持纯文本职责与 C1 豁免不变）：遇 `.pdf`/`.docx`/`.xlsx`/`.pptx` 短路拒返原始二进制乱码，按来源路径精准引导改用 `search_knowledge`、`scripts/parse_pdf.py` / 数据处理 Skill 或 1B `analyze_visual`；
  - `ls`（`createLsToolDefinition(cwd, { operations })`）、`find`（`createFindToolDefinition(cwd, { operations })` 安全 `glob`）与 `grep`（包装 `execute()` 固定传入 `--glob '!.git/**'` 与红线排除、严禁 `--follow` 并按 `realpath` 复核命中路径）统一过滤 `.git/`、永久禁读红线与越界软链。
- **`fs-manage.ts`**：注册 1A 受控整理工具 `fs_manage(action: "move" | "delete", path, newPath?)`（限定非高危 `cwd`、`executionMode: "sequential"`），接入层 1 双向边界（含 `**/.git` 红线）、层 3 审批（`delete`、覆写/跨目录 `move`、`> 20MB` 或触及自动执行配置必审）、`state/backups/` 写前快照（`delete` 移入快照槽）与 `/undo-edit` 单步撤销，同步刷新 `FileStateTracker`。

#### `[NEW]` `apps/personal-assistant/src/tools/host-ops.ts`（1A `host_git`/`open_with_default_app`；`[1B]` `clipboard`，`PA-SEC-09`）
- **`host_git`（1A，`executionMode: "sequential"`）**：
  - **显式子命令白名单（未列出即拒）**：`knowledge/` 仅本地只读（`status`/`log`/`diff`/`show`/`rev-parse`/`branch --list`）；非高危 `cwd` 分三档：① 本地只读免审；② 本地写（`add`/`commit`/`switch`/`checkout <branch>`/`branch`/`stash`/`restore`/`mv`/`rm --cached`）走层 3；③ 联网子命令**仅放行 `fetch`/`pull`/`push`**（**硬拒 `clone`、`ls-remote`、URL/路径目标参数、`file://` 远端、`push --force/-f/--force-with-lease/--mirror/--delete`**，仅接受 `.git/config` 已配置的 `http(s)`/`ssh` remote 名），全量走层 3 展示真实 remote URL（`push` 额外展示待推 commit 与文件清单），1B 联动 §4.4.3 域名黑白名单与 `tainted`（`fetch`/`pull` 拉入远端内容置 `tainted = true`）；硬拒 `reset --hard`、`clean -f`、改 `remote`/`config`/`submodule`/`filter-branch` 及全局注入参数（`-c`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`--upload-pack`）；
  - **无条件中和仓内命令执行项（不区分是否 `/trust`）**：每次调用均前插 `-c core.fsmonitor=false`、`-c core.hooksPath=<受控只读空目录>`、`-c core.pager=cat`、`-c core.editor=false`、`-c diff.external=`、`-c core.sshCommand=`、`-c protocol.ext.allow=never`、`-c core.quotepath=false`，对 `diff`/`show`/`log` 附加 `--no-ext-diff --no-textconv`；`shell: false` spawn 并剥离云端凭据环境变量。
- **`open_with_default_app`（1A，`executionMode: "sequential"`）**：仅允许已存在受控可读区文件（禁 URL 与 UNC）、纯白名单扩展名、零 Shell 安全拉起（禁 `cmd /c start`）；`tainted` 态、打开非本会话生成 `.html`/`.htm`/`.svg`/`.md`（含外部 Markdown 渲染器自动加载远程图片诚实边界）或 `raw_docs/`/未信任 `cwd` 外部文件动态提级层 3；1C Headless 拒绝。
- **`clipboard(action: "read" | "write", text?)`（`[1B]`，`executionMode: "sequential"`）**：合并原读写两工具——`write` 复用 `pi` `copyToClipboard`（$\le 1\text{MB}$，`tainted === true` 时动态提级层 3 预览全文防 Pastejacking）；`read` 必走层 3、包裹 `<external_content>`、置 `hasExternalSource` 与 `tainted` 并走 C1；Headless 拒绝。

#### `[NEW]` `apps/personal-assistant/src/security/path-guard.ts` & `post-write-validator.ts` & `idempotency.ts`（1A，`PA-SEC-01`、`PA-SEC-05`，替代旧 `rollback-guard.ts`）
- **`path-guard.ts`（层 1）**：复用 M1 `path-utils.ts`；写边界 Deny-list 绝对优先且封死 `**/.git` 与 `**/.git/**`（不误伤 `.gitignore`）；实现**四档读边界**（第 1 档永久禁读红线补齐云/开发/历史/其他 Agent/浏览器具体路径/Windows `Protect`/`Credentials`/`Vault` 与全局 `security.extraReadDenyGlobs`；第 2 档内部运行态专有区；第 3 档默认可读白名单并**排除项目敏感文件 `**/.env*`/`*.pem`/`*.key`/`*.p12`/`*.pfx`**；第 4 档越界普通路径与项目敏感文件升层 3 单次确认，Headless 报 `PATH_OUT_OF_BOUNDS`）；封堵软链/Junction、NTFS ADS、Windows 保留设备名、`\0` 及硬链接诚实边界（对 `nlink > 1` 敏感候选比对 `(dev, ino)`）。
- **`post-write-validator.ts`（层 2 零用户代码执行轻量写后校验，单次 $\le 500\text{ms}$，只报不滚、禁静默跑 `tsc`/Biome/项目 Linter、$> 2\text{MB}$ 跳过）**：仅挂 `write`/`edit`/`apply_note_changeset`——
  - Markdown（`parseFrontmatter` YAML 语法、双链 `[[...]]` 悬空/重名、`source_doc`、`experience/*.md` 必填与 600 字轻告警）与 `apply_note_changeset` 审批前内存预检；
  - JSON / YAML 进程内纯语法解析（`< 5ms`）；
  - **TS / JS（移除 `vm.Script` 防 ESM 误报）**：复用 Node `>=22.13` 内置 `module.stripTypeScriptTypes`（抑制 `ExperimentalWarning`）：`.ts`/`.mts`/`.cts` 走 `mode: "transform"`，`.js`/`.mjs`/`.cjs` 走 `mode: "strip"` 且校验 `stripped === code`，`.tsx`/`.jsx` 明确跳过交 `todo.verify_cmd`；
  - Python（`.py`）：经统一 Python 3 发现器（排除 Windows Store 占位程序，支持 `py -3`）以字节流执行 `ast.parse`（禁 `py_compile`，超时 `1500ms`，缺 Python 平滑跳过）；紧凑诊断（最多 10 条、$\le 1\text{KB}$）追加回 `tool_result`。
- **`idempotency.ts`（模型无感四级幂等与 `tool_idempotency_ledger`）**：
  - 实现 `none`、`state_check`（`write` 比待写 `sha256`、`edit` 写前计算 `expected_after_sha256` 落账本、`apply_note_changeset`/`fs_manage` 按子操作校验存在性与预期哈希、`todo`/`profile_revoke` 按主键幂等）、`ledger_only`（`bash`/`host_git` 写与联网/`open_with_default_app`/`clipboard(write)`/外部 MCP）及二期 `external_key` 接口；
  - 1A 落盘 `state.sqlite` `tool_idempotency_ledger` 并排除 `stopReason === "length"` 截断批次；1B 衔接 M6 `task-recovery.ts`（崩溃残留 `in_flight` 收敛 `uncertain` 禁自动重放，由恢复入口人工选择跳过或重跑并走 CAS 短路刷新 `FileStateTracker`，1C Headless 报 `IDEMPOTENCY_UNCERTAIN`）。

#### `[NEW]` `apps/personal-assistant/src/security/command-runner.ts` & `bash-analyzer.ts` & `sidecar.ts`（1A，`PA-SEC-03`、`PA-SEC-09`，替代旧 `host-exec-policy.ts`）
- **`command-runner.ts`（统一执行内核 `runControlledCommand` + 无 Docker 宿主降级契约）**：
  - `bash` 与 `todo.verify_cmd`（含标记完成同步执行与收口回归复跑）强制共用 **`runControlledCommand(cmd, ctx)`** 统一管线；
  - 复用 `pi` `getShellConfig` 发现 Git Bash（排除 WSL `C:\Windows\System32\bash.exe`，不可用报 `SANDBOX_UNAVAILABLE` fail-closed）；剥离云端凭据环境变量，注入 `PYTHONUTF8=1`/`PYTHONIOENCODING=utf-8`/`LANG=C.UTF-8`/`PAGER=cat`/`GIT_PAGER=cat`/`GIT_TERMINAL_PROMPT=0` 与 `stdin: ignore`；
  - **严格只读命令白名单（纳入 `policy_version`）**：同时满足四条硬前提（无重定向/替换/子 Shell/未解析变量；管道/链每段均命中环境版本探针或受控可读白名单目录内的纯只读统计工具且明确排除 `sed`/`awk`/`find`/`xargs`/`env`/`printenv`/`cat`；`tainted === false`；Sidecar 在线且返回 `allow`）时免层 3 弹窗、仍强制过 Sidecar；
  - 宿主降级态显式告知宿主机联网与本地读写权限、弹窗支持展开查看目标脚本全文与新建/修改高亮、`(run_id, normalized_cwd, script_file_sha256)` 本轮免复审强绑定（脚本哈希变/高危外联越界/`tainted`/Sidecar Fail-Closed 立即失效）；默认 `60s`（硬顶 `300s`，超时报 `TOOL_TIMEOUT`）、Windows 进程树强杀（`taskkill /T /F` 或 Job Object）、10MB 捕获上限与 C1 落盘；1C Headless 宿主降级一律 fail-closed。
- **`bash-analyzer.ts`**：轻量 Shell 词法拆解五类高危（破坏/权限与 `ln`/`mklink`、动态执行/混淆与解释器内联/`git -c`、外联传输、输出重定向写边界含 `**/.git`、命令参数静态读红线与写 Deny-list 硬拒）+ Windows 嵌套调用（PowerShell `-enc` UTF-16LE Base64 解码复检）与 LOLBins 拦截 + MSYS 路径只读映射（不篡改原命令，`dynamic_path_unresolved` 提级层 3+层 4）+ 版本化 `policy_version` 与 $\ge 30$ 条绕过对抗单测。
- **`sidecar.ts`（层 4 本地 Ollama Sidecar 与 Fail-Closed）**：
  - 复用 M1 公共 `src/runtime/ollama-client.ts`（`qwen3-4b`，P1 最高优先级、硬超时 `3000ms`、客户端 $\le 1,750$ 预算）；按总表 `always`/`conditional`/`skip` 矩阵执行并与前置确定性高危规则去重；
  - **上下文隔离与防自身提示注入**：仅传 `{ tool_name, execution_env, target_scope, tainted, canonical_args }`，严禁传对话正文/外部网页；`canonical_args` 封装在独立 JSON 数据分隔区（`<audit_payload_json>`）；同 `runId` 按 `(tool_name, execution_env, tainted, policy_version, canonical_args_sha256)` 缓存判定（管线延迟目标：本地规则 $< 20\text{ms}$，含 Sidecar P95 $\le 1.5\text{s}$）；触发首尾截断（`args_truncated`）强制升层 3；
  - TypeBox 三态判定（`allow | require_approval | block`）；差异化 fail-closed（TUI 升层 3 且失效宿主免复审与只读白名单，Headless 报 `SIDECAR_FAIL_CLOSED`，关闭配置标 `Sidecar: off (manual-approval)`）；单 `runId` 连续 3 次确定性安全硬阻断（仅计层 1 红线/Deny-list、Sidecar `block`、`DOMAIN_BLOCKED`、Headless 阻断；不计普通报错、`USER_REJECTED`、`stopReason === "length"`）熔断落 `failed (security_blocked)`。

#### `[NEW]` `apps/personal-assistant/src/tools/web.ts` & `src/tools/visual.ts`（`[1B]`，`PA-TLS-02`）
- **`web.ts`**：
  - `web_search(query, { limit?, timeRange?, domains? })`：可插拔 Provider + 1B 内置国内直连可用默认适配器（博查 Bocha / Tavily 二选一由 `search.provider` 指定，Key 存 DPAPI 未配不暴露）；默认 `limit = 5`（硬顶 `10`），走 C1 按条截断与 §4.4 出站检查，置 `hasExternalSource` 与 `tainted`；
  - `fetch_url(url, { extractMode?, saveTo? })`：仅 GET/`http(s)`、最多 5 跳手动重定向、每跳过 §4.4 域名与 SSRF；文本提取模式 $\le 5\text{MB}$、按 `Content-Type charset → <meta charset> → UTF-8 (fatal) → GB18030` 解码、转 Markdown 包裹 `<external_content>` 走 C1、SPA/空正文返 `warning: "possible_spa_empty_content"`、同会话 10m 内存只读缓存；受控下载模式 `saveTo` 仅限相对路径落入 `evidence/raw_docs/inbox/`（禁越界与覆写、层 3 确认、魔数校验 `.pdf/.png/.jpg/.jpeg/.webp`、$\le 50\text{MB}$ 超限报 `MEDIA_LIMIT_EXCEEDED`、落盘写 `SourceIndex` 置 `tainted` 并触发单文件增量入库）；网络/超时映射 `NETWORK_ERROR`/`TOOL_TIMEOUT`/`NETWORK_PROXY_ERROR`。
- **`visual.ts`**：
  - `analyze_visual(file_path, question, pages?)`：仅允许读取 `evidence/artifacts/`、`evidence/raw_docs/`、`knowledge/notes/` 及合法 `cwd`；复用 `pi` `detectSupportedImageMimeTypeFromFile`/`resizeImage` 与统一 Python 3 + `pymupdf` 渲染；`MEDIA_LIMIT_EXCEEDED` 量化上限（单图 $\le 10\text{MB}$、PDF $\le 50\text{MB}$、单次 `pages <= 3`）；精炼文本返 C1 不覆盖 `parsed_cache/`，写 `SourceIndex` 计入 `vision` 通道预算，非 `notes/` 且非 `security.trustedRawDocDirs` 置 `hasExternalSource` 与 `tainted`。

#### `[NEW]` `apps/personal-assistant/src/mcp/{manager,tool-search,schema-compat,commands}.ts`（`[1B]`，`PA-TLS-03`、`PA-TLS-01`，替代旧 `tools/tool-discovery.ts`）
- **基于底层原语薄封装（关闭 `pi` 默认 `mcp`/`tool-search`/`codemode`/`llama.cpp`）**：引入 `@earendil-works/pi-mcp`（`McpClient` 明确不声明 `sampling`/`elicitation`/`roots`、`StdioTransport({ inheritEnv: false, onStderr })`、`StreamableHttpTransport`、`createMcpToolName`、`mcpNamespace`）+ 复用 `pi` 原生 `exposure: "deferred"` 与 `pi.setActiveTools()`（1B 仅支持 MCP Tools，暂不启用 Resources 三工具）；
- **本地全常驻 + 仅外部 MCP 延迟（DeepSeek Cache 诚实边界）**：本地 23 工具（含 §6 `monitor_shell` 为 24 个）全量常驻，仅配置已授权外部 MCP Server 时才暴露 `tool_search` 且全部 MCP 强制 `deferred`（L2 `> 150` 工具接口预留至二期）；动态激活 MCP 工具时 TUI 轻量提示、Trace 记 `cache_rebuild_reason: "tool_activation"`；
- **配置唯一源、真懒连接与供应链安全**：全局唯一 `%APPDATA%\pi-assistant\mcp.json`（无论是否 `/trust` 严禁自动加载项目 `.mcp.json`/`.pi/mcp.json`）；`session_start` 零连接读 `state.sqlite` `mcp_tool_snapshots` 注册 `deferred`，首次 `tool_call` 按需建连（建连 `10s`/调用 `30s`，报 `MCP_UNAVAILABLE`/`TOOL_TIMEOUT`，空闲 `15m` 优雅关，仅 `quit`/退出/`/mcp revoke` 按 Windows 进程树强杀，运行中收到 `notifications/tools/list_changed` 立即 fail-closed 断连）；`StdioTransport({ inheritEnv: false })` 最小白名单环境 + 定向 DPAPI 凭据注入，`stderr` 轮转写入 `evidence/traces/mcp-<server>.log`；`npx`/`uvx`/`pnpm dlx` 必须精确锁版本；先对远端原始工具清单算 `schema_sha256` 哈希锁（漂移 fail-closed 报 `SECURITY_BLOCKED`，`/mcp refresh` 变更自动重置人工降标回 `high_impact` + `always`），再由 `schema-compat.ts` 执行 DeepSeek `inputSchema` 兼容规范化（展开本地 `$ref`、降级 `oneOf`/`anyOf`/`format`）；返回值默认包裹 `<external_content>` 接入 C1 与四层安全（`image` 走 `tool_result` 守卫落盘）；
- **定制中英文 BM25 `tool_search` 与 `/mcp` 治理**：静态前缀极简 MCP 能力目录 $\le 300$ Tokens；内置 Node `Intl.Segmenter('zh-CN')` + 去停用词 + 驼峰拆词 BM25 与人工双语 `searchKeywords`（仅进本地索引）；单次 `limit` 默认 5 硬顶 8、单会话累计激活上限 20（超限报 `TOOL_ACTIVATION_LIMIT`）、单 `runId` 连续 2 次空搜软熔断；注册 `/mcp permissions|add|refresh|revoke`（四步原子撤销，本会话冻结 Schema 保 Cache）。

#### `[NEW]` `apps/personal-assistant/src/security/egress-guard.ts` & `src/commands/security.ts`（`[1B]`，`PA-SEC-06`）
- **`tainted` 活跃分支黏性持久化与 `trustedRawDocDirs` 降噪**：经 `pi.appendEntry("taint_state", ...)` 持久化（`/tree` 回切自动恢复干净态），全量收口污染源（含全局 `security.trustedRawDocDirs` 白名单降噪、`search_knowledge` Top-K 实际命中非受信任 `raw_doc` 才污染、`host_git fetch/pull`、`clipboard(read)` 与 1B `untrustedExternalInput === true`）；
- **出站参数确定性检查（$< 5\text{ms}$）**：内存维护 2MB 私有指纹（64-bit Rabin-Karp 固定窗口滚动哈希：16 字中文 / 36 字非空白 ASCII、步长 4、索引 $\le 16\text{MB}$、命中后精确子串复核），`/resume` 与 `/tree` 按分支 `SourceIndex` 与 M2 卡片回填；支持最多 2 层 URL 解码与 Base64/Base64URL/Hex 还原；三维量化阈值（长度 / Shannon 熵 $\ge 4.5$ / 私有重合）+ 收窄为 $\le 300$ 字的两条降噪豁免；
- **域名黑白名单与精确主机名审批**：全局唯一 `domainAllowlist`、工作区仅可追加 `domainDenylist`，覆盖 `fetch_url`、远程 MCP 与 `host_git` remote 真实主机名；命中黑名单直接硬阻断报 `DOMAIN_BLOCKED`；`tainted` 态访白名单外域名提供 `[Y]` 单次 / `[S]` 本分支精确 `hostname` / `[N]` / `[Esc]`；
- **DNS/IP 级 SSRF 封堵、IP 固定与 `bash` 硬联动**：前置拦截 `0.0.0.0`、整数/十六进制/八进制 IP 变形与 IPv4-mapped IPv6，自定义 `lookup` 校验全量 IPv4/IPv6 并固定直连防 DNS Rebinding（每跳复检，支持外部代理诚实边界与离线 Mock `dnsLookup`/`httpTransport`）；`tainted === true` 硬联动自动暂停无 Docker 宿主降级的脚本免复审豁免与严格只读命令白名单，同时提级 `clipboard(write)`；注册 `/security untaint` 与 `/security domain list|allow|deny|remove`。

**M4 验收标准**：
- **1A**：独立 `agentDir`、`noExtensions: true` 与禁用的 4 个内置扩展/`powershell` 生效，未登记工具 Default-Deny 硬拒报 `TOOL_DISABLED`；`ToolGovernanceRegistry` 校验与 `/tools disable` 分层生效（`read`/`todo`/`request_human_input` 禁关、停用 `bash` 提示依赖）；`request_human_input` 经 `message_end` 预扫描 + `terminate: true` 零额外轮次收口且 TUI 完整展示；`read` 对 `.pdf`/Office 短路指引；`fs_manage` 移动/删除可经 `/undo-edit` 还原；`ls`/`find`/`grep` 过滤 `.git/`、红线与越界软链；写边界拒写 `**/.git` 与 Deny-list，读边界拒读全部扩展红线、项目 `.env`/`.pem` 升第 4 档确认；层 2 写后校验对 ESM TS/JS 零误报（无 `vm.Script`）、跳过 JSX、Python `ast.parse` 排除 Store 占位；`runControlledCommand` 统一拦截 `bash` 与 `todo.verify_cmd`（票据绑真实命令原文）、同 `runId` 拒绝去重、`[Esc]` `ctx.abort()`、临界区 TOCTOU 复核；Sidecar 上下文与 JSON 防注入隔离、会话缓存、截断升审、断连 fail-closed 与 3 次确定性安全硬阻断熔断生效；`host_git` 显式白名单、无条件中和 `core.fsmonitor`/`hooksPath` 等配置、联网拒直传 URL 必审；无 Docker 宿主降级严格只读白名单四前提、脚本预览与免复审 4 类失效、进程树强杀及 $\ge 30$ 条 Bash/LOLBins/MSYS 对抗单测全部通过；
- **`[1B]`**：本地 23 工具全常驻零缓存击穿，仅配外部 MCP 暴露 `tool_search` 且激活记 `cache_rebuild_reason: "tool_activation"`；`web_search` 默认国内适配器与 `fetch_url`（GBK 解码、SPA 告警、受控 `saveTo` 下载 PDF/图片入 `raw_docs/inbox/` 并增量入库）通过；`analyze_visual` 媒体超限报 `MEDIA_LIMIT_EXCEEDED`；`clipboard(write)` 在 `tainted` 态提级；MCP 禁声明 `sampling`/`elicitation`/`roots`、禁自动加载项目 `.mcp.json`、真懒连接、`list_changed` 断连、原始 `schema_sha256` 防 Rug Pull 含变更重置降标、Schema 兼容规范化、`inheritEnv: false` 隔离与中英文 BM25/空搜熔断通过；`egress-guard` 离线 Mock DNS/HTTP 测试覆盖 `trustedRawDocDirs` 降噪、重启滚动哈希回填、反编码偷渡、变形 IP SSRF、`DOMAIN_BLOCKED`、`host_git` remote 域名及 `tainted` 暂停宿主降级豁免/只读白名单。

---

### Milestone 5（第 5 章）：Windows Docker 沙箱、故障韧性、HTML 默认交付与 `doctor`

> [!NOTE]
> 第 5–10 章尚待后续逐章详审并细化 `1A`/`1B`/`1C` 分期；以下 M5–M9 保留既有开发基线，并已同步受第 0–4 章定稿变更影响的跨章依赖、模块路径与安全边界。

**目标**：打通 Windows Docker 强隔离代码沙箱、四层故障恢复韧性、单文件交互式 HTML 交付规范，以及 `doctor` 自检和脚本沉淀为 Skill 的能力。

#### `[NEW]` `apps/personal-assistant/docker/sandbox/Dockerfile`
- 基于 `python:3.12-slim`，预装 `pandas`、`openpyxl`、`pymupdf`、`duckdb`、`sympy`、`matplotlib`、`ruff`、`python-docx`、`python-pptx`、`ebooklib`、`trafilatura` 等本地数据处理与静态检查库，非 root 用户运行。

#### `[NEW]` `apps/personal-assistant/src/sandbox/docker-executor.ts`
- 封装 Windows Docker Desktop 路径转换（`C:\...` -> Docker bind mount 规范路径与容器内 `/workspace`、`/evidence` 双向映射）。
- **实现 `DockerBashOperations` 并注入 `pi` 导出的 `createBashToolDefinition(cwd, { operations })`**（不再重写整个 `bash` 工具的 schema、流式输出与截断逻辑），在 `flags.dockerSandbox` 开启时路由至容器执行：
  - `evidence/` 以 `:ro` 只读挂载，独立任务可写目录挂为 `/workspace`（若 `cwd` 存在 `.git` 目录或指针文件，对其叠加 `:ro` 只读挂载，堵住容器内篡改 `.git/config` 再借宿主机 `host_git` 逃逸的链路）；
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
- 提供单文件交互式 HTML 报告基础模板与确定性校验器（检查 HTML 结构合法、无外链断链依赖、内嵌 JSON 数据可解析、无明显脚本语法错），配合 M2 的 `local-data-processing` Skill 使复杂分析默认交付单文件 HTML。

#### `[MODIFY]` `apps/personal-assistant/src/commands/doctor.ts` & `[NEW]` `src/commands/promote-skill.ts`
- `/doctor`（核心体检已在 M3 1A 落地，M5 补齐 Docker 守护进程与沙箱镜像深检、以及疑难日志交给 Agent 辅助诊断入口）。
- `/promote-skill`：从当前会话已跑通的数据处理脚本与参数，生成规范化的参数化脚本 + `SKILL.md` 草案，经人工确认后写入 `knowledge/skills/` 目录。

**M5 验收标准**：
- Windows 下在沙箱执行 Python 数据清洗：容器内可读 `/evidence` 但写 `/evidence` 报只读错误；容器内 `env` 不含任何宿主机 API Key；默认无法访问外网；死循环脚本按超时终止并返回结构化尾部日志；
- 端到端跑通“原始脏 CSV -> 沙箱 Python 清洗校验 -> 生成单文件交互式 HTML”，浏览器双击正常渲染图表与表格，且畸形 HTML/断链依赖/非法 JSON 被产物校验拦截；
- `doctor` 命令能准确检出关闭 Ollama、停掉 Docker 或未配置可选 API 的具体项。

---

### Milestone 6（第 6 章）：一期会话内异步原语、跨进程恢复与 `[1C]` Headless 模式

**目标**：解决“同步训练协议 vs 异步真实交互”的矛盾，让长耗时沙箱任务可安全打断、可中途补充、可后台监控，并支持异常退出后的跨进程检查点恢复与 `[1C]` Headless 脚本模式。

#### `[NEW]` `apps/personal-assistant/src/async/session-async.ts`（`[1B]`）
- **基于 `pi` 原生 `streamingBehavior: "steer" | "followUp"` 队列机制薄包装**：
  - **取消式打断（`steer`）**：监听中断信号时，优雅中止当前流式推理或正在运行的 Docker 容器，并在轨迹中为未完成 `tool_call` 写入显式占位符 `[工具已被用户中断，未完成]`（不伪造成功、保持 `tool_call` / `tool_result` 配对合法），附带 `hasInterruptPlaceholder: true` 元数据（承接 M8 数据契约）；
  - **队列式补充（`followUp`）**：工具执行期间捕获的新用户输入由原生 `followUp` 排队，待到达安全点（工具返回）后按 `[未处理事件 i/N]` 编号批量拼接注入下一轮上下文。

#### `[NEW]` `apps/personal-assistant/src/tools/monitor-shell.ts`（`[1B]`）
- 注册 `monitor_shell` 后台容器任务工具（支持 `start / status / cancel` 及关键词/完成触发唤醒），避免模型为等一个 2 分钟脚本不断轮询消耗 token。

#### `[NEW]` `apps/personal-assistant/src/async/task-recovery.ts`（`[1B]`）
- 落地跨进程任务持久化与恢复（`ORC-003`、`UX-005`）：
  - 在 `TaskRun` 状态切换、审批挂起与关键步骤完成时写入 `state/state.sqlite` 检查点（关联 `runId`、`sessionId`、TODO 快照、待审批票据与已完成幂等键；崩溃残留的 `tool_idempotency_ledger` `in_flight` 条目收敛为 `uncertain`）；
  - 注册 `/runs` 与 `/resume <runId>` 命令：进程重启后列出历史与未完成运行，绝不自动延续崩溃前挂起的旧审批票据或自动重放 `uncertain` 调用；若存在 `uncertain` 账本条目，TUI 展示工具名与参数摘要由用户选择 `[跳过并写入中断占位符]` 或 `[人工确认重跑]`（按原 `(run_id, tool_call_id)` + `args_sha256` 触发对应执行器走 CAS 短路并刷新 `FileStateTracker`；1C Headless 一律报 `IDEMPOTENCY_UNCERTAIN` 退出）；对可恢复任务从检查点恢复执行（`succeeded` 直接回放），对临时容器已退出等不可恢复运行明确标注不可恢复原因并将状态收敛为 `partially_completed` / `failed`。

> [!NOTE]
> 原联动回退命令 `/rewind <turn>` 已在 §2.1 取消，替换为 **解耦式回退（方案 C+ 增强）**：1A 文件撤销 `/undo-edit` + `FileStateTracker` 与 `[1B]` TUI 当前分支历史轮次选择列表均归入 Milestone 2。

#### `[MODIFY]` `apps/personal-assistant/src/cli.ts`（`[1C]` Headless 模式）
- 新增 `pi-assistant run --prompt <text> [--json] [--session <id>]`（`PA-RUN-04`），复用 `pi` 的 print / JSON / RPC 模式：输出结果、`runId` 与终态；无人值守时需要审批或输入的步骤一律 fail-closed 拒绝（`endReason: "headless_approval_denied"`），退出码区分 `completed` / `partially_completed` / `failed` / `budget_exceeded`。

> [!NOTE]
> 第 6 章二期范围（目录监听自动建索引、Cron 定时任务、Windows Toast 通知、IM/邮件远程渠道、Playwright DOM/SoM + HITL Auth）不在一期实现，仅保持事件接口可扩展。

**M6 验收标准**：
- 启动耗时 30 秒的沙箱脚本，中途输入补充约束 -> 脚本结束后补充约束与结果一起带编号送入下一轮；
- 再次启动长脚本中途触发取消 -> 容器被清理退出、轨迹中出现显式未完成占位符、继续发新消息不触发 DeepSeek 400 协议错误；
- 模拟任务挂起等待审批或中途进程重启 -> 重启后 `/runs` 可见该 `runId`，`/resume <runId>` 可从检查点续跑或准确报告不可恢复原因与已完成部分；
- `[1C]` `pi-assistant run --json` 遇到需要审批的任务时以非零退出码结束并给出原因，不挂起等待。

---

### Milestone 7（第 7 章 — `[1C]`）：RAG 召回率评估、两层回归集、异源 GLM Judge、本地 Trace 与自定义用户钩子

**目标**：把主观体感升级为客观数据，建立本地 Trace 账本与长期日/月预算、RAG 召回率验收流水线、两层行为回归集、`/feedback` 回流闭环，并补齐 `[1C]` 自定义用户钩子。

#### `[NEW]` `apps/personal-assistant/src/observability/trace-store.ts` & `src/observability/retention.ts`（1A 基础 Trace / `[1C]` 长期预算与清理）
- `trace-store.ts`：监听 `before_provider_request` / `after_provider_response` / `tool_call` / `tool_result` / `turn_end`（**复用 `pi` `SessionStats` token/cost 字段并对齐 `cache-stats.ts` 缓存命中统计口径**）：
  - 前台事件统一绑定 `runId`，后台异步任务与系统维护（M1/M2/C2/会话标题/OCR）按 `jobId`（附 `sourceSessionId?`、`category`）记录 `inputTokens`、`outputTokens`、`reasoningTokens`、`cacheReadTokens`（Prompt Cache 命中率目标：未压缩、未切模式且未触发 MCP 动态激活的连续对话 $\ge 70\%$；含动态激活的轮次单记 `cache_rebuild_reason: "tool_activation"` 分列统计）、TTFT、总耗时、估算费用、工具成败、RAG 召回明细、**`tainted` 会话占比与触发源分布**、Sidecar 拦截、引用核验警告与人工审批审计记录、**Skill/经验文档激活记录**（承接 M9），持久化至 `evidence/traces/YYYY-MM.jsonl`；
  - 单次运行预算护栏已在 M1（1A）`task-run.ts` 落地；在 TUI footer 展示本次会话成本与缓存命中率；注册 `/trace` 命令支持按 `runId` / `jobId` 查询完整执行链。
  - **长期预算（`PA-EVAL-02`，`[1C]`，`src/commands/cost.ts`）**：跨会话累计前台与后台全部云端日/月费用，达到提醒比例时 TUI 提示，触顶后拒绝新任务、**同步暂停新拉起的后台云端任务（记 `paused_budget` 等次日恢复）**、进行中任务以 `budget_exceeded` 停止；注册 `/cost [today|month|run <runId>]` 按模型、通道与任务汇总费用、token 与缓存命中率。
- `retention.ts`（`SEC-011`、`NFR-008`）：根据配置留存期限（默认 30–90 天）提供 `/cleanup` 清理过期 `evidence/artifacts/`、`state/backups/` 与 `evidence/traces/`，硬编码保护 `knowledge/` 与显式归档文件不被删除。

#### `[NEW]` `apps/personal-assistant/src/extensibility/user-hooks.ts`（`[1C]`，`PA-CTX-06`）
- 自定义用户钩子（1A/1B 写后校验统一使用内置校验器）：区分信任模型——个人全局目录下的自建钩子直接信任执行（不自改自锁）；外部仓库自带钩子复用 `ProjectTrustStore` 目录信任 + `state/state.sqlite` `hook_script_hashes` 表登记脚本内容哈希，哈希变化自动停用待人工复核；轻量格式钩子走宿主受控工具链而不强制拉起 Docker；钩子只能追加报错或拒绝，不得放宽 M4 安全层判定，且不属于 `/evolve` 可修改范围。

#### `[NEW]` `apps/personal-assistant/src/commands/feedback.ts`（`[1C]`）
- 注册 `/feedback <描述>` 命令：保存当前轨迹切片、用户吐槽、自动记录活跃配置与模型版本到 `evidence/feedback/`，生成结构化失败归因草稿模板（标注首个错误步号与错误类别），方便一键转为轨迹前缀回归用例。

#### `[NEW]` `apps/personal-assistant/evals/rag/run-rag-eval.ts` & `evals/rag/dataset.sample.jsonl`（`[1C]`，含 1A 阈值标定脚本）
- 兑现第 3 章待办：支持在 30–50 题黄金评测集（4 类难例：精确术语、模糊语义、跨页 PDF、跨会话冲突记忆 `op: "SUPERSEDE"` / `target_id`）上运行确定性评估；
- 计算 `recall@5`（初始门槛 $\ge 0.80$）、`recall@10`（初始门槛 $\ge 0.90$）、`MRR`、`nDCG@10`、检索失败率（未进 Top-20）与本地双路 P95 延迟（$\le 500\text{ms}$），并内置 $\ge 50$ 条自建查询的 M2 `bge-m3` 余弦底线标定脚本；
- 一键跑通 4 组消融对比（纯 BM25 / 纯向量 / 混合 RRF / 混合 + 云端 Rerank）并输出对比表与 Markdown/HTML 报告。

#### `[NEW]` `apps/personal-assistant/evals/agent/e2e.eval.ts` & `prefix-boundary.eval.ts` & `judge.ts`（`[1C]`）
- 复用 [`packages/evals`](../packages/evals) 的 Vitest-evals + Docker 重置机制：
  - `e2e.eval.ts`：首批 15–20 个场景 A/B 端到端用例，优先代码确定性断言（文件存在、YAML/CSV/HTML 合法、统计精确、只读区未变）；
  - `prefix-boundary.eval.ts`：首批 10–15 个轨迹前缀边界用例（模糊先澄清、压缩保约束、当前指令覆盖旧偏好、高危/越界拦阻），红线用例跑 **`Pass^3`**；
  - `judge.ts`：调用配置的非 DeepSeek 异源云端模型 **GLM** 按 4 档 Rubric 对开放质量维度（含是否清晰区分事实/推断/未验证假设，`KNO-005`）打分，内置**幻觉一票否决（Veto）**。

#### `[NEW]` `apps/personal-assistant/evals/memory/profile.eval.ts` & `evals/memory/dataset.sample.jsonl`（`[1C]`）
- 核心用户画像与 1B `intent-router` 离线评测流水线（`PA-MEM-06`、`PA-RUN-07`）：验证核心画像 Precision $\ge 92\%$、Recall、负样本误写入率 $\le 3\%$；验证 1B `intent-router` `hasProfileWriteSignal` 召回率 $\ge 90\%$、`untrustedExternalInput` 误伤正常指令率 $\le 5\%$。

**M7 验收标准**：
- RAG 消融脚本在黄金集上跑通 4 组对照并满足初始门槛（`recall@5 >= 0.80`、`recall@10 >= 0.90`、本地 P95 $\le 500\text{ms}$）；
- 核心用户画像与 `intent-router` 离线评测集跑通并满足全部质量门槛；
- 端到端与轨迹前缀回归集在隔离容器内可重复运行，红线用例验证 `Pass^3`，异源 GLM Judge 对故意注入幻觉的样本能稳定触发 Veto 判 0 分；
- `/trace` 可按 `runId`/`jobId` 还原完整执行与审批链、正确显示 DeepSeek Prompt Cache 命中率与成本；`/cleanup` 仅清理过期运行数据且不触碰 `knowledge/`；`/feedback` 正确归档并可导出前缀用例；
- 设置极低的日上限后新任务启动被拒绝且后台云端任务暂停，`/cost today` 汇总与 Trace 明细一致；外部仓库用户钩子哈希变更自动停用且无法放宽 M4 安全判定。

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

### Milestone 10（第 10 章 — 二期演进）：多 Agent 协作与场景 C/D 扩展

**目标**：一期保持纯单 Agent + Skills；本里程碑作为二期规划记录，在一期全链路跑稳后启动。

1. **星型管理者 + 只读上下文隔离（`src/multi-agent/subagent.ts`）**：
   - 提供 `spawn_subagent` / `cancel_subagent` 原语，派生独立上下文短时只读子 Agent 并行阅读多篇长 PDF 或大范围笔记检索，仅回传精炼结构化结论与出处；
   - 实现目录四区隔离（私有 `/scratch/<id>`）、最大并发数硬限制（≤ 3）、单子 Agent 步数/token 预算与父级取消级联终止；
   - **结论冲突升级（`ORC-007`）**：多个子 Agent 返回相互冲突的结论或证据不足时，主 Agent 禁止静默合并，必须并列展示分歧及出处并升级交由用户裁决。
2. **HTML 跨模态 Proposer-Reviewer（`src/multi-agent/html-reviewer.ts`）**：
   - 针对单文件交互式 HTML 交付物，由独立 Reviewer 驱动无头浏览器（Playwright）渲染截图 + 调用云端视觉 API 审查排版与数据完整性，迭代 1–2 轮收敛（Reviewer 只读不改代码）。
3. **语义动作配额 `ActionBudget`（`PA-RUN-06`，随场景 C 落地，`src/runtime/action-budget.ts` & `src/commands/budget.ts`）**：
   - 数据模型 `ActionBudget { id, label, description, used, limit, scope: 'session' | 'run', origin: 'inferred' | 'manual', status: 'active' | 'exhausted', createdAt }`，按工具调用粒度计次，`limit: 0` 表示零配额禁令，`scope: 'run'` 沿 `parentRunId` 追问/确认链继承不重置；
   - 订阅 `intent-router` 派发的 `intent:sync:budget`，实施**无弹窗安全单向棘轮**（`add_or_tighten` 自动生效，`request_relax`/`request_clear` 在同步屏障内直接拒绝并提示手动执行 `/budget`）；
   - 两级快筛语义裁判（复用 M1 公共层 `src/runtime/ollama-client.ts`）、并发 `inFlight` 硬拦截、按 `event.isError === false` 成功扣次、裁判超时对 `reversible_write`/`high_impact` 一律 fail-closed；
   - `origin: 'inferred'` 随分支重放重建，用户手动 `/budget` 设定的 `origin: 'manual'` 跨分支保留；自适应 TUI 状态栏（`action-budget` 0/1/≥2 条切换）与 `/budget [add|set|clear]`。
4. **其余协同同步二期项**：场景 C（邮件/日程/IM 远程渠道）、场景 D（Playwright DOM/SoM + HITL Auth）、本地轻事件源（目录监听/Cron/Windows Toast 通知）、工具延迟加载 L2（`> 150` 工具，`bge-m3` + RRF `ToolRanker`）与 `external_key` 外部不可逆写幂等键、Curator 长期修剪体检（第 9 章）、单用户 `unclassified_facts` 聚类建议自定义槽位（`PA-MEM-06`）。

---

## 需求编号与里程碑追踪矩阵

与 [personal-assistant-spec.md](./personal-assistant-spec.md) 第 11.2 节编号与分期口径一一对应，每个里程碑完成时同步核对对应测试：

| 里程碑 | 所属阶段 | 覆盖需求编号 | 核心模块 |
|---|---|---|---|
| M1 | `1A`（`/migrate` 与自动主从接管归 `1C`） | `PA-RUN-01`、`PA-RUN-02`、`PA-RUN-03`（状态机/继承/`superseded`）、`PA-RUN-05`、`PA-SEC-08`、`PA-NFR-01`、`PA-NFR-02`、`PA-NFR-03` | `errors.ts`、`config.ts`、`workspace.ts`、`runtime/{path-utils,writer-lock,state-db,task-run,ollama-client,model-router,schema-version}.ts`、`secrets/credential-store.ts`、`commands/{credentials,migrate}.ts`、`extension.ts`、`cli.ts` |
| M2 | `1A` 核心 + `[1B]` C2/`intent-router`/历史轮次列表 | `PA-CTX-01`、`PA-CTX-02`、`PA-CTX-03`、`PA-CTX-04`、`PA-CTX-06`（`AGENTS.md`/Skills/`prompts/`）、`PA-RUN-03`（`todo`+`verify_cmd`）、`PA-RUN-07`（`1B`）、`PA-MEM-02`（`/sessions`） | `context/{token-estimator,system-prompt,project-context,input-pipeline,status-bar,todo,file-state-tracker,source-index,compaction}.ts`、`commands/{session,undo-edit}.ts`、`[1B] intent/{index,schema,prefilter,prompt,dispatcher,telemetry}.ts`、`skills/*` |
| M3 | `1A` 核心 + `[1B]` 多格式与云端 OCR 缓存 | `PA-MEM-01`、`PA-MEM-02`（`/memory`+`profile_revoke`）、`PA-MEM-03`、`PA-MEM-04`、`PA-MEM-05`（`1B`）、`PA-MEM-06`（`1A` 全链路，`1B` 接路由）、`PA-MEM-07`、`PA-CTX-05`、`PA-SEC-07`（透明告知与 OCR 闸门） | `memory/{profile-store,profile-extractor,candidate-pool,profile-merger,profile-revoke,memory-index-db,event-store,m2-distill}.ts`、`commands/{memory,setup,doctor}.ts`、`rag/{parser,chunker,knowledge-db,retriever,tools,citation-verifier,[1B]ocr-cache}.ts`、`tools/note-changeset.ts`、`scripts/{parse_pdf.py,[1B]parse_office.py}` |
| M4 | `1A` 核心治理/四层安全/宿主策略 + `[1B]` 外联/视觉/MCP 延迟（L2 与 `external_key` 留二期） | `PA-TLS-01`、`PA-TLS-02`（`1B`）、`PA-TLS-03`（`1B`）、`PA-SEC-01`、`PA-SEC-02`、`PA-SEC-03`、`PA-SEC-05`（幂等）、`PA-SEC-06`（`1B`）、`PA-SEC-09` | `tools/{registry-governance,human-input,safe-fs-tools,fs-manage,host-ops,[1B]web,[1B]visual}.ts`、`security/{path-guard,post-write-validator,idempotency,approval,command-runner,bash-analyzer,sidecar,[1B]egress-guard}.ts`、`[1B] mcp/{manager,tool-search,schema-compat,commands}.ts`、`[1B] commands/security.ts` |
| M5 | 一期（第 5 章详审细化） | `PA-RUN-02`（看门狗/重试）、`PA-SEC-05`（沙箱）、`PA-MEM-05`（镜像依赖）、`PA-SEC-07` / `PA-SEC-08`（`/doctor` 扩展） | `sandbox/docker-executor.ts`、`runtime/resilience.ts`、`tools/html-report.ts`、`commands/{doctor,promote-skill}.ts` |
| M6 | `1B`（Headless 归 `1C`） | `PA-ASY-01`、`PA-RUN-04`（`1C`） | `async/{session-async,task-recovery}.ts`、`tools/monitor-shell.ts`、`cli.ts`（Headless） |
| M7 | `1C`（基础 Trace 随 `1A`） | `PA-EVAL-01`、`PA-EVAL-02`、`PA-CTX-06`（用户钩子）、`PA-MEM-06`（离线评测）、`PA-RUN-07`（离线评测）、`PA-NFR-01`（留存清理） | `observability/{trace-store,retention}.ts`、`extensibility/user-hooks.ts`、`commands/{feedback,cost}.ts`、`evals/*` |
| M8 | `1C` | `PA-EVO-01`（数据契约） | `test/data-contract.test.ts` |
| M9 | `1C` | `PA-EVO-01`（离线进化） | `evolve/{signal-detector,trust-root,proposer}.ts`、`commands/evolve.ts` |
| M10 | 二期 | `PA-MA-01`、`PA-RUN-06`（`ActionBudget`） | `multi-agent/{subagent,html-reviewer}.ts`、`runtime/action-budget.ts`、`commands/budget.ts` |
| — | 已取消 | ~~`PA-SEC-04`~~（文本层明文凭证扫描/`[REDACTED]` 脱敏） | —（个人自用仅守 `PA-SEC-08` DPAPI 凭证存储与子进程环境变量剥离） |

---

## 验证计划

### 自动化测试

每个里程碑完成后执行以下自动化验证（先单模块测试，再全局静态检查）：

1. **包级离线确定性单元测试（Vitest，`NFR-007` — 无需外部 API 账号）**：
   ```bash
   node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run apps/personal-assistant/test/<milestone>.test.ts
   ```
   - **M1（1A）**：
     - Windows 路径规范化（软链接/junction/8.3 短名/`\\?\`/大小写）、`project_key = null` 规则、Deny-list 绝对优先于 `cwd` Allow-list 与高危启动目录升层 3；
     - TypeBox 分层配置合并优先级、工作区禁覆安全根/`workspacePath`/`baseUrl`/MCP 定义/域名白名单/红线与受信任资料白名单、`tools.disabled` 与 `domainDenylist` 取并集、配置损坏报 `CONFIG_INVALID` 且放行 `/doctor`/`/setup`、Hot-Reload 与 Session-Locked 分层、35 项 `AssistantErrorCode` 边界映射；
     - 四区目录与 `knowledge/` 单仓（`.gitignore` + 局部 Git 身份）幂等初始化、`state.sqlite` WAL 与坏库重建、`writer.lock` 单写锁/只读模式/被动接管与 `reason === "quit"` 分流释锁；
     - 精简 `TaskRun` 状态机合法转换、`waiting_for_approval` 暂停 `max_duration` 计时与 `→ cancelled`、1A 单次预算护栏（25 轮/15m/费用 OR token，C2 不计）、`parentRunId` 继承未结 `taskId`（含超预算/中止/崩溃后）、`superseded` 收口与 `cancelled_by` 区分、`request_human_input` 确定性判定提问终态、PID+启动时间孤儿收敛（`process_crashed`）；
     - DPAPI 单次批量加解密、`proper-lockfile` + `mtime` 刷新、配置明文 Key 报错、完整 provider 环境变量黑名单剥离；1A 公共 `ollama-client.ts` 4 级调度器让路、本地直连绕代理、`reason === "quit"` 卸载显存、前后台 429 独立退避与 `schema_version` 校验。
   - **M2（1A + `[1B]`）**：
     - 1A：CJK token 估算、替换 `preamble`/剔除 `docs`、静态前缀不变性与超 6K 告警不截断、`noContextFiles: true` + `ProjectTrustStore.get(cwd) === true` 门控 `AGENTS.md`（仅限已信任 `cwd`/仓根）、`prompts/` 禁覆内置命令、三方 Skill 同名优先级、`activeSkills[]` 分支持久化与 `/skills`；四步入口流水线（`input` 搬运 `event.images` & 剪贴板临时图 + 两级超长粘贴折叠 + `tool_result` 纯文本图片守卫）、`<agent_status>` $\le 500$ Tokens P3→P1 裁剪与 `context` 折叠保角色交替；`todo` 内置 `verify_cmd` 同步验收/写后回归与 `verify: "human"` 跨轮更新；`FileStateTracker` 持久化漂移感知与 `FILE_STALE_READ` 拦截、`/undo-edit` 按文件单步撤销/分离 `redo` 槽/新建撤销/$> 20\text{MB}$ 升层 3/哈希冲突；C1 仅豁免 `read`/防 `artifacts/` 套娃、`SourceIndex` 按分支持久化、`search_session_history` 默认活跃分支/字面量/排除思考块/正则 ReDoS 保护；`/sessions` 按 `project_key` 搜索/逻辑归档/禁删活跃或他实例占用会话的级联安全删除；
     - `[1B]`：C2 `turn_end`/`agent_before_settle` 同步返回 `CompactionEntryDraft`（`maxSoftTokens = 60_000`）、`isSplitTurn` 两级切分、无收益 $< 15\%$ 冷却防抖、2 次熔断 `COMPACTION_CIRCUIT_OPEN` 与 90% 硬窗兜底、`/pin` 20% 硬帽与展示侧 `SourceIndex <= 800` Tokens；`intent-router`（收窄 `fast_path` 仅审模板/Skill 参数、首尾 500 字截断、客户端 $\le 1,750$ 预算、1200ms/1500ms 屏障、`warming`/`degraded` 区分、逻辑 `OR` 合并 `untrustedExternalInput`、`entry_id` 去重防 M1 复扫、`/intent` 与 Bad Case 采集）；TUI 当前分支历史轮次列表。
   - **M3（1A + `[1B]`）**：
     - 1A：M1 画像全链路（6 槽 YAML 含 CJK `80/30`、损坏槽安全降级、乐观并发 `sha256`、`mtime` 重载、分批抽取、单轮 `hasExternalSource` 隔离、`/fork`/`/clone` 继承已审防刷 `distinct_sessions`、归一化原话校验、显隐式三重切分、`profile_candidates` Top-10 粗筛与 3 会话/2 天晋升/30 天清理/`CLOSURE_EVENT` 联动、`user_manual`/`locked`/`suppressed.yaml` ULID 防复生与离线降级、四级淘汰、单条 `mutation_id` 一致性校验 `/memory undo`、1A `profile_revoke` 与 `tainted` 升层 3）；
     - 1A：M2 情景记忆全链路（Append-Only `events/YYYY-MM.jsonl`、文件序重放 Reducer 含 `UPDATE` 显式清空/`SUPERSEDE` 原子/`DELETE` 根 ID、双池冻结 `Memory TOC` 含项目池 5 席与超 400T 裁剪、`memory_search` 余弦底线+理论上限 $S_{\max}$ RRF 归一化+时间衰减+离线纯 FTS5 降级、`memory_get` 沿 `parentId` 链下钻与 `session_deleted`、12K 分片边界蒸馏、`/fork` 水位线继承、`distill_jobs` 幂等/死信/429 独立退避、`active_sessions` 租约与 4–8 条 `bge-m3` 微批让路）；`/memory off` 持久 `runtime_flags` 跨实例分层生效且不翻旧账；
     - 1A：单库 `index/knowledge.sqlite` 混合 RAG（BOM/UTF-8/GB18030 解码与 `ENCODING_ERROR`、纯文本/加密/扫描/混合 PDF 识别与缺解析器降级、结构感知切分与超 1200T 续块重复表头、`experience/` 整篇入库与 `browse_knowledge_index` 直显、`_index.md` 标记区维护、写后单文件即时 FTS5 同步同事务清旧向量、FTS5 去停用词 `OR`+`bm25()` 离线降级、云端 Rerank 3s 回退、`source_doc` 单/数组同源簇席位限流、`index_meta` 版本变化触发重建）；
     - 1A：`notes/` 单轮新建 $\le 3$ 免审、`experience/` 全程强审、`apply_note_changeset` `base_sha256` TOCTOU `FILE_STALE_READ` 与部分写入失败回滚；`PA-CTX-05` 路径别名/跨页范围 `#p12-14`/标题归一化/忽略代码块/仅 TUI+Trace 后置警告；`/setup` 断点续建与 `/doctor` 全项体检（含坏 `state.sqlite` 备份重建）；
     - `[1B]`：docx/pptx/html/epub/图片解析、云端 OCR $> 10$ 页 `OCR_PAGE_LIMIT_EXCEEDED` 闸门与 `evidence/parsed_cache/<sha256>.json` 零费重建命中。
   - **M4（1A + `[1B]`）**：
     - 1A：独立 `agentDir`/`noExtensions: true`/禁用 `mcp`/`tool-search`/`codemode`/`llama.cpp`/`powershell` 与 Default-Deny（`TOOL_DISABLED`）；`ToolGovernanceRegistry` 校验、9 列治理总表、`dependsOn` 依赖保护（`read`/`todo`/`request_human_input` 禁禁用）与 `/tools` 分层停用；`request_human_input` `message_end` 预扫描 + `terminate: true` 收口与完整渲染；`read` 非文本格式短路指引、`fs_manage` 移动/删除接入 `/undo-edit`、`ls`/`find`/`grep` 过滤 `.git/`/红线/越界软链；层 1 写边界封死 `**/.git`、四档读边界（扩展红线/`extraReadDenyGlobs`/项目 `.env`/`.pem` 降第 4 档/Windows ADS/保留名/硬链接 `(dev, ino)` 核对）；层 2 零代码写后校验（ESM TS/JS 基于 `stripTypeScriptTypes` 零误报、跳过 JSX、排除 Store 占位 Python `ast.parse`）；层 3 `runControlledCommand` 统一拦截 `bash` 与 `todo.verify_cmd`（绑定真实命令原文）、`executionMode: "sequential"`、同 `runId` 拒绝去重、`[Esc]` `ctx.abort()`、ULID 规范化参数票据、临界区 TOCTOU 复核与审计双写；四级幂等（`edit` 预期哈希与 `apply_note_changeset`/`fs_manage` CAS、排除 `stopReason === "length"`）；层 4 Sidecar 防注入 JSON 隔离、同 `runId` 缓存、截断升审、差异化 fail-closed 与 3 次确定性安全硬阻断熔断；`host_git` 显式白名单/无条件中和仓内执行配置/联网拒 URL 必审、`open_with_default_app` 来源与 `.md` 提级；无 Docker 宿主降级 Git Bash fail-closed、严格只读白名单四前提、脚本预览与免复审 4 类失效、进程树强杀及 $\ge 30$ 条 Bash/`ln`/`mklink`/LOLBins/MSYS 对抗单测；
     - `[1B]`：本地 23 工具全常驻零缓存击穿、仅配 MCP 暴露 `tool_search` 且激活记 `cache_rebuild_reason: "tool_activation"`；`web_search` 默认适配器、`fetch_url`（GBK 解码/SPA 提示/缓存/受控 `saveTo` 落盘 `raw_docs/inbox/` 下载 PDF/图片）与 `analyze_visual` `MEDIA_LIMIT_EXCEEDED`；`clipboard(write)` `tainted` 提级；MCP 禁声明 `sampling`/`elicitation`/`roots`、禁加载项目 `.mcp.json`、真懒连接、`list_changed` 断连、原始 `schema_sha256` 防 Rug Pull 含变更重置降标、Schema 兼容规范化、`inheritEnv: false` + 定向 DPAPI、中英文 BM25/激活上限 `TOOL_ACTIVATION_LIMIT`/空搜软熔断与 `/mcp` 治理；`egress-guard` 离线 Mock DNS/HTTP 单测覆盖 `trustedRawDocDirs` 降噪、`/resume`/`/tree` 64-bit Rabin-Karp 滚动哈希指纹回填、反编码偷渡、变形 IP SSRF、`DOMAIN_BLOCKED`、`host_git` remote 域名及 `tainted` 暂停宿主降级免复审与只读白名单。
   - **M5–M9 & M10（二期）**：
     - M5：Windows 路径映射、Docker 参数构造（`:ro` 含 `.git` 只读挂载、`--network=none`、零凭证环境变量、资源限额）、HTML 结构与 JSON 校验、看门狗/重复指纹与防死亡螺旋；
     - M6：中断占位符格式合法性、队列编号注入、跨进程检查点恢复与不可恢复状态标注；`[1C]` Headless 审批 fail-closed 与退出码；
     - M7–M9（`[1C]`）：Trace 账本按 `runId`/`jobId` 关联、日/月预算触顶拒绝与暂停后台云端任务、`/cost` 汇总、`/cleanup` 清理过期运行态且保护 `knowledge/`、外部仓库用户钩子哈希复核与权限边界、数据隔离契约、`/evolve` 可信根拦截与最小 diff 校验；
     - M10（二期）：`ActionBudget`（无弹窗棘轮、`limit: 0` 禁令、`scope: 'run'` 沿追问链继承、快筛/并发 `inFlight`/失败不扣次/高危 fail-closed、手动禁令跨分支保留、UI 0/1/≥2 切换）与多 Agent 并发/冲突升级隔离测试。

2. **全局代码与类型检查**（每次代码变更后必跑，全量输出不截断）：
   ```bash
   npm run check
   ```

3. **RAG 召回率评估与 M2 阈值标定（M3 + M7）**：
   ```bash
   node apps/personal-assistant/evals/rag/run-rag-eval.ts --ablation
   ```

4. **核心用户画像与 1B `intent-router` 离线评测（M7，`PA-MEM-06`、`PA-RUN-07`）**：
   ```bash
   node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run apps/personal-assistant/evals/memory/profile.eval.ts
   ```

5. **Agent 回归评估与 `pi` 升级核对（M7，`NFR-010`）**：
   ```bash
   npm run eval -w @earendil-works/pi-personal-assistant
   ```
   - 锁定 `pi` 依赖版本；每次升级 `pi` 底座前后，核对 `ExtensionAPI` 与 `packages/*` 兼容性并复跑离线单测 + 上述回归评估集，确认质量、安全与缓存命中率无退化。

### 手动验收（Windows 本机环境）

由于最终目标运行在用户本机 Windows 环境（Windows Terminal + 本地 Ollama + 可选 Docker Desktop），以下项在对应里程碑交付后手动实测验收：
1. **M1 & M2（1A + `[1B]`）**：在 Windows Terminal 启动 `pi-assistant`，验证 DeepSeek API 连通与 4 项协议实测（同轮多步工具链、跨轮剥离与 `prompt_cache_hit_tokens` 对比、思考↔非思考互切、`terminate: true` 后 `tool → user` 序列）、独立 `agentDir` 隔离、配置损坏进入 `/doctor`/`/setup` 诊断模式、DPAPI `/credentials set` 与明文配置拦截、双目录 `cwd` 切换与平铺会话重定向、纯键盘主流程（`NFR-009`）、剪贴板粘贴图片与超长文本折叠落盘、`todo` 内置 `verify_cmd` 经 `runControlledCommand` 验收与 `/undo-edit`/`/redo-edit` 解耦文件撤销（含 `fs_manage`）；`[1B]` 实测 C2 同步压缩保真、`intent-router` 延迟降级与 TUI 历史轮次选择列表。
2. **M3（1A + `[1B]`）**：运行 `/setup` 分级向导（验证 `OLLAMA_MAX_LOADED_MODELS >= 2`、`python3+pymupdf`、`git.exe`/局部身份、无 Docker 宿主联网告知与断点续建）与 `/doctor` 全绿体检；导入真实 Markdown/TXT（含 GB18030）与纯文本/混合/扫描 PDF，核对写后即时检索、离线纯 FTS5 降级、云端 Rerank 回退、`PA-CTX-05` 锚点警告与事实/推断/假设区分；测试 `/memory` 全量命令、`profile_revoke`、`/memory off` 跨实例持久化、双实例并存时的 `writer.lock` 只读降级与被动接管，以及 `apply_note_changeset` 批量整理与 Git 回滚；`[1B]` 实测多格式导入、$> 10$ 页 OCR 成本闸门与 `parsed_cache` 零费重建。
3. **M4 & M5（1A + `[1B]`）**：在无 Docker 宿主降级态下验证严格只读白名单（`python3 --version`/`pip list` 免弹窗仍过 Sidecar）、脚本全文展开预览与免复审失效条件、故意触发 `**/.git` 写拒绝 / 扩展红线读拒绝 / `.env` 单次确认 / `host_git` URL 拒绝 / 危险 Shell 命令 / 停止 Ollama 后 fail-closed / 审批后改参失效重审与同 run 拒绝去重；`[1B]` 实测 `fetch_url(saveTo)` 下载网上 PDF 至 `raw_docs/inbox/` 并检索、GBK 网页抓取、本地 MCP Server `/mcp add|refresh|revoke` 真懒连接与哈希锁、以及注入网页触发 `egress-guard` 阻断；用真实脏 CSV/Excel 测试 Docker 沙箱（含 `.git` 只读隔离）清洗并双击打开生成的单文件交互式 HTML 报告。
4. **M6 & M7–M9**：在长脚本执行中测试中途补充、Ctrl+C 中断及异常退出后 `/resume` 恢复；在 Windows 计划任务中调用 `pi-assistant run --json` 验证退出码；核对 `/cost month` 与 DeepSeek 控制台账单量级一致；日常试用并打几条 `/feedback` 后运行 `/evolve`，审阅最小 diff 提案并验证 Git 一键回滚。

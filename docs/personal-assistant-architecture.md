# 个人智能体助理架构与时序设计图（第 1–3 章）

本文档基于 [personal-assistant-spec.md](./personal-assistant-spec.md) 第 0–3 章定稿规格绘制，采用工程落地与评审视角，覆盖 **一期完整态（`1A` 核心可用闭环 + `[1B]` 体验增强）**；`[1C]` 与 `[二期]` 仅在对应位置标注扩展挂点，不展开内部流程。

## 图例与约定

- **阶段标识**：未加前缀的节点/路径属于 **`1A` 核心基线**；标注 `[1B]` 及虚线边框/虚线箭头表示 **`1B` 增量能力**；标注 `[1C挂点]` / `[二期挂点]` 表示预留扩展接口。
- **线条语义**：架构图中实线 `-->` 表示同步调用、主数据流或硬控制流，虚线 `-.->` 表示异步旁路、降级回退、可选通道或 `[1B]` 增强路径；时序图中 `->>` 表示同步请求/调用，`-->>` 表示返回、异步派发或降级路径。
- **标签转义说明**：为兼容 GitHub / WebStorm / VS Code / Obsidian 的 Mermaid DOMPurify 严格模式，图内 XML 区块名（如 `<agent_status>`、`<user_profile>`、`<memory_toc>`、`<pinned_requirements>`）与路径占位符统一写成 `agent_status`、`user_profile`、`{session}` 等形式，避免被误识别为 HTML 标签而隐藏。
- **文档结构**：
  1. 架构图（3 张）：系统分层总架构、第 2 章上下文内存布局与 KV Cache 冻结边界、第 3 章记忆与混合 RAG 数据流架构。
  2. 行为状态机（1 张）：第 1 章 §1.4 精简 `TaskRun` 状态机与完成口径。
  3. 时序图（4 张）：启动初始化与 `session_start` 冻结、单轮前台主对话闭环、后台异步记忆与 4 级调度同步、笔记 Changeset 审批与外部 `/undo-edit` 撤销。

---

## 一、架构图

### 1. 系统分层总架构图（第 1–3 章全貌）

展示 Windows 本机常驻形态下 `pi` 底座零侵入复用、助理扩展层核心子系统、8GB 显存模型调度拓扑，以及双目录工作模型与四区存储边界。

```mermaid
flowchart TB
    classDef base fill:#eef2f7,stroke:#4a607a,color:#111
    classDef core1a fill:#e8f4fd,stroke:#1f6fb2,color:#111
    classDef enh1b fill:#fff4e5,stroke:#c77700,stroke-dasharray:5 5,color:#111
    classDef storage fill:#edf7ed,stroke:#2e7d32,color:#111
    classDef sec fill:#fdecea,stroke:#c62828,color:#111
    classDef model fill:#f3e8fd,stroke:#6a1b9a,color:#111

    subgraph L1["1. 交互入口与 pi 底座层（packages/* 零侵入只读复用）"]
        TUI["Windows Terminal / pi TUI 纯文字入口<br/>复用原命令 + 新增 /setup /doctor /sessions<br/>/memory /undo-edit /pin /reindex 等"]:::base
        PiCore["pi 核心底座 (coding-agent / agent-core / ai / tui)<br/>ReAct 循环 | ModelRegistry | RetrySettings<br/>ProjectTrustStore | JSONL 树 | ExtensionAPI"]:::base
        TUI --> PiCore
    end

    subgraph Ch1["2A. Ch1 运行底座、配置与治理"]
        CfgSec["配置校验与安全基线<br/>TypeBox 分层配置 | DPAPI 凭证与环境剥离<br/>/setup /doctor | 无 Docker 宿主受控降级"]:::core1a
        RunGuard["TaskRun 状态机与路径边界<br/>1A 预算(25轮/15m/费用或token) | todo+verify_cmd<br/>双目录 Deny-list | FileStateTracker | /undo-edit"]:::sec
        CfgSec ~~~ RunGuard
    end

    subgraph Ch2["2B. Ch2 上下文工程与两层压缩"]
        PrefixCtx["静态前缀与四步入口流水线<br/>静态前缀 ≤6K | ProjectTrustStore 门控 AGENTS.md<br/>input 落盘 | agent_status ≤500T | C1 写时落盘"]:::core1a
        Intent1B["[1B] intent-router 同步屏障<br/>≤1500ms (1200ms 超时) | untrusted 合并<br/>异步旁路 intent:async:memory_write"]:::enh1b
        C2Comp["[1B] C2 任务感知摘要 & 扩展挂点<br/>双门限 60K | /pin ≤20% | SourceIndex ≤800T<br/>(1A 原生 overflow 兜底 | 1C/二期挂点)"]:::enh1b
        PrefixCtx -.-> Intent1B
        Intent1B ~~~ C2Comp
    end

    subgraph Ch3["2C. Ch3 长期记忆、混合 RAG 与变更审批"]
        Mem12["M1 核心画像与 M2 情景记忆<br/>6槽 YAML+suppressed | Append-Only JSONL<br/>文件序 Reducer | Memory TOC | distill_jobs"]:::core1a
        RAGPipe["单库混合 RAG 与程序记忆<br/>1A MD/TXT/PDF + [1B] 多格式与 OCR 缓存<br/>FTS5 + sqlite-vec + RRF | PA-CTX-05 锚点校验"]:::core1a
        Approve["笔记/经验审批与单仓 Git<br/>notes 新建 ≤3 免审 | experience 全程强审<br/>apply_note_changeset (TOCTOU+回滚)"]:::core1a
        Mem12 ~~~ RAGPipe
        RAGPipe ~~~ Approve
    end

    subgraph Storage["3A. 双目录工作模型与四区存储边界"]
        SysCwd["系统区 & 外部受控目录 cwd<br/>APPDATA/pi-assistant & trust.json (模型 Deny)<br/>外部 cwd: FileStateTracker + backups (≤20MB)"]:::sec
        WSContent["主工作区: evidence/ & knowledge/<br/>1. evidence/: Git外 只增不改 (模型只读)<br/>2. knowledge/: 唯一真相源 单 Git 仓 main"]:::storage
        WSRuntime["主工作区: state/ & index/ (模型 Deny)<br/>3. state/: writer.lock | state.sqlite | backups/<br/>4. index/: knowledge & memory_index (可重建)"]:::storage
    end

    subgraph Models["3B. 模型拓扑与 4 级调度层（8GB 显存 ≤4.5GB）"]
        Ollama["本地 Ollama 直连 (ollama-client.ts 绕代理)<br/>qwen3-4b: P1 Sidecar(3s) / P2 [1B]intent(1.2s)<br/>bge-m3: P3 前台检索 / P4 后台微批(4-8条)"]:::model
        CloudModel["云端模型通道 (按需走代理隔离)<br/>DeepSeek 主决策(思考) & 异步非思考(让路+429)<br/>第三方 Rerank(3s回退) | [1B] 视觉OCR/联网"]:::model
    end

    PiCore --> CfgSec
    PiCore --> PrefixCtx
    PiCore --> Mem12

    CfgSec --> SysCwd
    RunGuard --> SysCwd
    RunGuard --> WSRuntime

    PrefixCtx --> WSContent
    PrefixCtx --> CloudModel
    Intent1B -.-> Ollama
    C2Comp -.-> CloudModel

    Mem12 --> WSContent
    Mem12 --> WSRuntime
    Mem12 -.-> CloudModel
    RAGPipe --> WSRuntime
    RAGPipe --> Ollama
    RAGPipe -.-> CloudModel
    Approve --> WSContent
    Approve --> WSRuntime
```

**分层核心细节速查（总架构）**：

| 分层 / 区域 | 核心组成与硬约束 |
| :--- | :--- |
| **入口与底座** | 复用 `/thinking` `/model` `/tree` `/fork` `/clone` `/resume` `/compact` `/trust` `/skill`；新增 `/setup` `/doctor` `/sessions` `/skills` `/undo-edit` `/pin` `/memory` `/reindex` `/credentials`；`DefaultResourceLoader(noContextFiles: true)` 关闭默认祖先递归。 |
| **Ch1 运行治理** | 配置优先级 `内置 -> 全局 -> 工作区(禁覆安全根/baseUrl) -> CLI`；`Hot-Reload` 即时层与 `Session-Locked` 冻结层分离；`PA-SEC-08` 环境变量剥离；PID+启动时间孤儿收敛；高危 `cwd` 降级层 3。 |
| **Ch2 上下文** | `activeSkills[]` LRU ≤5 分支持久化；`C1` 写时落盘（`>8KB/200行`，仅豁免 `read`）+ `search_session_history`；`[1C挂点]` 自定义用户钩子 `PA-CTX-06`；`[二期挂点]` `ActionBudget` `PA-RUN-06`。 |
| **Ch3 记忆与 RAG** | M1 候选池 Top-10 / 3 会话且 ≥2 天晋升，`/memory undo` 20 条逆向链，1A `profile_revoke` 只删不写；1A 纯文本 PDF 用 `python3+pymupdf`，`experience/` 整篇入库；`[1B]` 多格式（DOCX/PPTX/HTML/EPUB/图）+ 云端 OCR（≤10 页闸门）+ `parsed_cache` 按 `sha256` 复用。 |
| **模型调度拓扑** | Ollama 配置 `OLLAMA_MAX_LOADED_MODELS>=2`、`keep_alive: 30m`；`qwen3-4b` 固定 `think: false, num_ctx: 2048`；DeepSeek 主决策默认思考模式（`RetrySettings` 3 次退避），异步非思考通道执行 M1/M2/`[1B]`C2/标题。 |
| **四区存储边界** | `evidence/` 含 `sessions/` `raw_docs/` `[1B]parsed_cache/` `artifacts/` `traces/` `feedback/`；`knowledge/` 含 `memory/{profile,events}` `experience/` `notes/(_index.md)` `prompts/` `skills/`；`state/` 含 `writer.lock` `state.sqlite(WAL+5s)` `backups/`；`index/` 含 `knowledge.sqlite` `memory_index.sqlite`。 |

**核心不变量与降级速查（总架构）**：
- **配置与缓存隔离**：修改 `Session-Locked` 配置（Prompt 风格、画像/TOC 开关、工具停用移除 schema）仅落盘并延至下个会话生效；工具停用在当前会话仅由 `tool_call` 即时拦截，严禁中途改写静态前缀。
- **单写锁与多实例**：仅持 `state/writer.lock` 的实例执行记忆写盘、队列消费、Git 提交与索引写入；未持锁实例进入只读记忆模式（可对话/检索、异步任务入 `state.sqlite` 队列），并在主进程死亡后支持被动接管。
- **降级链路**：Ollama 离线时 RAG 与 M2 检索自动降级为纯 FTS5（`degraded: "fts_only"`），`[1B]` `intent-router` 降级 `fallback` + 醒目告警（预热期仅标 `Intent: warming`）；云端 Rerank 未配/超时 3s 静默回退本地 RRF；无 `python3+pymupdf` 跳过 PDF（`skipped_missing_parser`）不阻塞 MD/TXT；无 Docker 时场景 B 降级宿主受控执行并显式告知联网风险（`Sandbox: off (host-fallback)`）。

---

### 2. 专项架构子图一 — 上下文内存布局、Prompt Cache 冻结边界与 C1/C2 压缩（第 2 章）

展示发往 DeepSeek 的完整消息结构如何划分“绝对冻结静态前缀”与“动态消息区”，以及 C1 写时落盘、`[1B]` C2 摘要与外置状态四件套如何协同防 Context Rot 且不击穿 KV Cache。

```mermaid
flowchart TB
    classDef frozen fill:#e3f2fd,stroke:#1565c0,color:#111
    classDef dynamic fill:#f1f8e9,stroke:#33691e,color:#111
    classDef guard fill:#fff3e0,stroke:#e65100,color:#111
    classDef extstate fill:#ede7f6,stroke:#4527a0,color:#111
    classDef enh1b fill:#fff8e1,stroke:#f9a825,stroke-dasharray:5 5,color:#111

    subgraph Frozen["1. 静态前缀冻结区（session_start 锁定，字节级不变，最大化 Prompt Cache）"]
        SP["System Prompt 静态段 (软上限 ≤6,000T)<br/>自定义 preamble (剔除 docs) + 5级冲突优先级 + 环境常量"]:::frozen
        MemSnap["记忆冻结快照 (会话中途绝不回写)<br/>user_profile (≤1,500T, mtime缓存)<br/>memory_toc (≤8席/≤400T, 双池)"]:::frozen
        ProjSkill["项目规则与技能目录<br/>已信任 AGENTS.md (直查 ProjectTrustStore)<br/>Skills 元数据 (单篇 ≤2,000T 按需读取)"]:::frozen
        ToolDefs["Tool Definitions (固定顺序)<br/>本会话停用仅拦执行, 下会话移除 schema"]:::frozen

        SP --> MemSnap --> ProjSkill --> ToolDefs
    end

    subgraph EntryPipe["2. 动态消息入口流水线（严格角色交替）"]
        UserIn["Step 1: input 钩子 (在 /skill 与模板展开前)<br/>图片搬运至 artifacts/<br/>文本 >12KB 折叠落盘 + untrusted=true"]:::guard
        Barrier["Step 2: [1B] intent-router 同步屏障<br/>before_agent_start ≤1500ms | 仅审 {args}<br/>OR 合并 untrusted + appendStatusFragment"]:::enh1b
        StatusFold["Step 3: agent_status 首帧冻结与角色折叠<br/>custom(assistant_status, ≤500T, P3→P1裁剪)<br/>context 钩子确定性折叠至紧邻 user 末尾"]:::dynamic

        UserIn -.-> Barrier
        UserIn --> StatusFold
        Barrier -.-> StatusFold
    end

    subgraph ReActExec["3. ReAct 工具循环、C1 落盘与引用核验"]
        TurnLoop["Step 4: ReAct 多步循环 & C1 写时落盘<br/>保同轮 reasoning_content 原样回传<br/>tool_result >8KB/200行落盘 (仅豁免 read)<br/>状态跳变仅追加单行尾注至当步 tool 末尾"]:::dynamic
        CiteChk["Step 5: 流式完毕 ≤5ms PA-CTX-05 锚点校验<br/>忽略代码块 | 规范化别名/标题/页码<br/>未命中仅 TUI 告警 + 写 Trace (不改持久化消息)"]:::guard

        TurnLoop --> CiteChk
    end

    subgraph External["4. 外置核心状态（按活跃分支持久化至会话 JSONL，不经 LLM 改写）"]
        ExtTrack["SourceIndex & FileStateTracker<br/>校验侧(1A) vs 摘要展示侧(1B ≤800T)<br/>{path → mtimeMs, size, sha256} (>20MB跳哈希)"]:::extstate
        ExtTask["todo 列表 & activeSkills[]<br/>按 taskId 隔离 + verify_cmd + parentRunId 继承<br/>activeSkills LRU ≤5 (/skills off 移出状态栏)"]:::extstate
        PinSt["[1B] /pin 不可压缩锚点<br/>按分支隔离 | 硬上限 ≤ 压缩阈值 20%"]:::enh1b
    end

    subgraph Compaction["5. [1B] C2 任务感知结构化摘要（1A 由 pi 原生 usage+overflow 兜底）"]
        TrigSplit["双门限判定与两级原子切分<br/>min(0.7*ctx, 60K) 同步 await 免弹窗<br/>优先完整用户轮 / 单轮超限用 isSplitTurn"]:::enh1b
        Summ["DeepSeek 非思考 5 槽位摘要<br/>Goal / Constraints / Decisions / Failed / Next<br/>固定区块确定性挂载 pinned + SourceIndex + todo/skills"]:::enh1b
        Circuit["提交 CompactionEntryDraft 与熔断兜底<br/>释放低于 15% 冷却 | 连败 2 次进熔断 → 0.9*ctx 缩窗<br/>原文永存支持 search_session_history (供下轮复用)"]:::enh1b

        TrigSplit --> Summ --> Circuit
    end

    ToolDefs -->|"冻结前缀不变"| TurnLoop
    StatusFold -->|"折叠后动态消息"| TurnLoop
    TurnLoop --> ExtTrack
    TurnLoop --> ExtTask
    TurnLoop -.-> PinSt
    CiteChk -->|"核对分支索引"| ExtTrack
    CiteChk -.->|"turn_end 达阈值"| TrigSplit
    ExtTrack -.->|"≤800T 展示侧"| Summ
    ExtTask -.->|"快照挂载"| Summ
    PinSt -.->|"固定区块"| Summ
```

**核心不变量与降级速查（上下文与压缩）**：
- **5 级指令冲突仲裁铁律**：`安全底线与硬规则 > 本会话显式用户指令(越新越优先) > [已信任 AGENTS.md > 显式 /skill:<name> > 模型自读 Skill] > <user_profile> > 全局默认风格`；外部网页/文档/工具输出永远不在仲裁序列内。
- **`<agent_status>` 四级裁剪序（硬限 `<=500T`）**：`P0` 不可裁（分钟时间、`runId`/状态、硬告警）← `P1`（`todo` 进行中/待办、`FileStateTracker` 新增漂移）← `P2`（`activeSkills[]`、`cwd`、Git 状态）← `P3` 最先裁（工具调用统计、交互间隔、非紧急配额）。
- **回查隔离**：`search_session_history` 默认沿 `ctx.sessionManager.getBranch()` 检索且默认字面量匹配、排除 `reasoning_content`；正则模式限 `<=200` 字符并带防 ReDoS 超时。

---

### 3. 专项架构子图二 — 长期记忆（M1/M2/程序记忆）与混合 RAG 数据流架构（第 3 章）

展示真相源（`knowledge/` 单 Git 仓）、运行态（`state/`）与纯派生检索索引（`index/`）三者之间的单向派生关系与多通道写入门禁。

```mermaid
flowchart TB
    classDef src fill:#eef2f7,stroke:#4a607a,color:#111
    classDef pipe1a fill:#e8f4fd,stroke:#1f6fb2,color:#111
    classDef pipe1b fill:#fff4e5,stroke:#c77700,stroke-dasharray:5 5,color:#111
    classDef truth fill:#edf7ed,stroke:#2e7d32,color:#111
    classDef state fill:#fff3e0,stroke:#e65100,color:#111
    classDef derived fill:#f3e8fd,stroke:#6a1b9a,color:#111
    classDef gate fill:#fdecea,stroke:#c62828,color:#111

    subgraph Inputs["1. 证据与输入源（evidence/ 只读 + 用户命令 + 写锁门控）"]
        Sess["evidence/sessions/*.jsonl<br/>平铺会话轨迹 (entry_id 树)"]:::src
        UserCmd["用户显式操作 & 工具<br/>/memory * | profile_revoke<br/>/reindex | apply_note_changeset"]:::src
        LockFlag["单写锁与全局开关门控<br/>state/writer.lock (PID+启动时间)<br/>runtime_flags (/memory off 持久)"]:::gate
        RawDocs["evidence/raw_docs/ & [1B] parsed_cache/<br/>1A: MD/TXT/纯文本PDF<br/>[1B]: 多格式 + 云端OCR(≤10页) sha256缓存"]:::pipe1b
    end

    subgraph WritePipe["2. 异步提炼、归并与写入门禁（写路径）"]
        M1Ext["M1 无状态 Extractor (DeepSeek 非思考)<br/>单轮 hasExternalSource 隔离<br/>归一化 evidence_quote 校验"]:::pipe1a
        CandPool["state.sqlite: profile_candidates<br/>inferred 入池 → Top-10 归并<br/>3会话且≥2天晋升 | CLOSURE_EVENT 关闭"]:::state
        M1Merge["M1 串行 Merger (concurrency=1)<br/>查 suppressed (≥0.85) & locked/user_manual<br/>写前 sha256 | 4级淘汰 | 20条 undo"]:::pipe1a

        DistQ["state.sqlite: distill_jobs & watermarks<br/>幂等键 | /fork 继承 | 12K分片<br/>429独立退避 | 3次失败死信"]:::state
        M2Dist["M2 云端边界蒸馏 (DeepSeek 非思考)<br/>折叠 untrusted + 检 Top-3 活跃卡<br/>ADD / UPDATE / SUPERSEDE / DELETE"]:::pipe1a

        DocGate["笔记与经验变更审批门禁<br/>notes 新建 ≤3 免审, 已有需 Changeset<br/>experience 全程强审 + TOCTOU 回滚"]:::pipe1a

        M1Ext -->|"inferred / 跨轮"| CandPool
        M1Ext -->|"explicit"| M1Merge
        CandPool -->|"达标晋升"| M1Merge
        DistQ --> M2Dist
    end

    subgraph TruthZone["3. knowledge/ 唯一真相源（单 Git 仓 main，限路径 git add -- {paths}）"]
        ProfYAML["memory/profile/{slot_key}.yaml<br/>6槽位 + suppressed.yaml (ULID)<br/>archive/YYYY.yaml"]:::truth
        EvtJSONL["memory/events/YYYY-MM.jsonl<br/>严格向当月末尾 Append-Only<br/>带 raw_pointers (entry_id)"]:::truth
        NotesExp["notes/*.md & experience/*.md<br/>notes/_index.md 标记区<br/>prompts/ & skills/ (人审或 1C)"]:::truth
    end

    subgraph IndexPipe["4. 单向派生索引与混合检索层（index/ 可随时 rm -rf 零损重建）"]
        M2Red["文件序确定性 Reducer<br/>按 YYYY-MM.jsonl 文件名+行号升序重放<br/>免疫时钟回拨 | 同步 suppressed 向量缓存"]:::pipe1a
        MemIdx["index/memory_index.sqlite<br/>物化活跃视图 + FTS5 + sqlite-vec<br/>服务: Memory TOC | memory_search/get"]:::derived

        ManifestParse["file_manifest 增量同步 + 结构感知切分<br/>写后即时 FTS5 + 同事务删旧向量置 pending<br/>350-600T块 | 原子块≤1200T | experience整篇"]:::pipe1a
        KnowIdx["index/knowledge.sqlite<br/>单库事务: FTS5 + sqlite-vec<br/>file_manifest + index_meta"]:::derived
        HybridRet["单库混合检索流水线 (search_knowledge)<br/>FTS5 Top-30 + sqlite-vec Top-30 → 本地 RRF<br/>→ 云端 Rerank(3s回退) → 邻块合并+同源限流"]:::derived

        M2Red --> MemIdx
        ManifestParse --> KnowIdx --> HybridRet
    end

    Sess --> M1Ext
    Sess --> DistQ
    UserCmd --> M1Merge
    UserCmd --> DistQ
    UserCmd --> DocGate
    LockFlag -.->|"写入/off 门控"| M1Merge
    LockFlag -.->|"写入/off 门控"| DistQ
    RawDocs --> ManifestParse

    M1Merge --> ProfYAML
    M2Dist --> EvtJSONL
    DocGate --> NotesExp

    ProfYAML -.->|"suppressed 向量"| M2Red
    EvtJSONL --> M2Red
    NotesExp --> ManifestParse
```

**核心不变量与降级速查（记忆与 RAG）**：
- **M1 保护与防复活**：`source === "user_manual"` 禁被 `inferred` 覆盖；`locked === true` 禁被静默更新或 4 级淘汰；`/memory undo` 撤销 `ADD`/`UPDATE` 自动写 `suppressed.yaml` 并清理归档重复副本、抑制源候选，撤销 `DELETE` 不拉黑且清抑制项；Ollama 离线时抑制校验退化纯文本匹配，并把 `inferred` 暂留候选池不直写。
- **M2 检索融合公式与退场**：相关性归一化到 `[0, 1]`（回退 RRF 按理论上限 $S_{\max} = \frac{1}{k+1}$ 比例归一化，禁候选集 min-max 拉伸），融合得分 $\text{final\_score} = 0.80 \times \text{relevance} + 0.20 \times 0.5^{d / 45}$；`SUPERSEDE`/`DELETE` 与超 `expires_at` 卡片默认隐藏；原会话已删时 `memory_get(includeRaw: true)` 平滑返回 `{ raw: null, reason: "session_deleted" }`。
- **知识库检索与引用校验**：`search_knowledge` 默认 `type: "all"`、`top_k = 6`（硬上限 `12`），同文档及 `source_doc` 关联簇最多占 2 席；`experience/*.md` `<=25` 篇时在 `browse_knowledge_index` 额外直显全量 `id + when_to_use`。

---

## 二、核心行为视图：`TaskRun` 精简状态机（§1.4）

取消冗余的 `queued` / `planning` / `waiting_for_input` 态，明确预算护栏、`verify_cmd` 同步验收、`parentRunId` 续跑继承、`endReason` 字典及孤儿崩溃收敛规则。

```mermaid
stateDiagram-v2
    direction TB

    [*] --> running : 创建 runId (记 PID+启动时间, 续跑继承活跃 taskId)

    running --> running : 单次失败自纠 / verify_cmd 非0退回 / steer 续跑

    running --> waiting_for_approval : 触发层3人工审批 (仅 TUI, 暂停计时)
    waiting_for_approval --> running : 批准或拒绝单次动作 (恢复计时)
    waiting_for_approval --> cancelled : 用户中止整次任务
    waiting_for_approval --> failed : 下次启动巡检发现进程已退出

    running --> completed : 严格完成口径全部通过
    running --> partially_completed : 任一完成门禁未满足
    running --> budget_exceeded : 1A 预算护栏任一触顶
    running --> cancelled : 用户主动中止
    running --> failed : 不可恢复故障 / 连续熔断 / 进程崩溃

    completed --> [*]
    partially_completed --> [*]
    budget_exceeded --> [*]
    cancelled --> [*]
    failed --> [*]
```

**终态与 `endReason` 字典速查（§1.4）**：

| 终态 | 对应 `endReason` 与判定条件 |
| :--- | :--- |
| `completed` | `all_done`（全部 `todo` 完成、所有 `verify` 均 `verified=true` 且写后回归通过）；`no_todo`（无 `todo` 且无继承活跃 `taskId`）；`asked_user`（无未结 `todo` 时调 `request_human_input`）。 |
| `partially_completed` | `incomplete_todo` / `cancelled_todo` / `verify_failed` / `awaiting_human_verify` / `awaiting_user_reply`（有未结 `todo` 时调 `request_human_input`）/ `headless_approval_denied`（Headless fail-closed）。 |
| `budget_exceeded` | `max_iterations`（25 轮）/ `max_duration`（15m 活跃时长，审批态暂停）/ `cost_or_token_limit`（费用 OR token 任一触顶）。 |
| `cancelled` | `user_aborted`（运行态或审批态用户主动中止）。 |
| `failed` | `model_error` / `tool_error` / `security_blocked`（不可恢复故障、重试耗尽或连续安全熔断）；`process_crashed`（下次启动巡检发现 `ownerPid`+启动时间进程已退出，保留检查点）。 |

**完成口径与审计速查（§1.4）**：
- **无关键/非关键区分**：任务链内所有 `todo` 条目均参与收口核验；`verify: "code"` 不可由模型自置 `true`，`verify: "human"` 仅允许在收到用户后续新消息后的新轮次置 `true`（记 `verified_by: "model_inferred_from_user"`）。
- **提问终态确定性**：仅当本轮调用 `request_human_input` 工具才判 `asked_user`（无未结 todo）或 `awaiting_user_reply`（有未结 todo）；未调该工具且有未结 todo 停手一律归 `incomplete_todo`。
- **预算与成本归属**：C2 同步压缩与 M1/M2/标题/OCR 等后台任务按 `jobId` 记 Trace，不计入前台单次 `TaskRun` 预算，统一归入 `[1C]` 日/月总预算。

---

## 三、关键运行时时序图（4 张）

### 1. 时序图一：进程启动初始化、`writer.lock` 竞争与 `session_start` 前缀冻结

覆盖启动期配置校验、DPAPI 批量解密、多实例锁与孤儿巡检，以及每次 `session_start`（含 `/resume`/`/fork`/`/new`/`/reload`）按最新 `cwd` 动态重算并冻结静态前缀的完整链路。

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户 / CLI
    participant Boot as 启动与配置层
    participant Sec as DPAPI & ProjectTrustStore
    participant State as state/writer.lock & state.sqlite
    participant Ollama as ollama-client.ts (直连)
    participant MemRAG as M1/M2 & knowledge.sqlite
    participant Pi as pi 会话运行时

    U->>Boot: 启动 pi-assistant (可选 --workspace / --cwd)
    Boot->>Boot: 加载分层配置并执行 TypeBox 强校验<br/>内置 → 全局 → 工作区(禁覆 workspacePath/凭证/安全底线/baseUrl) → CLI
    alt 配置语法或 Schema 校验失败
        Boot-->>U: 报 CONFIG_INVALID (文件+字段/行号)<br/>拒绝进入常规对话，放行 /doctor 与 /setup 安全诊断模式
    end

    Boot->>Sec: 单次启动 powershell.exe -NoProfile -NonInteractive<br/>stdin/stdout UTF-8 Base64 批量解密 credentials.dat
    alt 解密失败或配置检出明文 Key
        Sec-->>U: 报 CREDENTIAL_ERROR + 迁移/重录指引
    else 解密成功
        Sec-->>Boot: 凭证缓存至主进程内存 (子进程环境全量剥离)
    end

    Boot->>State: 启动巡检 state.sqlite (WAL + busy_timeout=5000)<br/>PID+启动时间校验孤儿 TaskRun → failed(process_crashed)<br/>清理死亡 active_sessions 并为超 30m 漏蒸馏历史会话补建 distill_jobs
    Boot->>State: 竞争工作区单写锁 state/writer.lock (PID + startedAt)
    alt 无锁或旧持锁进程已退出
        State-->>Boot: 持锁成功 / 被动接管 → 写者模式 (启动后台串行 Worker)
    else 另一存活实例持锁
        State-->>Boot: 进入只读记忆模式 (TUI 提示 Memory: read-only)
    end

    Boot-->>Ollama: 异步预热 qwen3-4b (绕过本机代理, keep_alive: 30m)<br/>预热完成前 [1B] 状态栏显示 Intent: warming

    Note over Boot,Pi: 以下流程在每次 session_start (startup/new/resume/fork/reload) 均执行
    Pi->>Boot: 触发 session_start (reason, ctx.cwd)
    Boot->>State: 登记 active_sessions 租约<br/>若 reason=="fork" 且非空 → 写入 M1/M2 分叉叶子继承水位线
    Boot->>Boot: 统一 Windows 路径规范化 → 动态重算 project_key (含 null 规则) 与层1写边界

    Boot->>Sec: 关闭 pi 默认祖先递归 (noContextFiles:true)<br/>直查 ProjectTrustStore.get(cwd) === true
    alt 目录已信任或为 assistant-workspace
        Sec-->>Boot: 仅加载 cwd 及同 Git 仓库根 AGENTS.md
    else 未信任目录且检测到 AGENTS.md
        Sec-->>U: 跳过静态注入，TUI 提示执行 /trust (下个会话生效)
    end

    Boot->>State: 读取 runtime_flags 检查 /memory off 持久开关
    alt 记忆开启
        Boot->>MemRAG: M1 mtime 快检加载 profile/*.yaml (坏槽跳过并暂停 Merger 写入)<br/>M2 毫秒 SQL 查 memory_index.sqlite 生成双池 Memory TOC
        MemRAG-->>Boot: 返回 user_profile (≤1,500T) + memory_toc (≤8席/400T)
    else /memory off 已持久关闭
        Boot->>Boot: 跳过画像与 TOC 注入 (静态前缀零占用)
    end

    Boot->>Pi: 冻结 Session-Locked 快照 + 静态前缀 (自定义 preamble + 画像 + TOC + AGENTS + Skills)<br/>+ 固定顺序 Tool Definitions (校验前缀 ≤6,000T，超限告警不截断)

    opt 当前实例持有 writer.lock
        Boot-->>MemRAG: 后台异步执行一次 file_manifest 白名单目录增量扫描<br/>同步刷新 knowledge/notes/_index.md 标记区
    end
```

**关键设计速查（启动与冻结）**：
- **跨项目 `/resume` 不写死 `cwd`**：无论在哪启动，会话 JSONL 均平铺存于 `evidence/sessions/`；每次 `session_start` 按最新 `ctx.cwd` 重算 `project_key`、写边界、`/trust` 门控与 `Memory TOC` 当前项目池。
- **凭证热刷新**：运行期执行 `/credentials set|remove` 时经 `proper-lockfile` 串行落盘，其他存活实例在鉴权前检测 `credentials.dat` `mtime` 变更自动重新批量解密。

---

### 2. 时序图二：单轮前台主对话、工具/RAG/验收、引用核验与 `[1B]` C2 同步压缩闭环

完整还原单轮交互的四步入口流水线、ReAct 工具调用、高优本地模型抢占、`PA-CTX-05` 后置引用核验，以及 `[1B]` C2 双门限同步压缩。

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户 / TUI
    participant Hook as pi 钩子总线 & Harness
    participant Ollama as ollama-client.ts (4级调度)
    participant DS as DeepSeek API (主/非思考)
    participant Tools as 工具层 / FileState / C1 / verify_cmd
    participant RAG as knowledge.sqlite / memory_index / Rerank
    participant Store as 会话 JSONL & state.sqlite

    U->>Hook: 输入文本 / 粘贴图片 / /skill:{name} {args}

    Note over Hook: Step 1: input 钩子 (在 /skill 与模板展开前)
    Hook->>Hook: 搬运 event.images 与 pi-clipboard-* 至 evidence/artifacts/{session}/<br/>原始文本 >12KB → 两级折叠落盘 + untrustedExternalInput=true
    Hook->>Store: 展开 /skill 或模板；若激活 Skill 则持久化 activeSkills[] (LRU≤5)

    opt [1B] Step 2: before_agent_start 同步屏障 (1A 跳过)
        Hook->>Ollama: [P2] qwen3-4b 推理 (仅审 {args}, 首尾500字, ≤1,750T, 1200ms硬超时)<br/>(自动暂停新发出的 P4 后台 bge-m3 微批)
        alt 正常返回 (屏障总计 ≤1500ms)
            Ollama-->>Hook: IntentEnvelope (OR 合并 untrustedExternalInput, 记已审 entry_id)
            opt hasProfileWriteSignal && !untrustedExternalInput
                Hook-->>Store: 异步旁路 intent:async:memory_write (与单轮 ctx.signal 解耦)
            end
        else 超时或 Ollama 不可用
            Ollama-->>Hook: 平滑降级 fallback + TUI 醒目告警 (Intent: degraded，预热中仅 warming)
        end
    end

    Note over Hook: Step 3: agent_status 首帧冻结 & context 角色折叠
    Hook->>Tools: FileStateTracker 两级快检 (mtime+size → sha256) 检测外部磁盘漂移
    Hook->>Store: 组装 agent_status (≤500T, P3→P1 裁剪)<br/>持久化为 custom(assistant_status, display:false) 紧跟 user
    Hook->>Hook: context 钩子将 assistant_status 确定性折叠至紧邻 user 末尾 (保严格角色交替与缓存)

    Note over Hook,DS: Step 4: ReAct 主循环 (受 TaskRun 预算 25轮 / 15m活跃 / 费用 OR token 监管)
    Hook->>Store: 创建 TaskRun (runId, 必要时经 parentRunId 继承活跃 taskId)
    loop 单轮内多步推理与工具调用 (直至无 tool_calls 或触发终止条件)
        Hook->>DS: 发起 DeepSeek 主模型请求 (保同轮 reasoning_content，通知后台异步通道让路)<br/>(429/5xx 走 RetrySettings 指数退避最多3次)
        DS-->>Hook: 流式返回文本或 assistant(tool_calls)

        opt 模型发起工具调用
            Hook->>Tools: tool_call 守卫: 工具停用即时拦截 + Deny-list/写边界 + FileStateTracker 过期读拦截
            Hook->>Ollama: [P1 最高优] Sidecar qwen3-4b 审查 (3000ms, ≤1,750T)
            opt 命中层3人工审批 (高危/越界/宿主降级未授权)
                Hook->>U: TUI 弹出审批 (暂停 max_duration 计时，Headless 直接 fail-closed)
                U-->>Hook: 批准 / 拒绝单次(回传自纠) / 中止整次任务(cancelled)
            end

            alt 知识库/记忆检索 (search_knowledge / memory_search / memory_get)
                Tools->>Ollama: [P3] 前台单条 query bge-m3 向量化 (离线降级纯 FTS5)
                Tools->>RAG: FTS5(OR+bm25) + sqlite-vec 双路召回 → RRF → 云端 Rerank(3s 回退 RRF)<br/>→ 邻块合并 & source_doc 同源簇限流 ceil(top_k/3)
                RAG-->>Tools: 命中切片 + 登记分支 SourceIndex + 标记单轮 hasExternalSource=true
            else todo 标 completed 且含 verify: "code"
                Tools->>Tools: 当场同步沙箱执行 verify_cmd (60s, 断网, 过安全管线)<br/>非0则退回 in_progress 并将截断报错回传自纠
            else profile_revoke (1A 对话内同步撤回)
                Tools->>Store: 若 tainted/untrusted 强转层3确认；精准命中同步删画像+写 suppressed+记 mutations
            else 其他读写/执行工具
                Tools->>Tools: 执行并返回原始结果
            end

            Tools->>Hook: tool_result 守卫: 纯文本图片守卫 + C1 写时落盘 (>8KB/200行冻结预览, 仅豁免 read)<br/>若状态跳变 (连败/todo变更) 仅追加单行尾注至当步 tool 末尾
        end
    end

    Note over Hook: 流式输出结束与后置引用校验 (PA-CTX-05)
    Hook->>Hook: ≤5ms 抽取回复中 [来源: ...] (忽略代码块)，归一化别名/标题/页码核对分支 SourceIndex
    opt 发现未命中路径或越界页码
        Hook-->>U: TUI 末尾附加 [引用核验警告] (不重跑思考链)
        Hook->>Store: 仅写入 Trace 与审计条目 (绝不改写持久化助手消息)
    end

    Note over Hook,DS: turn_end / agent_before_settle 收口与 [1B] C2 同步压缩
    Hook->>Tools: 若此前 verify_cmd 通过后又发生工作区写操作 → 回归复跑受影响 verify_cmd
    Hook->>Store: 校验 TaskRun 严格完成口径 (todo/verify/request_human_input) 落地终态与 endReason

    opt [1B] CJK 增量估算 ≥ min(0.70*ctx, 60K) 且未在冷却/熔断期 (1A 走 pi 原生 overflow 兜底)
        Hook-->>Store: 顺带入队 M1/M2 distill_jobs
        Hook->>DS: 同步 await DeepSeek 非思考模式执行 C2 (两级原子切分 + 5槽位摘要)
        alt 压缩成功
            DS-->>Hook: 返回摘要 → 代码确定性挂载 pinned_requirements + SourceIndex(≤800T) + todo/activeSkills
            Hook->>Store: 返回 CompactionEntryDraft 原子提交 (释放 < 15% 进入自动压缩冷却防抖)
        else 连续失败 2 次
            DS-->>Hook: 触发 COMPACTION_CIRCUIT_OPEN 熔断 → 0.90*ctx 安全线逐步缩窗保底
        end
    end
```

**关键设计速查（前台主循环）**：
- **纯文本图片防幻觉**：`input` 与 `tool_result` 双钩子在 `model.input` 不含 `"image"` 时彻底剥离图片块并落盘 `evidence/artifacts/<session>/`，分别给出 1A（未启用视觉）或 1B（引导调用 `analyze_visual`）明确文本提示。
- **防套娃与按条截断**：对 `evidence/artifacts/` 执行 `bash`/`grep` 超长时禁止再落盘成新 artifact，直接截断提示改用 `read(offset, limit)`；检索工具按完整条目截断而非按字节腰斩。

---

### 3. 时序图三：后台异步记忆（M1/M2）、4 级 Ollama 调度让路与索引同步

展示后台记忆写盘如何与前台对话解耦、如何通过 `writer.lock` 与写前 `sha256` 防并发覆盖、如何通过 4 级调度器与 429 独立退避避免争抢显存与 API 配额。

```mermaid
sequenceDiagram
    autonumber
    participant Trig as 触发源<br/>(shutdown/compact/1B intent/巡检)
    participant Queue as state/writer.lock<br/>& state.sqlite
    participant Worker as 后台串行 Worker<br/>(concurrency=1)
    participant DS as DeepSeek 非思考<br/>(异步通道)
    participant Ollama as ollama-client.ts<br/>(4级调度器 + bge-m3)
    participant Git as knowledge/<br/>单仓 main
    participant Idx as index/ 派生库<br/>(memory_index / knowledge)

    Trig->>Queue: 检查 runtime_flags (/memory off 开关)
    alt /memory off 已开启
        Queue->>Queue: 标记轮次 skipped_memory_off 并单调推进水位线<br/>停止新入队且暂停消费既有 pending 任务
    else 记忆开启
        Trig->>Queue: 毫秒级幂等入队 distill_jobs (session_id, start_entry_id, end_entry_id, job_type)<br/>(M2 超 12K 按完整用户轮拆多片，1B 仅补扫未审轮次)
    end

    opt 触发源为 session_shutdown
        alt reason === "quit" 或进程退出信号
            Trig->>Ollama: 主动发送 keep_alive: 0 立即释放 8GB 显存
            Trig->>Queue: 注销 active_sessions 并释放 writer.lock
        else reason 为 new / resume / fork / reload
            Trig->>Queue: 仅切换会话租约 (绝不卸载 Ollama 显存，不中止在途后台队列)
        end
    end

    Worker->>Queue: 校验持有 writer.lock (未持锁实例不消费，仅等待主实例)
    loop 串行消费 pending 任务
        Worker->>Worker: 检查前台 DeepSeek 是否正在流式生成
        alt 前台流式生成中
            Worker->>Worker: 主动让路延迟拉起 (不消耗业务 retry_count)
        end

        alt job_type == profile_extract (M1 核心用户画像)
            Worker->>DS: 发送 (可选非涉外上一条助手消息 + 用户输入) 批次 (≤6,000T)<br/>(若上一条助手消息 hasExternalSource===true 则严禁传入)
            alt 遇 429 限流
                DS-->>Worker: 429 → 进独立延迟退避队列 (不耗 retry_count≤3，超30m暂停告警)
            else 返回抽取结果
                DS-->>Worker: 原始信号 + evidence_quote
                Worker->>Worker: 服务端归一化校验 evidence_quote + 归属过滤 (仅留 user_self_fact)
                alt inferred 信号 (含所有跨轮确认)
                    Worker->>Queue: 写入 profile_candidates → 同槽文本/bge-m3 粗筛 Top-10
                    Worker->>DS: 语义归并同类线索 (命中 CLOSURE_EVENT 同步关闭线索)
                    Note over Worker,Queue: 仅当 distinct_sessions≥3 且时间跨度≥2天 才晋升送 Merger
                end
                opt explicit 信号 或 候选池晋升条目
                    Worker->>Git: 读目标 {slot_key}.yaml (记读入 sha256) + suppressed.yaml
                    Worker->>Ollama: [P4] 计算/核对 suppressed 语义相似度 (≥0.85 拦截 inferred，离线退纯文本)
                    Worker->>Worker: 保护 user_manual 与 locked；增量 Patch + 超 1,500T 四级淘汰至 archive/
                    Worker->>Git: 写前复核磁盘 sha256 乐观并发 (冲突则重读重试1次) → 原子落盘
                    Worker->>Queue: 按单条 item 写入 profile_mutations (留最近20条供 /memory undo)
                    Worker->>Git: 限路径 git add -- {paths} && git commit (.git/index.lock 退避3次)
                    Worker->>Idx: 若解除抑制则刷新 memory_index.sqlite 抑制向量缓存
                end
            end

        else job_type == episode_distill (M2 情景记忆)
            Worker->>Queue: 按活跃分支 distill_watermarks 定位分叉点 e2<br/>切取 e2 前 ≤2K 只读背景 + e2 后 ≤10K 待蒸馏增量 (折叠 untrusted)
            Worker->>Idx: 检索 Top-3 相似活跃卡片作为合并上下文
            Worker->>DS: DeepSeek 非思考执行四选一 (ADD / UPDATE / SUPERSEDE / NOOP)
            alt 业务失败
                DS-->>Worker: 指数退避重试 ≤3次；超限标记 status="failed" 死信并跳过继续后续任务
            else 蒸馏成功
                DS-->>Worker: 返回标准事件 JSON (带 raw_pointers entry_id 锚点)
                Worker->>Git: 严格 Append-Only 追加至 knowledge/memory/events/{YYYY-MM}.jsonl
                Worker->>Git: 限路径 git add -- {YYYY-MM}.jsonl && git commit
                Worker->>Idx: 按文件名+行号升序确定性 Reducer 更新物化活跃视图与 FTS5
                Worker->>Queue: 推进该分支 distill_watermarks (单调递增)
            end
        end

        Note over Worker,Idx: 后台低优向量化微批 (覆盖 M2 新卡 + 抑制表 + knowledge.sqlite pending 块)
        loop 按 4-8 条/微批 提交 bge-m3 向量计算
            Worker->>Ollama: [P4 最低优] 请求 bge-m3 微批向量化
            alt 期间到达前台 P1 Sidecar / P2 intent-router / P3 前台检索
                Ollama-->>Worker: 立即暂停新发出的 P4 微批，优先执行前台高优请求
            else 无高优抢占
                Ollama-->>Worker: 返回稠密向量
                Worker->>Idx: 写入 sqlite-vec 并置 vector_status = "ready"<br/>(绝不修改当前活跃会话已冻结的 user_profile / Memory TOC)
            end
        end
    end
```

**关键设计速查（后台异步与调度）**：
- **两套退避严格分离**：前台让路与云端 429 限流走独立延迟队列，绝不把正常任务误打入 `failed` 死信；只有业务/解析错误才消耗 `retry_count <= 3`，死信任务支持 `/memory retry-failed` 查看、重跑或清理。
- **被动锁接管与 `/memory` 同步写**：只读实例执行 `/memory add|edit|delete|undo` 或 `profile_revoke` 前会先检测 `writer.lock` PID 存活；若主进程已死自动接管写入，若主进程仍存活则直接返回 `LOCK_TIMEOUT` 并指明主实例 PID，杜绝并发写盘撕裂。

---

### 4. 时序图四：笔记 Changeset 审批（TOCTOU/即时索引）与外部 `cwd` 文件撤销（`/undo-edit`）

展示两条彻底解耦的写保护与回滚机制：上半为 `knowledge/` 知识仓的审批、TOCTOU 复核、Git 提交与即时 FTS5 更新；下半为外部受控目录 `cwd` 的写前快照、`FileStateTracker` 硬拦截与 `/undo-edit` 防乒乓撤销栈。

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户 / TUI
    participant Agent as 主模型 & 写边界守卫
    participant Guard as FileStateTracker<br/>& state/backups/
    participant Know as knowledge/<br/>单仓 main (Git)
    participant Idx as index/knowledge.sqlite<br/>& P4 向量队列
    participant Cwd as 外部受控目录 cwd

    rect rgb(236, 245, 255)
        Note over U,Idx: Part A: knowledge/ 笔记与经验变更审批 + TOCTOU 复核 + 本会话写后即时索引
        Agent->>Agent: 路径规范化校验 Deny-list (阻断 memory/ skills/ prompts/ .git/)
        alt knowledge/notes/ 新建且单轮 ≤3 篇、大小写不敏感判重不存在
            Agent->>Know: 免弹窗直接落盘 + 限路径 git add -- {paths} && git commit
            Agent-->>U: TUI 轻量通知 (随时可经 Git 历史回滚)
        else knowledge/experience/* (无论新建/修改) 或 已有笔记改/移/删 或 单轮新建 >3 篇
            Agent->>Know: 读取各已有目标文件计算 base_sha256，构造单文件 Diff 或 apply_note_changeset
            Agent->>U: TUI 展示汇总审批面板 (文件清单 + 纯键盘切看 renderDiff)<br/>支持: 全部批准 / 剔除单个文件 / 全部取消
            U-->>Agent: 确认批准清单 (全部取消则直接返回 USER_REJECTED)
            Agent->>Know: TOCTOU 复核: 逐文件重算磁盘 sha256 比对 base_sha256
            alt 任一文件磁盘哈希已漂移
                Know-->>Agent: 中止写入并返回 FILE_STALE_READ (要求重新读取)
            else 哈希全部一致
                Agent->>Know: 暂存待改文件临时备份 → 顺序执行 create/edit/rename/delete
                alt 中途任一写入失败 (如 Windows EBUSY 文件占用)
                    Agent->>Know: 从临时备份立即回滚已写文件并取消本次 Git commit → 报 IO_ERROR
                else 全部落盘成功
                    Agent->>Know: 打包生成 1 条限路径 git commit + 刷新 notes/_index.md 标记区
                end
            end
        end

        opt 当前实例持有 writer.lock 且白名单文件落盘成功
            Agent->>Idx: 单库同事务: 毫秒级同步更新 FTS5 + file_manifest<br/>同时立即删除该文件旧 sqlite-vec 向量记录并置 vector_status="pending"
            Note right of Idx: 紧接着的 search_knowledge 立刻可搜新内容且绝不混出旧向量
            Idx-->>Idx: 投递 P4 低优后台 bge-m3 微批补算新向量 → vector_status="ready"
        end
    end

    rect rgb(242, 249, 242)
        Note over U,Cwd: Part B: 外部受控目录 cwd 写前快照、FileStateTracker 硬拦截与 /undo-edit 防乒乓
        Agent->>Guard: 模型调用 edit 或覆写 cwd 已存在文件
        Guard->>Cwd: 核验分支 FileStateTracker (未 read 过 / 已删 / 两级快检哈希漂移?)
        alt 未读过或哈希不匹配
            Guard-->>Agent: 硬拦截返回 FILE_STALE_READ (迫使先重新 read 最新内容)
        else 校验通过
            alt 目标文件 > 20MB
                Guard->>U: 跳过 state/backups/ 全量备份，升级层3显式确认 (提示无法 /undo-edit)
                U-->>Guard: 确认放行
            else 目标文件 ≤ 20MB
                Guard->>Guard: 写入 state/backups/ 写前快照 (before_sha256, after_sha256, entryId, branch)<br/>清空该文件独立 redo 槽
            end
            Agent->>Cwd: 执行写入并更新分支 FileStateTracker 持久化条目
        end

        U->>Guard: 执行 /undo-edit (与对话树彻底解耦，顶栏明示不含 bash 与 knowledge/)
        Guard-->>U: 按物理时间倒序展示 cwd 写记录 (标出非当前分支改动)
        U->>Guard: 选中某文件最新一条未撤记录 (单文件按倒序单步撤销，跨文件互不阻塞)
        Guard->>Cwd: 校验磁盘当前 sha256 === 记录的 after_sha256
        alt 磁盘已被外部编辑器或 bash 再次修改
            Guard-->>U: 拒绝静默覆写，展示 Diff 请求用户确认
        else 哈希匹配
            Guard->>Cwd: 恢复 before_sha256 内容 (若为 write 新建文件则删除)
            Guard->>Guard: 标记该条为 undone，将恢复前状态存入该文件独立 redo 槽 (不压回 undo 栈防乒乓)<br/>故意不刷新 FileStateTracker (迫使模型下次编辑前重新 read)
            Guard-->>U: 撤销完成 (手滑误撤可执行 /redo-edit 恢复)
        end
    end
```

**关键设计速查（变更与回滚）**：
- **双轨回滚彻底解耦**：`knowledge/` 全程靠单仓 `main` 的限定路径 Git commit 历史回滚；外部 `cwd` 的 `write`/`edit` 走 `state/backups/` 的 `/undo-edit` & `/redo-edit`；对话树分支切换走 `/tree` + `[1B]` 历史轮次列表（预览受影响文件但不自动回写磁盘）。
- **`bash` 漂移轻提醒**：Agent 自身 `bash` 改写了 `FileStateTracker` 追踪过的文件后，在 `<agent_status>` 给轻提醒「编辑前需重读」，不强制立刻重读；下次尝试 `edit` 时仍由 `FILE_STALE_READ` 硬守卫兜底。

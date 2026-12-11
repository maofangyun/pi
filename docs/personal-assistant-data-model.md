# 个人智能体助理数据结构与文件协同手册（第 1–3 章）

本文档基于 [personal-assistant-spec.md](./personal-assistant-spec.md) 第 0–3 章定稿规格编写，与 [personal-assistant-architecture.md](./personal-assistant-architecture.md)（架构图与时序图）配套使用。目标是把第 1–3 章涉及的**全部落盘文件、SQLite 表与关键 Prompt 投影态**摊开讲透，说明每个文件的**数据结构、真实示例、写入时机、读取时机、失效/恢复规则**，以及**不同文件如何通过共享主键协同工作**。

## 阅读约定与统一贯穿场景

### 1. 标注约定

- **分期口径**（与 `personal-assistant-architecture.md` 保持一致）：
  - 未标前缀：**`1A` 核心可用闭环**（完整展开 Schema、示例与读写逻辑）；
  - **`[1B]`**：`1B` 体验增强（完整展开 Schema、示例与读写逻辑）；
  - **`[1C挂点]` / `[二期挂点]`**：仅列出文件/表位预留与简要用途，不提前展开细节。
- **字段来源标识**：
  - **`[规格明确]`**：字段名、枚举值或结构在 `personal-assistant-spec.md` 或 `pi` 底座源码中已明确规定；
  - **`[工程补全]`**：规格仅定义了业务语义与行为约束，本文按工程可落地标准补全的推荐列名/字段，供编码阶段直接参考或微调。
- **路径规范化前提（全项目唯一函数）**：下文所有 `path` / `project_key` / `FileStateTracker` / `file_manifest` / `SourceIndex` 共享 §1.3 唯一 Windows 路径规范化规则——`fs.realpath.native` 解析软链接与 8.3 短名（新建文件解析父目录）、剥离 `\\?\`（`\\?\UNC\` 转 `//`）、统一转正斜杠 `/`、全小写、去尾斜杠（盘符根保留 `c:/`）。

### 2. 贯穿全文的统一示例场景

为了直观看到不同文件之间如何用 ID 互相关联，**本文所有 JSON / YAML / SQL / Markdown 示例均出自同一次真实工作场景**：

| 维度 | 贯穿示例取值 | 说明 |
| :--- | :--- | :--- |
| 运行主机与用户 | Windows 11，用户 `alice`，主进程 `pid = 18420`，`startedAt = "2026-11-26T20:00:00.000Z"` | 当前实例持有 `state/writer.lock` |
| 系统配置与凭证区 | `C:\Users\alice\AppData\Roaming\pi-assistant\`（`%APPDATA%\pi-assistant\`） | 存放全局配置与 DPAPI 密文 |
| `pi` 信任真相源 | `C:\Users\alice\.pi\agent\trust.json` | 已信任当前任务目录 |
| 助理主工作区 | `D:\assistant-workspace`（规范化 `d:/assistant-workspace`） | 独占四区：`evidence/`、`knowledge/`、`state/`、`index/` |
| 当前任务目录 `cwd` | `D:\WebstormProjects\finance-tools`（Git 仓根） | `project_key = "d:/webstormprojects/finance-tools"`，`project_label = "finance-tools"` |
| 会话与运行标识 | `session_id = "2026-11-26-csv-pdf-clean"`，`runId = "run-01JFQ8K0M1N2P3Q4R5S6T7V8W9"`，`taskId = "task-01JFQ8J8A0B1C2D3E4F5G6H7J8"` | 用户让助理研读 Q4 财务 PDF、整理笔记并改写 `scripts/export_csv.py`，顺便交代了一条 CSV 导出规范 |
| 会话树节点链 | `e01`（用户输入）→ `e02`（冻结状态栏）→ `e03`（模型调用工具）→ `e04`（C1 落盘工具结果）→ `e05..e07`（外置状态）→ `e08`（带引用回答）→ `e09`（轮次元数据）→ `[1B] e10`（`/pin`）→ `[1B] e11`（C2 摘要） | 全部处于当前活跃分支 |
| 核心业务文件 | 原始 PDF：`evidence/raw_docs/finance/q4-report.pdf`（15 页，第 15 页扫描页，`sha256 = "9f86d081...c4e2"`）；提炼笔记：`knowledge/notes/finance/csv-guide.md`；程序经验：`knowledge/experience/excel-utf8-bom-pitfall.md`；外部脚本：`d:/webstormprojects/finance-tools/scripts/export_csv.py` | 覆盖只读资料、笔记、经验与外部代码四类文件 |
| 长期记忆标识 | M1 画像：`pref-01JFQ8K2M4N6P8Q0R2S4T6V8W0`；M1 变更记录：`mut-01JFQ8K3...`；M1 候选：`cand-01JFQ8K4...`；M1 抑制：`sup-01JFQ8A0...`；M2 卡片根 ID：`evt-01JFQ8M9X2A4B6C8D0E2F4G6H8` | 全部使用 ULID 防多实例撞号 |

---

## 一、全域文件地图与跨文件协同总览

整个系统把持久化文件划分为 **6 个边界清晰的地带**：**系统全局区**、**外部任务目录 `cwd`**，以及主工作区内的**四区分离目录**（`evidence/`、`knowledge/`、`state/`、`index/`）。它们的核心协同原则只有三条：

1. **单向真相源原则**：`knowledge/`（单一 Git 仓 `main` 分支）是长期记忆与个人知识的唯一真相源；`evidence/` 是只增不改的原始证据底稿；`index/` 是 100% 纯派生检索缓存（可随时删除重建）；`state/` 是多实例协调与运行态账本（损坏可从 `evidence/` 恢复基础登记而不伤 `knowledge/`）。
2. **写边界与单写锁门禁**：模型常规文件工具严禁碰系统区、`evidence/`、`state/`、`index/`、`knowledge/.git/`、`knowledge/memory/`、`knowledge/skills/`、`knowledge/prompts/`；且多实例并存时，仅持有 `state/writer.lock` 的主实例能写记忆、消费队列、提交 Git 与更新 `index/`。
3. **主键串联机制**：所有文件靠 6 组核心外键严密咬合——`session_id` + `entry_id`、`runId` + `taskId`、`project_key`、规范化 `path` + `sha256`、`item_id`/`mutation_id`/`sup_id`、`evt_id`。

### 1.1 全域文件权属与生命周期总表

| 区域 | 文件 / 目录 | 阶段 | 数据性质 | 模型工具权限 | Git 管理 | 写锁要求 | 丢失/损坏后果与恢复 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **系统区** | `%APPDATA%\pi-assistant\assistant.config.json` | 1A | 全局配置 | 禁止写 | 否 | 否 | 报 `CONFIG_INVALID`，放行 `/doctor`/`/setup` 修复 |
| **系统区** | `%APPDATA%\pi-assistant\credentials.dat` | 1A | DPAPI 加密凭证 | 禁止读写 | 否 | `proper-lockfile` | 报 `CREDENTIAL_ERROR`，备份后 `/credentials set` 重录 |
| **系统区** | `~/.pi/agent/trust.json` | 1A | 目录信任真相源 | 禁止写 | 否 | `proper-lockfile` | 丢失则所有外部目录回到未信任态，需重新 `/trust` |
| **工作区根** | `<ws>/assistant.config.json` | 1A | 工作区级覆写 | 禁止写 | 否（仓外） | 否 | 禁覆安全根与 `baseUrl`；损坏放行 `/doctor`/`/setup` |
| **外部 `cwd`** | `<cwd>/AGENTS.md` 与业务代码文件 | 1A | 外部受控工作区 | 非高危可读写 | 外部自带 | 否 | 写前入 `state/backups/`（≤20MB），可 `/undo-edit` |
| **证据区** | `evidence/sessions/<id>.jsonl` | 1A | 原始会话树轨迹 | 禁止直写 | 否 | 否 | 永不物理修改；删会话后 M2 下钻返回 `session_deleted` |
| **证据区** | `evidence/raw_docs/**` | 1A/1B | 原始资料只读库 | 只读 | 否 | 否 | 用户自备源资料，切块结果派生进 `knowledge.sqlite` |
| **证据区** | `evidence/parsed_cache/<sha256>.json` | `[1B]` | OCR/图片转写缓存 | 只读 | 否 | `writer.lock` | 删后重建索引会重新触发云端 OCR 计费 |
| **证据区** | `evidence/artifacts/<session>/*` | 1A | C1/图片/超长粘贴落盘 | 只读（防套娃） | 否 | 否 | 按留存期或随会话删除清理 |
| **证据区** | `evidence/traces/` | 1A | `runId`/`jobId` 审计账本 | 禁止写 | 否 | 否 | 删会话时保留，按留存期清理 |
| **证据区** | `evidence/feedback/` | `[1C挂点]` | 失败回流归因 | 禁止写 | 否 | 否 | 删会话时仅标 `session_deleted` |
| **知识区** | `knowledge/memory/profile/{slot}.yaml` | 1A | M1 核心画像真相源 | 禁直写（仅 `profile_revoke` 删） | 是（限定路径） | `writer.lock` | 单槽损坏降级跳过并告警，不阻塞启动 |
| **知识区** | `knowledge/memory/profile/suppressed.yaml` | 1A | M1 抑制防复生表 | 禁直写 | 是 | `writer.lock` | 向量派生至 `memory_index.sqlite` |
| **知识区** | `knowledge/memory/profile/archive/YYYY.yaml` | 1A | M1 冷归档 | 禁直写 | 是 | `writer.lock` | 存冲突旧值、过期与淘汰条目，永不物理删 |
| **知识区** | `knowledge/memory/events/YYYY-MM.jsonl` | 1A | M2 情景事件流 | 禁直写 | 是 | `writer.lock` | 严格只向当月末尾追加，可全量重放重建 `memory_index` |
| **知识区** | `knowledge/experience/*.md` | 1A | 程序记忆避坑卡 | 写/改必强审 Diff | 是 | `writer.lock` | 整篇单块入 `knowledge.sqlite` |
| **知识区** | `knowledge/notes/**/*.md` & `_index.md` | 1A | 个人笔记与目录概览 | 新建≤3免审/改必审 | 是 | `writer.lock` | 写后毫秒级同步 FTS5 并清旧向量 |
| **知识区** | `knowledge/prompts/*.md` & `skills/**` | 1A | 自定义命令与 Skills | 禁直写 | 是 | 人工/`/evolve` | `prompts/` 禁覆内置命令；`skills/` 覆盖内置默认 |
| **运行态区** | `state/writer.lock` | 1A | 单写锁（PID+启动时间） | 禁止读写 | 否 | 自锁 | 死进程锁可被动接管或 `/doctor` 清理 |
| **运行态区** | `state/state.sqlite` | 1A | 队列/水位/租约/检查点 | 禁止读写 | 否 | WAL 多读单写 | 损坏时 `/doctor` 备份建空库，从 `sessions/` 恢复登记 |
| **运行态区** | `state/backups/` | 1A | `cwd` 写前快照与 `redo` | 禁止读写 | 否 | 否 | 仅托管 `cwd`（≤20MB），按留存期或删会话清理 |
| **索引区** | `index/knowledge.sqlite` | 1A | 笔记/资料/经验混合索引 | 禁止读写 | 否 | `writer.lock` | 纯派生，可随时 `rm -rf` 后 `/reindex` 零损失重建 |
| **索引区** | `index/memory_index.sqlite` | 1A | M2 物化视图 + 抑制向量 | 禁止读写 | 否 | `writer.lock` | 纯派生，可随时 `rm -rf` 按文件序重放 `events/` 重建 |

### 1.2 跨文件主键关联血缘图

下图展示不同文件如何通过核心 ID 互相指向，形成“证据 → 状态调度 → 知识真相源 → 纯派生索引 → 内存 Prompt”的闭环：

```mermaid
flowchart LR
    classDef sys fill:#eef2f7,stroke:#4a607a,color:#111
    classDef ev fill:#e8f4fd,stroke:#1f6fb2,color:#111
    classDef kn fill:#edf7ed,stroke:#2e7d32,color:#111
    classDef st fill:#fff3e0,stroke:#e65100,color:#111
    classDef ix fill:#f3e8fd,stroke:#6a1b9a,color:#111
    classDef pr fill:#fce4ec,stroke:#ad1457,color:#111

    subgraph Sys["系统区 & 外部目录"]
        Cfg["assistant.config.json<br/>workspacePath / credentialRef"]:::sys
        Cred["credentials.dat (DPAPI)<br/>keyName -> secret"]:::sys
        Trust["~/.pi/agent/trust.json<br/>cwd -> boolean"]:::sys
        CwdFiles["cwd/AGENTS.md & 代码文件<br/>path + sha256"]:::sys
    end

    subgraph Ev["1. evidence/ 原始证据"]
        Sess["sessions/{session_id}.jsonl<br/>entry_id 树 + custom 条目"]:::ev
        Raw["raw_docs/**<br/>rel_path + file_sha256"]:::ev
        PCache["[1B] parsed_cache/{sha256}.json<br/>OCR 文本页缓存"]:::ev
        Art["artifacts/{session_id}/{art_id}<br/>C1/图片/超长粘贴"]:::ev
    end

    subgraph St["3. state/ 运行态"]
        Lock["writer.lock<br/>pid + startedAt"]:::st
        StateDB["state.sqlite (WAL)<br/>sessions / active_sessions / task_runs<br/>distill_jobs / distill_watermarks<br/>profile_candidates / profile_mutations"]:::st
        Baks["backups/<br/>before/after_sha256 + redo 槽"]:::st
    end

    subgraph Kn["2. knowledge/ 唯一真相源 (Git)"]
        Prof["memory/profile/{slot}.yaml<br/>suppressed.yaml / archive/YYYY.yaml"]:::kn
        Evts["memory/events/YYYY-MM.jsonl<br/>evt_id + raw_pointers"]:::kn
        Notes["notes/**/*.md & _index.md<br/>source_doc / [[双链]]"]:::kn
        Exp["experience/*.md<br/>when_to_use / symptoms"]:::kn
    end

    subgraph Ix["4. index/ 纯派生检索"]
        KnowDB["knowledge.sqlite<br/>file_manifest + chunks + FTS5 + vec"]:::ix
        MemDB["memory_index.sqlite<br/>episode_cards + FTS5 + vec + suppressed_vec"]:::ix
    end

    subgraph Prompt["内存上下文投影 (发往 DeepSeek)"]
        Prefix["静态前缀冻结区<br/>user_profile + memory_toc + AGENTS + Skills"]:::pr
        Dyn["动态消息区<br/>user + 折叠 agent_status + C1预览 + [1B]C2挂载"]:::pr
    end

    Cfg -->|"credentialRef"| Cred
    Cfg -->|"workspacePath"| StateDB
    Trust -->|"get(cwd)===true"| CwdFiles

    Sess -->|"entry_id 水位线"| StateDB
    Sess -->|"artifact_path"| Art
    StateDB -->|"distill_jobs 消费 (持 Lock)"| Prof
    StateDB -->|"distill_jobs 消费 (持 Lock)"| Evts
    Lock -.->|"写门禁"| StateDB
    Lock -.->|"写门禁"| Kn
    Lock -.->|"写门禁"| Ix

    CwdFiles <-->|"before/after_sha256"| Baks
    CwdFiles -->|"FileStateTracker"| Sess

    Evts -->|"raw_pointers(session_id, entry_id)"| Sess
    Evts -->|"文件序重放 Reducer"| MemDB
    Prof -->|"suppressed.yaml 向量化"| MemDB
    Prof -->|"profile_mutations 逆向快照"| StateDB

    Raw -->|"file_sha256"| PCache
    Raw -->|"增量解析"| KnowDB
    PCache -.->|"零费重切"| KnowDB
    Notes -->|"source_doc 关联"| Raw
    Notes -->|"写后即时 FTS5 + 清旧向量"| KnowDB
    Exp -->|"整篇单块入库"| KnowDB

    Prof -->|"session_start 投影 ≤1500T"| Prefix
    MemDB -->|"双池 SQL 投影 ≤400T"| Prefix
    CwdFiles -->|"已信任 AGENTS.md"| Prefix
    Sess -->|"冻结折叠 + SourceIndex"| Dyn
    KnowDB -->|"RAG 命中写入 SourceIndex"| Dyn
```

---

## 二、分区域文件数据结构、示例与读写逻辑

### 2.1 系统全局区与外部任务目录

#### 1. `assistant.config.json`（全局默认 & 工作区覆写）

- **物理路径**：
  - 全局默认：`%APPDATA%\pi-assistant\assistant.config.json`
  - 工作区覆写（可选）：`<assistant-workspace>/assistant.config.json`（位于 `knowledge/` Git 仓外）
- **合并优先级**：`内置默认 < 全局配置 < 工作区配置 < CLI 参数 / 会话内运行态覆写`。
- **关键约束**：
  - 统一由 **TypeBox Schema** 强校验；加载损坏时报 `CONFIG_INVALID`（标明文件与行号/字段），禁止常规对话，但**放行 `/doctor` 与 `/setup` 进入安全诊断模式**。
  - **工作区禁覆红线**：工作区级配置严禁覆写 `workspacePath`（防自指循环）、凭证存储路径、核心安全底线开关与云端模型 `baseUrl`。
  - **严禁明文 Key**：仅存 `credentialRef` 引用名，检测到明文 Key 立即报错拒载。
  - **两层生效策略（保 Prompt Cache）**：`Hot-Reload` 字段修改后本会话立即生效；`Session-Locked` 字段（影响静态前缀）在 `session_start` 冻结为内存只读快照，运行中修改仅校验落盘并延至下个会话生效。

**数据结构与示例**（`%APPDATA%\pi-assistant\assistant.config.json`）：

```jsonc
{
  "schemaVersion": 1,                             // [工程补全] 配置结构版本
  "workspacePath": "D:\\assistant-workspace",     // [规格明确] 仅全局/CLI可设，工作区禁覆
  "models": {
    "primary": {
      "provider": "deepseek",                     // [规格明确] 主决策模型
      "modelId": "deepseek-reasoner",             // [工程补全] 思考/非思考优先复用 /thinking 切换
      "baseUrl": "https://api.deepseek.com/v1",   // [规格明确] 工作区禁覆
      "credentialRef": "pi-assistant/deepseek",   // [规格明确] 指向 credentials.dat 的键名
      "contextWindow": 131072,                    // [规格明确] 注入 pi ModelRegistry
      "maxOutputTokens": 8192                     // [工程补全]
    },
    "asyncCloud": {
      "modelId": "deepseek-chat",                 // [规格明确] M1/M2/C2/标题统一走云端非思考模式
      "credentialRef": "pi-assistant/deepseek"
    },
    "ollama": {
      "baseUrl": "http://127.0.0.1:11434",        // [规格明确] 强制直连绕过本机代理
      "sidecarModel": "qwen3-4b",                 // [规格明确] think:false, num_ctx:2048
      "embeddingModel": "bge-m3",                 // [规格明确] 需 OLLAMA_MAX_LOADED_MODELS >= 2
      "keepAlive": "30m",                         // [规格明确] 有限长租期，仅 quit 时发 0 释放
      "sidecarTimeoutMs": 3000,                   // [规格明确] Hot-Reload
      "embedMicroBatchSize": 6                    // [规格明确] 4-8 条/批，防堵前台
    },
    "rerank": {
      "enabled": true,                            // [规格明确] Hot-Reload
      "provider": "siliconflow",                  // [工程补全] 国内第三方云端精排
      "baseUrl": "https://api.siliconflow.cn/v1", // [规格明确] 工作区禁覆
      "credentialRef": "pi-assistant/rerank",
      "timeoutMs": 3000                           // [规格明确] 超时静默回退本地 RRF
    }
  },
  "network": {                                    // [规格明确] Hot-Reload
    "proxyUrl": "http://127.0.0.1:7890",          // 仅作用于外部云端通道
    "noProxy": ["127.0.0.1", "localhost", "::1"]
  },
  "runtime": {                                    // [规格明确] Hot-Reload，1A 单次运行预算护栏
    "maxIterations": 25,
    "maxDurationSec": 900,                        // 15m，waiting_for_approval 期间暂停计时
    "maxTokensPerRun": 200000,                    // 与 maxCostCnyPerRun 取任一触顶 OR
    "maxCostCnyPerRun": 2.0,
    "verifyCmdTimeoutSec": 60,
    "disabledTools": ["open_with_default_app"]    // 本会话 tool_call 即时拦截；下会话移出 schema
  },
  "context": {                                    // [规格明确] Session-Locked（影响静态前缀）
    "staticPrefixSoftBudgetTokens": 6000,
    "agentStatusMaxTokens": 500,
    "userProfileMaxTokens": 1500,
    "memoryTocMaxTokens": 400,
    "memoryTocMaxItems": 8,
    "pasteSpillThresholdBytes": 12288,            // 12KB
    "c1SpillThresholdBytes": 8192,                // 8KB 或 200 行
    "c1SpillThresholdLines": 200,
    "compaction": {                               // [1B][规格明确]
      "ratioThreshold": 0.7,
      "maxSoftTokens": 60000,                     // 16K-96K 可配
      "pinMaxRatio": 0.2,
      "sourceIndexViewMaxTokens": 800
    }
  },
  "intentRouter": {                               // [1B][规格明确]
    "enabled": true,
    "llmTimeoutMs": 1200,
    "totalBarrierTimeoutMs": 1500
  },
  "rag": {                                        // [规格明确]
    "defaultTopK": 6,                             // 硬上限 12
    "memoryCosineFloor": 0.5,                     // 语义熔断底线（离线标定）
    "suppressedCosineThreshold": 0.85,            // M1 防复生阈值
    "ocrAutoPageLimit": 10                        // [1B] 超过 10 页报 OCR_PAGE_LIMIT_EXCEEDED
  },
  "retention": {                                  // [规格明确] Hot-Reload
    "artifactsDays": 30,
    "backupsDays": 30,
    "tracesDays": 90,
    "diskFreeWarnGb": 2
  }
}
```

- **保存与使用逻辑**：
  - **写入方**：`/setup` 向导、用户手动编辑或配置管理命令（写入前 TypeBox 校验）。
  - **读取方**：进程启动时合并四层配置并校验；`session_start` 时将 `Session-Locked` 段拍成只读快照；运行中监听或按命令刷新 `Hot-Reload` 段。

---

#### 2. `%APPDATA%\pi-assistant\credentials.dat`（DPAPI 加密凭证）

- **物理路径**：`%APPDATA%\pi-assistant\credentials.dat`（不进工作区、不进 Git、不写入 `pi` 明文 `auth.json`）。
- **底层机制**：Windows DPAPI（`CurrentUser` 作用域）密文（Base64 或原始字节），通过 `powershell.exe -NoProfile -NonInteractive` 经 `stdin`/`stdout`（强制 UTF-8 / Base64，严禁命令行传明文）调用 `[System.Security.Cryptography.ProtectedData]::Protect/Unprotect`。

**解密后内存明文 JSON 结构与示例**：

```jsonc
{
  "version": 1,                                   // [工程补全]
  "updatedAt": "2026-11-26T10:15:00+08:00",       // [工程补全]
  "credentials": {                                // [规格明确] 单一 JSON 映射，键与 credentialRef 对应
    "pi-assistant/deepseek": "sk-deepseek-live-xxxxxxxxxxxx",
    "pi-assistant/rerank": "sk-siliconflow-xxxxxxxxxxxx",
    "pi-assistant/vision": "sk-vision-1b-xxxxxxxxxxxx",
    "pi-assistant/glm-judge": "sk-glm-1c-xxxxxxxxxxxx"
  }
}
```

- **保存与使用逻辑**：
  - **写入方**：`/setup` 与 `/credentials set|remove`；写盘时用 `proper-lockfile` 串行加锁防多实例写冲突，属 `Hot-Reload` 即时生效。
  - **读取方**：进程启动时**单次批量解密**缓存在主进程内存；每次云端鉴权前检查 `credentials.dat` 的 `mtime`，若被其他实例更新则重新批量解密刷新缓存；通过 `pi` 的 provider / API Key 解析扩展点动态注入，**绝不写入环境变量**；拉起任何子进程（沙箱/Sidecar/Git Bash/钩子）前按 `PA-SEC-08` 剥离所有已知云端 provider 环境变量。
  - **异常恢复**：换系统/换 Windows 账户/密文损坏导致解密失败时报 `CREDENTIAL_ERROR`，提示备份坏密文后重跑 `/setup` 或 `/credentials set`。

---

#### 3. `~/.pi/agent/trust.json`（`pi` 原生目录信任真相源）

- **物理路径**：`C:\Users\alice\.pi\agent\trust.json`（复用 `pi` 原生 `ProjectTrustStore`，为唯一信任真相源）。
- **底层类型**（已核查 `packages/coding-agent/src/core/trust-manager.ts`）：`Record<string, boolean | null | undefined>`，键为规范化目录路径，值 `true` 表示信任、`false` 表示明确拒绝。

**示例**：

```json
{
  "D:\\WebstormProjects\\finance-tools": true,
  "D:\\Downloads\\external-repo": false
}
```

- **保存与使用逻辑**：
  - **写入方**：`pi` 原生 `/trust` 命令（经 `proper-lockfile` 安全更新）。
  - **读取方**：助理通过 `DefaultResourceLoader` 的 `noContextFiles: true` 关闭 `pi` 默认祖先目录递归，在 `session_start` **直查 `ProjectTrustStore.get(cwd) === true`**（绝不调用在无 `.pi/` 目录时默认返 `true` 的 `ctx.isProjectTrusted()`）。仅当结果为 `true`（或 `cwd` 为默认信任的 `assistant-workspace`）时，才将 `cwd` 与同 Git 仓根的 `AGENTS.md`（及已信任项目 `.pi/skills` / `.agents/skills`）纳入静态前缀；1C 外部仓库钩子同样复用此真相源。

---

#### 4. 外部任务目录 `cwd`（`AGENTS.md` 与受控业务文件）

- **典型文件**：
  - `D:\WebstormProjects\finance-tools\AGENTS.md`（可选 `AGENTS.override.md`；**不加载 `CLAUDE.md`**，绝不越出 Git 仓库根向上递归）；
  - 业务代码/数据文件：`D:\WebstormProjects\finance-tools\scripts\export_csv.py`。
- **保存与使用逻辑**：
  - **高危启动目录降级**：若 `cwd` 是盘符根、系统目录、`%USERPROFILE%`、`%APPDATA%` 或 `assistant-workspace` 本身/祖先目录，**不自动授整子树可写权限**（写入升级层 3 确认），且通用目录置 `project_key = null`。
  - **读取与漂移追踪**：每次 `read`/`write`/`edit` 均记录指纹到会话 JSONL 的 `FileStateTracker`；覆盖已有文件前强校验防 `FILE_STALE_READ`。
  - **写前快照**：对非高危 `cwd` 执行 `write`/`edit` 且单文件 `<= 20MB` 时，自动落盘快照到 `state/backups/` 供 `/undo-edit` 恢复；`> 20MB` 跳备份升级层 3 确认。

---

### 2.2 证据层 `evidence/`（Git 仓外，只增不改，模型只读）

#### 5. `evidence/sessions/<session_id>.jsonl`（平铺会话轨迹树）

- **物理路径**：`<ws>/evidence/sessions/2026-11-26-csv-pdf-clean.jsonl`（无论在哪个 `cwd` 启动，全部平铺重定向至此，保证 M2 `raw_pointers` 物理路径永不失效）。
- **核心设计**：直接复用 `pi` v3 树状 JSONL（每行一条 JSON，以 `id` + `parentId` 构成多分支对话树）。除 `pi` 原生消息节点外，助理将**首帧冻结状态栏**（`type: "custom_message"`）和**外置核心状态**（`type: "custom"`，经 `pi.appendEntry` 写入，不进 LLM 上下文）全部挂载在树节点上——这样在 `/tree` 切分支或跨进程 `/resume` 时，只要沿当前活跃分支 `getBranch()` 重放，就能 100% 精确还原该分支对应的 `FileStateTracker`、`SourceIndex`、`activeSkills[]`、`todo` 与 `[1B] /pin`，彻底隔绝废弃分支污染。

**数据结构与贯穿示例**（同一文件内按行追加的典型节点）：

```jsonl
{"type":"session","version":3,"id":"2026-11-26-csv-pdf-clean","timestamp":"2026-11-26T20:05:00.000Z","cwd":"D:\\WebstormProjects\\finance-tools"}
{"type":"message","id":"e01","parentId":null,"timestamp":"2026-11-26T20:05:12.000Z","message":{"role":"user","content":"以后导出给 Excel 的中文 CSV 统一用 UTF-8-BOM，金额保留两位小数。帮我按 q4-report.pdf 第12-14页规则改写 scripts/export_csv.py，顺便我觉得大表用 polars 更爽，[附带图片已保存至: evidence/artifacts/2026-11-26-csv-pdf-clean/img-01.png（1280x720, 142KB）；当前纯文本模式未启用视觉分析]"}}
{"type":"custom_message","id":"e02","parentId":"e01","timestamp":"2026-11-26T20:05:12.120Z","customType":"assistant_status","display":false,"content":"<agent_status>\n<time>2026-11-26 20:05 | idle: 0m</time>\n<run id=\"run-01JFQ8K0M1N2P3Q4R5S6T7V8W9\" state=\"running\"/>\n<env cwd=\"d:/webstormprojects/finance-tools\" sandbox=\"docker\" git=\"clean\"/>\n<todos done=\"0\"/>\n</agent_status>","details":{"tokenEstimate":76,"droppedPriorities":[]}}
{"type":"message","id":"e03","parentId":"e02","timestamp":"2026-11-26T20:05:18.000Z","message":{"role":"assistant","reasoning_content":"先查知识库中 q4-report.pdf 与既有 CSV 规范笔记，再读 scripts/export_csv.py ...","content":[{"type":"toolCall","id":"call_01","name":"search_knowledge","arguments":{"query":"q4-report CSV 导出 编码 金额","type":"all","top_k":6}}]}}
{"type":"message","id":"e04","parentId":"e03","timestamp":"2026-11-26T20:05:18.450Z","message":{"role":"toolResult","toolCallId":"call_01","toolName":"search_knowledge","isError":false,"content":"[Top-4 命中，完整结果 14.2KB 已落盘至 evidence/artifacts/2026-11-26-csv-pdf-clean/art-01JFQ8K1.txt]\n1. [raw_doc] evidence/raw_docs/finance/q4-report.pdf (p12-14) ...\n2. [note] knowledge/notes/finance/csv-guide.md (#编码规范) ...\n3. [experience] knowledge/experience/excel-utf8-bom-pitfall.md (整篇) ..."}}
{"type":"custom","id":"e05","parentId":"e04","timestamp":"2026-11-26T20:05:19.000Z","customType":"active_skills","data":{"skills":[{"name":"local-data-processing","description":"CSV/Excel/JSON/PDF 清洗与统计分析","path":"apps/personal-assistant/skills/local-data-processing/SKILL.md","activatedBy":"read","lastUsedAt":"2026-11-26T20:05:19.000Z"}]}}
{"type":"custom","id":"e06","parentId":"e05","timestamp":"2026-11-26T20:05:22.000Z","customType":"file_state","data":{"files":{"d:/webstormprojects/finance-tools/scripts/export_csv.py":{"mtimeMs":1764187522000,"size":1840,"lastSeenSha256":"7d4a9102e5c3...882f","op":"edit"},"d:/assistant-workspace/knowledge/notes/finance/csv-guide.md":{"mtimeMs":1764180000000,"size":2410,"lastSeenSha256":"4b227777d4dd...a910","op":"read"}}}}
{"type":"custom","id":"e07","parentId":"e06","timestamp":"2026-11-26T20:05:22.100Z","customType":"source_index","data":{"entries":[{"kind":"pdf","path":"evidence/raw_docs/finance/q4-report.pdf","pages":[12,13,14],"totalPages":15,"op":"search"},{"kind":"note","path":"knowledge/notes/finance/csv-guide.md","headings":["编码规范","金额格式化"],"op":"read"},{"kind":"experience","path":"knowledge/experience/excel-utf8-bom-pitfall.md","op":"search"},{"kind":"file","path":"d:/webstormprojects/finance-tools/scripts/export_csv.py","op":"edit"},{"kind":"artifact","path":"evidence/artifacts/2026-11-26-csv-pdf-clean/art-01JFQ8K1.txt","op":"spill"}]}}
{"type":"custom","id":"e07b","parentId":"e07","timestamp":"2026-11-26T20:05:25.000Z","customType":"todo_state","data":{"taskId":"task-01JFQ8J8A0B1C2D3E4F5G6H7J8","items":[{"id":"t1","taskId":"task-01JFQ8J8A0B1C2D3E4F5G6H7J8","title":"核对 Q4 报表规则并改写 export_csv.py","status":"completed","criteria":"脚本输出 UTF-8-BOM CSV 且金额保留两位小数","verify":"code","verify_cmd":"python3 -m pytest tests/test_export_csv.py","verified":true,"verified_by":"verify_cmd"}]}}
{"type":"message","id":"e08","parentId":"e07b","timestamp":"2026-11-26T20:05:28.000Z","message":{"role":"assistant","content":"已按规则改写 export_csv.py 并通过验证 [来源: raw_docs/finance/q4-report.pdf#p12-14] [来源: notes/finance/csv-guide.md#编码规范]。"}}
{"type":"custom","id":"e09","parentId":"e08","timestamp":"2026-11-26T20:05:28.005Z","customType":"turn_meta","data":{"runId":"run-01JFQ8K0M1N2P3Q4R5S6T7V8W9","userEntryId":"e01","assistantEntryId":"e08","hasExternalSource":true,"untrustedExternalInput":false,"citationAudit":{"checked":2,"unmatched":[]}}}
{"type":"custom","id":"e10","parentId":"e09","timestamp":"2026-11-26T20:10:00.000Z","customType":"pinned_anchors","data":{"phase":"1B","pins":[{"pinId":"pin-01JFQ8N0","kind":"text","content":"所有金额字段必须使用 Decimal 四舍五入，禁止浮点误差","tokenEstimate":24,"createdAt":"2026-11-26T20:10:00.000Z"}]}}
{"type":"compaction","id":"e11","parentId":"e10","timestamp":"2026-11-26T20:35:00.000Z","fromHook":true,"firstKeptEntryId":"e08","tokensBefore":61240,"summary":"## Goal\n...\n## Constraints\n...\n<pinned_requirements>\n- 所有金额字段必须使用 Decimal 四舍五入，禁止浮点误差\n</pinned_requirements>\n<external_state_snapshot note=\"todo/activeSkills 为压缩时刻快照，动态状态以最新 agent_status 为准\">\n...\n</external_state_snapshot>","details":{"phase":"1B","mode":"c2_structured","sourceIndexTokens":186}}
```

> **字段来源说明**：
> - `SessionHeader`、`SessionMessageEntry`、`CustomMessageEntry`、`CustomEntry`、`CompactionEntry` 骨架均为 `pi` 原生 `[规格明确]`；
> - `customType: "assistant_status"`、`active_skills`、`todo` 各字段（含 `taskId`/`criteria`/`verify`/`verify_cmd`/`verified`/`verified_by`/`cancel_reason`）、`FileStateTracker` 的 `{ mtimeMs, size, lastSeenSha256 }`、`hasExternalSource`、`untrustedExternalInput` 均为 `[规格明确]`；
> - `customType` 命名 `file_state`/`source_index`/`todo_state`/`turn_meta`/`pinned_anchors` 及其子字段包装为 `[工程补全]`。
> - `[二期挂点]`：二期 `ActionBudget` 通过 `customType: "action_budget"` 持久化（其中 `origin: "inferred"` 随分支重放，`origin: "manual"` 的 `session` 级配额跨分支生效）。

- **保存与使用逻辑**：
  - **写入方**：`pi` 消息循环追加对话与 `reasoning_content`；助理钩子在 `before_agent_start` 追加 `assistant_status`（`display: false`）；各子系统经 `pi.appendEntry` 追加外置状态；`[1B]` C2 在 `turn_end` / `agent_before_settle` 同步返回 `CompactionEntryDraft` 写入 `compaction` 节点。
  - **读取方**：
    1. 发往 DeepSeek 前：`context` 钩子读取紧邻 `user` 后的 `assistant_status` 折叠拼接到 `user` 正文末尾（保角色交替与 Prompt Cache）；
    2. 切分支 `/tree` 与 `/resume`：沿活跃分支 `getBranch()` 重放重建 `FileStateTracker`、`SourceIndex`、`activeSkills[]`、`todo` 与 `[1B] /pin`；
    3. 会话回查工具 `search_session_history`：默认沿 `getBranch()` 字面量检索并排除 `reasoning_content`；
    4. 后台 M1/M2 蒸馏消费 `distill_jobs`：结合 `state.sqlite` 的 `distill_watermarks` 截取分叉点后的新增切片；
    5. M2 `memory_get(id, includeRaw: true)`：按 `raw_pointers` 的 `(session_id, start_entry_id, end_entry_id)` 沿 `parentId` 链精准抽取活跃分支原文。

---

#### 6. `evidence/raw_docs/**`（原始资料只读区）

- **物理路径**：`<ws>/evidence/raw_docs/finance/q4-report.pdf`（支持用户自由建子目录分类）。
- **分期支持**：
  - **1A（纯本地零 API 成本）**：`.md` / `.txt`（BOM → 严格 UTF-8 → 严格 GB18030 解码，只读不改原文件）+ 纯文本层 `.pdf`（本机 `python3` + `pymupdf` 经 `scripts/parse_pdf.py` 按页抽取并做加密与 `< 30` 字/页扫描检测，支持混合 PDF 仅索引文本页并记录待 OCR 页码）。
  - **`[1B]`**：扩展 `.docx`、`.pptx`（记 `slide_range`）、`.html`（留源 URL）、`.epub`、独立图片笔记，以及扫描/混合 PDF 缺失页的云端 OCR。
- **保存与使用逻辑**：
  - **写入方**：用户手动拷贝或导入放置；模型文件工具处于 **Deny-list（仅可读不可写删）**。
  - **读取方**：`session_start` 后台扫描与 `/reindex` 读取并比对 `index/knowledge.sqlite` 的 `file_manifest`，变更时切分入库；对话中允许模型 `read`（`read` 触发单轮 `hasExternalSource = true`）。

---

#### 7. `[1B]` `evidence/parsed_cache/<file_sha256>.json`（云端 OCR / 图片转写缓存）

- **物理路径**：`<ws>/evidence/parsed_cache/9f86d081884c7d65...c4e2.json`（以源文件完整 `sha256` 命名，内容寻址，跨会话全局复用）。
- **核心价值**：云端 OCR / 图片视觉转写按次计费，且单次自动 OCR 设有硬闸门（默认 `<= 10` 页，超限报 `OCR_PAGE_LIMIT_EXCEEDED`）。缓存落盘在 `evidence/` 而非 `index/`，因此**删除重建 `index/knowledge.sqlite` 或更换嵌入模型时 100% 命中缓存零重复扣费**；且删除任意会话时保留该缓存。

**数据结构与示例**（`[工程补全]`，语义严格对齐 §3.3）：

```jsonc
{
  "schemaVersion": 1,                             // [工程补全]
  "fileSha256": "9f86d081884c7d659a2f...c4e2",    // [规格明确] 与 raw_docs 源文件哈希一致
  "sourceRelPath": "evidence/raw_docs/finance/q4-report.pdf", // [工程补全] 最近一次解析路径（仅参考）
  "mimeType": "application/pdf",                  // [工程补全]
  "ocrProvider": "cloud-vision-v1",               // [工程补全]
  "createdAt": "2026-11-26T20:40:00+08:00",
  "pages": [                                      // [规格明确] 仅对 <30字/页 的扫描页做云端 OCR
    {
      "pageNum": 15,
      "source": "cloud_ocr",
      "text": "附表 4：海外分支机构税率折算表\n| 区域 | 税率 | 舍入规则 |\n|---|---|---|\n| HK | 16.5% | 两位小数 |",
      "charCount": 68
    }
  ]
}
```

- **保存与使用逻辑**：
  - **写入方**：`[1B]` 索引流水线在通过 `<= 10` 页闸门（或用户执行 `/reindex raw_docs/... --pages 1-20` 放行）调用云端 OCR 后写入。
  - **读取方**：`index/knowledge.sqlite` 增量索引或全量重建时，先算源文件 `sha256` 并查 `parsed_cache/<sha256>.json`，命中则直接合并缺失页文本切块入库，不再调云端 API。

---

#### 8. `evidence/artifacts/<session_id>/<artifact_id>.<ext>`（C1 / 图片 / 超长粘贴落盘区）

- **物理路径**：
  - C1 大工具输出：`evidence/artifacts/2026-11-26-csv-pdf-clean/art-01JFQ8K1.txt`
  - 入口图片搬运：`evidence/artifacts/2026-11-26-csv-pdf-clean/img-01.png`
  - 超长粘贴原文（`> 12KB`）：`evidence/artifacts/2026-11-26-csv-pdf-clean/paste-01JFQ8J9.txt`
- **保存与使用逻辑**：
  - **写入方**：
    1. **`input` 钩子**（在 `/skill` 与模板展开之前）：搬运 `event.images` 与 TUI 剪贴板临时图 `os.tmpdir()/pi-clipboard-*`；对 `> 12KB` 原始文本按两级策略（先折 `> 2KB` 代码/引用块，仍超再按 `~1,000 Tokens` 收缩首尾）落盘原文，并置确定性 `untrustedExternalInput = true`；
    2. **`tool_result` 钩子（C1 写时落盘）**：除 **`read` 彻底豁免**外，所有工具输出超过 `8KB` 或 `200` 行时全文落盘，上下文中仅写冻结预览 + 路径（检索类工具按完整条数截断 Top-K）；主模型不支持图片时同步剥离工具返回的图片块并落盘；
    3. **防套娃规则**：对 `evidence/artifacts/` 执行 `bash`/`grep` 产出超长结果时**禁止再次落盘为新 artifact**，直接截断并提示改用 `read(offset, limit)`。
  - **读取方**：模型按需用 `read(offset, limit)` 分段精读（读取因超长粘贴落盘的文件在 `[1B]` 会联动标记当前 `TaskRun` 为 `tainted`；读取 `artifacts/` 均会标记单轮 `hasExternalSource = true` 并写入 `SourceIndex`）。
  - **清理策略**：随 `/sessions` 安全删除该会话一并清理，或按 `retention.artifactsDays` 到期清理。

---

#### 9. `evidence/traces/` 与 `[1C挂点]` `evidence/feedback/`

- **`evidence/traces/`（审计与费用账本，1A 写基础流 / 1C 支撑 `/cost` 与日/月预算）**：
  - 按 `runId`（前台运行：模型调用、缓存命中率 `prompt_cache_hit_tokens`、工具执行、审批决策、模式切换、`PA-CTX-05` 引用核验警告）与 `jobId`（后台任务：`sourceSessionId?`、`category: "profile_extract" | "episode_distill" | "c2_compaction" | "title" | "ocr"`）记录 JSONL 审计流。
  - **示例行（`[工程补全]`，字段语义对齐 §1.4/§2.1/§3.3）**：
    ```json
    {"ts":"2026-11-26T20:05:28.010Z","scope":"foreground","runId":"run-01JFQ8K0M1N2P3Q4R5S6T7V8W9","sessionId":"2026-11-26-csv-pdf-clean","event":"run_end","status":"completed","endReason":"all_done","iterations":2,"activeDurationMs":16000,"usage":{"inputTokens":6420,"cacheHitTokens":5180,"outputTokens":412,"costCny":0.014},"citationAudit":{"checked":2,"unmatched":[]}}
    ```
  - **关键归属**：后台 `jobId` 费用**不计入**前台 1A 单次运行预算，统一汇总至 1C 日/月总预算；**安全删除会话时明确保留 `evidence/traces/`**，确保跨会话 `/cost` 准确，仅按留存期清理。
- **`[1C挂点]` `evidence/feedback/`**：存 `/feedback` 收集的失败回流轨迹与归因草稿；删除对应会话时不删反馈记录，仅将失效会话引用标为 `session_deleted`。

---

### 2.3 知识层 `knowledge/`（唯一真相源，单一 Git 仓库 `main` 分支）

> **单仓无分支 Git 写入契约**：整个 `knowledge/` 是一个常驻 `main` 分支的单 Git 仓库。`/setup` 自动写入标准 `knowledge/.gitignore`（忽略 `.obsidian/`、`.DS_Store`、`Thumbs.db`、`*.swp`、`~$*`）并在缺失全局身份时往 `knowledge/.git/config` 写仓库局部身份（如 `pi-assistant <assistant@local>`）。所有后台自动写盘（M1/M2）与人工审批写盘（笔记/经验）**严格执行限定路径 `git add -- <exact_paths>` + `git commit`**（严禁 `git add -A`），遇 `.git/index.lock` 退避重试 3 次，失败记 `LOCK_TIMEOUT` 延后合并提交。

#### 10. `knowledge/memory/profile/{slot_key}.yaml`（M1 核心用户画像，6 槽文件）

- **物理路径**：6 个固定槽位各占 1 个 YAML 文件：
  - `identity_role.yaml`（`permanent`，职业与身份）
  - `domain_tools.yaml`（`permanent`，技术栈与环境）
  - `output_preference.yaml`（`permanent`，回复格式与表达习惯）
  - `hard_constraints.yaml`（`permanent`，明确禁忌与底线——**永不自动淘汰**）
  - `active_goals.yaml`（`temporary`，阶段性目标，默认 `ttl_days = 30`）
  - `unclassified_facts.yaml`（`permanent`，高价值兜底溢出桶，`[二期挂点]` 聚类建议新槽位）
- **单条长度约束**：`content <= 80 Tokens`、`scope <= 30 Tokens`（AI 抽取硬限；用户 `/memory add|edit` 超限仅轻告警不静默截断）。

**数据结构与示例**（`knowledge/memory/profile/hard_constraints.yaml`）：

```yaml
schema_version: 1                                 # [规格明确]
slot_key: hard_constraints                        # [规格明确]
items:
  - item_id: pref-01JFQ8K2M4N6P8Q0R2S4T6V8W0      # [规格明确] ULID 防撞号
    slot_key: hard_constraints                    # [规格明确]
    content: "导出供 Excel 打开的中文 CSV 默认使用 UTF-8-BOM，金额保留两位小数" # [规格明确] <= 80T
    scope: "仅限 CSV 导出，不适用于代码与 JSON"   # [规格明确] <= 30T
    backstory: "在 finance-tools 改写报表脚本时明确提出防 Excel 乱码规范"       # [规格明确] 不注入 Prompt
    memory_type: permanent                        # [规格明确] permanent | temporary
    inference_level: explicit                     # [规格明确] explicit | inferred
    source: ai_extracted                          # [规格明确] user_manual | ai_extracted
    locked: false                                 # [规格明确] true 时禁自动更新与淘汰
    evidence_quotes:                              # [规格明确] 不注入 Prompt；删会话时保留条目并清空/标失效引用
      - quote: "以后导出给 Excel 的中文 CSV 统一用 UTF-8-BOM，金额保留两位小数"
        session_id: "2026-11-26-csv-pdf-clean"
    distinct_sessions: 1                          # [规格明确]
    first_seen_at: "2026-11-26T20:06:10+08:00"    # [规格明确]
    last_active_at: "2026-11-26T20:06:10+08:00"   # [规格明确]
    ttl_days: null                                # [规格明确] temporary 默认 30，permanent 为 null
```

- **保存与使用逻辑**：
  - **写入方**（必须持 `state/writer.lock` 且走进程内单并发串行写队列 `concurrency = 1`）：
    1. 后台 **M1 Stateful Merger**：消费 `distill_jobs(profile_extract)` 或 `profile_candidates` 晋升结果，输出增量 Patch（`ADD/UPDATE/DELETE/NOOP`）。写盘前**乐观并发校验**目标 YAML 的磁盘 `sha256`（若用户外部编辑器改过则放弃写盘、重读重试 1 次），同时把旧值移入 `archive/YYYY.yaml`、每条 item 变更各写一条逆向快照到 `state.sqlite` 的 `profile_mutations`，最后限定路径 Git commit；
    2. 人工命令 `/memory add|edit|delete|lock|unlock|undo`（`/memory add|edit` 自动提权 `source: "user_manual"`）；
    3. 1A 同步撤回工具 `profile_revoke`（**只删不写**，命中 `tainted` 或 `untrustedExternalInput` 时转层 3 人工确认）。
  - **读取方**：进程内存缓存持有解析结果（读取 P99 `<= 10ms`）；每次 `session_start` 先对 6 个 YAML 做微秒级 `mtime` 快检（感知手工编辑并重载），再渲染 `<= 1,500 Tokens` 的 `<user_profile>` 锁定进静态前缀。
  - **损坏降级与淘汰**：单槽 YAML 语法或 Schema 校验失败时**不阻塞启动**，跳过损坏槽位（保留旧缓存或暂空），报 `CONFIG_INVALID` 并暂停 Merger 写该槽防覆写用户半成品；总预算超 `1,500 Tokens` 按四级淘汰移入 `archive/YYYY.yaml`（`① 临期/过期 temporary → ② 其余 temporary LRU → ③ unclassified_facts LRU → ④ permanent inferred LRU`；`user_manual`、`locked`、`hard_constraints` 永不淘汰）。

---

#### 11. `knowledge/memory/profile/suppressed.yaml`（M1 抑制表）与 `archive/YYYY.yaml`（冷归档）

- **`suppressed.yaml` 示例**（纯文本真相源；对应向量缓存派生在 `index/memory_index.sqlite`）：

```yaml
schema_version: 1                                 # [工程补全]
suppressed_items:                                 # [规格明确]
  - id: sup-01JFQ8A0K1M2N3P4Q5R6S7T8V9            # [规格明确] ULID 主键，供 /memory unsuppress <id>
    slot_key: output_preference                   # [规格明确]
    content: "每次回答末尾自动附带英文翻译"       # [规格明确]
    suppressed_at: "2026-11-20T18:30:00+08:00"    # [规格明确]
    reason: "user_revoked"                        # [规格明确] user_deleted | user_undone | user_revoked
```

- **保存与使用逻辑（`suppressed.yaml`）**：
  - **写入方**：用户执行 `/memory delete`（`user_deleted`）、`/memory undo` 撤销 `ADD`/`UPDATE`（`user_undone`）或 `profile_revoke`（`user_revoked`）时追加，并同步刷新 `memory_index.sqlite` 的 `suppressed_vec` 向量缓存。
  - **解除机制**：仅用户手动 `/memory unsuppress <id>`，或用户后续以 `explicit` 显式重新声明该偏好（Merger 落盘同时自动移除抑制项并刷向量缓存），或 `/memory undo` 撤销 `DELETE` 时移除。
  - **读取方**：M1 Merger 落盘前做前置命中判定（同 `slot_key` 下归一化文本相同，或 `bge-m3` 余弦相似度 `>= 0.85`）——命中则直接 `NOOP` 丢弃 `inferred` 信号；Ollama 离线时退化为仅文本匹配，并将 `inferred` 暂留 `profile_candidates` 不直写画像。

- **`archive/YYYY.yaml` 示例**（如 `knowledge/memory/profile/archive/2026.yaml`）：

```yaml
schema_version: 1                                 # [工程补全]
year: 2026                                        # [工程补全]
archived_items:                                   # [工程补全]
  - archive_id: arc-01JFQ8K3X0Y1Z2                # [工程补全] 供 /memory undo UPDATE 精准清理重复归档
    archived_at: "2026-11-26T20:06:10+08:00"
    archive_reason: "conflict_overwritten"        # conflict_overwritten | ttl_expired | closure_event | budget_evicted
    mutation_id: "mut-01JFQ8K3A1B2C3D4E5F6G7H8J9" # [工程补全] 关联 state.sqlite profile_mutations
    item:
      item_id: pref-01JF00OLD00000000000000000
      slot_key: hard_constraints
      content: "导出 CSV 默认使用 UTF-8"
      scope: "CSV 导出"
      memory_type: permanent
      inference_level: inferred
      source: ai_extracted
```

- **协同要点**：`/memory undo` 撤销一条 `UPDATE` 时，不仅恢复 `{slot_key}.yaml` 旧值、把被撤新值写入 `suppressed.yaml`，还会根据 `mutation_id` 从 `archive/YYYY.yaml` 清除该次合并刚移入的旧值重复归档副本。

---

#### 12. `knowledge/memory/events/YYYY-MM.jsonl`（M2 情景记忆事件流）

- **物理路径**：`<ws>/knowledge/memory/events/2026-11.jsonl`。
- **绝对不变量**：**严格 Append-Only**，只向当前自然月文件末尾追加新行，严禁原地改写历史月份文件，也不提供破坏不可变日志的 `/memory purge`。所有 `UPDATE` / `SUPERSEDE` / `DELETE` 的 `target_id` 一律指向卡片的**根 ID**（初始 `ADD` 或 `SUPERSEDE` 建卡时的 `id`）。

**四种事件操作示例**（体现严格按月分片追加与跨月 `target_id` 指向同一根 ID）：

```jsonl
# 文件 1：knowledge/memory/events/2026-11.jsonl（只向当月末尾追加）
{"id":"evt-01JFQ8M9X2A4B6C8D0E2F4G6H8","op":"ADD","target_id":null,"session_id":"2026-11-26-csv-pdf-clean","timestamp":"2026-11-26T20:12:00+08:00","expires_at":null,"topic":"Q4财务CSV导出规则改造","entities":["q4-report.pdf","export_csv.py","UTF-8-BOM"],"project_key":"d:/webstormprojects/finance-tools","project_label":"finance-tools","confidence":"verified","context_prefix":"[2026-11-26 会话: Q4财务CSV导出规则改造 | 实体: q4-report.pdf, export_csv.py]","summary":"按 Q4 报表第 12-14 页规则改写 export_csv.py，输出 UTF-8-BOM 编码且金额保留两位小数，单测已通过。","decisions":["CSV 导出统一使用 UTF-8-BOM","金额舍入改为两位小数"],"open_loops":["补做 q4-report.pdf 第 15 页扫描页 OCR 核对税率表"],"artifacts":["d:/webstormprojects/finance-tools/scripts/export_csv.py","knowledge/notes/finance/csv-guide.md"],"raw_pointers":[{"session_id":"2026-11-26-csv-pdf-clean","start_entry_id":"e01","end_entry_id":"e08"}]}
{"id":"evt-01JFQ9A1B2C3D4E5F6G7H8J9K0","op":"UPDATE","target_id":"evt-01JFQ8M9X2A4B6C8D0E2F4G6H8","session_id":"2026-11-27-ocr-check","timestamp":"2026-11-27T10:20:00+08:00","open_loops":[],"artifacts":["evidence/parsed_cache/9f86d081...c4e2.json"],"raw_pointers":[{"session_id":"2026-11-27-ocr-check","start_entry_id":"e01","end_entry_id":"e06"}]}

# 文件 2：knowledge/memory/events/2026-12.jsonl（跨月新事件绝不回改 2026-11.jsonl，仅凭 target_id 关联）
{"id":"evt-01JFR0S1P2E3R4S5E6D7E8F9G0","op":"SUPERSEDE","target_id":"evt-01JFQ8M9X2A4B6C8D0E2F4G6H8","session_id":"2026-12-01-new-format","timestamp":"2026-12-01T09:00:00+08:00","expires_at":null,"topic":"财务导出全面迁移至 Parquet","entities":["Parquet","export_csv.py"],"project_key":"d:/webstormprojects/finance-tools","project_label":"finance-tools","confidence":"verified","context_prefix":"[2026-12-01 会话: 财务导出全面迁移至 Parquet | 实体: Parquet]","summary":"全面弃用 CSV 方案，财务导出改为 Parquet 并配套新脚本。","decisions":["财务导出主格式切换为 Parquet"],"open_loops":[],"artifacts":["d:/webstormprojects/finance-tools/scripts/export_parquet.py"],"raw_pointers":[{"session_id":"2026-12-01-new-format","start_entry_id":"e01","end_entry_id":"e14"}]}
{"id":"evt-01JFR1D1E2L3E4T5E6M7E8N9T0","op":"DELETE","target_id":"evt-01JFR0S1P2E3R4S5E6D7E8F9G0","timestamp":"2026-12-02T11:00:00+08:00","reason":"user_forget"}
```

- **Reducer 物化语义（写进 `index/memory_index.sqlite`）**：
  - **重放序**：严格按 `YYYY-MM.jsonl` **文件名升序 + 文件内物理行号升序**（免疫 Windows 本机时钟回拨）；
  - **`UPDATE`**：状态快照字段（`topic`/`summary`/`decisions`/`open_loops`/`confidence`/`expires_at`）省略（`undefined`）保留原值，显式传 `[]`/`null` 执行清空（如上例清空已闭环的 `open_loops`）；追溯字段（`entities`/`artifacts`/`raw_pointers`）去重追加合并；
  - **`SUPERSEDE`**：单条原子事件，同一事务将 `target_id` 置 `superseded` 并以本事件 `id` 作为新活跃卡片根 ID 建卡；
  - **`DELETE`**：最小字段墓碑，由 `/memory forget <evt_id>` 追加，置 `target_id` 为 `deleted` 在活跃视图屏蔽。

---

#### 13. `knowledge/experience/*.md`（程序记忆：条件避坑经验）

- **物理路径**：`<ws>/knowledge/experience/excel-utf8-bom-pitfall.md`。
- **核心约束**：单篇建议 `<= 600` 字（超限入库不截断但 `/doctor` 报体积告警）；**无论新建还是修改一律强制人工 Diff 审批**（不走新建笔记免审）；在 `knowledge.sqlite` 中**永远整篇单块入库、绝不按字数切块、禁止时间衰减、过滤 `deprecated`**。

**数据结构与示例**：

```markdown
---
title: "Windows Excel 打开 UTF-8 CSV 中文乱码避坑"
when_to_use: "生成或导出供 Windows Excel 直接双击打开的中文 CSV 文件时"
symptoms:
  - "Excel 打开 CSV 出现乱码"
  - "pandas to_csv encoding utf-8 中文变问号"
tags: ["csv", "excel", "encoding", "windows"]
status: active
---

## 核心做法
1. Python 写入 CSV 必须显式指定 `encoding="utf-8-sig"`（写入 UTF-8 BOM 头 `0xEF 0xBB 0xBF`）。
2. Node.js 写入前在首部拼接 `"\uFEFF"`。
3. 仅针对面向 Excel 的导出文件加 BOM；供程序/JSON/Git 消费的数据文件禁止加 BOM。
```

> 全部 frontmatter 字段（`title`、`when_to_use`、`symptoms?`、`tags`、`status: active | deprecated`）均为 `[规格明确]`。

- **保存与使用逻辑**：
  - **写入方**：人工编辑、经人工 Diff 审批的 `write`/`edit`/`apply_note_changeset`，或 `[1C]` `/evolve` 离线提议经人审合入；附限定路径 Git commit。
  - **读取方**：`knowledge.sqlite` 重点索引 `title + when_to_use + symptoms + tags`；`search_knowledge(type: "all" | "experience")` 命中时整篇返回并附 `[type: experience]`；当总篇数 `<= 25` 篇时额外直显于 `browse_knowledge_index` 轻目录供模型按需 `read`。

---

#### 14. `knowledge/notes/**/*.md` 与 `knowledge/notes/_index.md`

- **笔记结构示例**（`knowledge/notes/finance/csv-guide.md`）：

```markdown
---
title: "财务 CSV 导出与编码规范"
tags: ["finance", "csv", "spec"]
date: "2026-11-26"
aliases: ["CSV编码规范", "财务CSV规范"]
source_doc: "raw_docs/finance/q4-report.pdf"
---

# 财务 CSV 导出与编码规范

## 编码规范
依据 [[q4-report]] 第 12–14 页口径，面向财务部门 Excel 对账的 CSV 统一使用 UTF-8-BOM。

## 金额格式化
金额字段统一使用定点小数保留两位，参见 [[finance/rounding-rules|舍入细则]]。
```

> `title`/`tags`/`date`/`aliases`/`source_doc`（支持 `string | string[]`，兼容省略 `evidence/` 前缀）与双链 `[[...]]` 均为 `[规格明确]`。

- **`knowledge/notes/_index.md` 示例**（不切块入库，专供 `browse_knowledge_index` 提供目录级 L0/L1 概览）：

```markdown
# 个人知识库目录说明

> 本区为手写说明，自动维护不会覆盖。

<!-- auto-index:start -->
- `finance/` (2 篇)
  - `finance/csv-guide.md` — 财务 CSV 导出与编码规范 [finance, csv, spec] (来源: raw_docs/finance/q4-report.pdf)
- `experience/` (1 篇活跃，<=25 篇直显)
  - `excel-utf8-bom-pitfall.md` — 何时用：生成或导出供 Windows Excel 直接双击打开的中文 CSV 文件时
<!-- auto-index:end -->
```

- **保存与使用逻辑**：
  - **写入审批**：
    - `knowledge/notes/` 单轮新建 `<= 3` 篇（Windows 大小写不敏感确认不重名）免弹窗确认直写并限定路径 Git commit；超过 3 篇自动转批量审批；
    - 修改/重命名/删除已有笔记走单文件 `renderDiff` 确认或批量 **`apply_note_changeset`**（汇总预览时锁 `base_sha256`，批准后逐文件 TOCTOU 复核，中途遇 `EBUSY` 等写入失败自动回滚已改文件，全成功后打 1 条限定路径 Git commit）。
  - **写后联动（3 步同步）**：① 写后自动校验 YAML frontmatter 与 `[[双链]]` 歧义；② 自动刷新 `_index.md` 标记区；③ 持 `writer.lock` 时毫秒级同步更新 `knowledge.sqlite` 的 FTS5 与 `file_manifest`，并在**同一事务内删除旧 `sqlite-vec` 向量、置 `vector_status = "pending"`**，随后低优先级异步补算 `bge-m3` 新向量。
  - **同源簇限流协同**：检索时 `knowledge.sqlite` 读取笔记的 `source_doc`，把 `csv-guide.md` 与 `q4-report.pdf` 归为同一同源簇，在默认 `top_k = 6` 下该簇最多占 `ceil(6/3) = 2` 席，防止笔记和原始 PDF 重复霸榜。

---

#### 15. `knowledge/prompts/*.md` 与 `knowledge/skills/<name>/SKILL.md`

- **`knowledge/prompts/*.md`（自定义斜杠命令模板）**：复用 `pi` 提示词模板（如 `knowledge/prompts/weekly-review.md` 注册为 `/weekly-review`）；加载时若与 `pi` 或助理内置命令重名，**直接拒绝注册并报 `CONFIG_INVALID`**；`[1B]` `intent-router` 仅审查用户附带的 `<args>`，不审固定模板正文。
- **`knowledge/skills/<name>/SKILL.md`（用户/进化沉淀 Skills）**：单篇正文软上限 `<= 2,000 Tokens`，细碎参考表拆至同目录子文档按需读取；**三方同名覆盖优先级**：`已信任项目 Skill (.pi/skills 或 .agents/skills) > knowledge/skills/ > 应用内置默认 Skills`；激活后记录在会话 JSONL 的 `active_skills`（LRU 软上限 5 个），可用 `/skills [list|off <name>|clear]` 管理。

---

### 2.4 运行态持久化层 `state/`（Git 仓外，不可随意删除）

`state/` 承载跨进程写协调、异步队列、水位线、运行检查点与外部文件快照。除 `/doctor` 故障重建外不应手工删除；若 `state.sqlite` 损坏，`/doctor` 支持备份坏库后新建空库，并从 `evidence/sessions/` 恢复会话登记与基础水位线（候选池与历史 `profile_mutations` 重置），绝不触碰 `knowledge/`。

#### 16. `state/writer.lock`（工作区最小单写锁）

- **物理路径**：`<ws>/state/writer.lock`。
- **核心作用**：同一工作区只允许 1 个活跃进程拥有写者身份（消费 `distill_jobs`、执行 M1/M2 写盘、提交 `knowledge/` Git、更新 `index/*.sqlite`）。其他并发打开的终端实例自动降级为**只读记忆模式**（可正常对话与检索、异步任务入 `state.sqlite` 队列等待持锁实例消费，状态栏显示 `Memory: read-only (另一实例持锁)`）。

**数据结构与示例**：

```jsonc
{
  "pid": 18420,                                   // [规格明确] 持锁进程 PID
  "startedAt": "2026-11-26T20:00:00.000Z",        // [规格明确] 进程创建时间，防 Windows PID 复用误判
  "acquiredAt": "2026-11-26T20:00:00.120Z",       // [工程补全] 获锁时间
  "host": "ALICE-WIN11",                          // [工程补全] 诊断信息
  "version": 1                                    // [工程补全]
}
```

- **保存与使用逻辑**：
  - **进程存活判定函数（全项目复用）**：同时校验 OS 中 `pid` 存在 **且** 该进程的真实创建时间与 `startedAt` 一致（防止 Windows 上原进程崩溃退出后 PID 被其他无关进程复用导致误判）；`TaskRun` 孤儿收敛与 `active_sessions` 租约清理复用同一函数。
  - **1A/1B 被动接管**：未持锁实例在 `session_start` 或用户执行显式 `/memory` 写/删/撤销前检查锁文件；若原主进程已死亡则自动接管转为写者；若主进程仍存活，显式同步写/删/撤销立即报 `LOCK_TIMEOUT` 提示去主实例（PID 18420）操作（`[1C挂点]` 补后台心跳自动主从接管）。
  - **释放时机**：仅在 `session_shutdown (reason === "quit")` 或进程退出信号时释放；会话内 `/new`/`/resume`/`/fork`/`/reload` **绝不释放写锁**。

---

#### 17. `state/state.sqlite`（运行态关系数据库，WAL + `busy_timeout = 5000`）

- **物理路径**：`<ws>/state/state.sqlite`。启用 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`，支持多实例并发读和受控写入（例如只读实例登记 `active_sessions` 与向 `distill_jobs` 入队）。
- **内部 9 张核心表 + 1 张 `[1C挂点]` 表**：

```sql
-- 1. 会话登记表（支持 /sessions 按 project_key 过滤、搜索与逻辑归档）
CREATE TABLE sessions (
  session_id   TEXT PRIMARY KEY,                  -- [规格明确] 对应 evidence/sessions/<id>.jsonl
  project_key  TEXT,                              -- [规格明确] 规范化路径或 NULL（通用目录/工作区内）
  project_label TEXT,                             -- [工程补全] 展示名，如 "finance-tools"
  title        TEXT,                              -- [工程补全] 会话标题（可由异步非思考模型生成）
  created_at   TEXT NOT NULL,                     -- [工程补全]
  updated_at   TEXT NOT NULL,                     -- [工程补全]
  archived_at  TEXT                               -- [规格明确] NULL=活跃；非NULL=逻辑归档（不挪 JSONL）
);

-- 2. 跨实例活跃会话租约表（防删除活跃会话、防启动巡检抢跑）
CREATE TABLE active_sessions (
  session_id   TEXT NOT NULL,                     -- [规格明确]
  pid          INTEGER NOT NULL,                  -- [规格明确] 占用实例 PID
  started_at   TEXT NOT NULL,                     -- [规格明确] 实例创建时间（防 PID 复用）
  updated_at   TEXT NOT NULL,                     -- [规格明确]
  PRIMARY KEY (session_id, pid)
);

-- 3. TaskRun 状态机、预算账本与检查点表
CREATE TABLE task_runs (
  run_id             TEXT PRIMARY KEY,            -- [规格明确] ULID
  session_id         TEXT NOT NULL,               -- [规格明确]
  parent_run_id      TEXT,                        -- [规格明确] 续跑/追问链指向前一个 runId
  active_task_id     TEXT,                        -- [规格明确] 绑定未结 todo 任务链（防续跑被判 no_todo）
  status             TEXT NOT NULL,               -- [规格明确] running | waiting_for_approval | completed | partially_completed | failed | cancelled | budget_exceeded
  end_reason         TEXT,                        -- [规格明确] 见 §1.4 标准 endReason 字典（如 all_done / process_crashed）
  owner_pid          INTEGER NOT NULL,            -- [规格明确] ownerPid，用于崩溃孤儿收敛
  owner_started_at   TEXT NOT NULL,               -- [规格明确] ownerStartedAt
  iterations         INTEGER NOT NULL DEFAULT 0,  -- [规格明确] 本 runId 内 LLM 推理轮数（不含瞬态重试，上限 25）
  active_duration_ms INTEGER NOT NULL DEFAULT 0,  -- [规格明确] 活跃执行时长（扣除 waiting_for_approval，上限 15m）
  tokens_used        INTEGER NOT NULL DEFAULT 0,  -- [规格明确]
  cost_cny           REAL NOT NULL DEFAULT 0.0,   -- [规格明确] 按含 Prompt Cache 折扣的真实计费口径
  tainted            INTEGER NOT NULL DEFAULT 0,  -- [规格明确] 0/1，读入不可信外部内容置 1
  checkpoint_json    TEXT,                        -- [工程补全] 供崩溃后恢复查看的检查点快照
  created_at         TEXT NOT NULL,
  ended_at           TEXT
);

-- 4. M1 候选观察池（inferred 线索门控：3 会话 + >=2 天晋升，30 天未晋升清理）
CREATE TABLE profile_candidates (
  candidate_id       TEXT PRIMARY KEY,            -- [工程补全] ULID
  slot_key           TEXT NOT NULL,               -- [规格明确] 6 个槽位之一
  normalized_content TEXT NOT NULL,               -- [工程补全] 归一化文本，用于同槽位 Top-10 粗筛
  content            TEXT NOT NULL,               -- [规格明确] <= 80 Tokens
  scope              TEXT,                        -- [规格明确] <= 30 Tokens
  backstory          TEXT,                        -- [工程补全]
  distinct_sessions  INTEGER NOT NULL DEFAULT 1,  -- [规格明确] >= 3 触发确定性晋升
  session_ids_json   TEXT NOT NULL,               -- [工程补全] 已印证 session_id 集合，防同会话重复计数
  evidence_quotes_json TEXT NOT NULL,             -- [规格明确] 删会话时保留候选并清空悬空 quote 引用
  first_seen_at      TEXT NOT NULL,               -- [规格明确] 与 last_seen_at 跨度需 >= 2 天
  last_seen_at       TEXT NOT NULL,               -- [规格明确] 超 30 天未晋升自动清理
  status             TEXT NOT NULL DEFAULT 'pending' -- [工程补全] pending | promoted | closed | suppressed
);

-- 5. M1 单条 item 变更逆向快照表（保留最近 20 条，支撑 /memory undo [mutation_id]）
CREATE TABLE profile_mutations (
  mutation_id        TEXT PRIMARY KEY,            -- [规格明确] 单条 item 变更对应 1 条独立 ID
  slot_key           TEXT NOT NULL,               -- [规格明确]
  item_id            TEXT NOT NULL,               -- [规格明确] 指向 {slot_key}.yaml 中的 item_id
  op                 TEXT NOT NULL,               -- [规格明确] ADD | UPDATE | DELETE
  before_json        TEXT,                        -- [规格明确] 变更前完整 item 快照（ADD 时为 NULL）
  after_json         TEXT,                        -- [规格明确] 变更后完整 item 快照（DELETE 时为 NULL；undo 前做当前值一致性校验）
  archive_id         TEXT,                        -- [工程补全] UPDATE 时移入 archive/YYYY.yaml 的副本 ID，供 undo 去重清理
  source_candidate_id TEXT,                       -- [工程补全] 若来自候选池晋升，undo ADD/UPDATE 时同步抑制源候选
  source_session_id  TEXT,                        -- [规格明确] 删会话时清空该悬空引用但保留逆向链
  implicit_correction INTEGER NOT NULL DEFAULT 0, -- [规格明确] 被 undo 后打标 1 供 Bad Case 收集
  undone_at          TEXT,                        -- [工程补全] NULL=未撤；非NULL=已撤
  created_at         TEXT NOT NULL
);

-- 6. M1/M2 共用异步蒸馏幂等队列
CREATE TABLE distill_jobs (
  job_id             TEXT PRIMARY KEY,            -- [规格明确] 对应 traces/ 的后台 jobId
  session_id         TEXT NOT NULL,               -- [规格明确]
  start_entry_id     TEXT NOT NULL,               -- [规格明确] 固化切片起点（/memory on 恢复时不重算切片）
  end_entry_id       TEXT NOT NULL,               -- [规格明确] 固化切片终点
  job_type           TEXT NOT NULL,               -- [规格明确] profile_extract | episode_distill
  status             TEXT NOT NULL DEFAULT 'pending', -- [规格明确] pending | running | done | failed
  retry_count        INTEGER NOT NULL DEFAULT 0,  -- [规格明确] 业务失败 <= 3 次，超限入 failed 死信
  rate_limit_backoff_until TEXT,                  -- [规格明确] 前台让路或 429 独立退避（不消耗 retry_count）
  rate_limit_since   TEXT,                        -- [规格明确] 连续让路/限流超 30 分钟时暂停并告警
  last_error         TEXT,                        -- [工程补全]
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE(session_id, start_entry_id, end_entry_id, job_type) -- [规格明确] 唯一幂等键
);

-- 7. M1/M2 独立分支水位线与已审/已蒸馏 entry_id 表
CREATE TABLE distill_watermarks (
  session_id         TEXT NOT NULL,               -- [规格明确]
  pipeline           TEXT NOT NULL,               -- [规格明确] m1_profile | m2_episode
  branch_leaf_id     TEXT NOT NULL,               -- [规格明确] 最近一次推进到的分支叶子 entry_id（单调递增）
  reviewed_entries_json TEXT NOT NULL,            -- [规格明确] 已审/已蒸馏 entry_id 集合（沿当前分支向上回溯首次命中即分叉点 e2；含 1B intent-router 已判轮与 /fork 继承点）
  skip_reason        TEXT,                        -- [规格明确] 如 skipped_memory_off（/memory off 期间跳过，永不翻旧账）
  updated_at         TEXT NOT NULL,
  PRIMARY KEY (session_id, pipeline)
);

-- 8. 全局持久运行态开关表
CREATE TABLE runtime_flags (
  flag_key           TEXT PRIMARY KEY,            -- [规格明确] 如 "memory_enabled"
  flag_value         TEXT NOT NULL,               -- [规格明确] "true" | "false"
  updated_at         TEXT NOT NULL
);

-- 9. 有副作用工具幂等账本（防瞬态重试或任务恢复造成重复写入）
CREATE TABLE idempotency_ledger (
  idempotency_key    TEXT PRIMARY KEY,            -- [工程补全] hash(runId, toolCallId, canonicalArgs)
  run_id             TEXT NOT NULL,               -- [工程补全]
  tool_name          TEXT NOT NULL,               -- [工程补全]
  result_summary     TEXT,                        -- [工程补全]
  created_at         TEXT NOT NULL
);

-- 10. [1C挂点] 外部仓库自定义钩子脚本哈希表
CREATE TABLE hook_script_hashes (
  script_path        TEXT PRIMARY KEY,            -- [规格明确] 规范化脚本路径
  sha256             TEXT NOT NULL,               -- [规格明确] 变更时自动停用并要求人工复核
  approved_at        TEXT NOT NULL
);
```

**贯穿场景关键样例行（JSON 视图）**：

```jsonc
{
  "sessions": {
    "session_id": "2026-11-26-csv-pdf-clean",
    "project_key": "d:/webstormprojects/finance-tools",
    "project_label": "finance-tools",
    "title": "Q4 报表 CSV 规则改造",
    "archived_at": null
  },
  "active_sessions": {
    "session_id": "2026-11-26-csv-pdf-clean",
    "pid": 18420,
    "started_at": "2026-11-26T20:00:00.000Z"
  },
  "task_runs": {
    "run_id": "run-01JFQ8K0M1N2P3Q4R5S6T7V8W9",
    "session_id": "2026-11-26-csv-pdf-clean",
    "parent_run_id": null,
    "active_task_id": "task-01JFQ8J8A0B1C2D3E4F5G6H7J8",
    "status": "completed",
    "end_reason": "all_done",
    "owner_pid": 18420,
    "owner_started_at": "2026-11-26T20:00:00.000Z",
    "iterations": 2,
    "active_duration_ms": 16000,
    "tokens_used": 6832,
    "cost_cny": 0.014,
    "tainted": 0
  },
  "profile_candidates": {
    "candidate_id": "cand-01JFQ8K4M5N6P7Q8",
    "slot_key": "domain_tools",
    "content": "处理大型表格数据时倾向使用 polars 而非 pandas",
    "distinct_sessions": 2,
    "session_ids_json": "[\"2026-11-22-log-agg\",\"2026-11-26-csv-pdf-clean\"]",
    "first_seen_at": "2026-11-22T11:00:00+08:00",
    "last_seen_at": "2026-11-26T20:06:10+08:00",
    "status": "pending"
  },
  "profile_mutations": {
    "mutation_id": "mut-01JFQ8K3A1B2C3D4E5F6G7H8J9",
    "slot_key": "hard_constraints",
    "item_id": "pref-01JFQ8K2M4N6P8Q0R2S4T6V8W0",
    "op": "UPDATE",
    "archive_id": "arc-01JFQ8K3X0Y1Z2",
    "source_session_id": "2026-11-26-csv-pdf-clean",
    "implicit_correction": 0,
    "undone_at": null
  },
  "distill_jobs": {
    "job_id": "job-01JFQ8L0A1B2C3D4",
    "session_id": "2026-11-26-csv-pdf-clean",
    "start_entry_id": "e01",
    "end_entry_id": "e08",
    "job_type": "episode_distill",
    "status": "done",
    "retry_count": 0
  },
  "distill_watermarks": {
    "session_id": "2026-11-26-csv-pdf-clean",
    "pipeline": "m2_episode",
    "branch_leaf_id": "e08",
    "reviewed_entries_json": "[\"e01\",\"e08\"]",
    "skip_reason": null
  },
  "runtime_flags": {
    "flag_key": "memory_enabled",
    "flag_value": "true"
  }
}
```

---

#### 18. `state/backups/`（外部受控目录写前快照与 `/undo-edit` 栈）

- **物理路径与边界**：`<ws>/state/backups/`，**仅托管 `knowledge/` 之外的外部受控目录 `cwd`**（`knowledge/` 变更走 Git 历史回滚）；单文件 `> 20MB` 跳过全量自动备份，升级为层 3 人工确认。
- **目录与元数据结构（`[工程补全]`，行为完全按 §2.1 规格）**：
  - `state/backups/blobs/<sha256>.bak`：按内容哈希去重保存的写前/写后文件字节；
  - `state/backups/index.jsonl`（或 `state.sqlite` 附表）：按物理时间顺序记录每一步 `write`/`edit` 的撤销栈条目，另维护每文件独立 `redo` 槽防连续 `/undo-edit` 乒乓死循环。

**示例**（改写 `scripts/export_csv.py` 的快照记录与 `redo` 槽）：

```jsonc
{
  "undoStack": [
    {
      "backupId": "bak-01JFQ8K201",               // [工程补全] ULID
      "targetPath": "d:/webstormprojects/finance-tools/scripts/export_csv.py", // [规格明确] 规范化路径
      "sessionId": "2026-11-26-csv-pdf-clean",    // [规格明确] 删会话时清理仅归属该会话的快照
      "entryId": "e06",                           // [规格明确] 写入时所属会话节点与分支（列表中标非当前分支）
      "op": "edit",                               // [规格明确] write | edit
      "beforeSha256": "1c9e440a...001a",          // [规格明确] write 新建文件时为 null
      "beforeBlob": "state/backups/blobs/1c9e440a...001a.bak",
      "afterSha256": "7d4a9102e5c3...882f",       // [规格明确] 恢复前校验磁盘当前哈希必须等于此值
      "status": "active",                         // [规格明确] active | undone
      "createdAt": "2026-11-26T20:05:21.900Z"
    }
  ],
  "redoSlots": {                                  // [规格明确] 每文件独立 redo 槽，绝不压回 undo 栈顶
    "d:/webstormprojects/finance-tools/scripts/export_csv.py": null // 撤销后写入恢复前状态；新 write/edit 自动清空
  }
}
```

- **保存与使用逻辑**：
  - **写入方**：`write`/`edit` 工具修改非高危 `cwd` 文件（`<= 20MB`）前原子落盘旧内容与 `beforeSha256`，落盘完成后回填 `afterSha256` 并清空该文件 `redoSlots`；
  - **撤销逻辑（`/undo-edit`）**：对同一文件只允许按时间倒序一步一步撤销最新一条 `status === "active"` 记录（不同文件互不阻塞）。恢复前计算磁盘当前 `sha256`：若不等于 `afterSha256`（已被外部编辑器改过）则拒绝静默覆盖并展示差异由用户确认；校验通过后写回 `beforeBlob`（若 `beforeSha256 === null` 则删除新建文件），将该记录置 `undone`，把恢复前状态存入 `redoSlots[targetPath]`，且**刻意不刷新 `FileStateTracker`**，迫使模型下次编辑前重新 `read`。

---

### 2.5 纯派生检索层 `index/`（Git 仓外，可随时 `rm -rf` 全量重建）

> **核心不变量**：`index/` 下两个 SQLite 库不含任何不可再生数据。任一 `index_meta` 中的 `schema_version` / 嵌入模型名 / 维度 / 分词或切分参数发生变化，均将向量索引标记失效并提示全量重建，严禁新旧向量混用。

#### 19. `index/knowledge.sqlite`（知识库单库混合检索）

- **物理路径**：`<ws>/index/knowledge.sqlite`（单库事务承载 `file_manifest` + 原文分块 + FTS5 中文预分词 + `sqlite-vec` `bge-m3` 向量 + `index_meta`）。
- **白名单扫描范围**：仅 `knowledge/notes/`（不含 `_index.md`）、`knowledge/experience/`、`evidence/raw_docs/`。明确排除 `knowledge/memory/`、`knowledge/skills/`、`knowledge/prompts/`、`.git/`。

**表结构定义**：

```sql
-- 1. 索引元信息（检测模型/分词/切分变更）
CREATE TABLE index_meta (
  key                TEXT PRIMARY KEY,            -- [规格明确] schema_version | embedding_model | embedding_dim | tokenizer | chunk_params | rerank_config
  value              TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- 2. 增量同步文件清单（支持断点续建与跳过无效文件防空转）
CREATE TABLE file_manifest (
  path               TEXT PRIMARY KEY,            -- [规格明确] 规范化相对工作区路径
  mtime_ms           INTEGER NOT NULL,            -- [规格明确] 一级快检
  size               INTEGER NOT NULL,            -- [规格明确] 一级快检
  sha256             TEXT,                        -- [规格明确] mtime/size 变动才重算
  status             TEXT NOT NULL,               -- [规格明确] indexed | partial_needs_ocr | skipped_needs_ocr | skipped_encrypted | skipped_missing_parser | failed_corrupted | unsupported
  vector_status      TEXT NOT NULL,               -- [规格明确] ready | pending（写后同步 FTS5 时先置 pending 并删旧向量）
  pending_ocr_pages  TEXT,                        -- [规格明确] JSON 数组，如 "[15]"，供 1B 仅补跑扫描页
  error_reason       TEXT                         -- [规格明确] 如 ENCODING_ERROR / missing_pymupdf
);

-- 3. 结构感知分块主表（experience 整篇单块，notes/raw_docs 350-600T 切块）
CREATE TABLE chunks (
  chunk_id           TEXT PRIMARY KEY,            -- [工程补全] ULID 或 hash(path, seq)
  path               TEXT NOT NULL REFERENCES file_manifest(path) ON DELETE CASCADE,
  doc_type           TEXT NOT NULL,               -- [规格明确] note | raw_doc | experience
  seq                INTEGER NOT NULL,            -- [工程补全] 块序号，供合并相邻命中块
  title              TEXT,                        -- [规格明确]
  section            TEXT,                        -- [规格明确] H1 > H2 > H3 标题链
  page_range         TEXT,                        -- [规格明确] PDF 页码如 "12-14" 或 PPT slide_range
  tags_json          TEXT,                        -- [规格明确] JSON 数组
  doc_date           TEXT,                        -- [规格明确]
  source_doc_json    TEXT,                        -- [规格明确] 归一化后的 source_doc 路径数组，用于同源簇席位限流
  experience_status  TEXT,                        -- [规格明确] experience 专用：active | deprecated（检索过滤 deprecated）
  struct_prefix      TEXT NOT NULL,               -- [规格明确] [文档: ... | 路径: ... | 章节: ... | 页码: ...]
  content_raw        TEXT NOT NULL,               -- [规格明确] 原始正文（含表格续块重复表头 / 代码续块围栏）
  content_segmented  TEXT NOT NULL                -- [规格明确] Intl.Segmenter('zh-CN') 预分词影子文本（experience 仅拼 title+when_to_use+symptoms+tags）
);

-- 4. FTS5 稀疏检索虚表（查询端去停用词后用 OR + bm25() 排序，绝不隐式 AND 零召回）
CREATE VIRTUAL TABLE chunks_fts USING fts5(
  chunk_id UNINDEXED,
  content_segmented,
  tokenize='unicode61'
);

-- 5. sqlite-vec 稠密检索虚表（bge-m3 1024 维；若版本不支持原生元数据预过滤则过采样 30->120 后过滤）
CREATE VIRTUAL TABLE chunks_vec USING vec0(
  chunk_id TEXT PRIMARY KEY,
  embedding FLOAT[1024]
);
```

**贯穿场景样例行**：

```jsonc
{
  "file_manifest": [
    {
      "path": "evidence/raw_docs/finance/q4-report.pdf",
      "mtime_ms": 1764180000000,
      "size": 1482090,
      "sha256": "9f86d081884c7d659a2f...c4e2",
      "status": "partial_needs_ocr",              // 1A 文本页 1-14 已入库，第 15 页扫描页留待 1B OCR
      "vector_status": "ready",
      "pending_ocr_pages": "[15]",
      "error_reason": null
    },
    {
      "path": "knowledge/notes/finance/csv-guide.md",
      "mtime_ms": 1764187522000,
      "size": 2410,
      "sha256": "4b227777d4dd1fc6...a910",
      "status": "indexed",
      "vector_status": "pending",                 // 刚被本会话改写：FTS5 已同步，旧向量已删，等 P4 低优补算
      "pending_ocr_pages": null,
      "error_reason": null
    }
  ],
  "chunks_sample": {
    "chunk_id": "chk-q4-012",
    "path": "evidence/raw_docs/finance/q4-report.pdf",
    "doc_type": "raw_doc",
    "seq": 12,
    "title": "2026 Q4 财务对账规范",
    "section": "第三章 导出格式 > 3.2 CSV 编码",
    "page_range": "12-14",
    "source_doc_json": "[\"evidence/raw_docs/finance/q4-report.pdf\"]",
    "struct_prefix": "[文档: 2026 Q4 财务对账规范 | 路径: evidence/raw_docs/finance/q4-report.pdf | 章节: 第三章 导出格式 > 3.2 CSV 编码 | 页码: 12-14 | 标签: finance | 更新: 2026-11-20]",
    "content_raw": "面向财务部 Excel 打开的中文 CSV 文件须采用 UTF-8-BOM 编码，金额保留两位小数...",
    "content_segmented": "面向 财务部 Excel 打开 中文 CSV 文件 采用 UTF-8-BOM 编码 金额 保留 两位 小数"
  }
}
```

- **保存与使用逻辑**：
  - **写入方（必须持 `writer.lock`）**：① `session_start` 后台增量扫描与 `/reindex`（对 `mtime`/`size` 变化文件重算 `sha256`；删除已移除文件的级联分块与向量）；② 本会话写/改白名单文件后，毫秒级**同事务更新 `chunks` + `chunks_fts` + `file_manifest`，立即删除旧 `chunks_vec` 置 `vector_status = "pending"`**，随后走 Ollama P4 最低优微批（4–8 条/批）补算 `bge-m3` 并置 `ready`。
  - **读取方**：`search_knowledge(query, type?, dir?, tags?, top_k?)` 执行 5 步混合流水线：元数据过滤 → FTS5 Top-30 + `sqlite-vec` Top-30（Ollama 离线降级纯 FTS5 并标 `degraded: "fts_only"`）→ 本地 RRF（`k = 60`）取 Top-20 → 云端 Rerank（3 秒硬超时回退 RRF）→ 合并同文档相邻块 + **`source_doc` 同源簇限流**（最多 `ceil(top_k / 3)` 席，默认 2 席）。

---

#### 20. `index/memory_index.sqlite`（M2 物化视图 + M1 抑制向量缓存）

- **物理路径**：`<ws>/index/memory_index.sqlite`（100% 纯派生自 `knowledge/memory/events/YYYY-MM.jsonl` 与 `knowledge/memory/profile/suppressed.yaml`）。

**表结构定义**：

```sql
-- 1. 索引元信息（同 knowledge.sqlite，记录嵌入模型版本与重放游标）
CREATE TABLE index_meta (
  key                TEXT PRIMARY KEY,            -- [规格明确] schema_version | embedding_model | last_replayed_file | last_replayed_line
  value              TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- 2. M2 情景卡片物化视图（严格按 YYYY-MM.jsonl 文件名升序 + 物理行号升序重放 Reducer 生成）
CREATE TABLE episode_cards (
  root_id            TEXT PRIMARY KEY,            -- [规格明确] 初始 ADD 或 SUPERSEDE 建卡时的 evt_id
  status             TEXT NOT NULL,               -- [规格明确] active | superseded | deleted
  project_key        TEXT,                        -- [规格明确] 规范化路径或 NULL（支撑双池 TOC 精确匹配）
  project_label      TEXT,                        -- [规格明确]
  topic              TEXT NOT NULL,               -- [规格明确]
  summary            TEXT NOT NULL,               -- [规格明确]
  context_prefix     TEXT NOT NULL,               -- [规格明确]
  confidence         TEXT NOT NULL,               -- [规格明确]
  decisions_json     TEXT NOT NULL,               -- [规格明确] UPDATE 覆写/清空
  open_loops_json    TEXT NOT NULL,               -- [规格明确] 非空卡片在项目池优先保活
  entities_json      TEXT NOT NULL,               -- [规格明确] UPDATE 去重追加
  artifacts_json     TEXT NOT NULL,               -- [规格明确] UPDATE 去重追加
  raw_pointers_json  TEXT NOT NULL,               -- [规格明确] [{session_id, start_entry_id, end_entry_id}] 去重追加
  expires_at         TEXT,                        -- [规格明确] 非 NULL 且已过期时在活跃视图屏蔽
  created_at         TEXT NOT NULL,               -- [工程补全] 初始建卡事件时间
  updated_at         TEXT NOT NULL                -- [规格明确] 最后生效事件 timestamp（软衰减天数 d 基准）
);
CREATE INDEX idx_episode_toc ON episode_cards(status, project_key, updated_at DESC);

-- 3. M2 稀疏检索虚表
CREATE VIRTUAL TABLE episode_fts USING fts5(
  root_id UNINDEXED,
  content_segmented,                              -- [规格明确] Intl.Segmenter 预分词（topic+summary+entities+decisions+open_loops）
  tokenize='unicode61'
);

-- 4. M2 稠密向量虚表（支撑 memory_search 与余弦底线 0.50 熔断）
CREATE VIRTUAL TABLE episode_vec USING vec0(
  root_id TEXT PRIMARY KEY,
  embedding FLOAT[1024]
);

-- 5. M1 suppressed.yaml 向量缓存（支撑 >= 0.85 余弦相似度防复生）
CREATE TABLE suppressed_meta (
  sup_id             TEXT PRIMARY KEY,            -- [规格明确] 对应 suppressed.yaml 的 id (sup-01J...)
  slot_key           TEXT NOT NULL,
  content            TEXT NOT NULL
);
CREATE VIRTUAL TABLE suppressed_vec USING vec0(
  sup_id TEXT PRIMARY KEY,
  embedding FLOAT[1024]
);
```

- **保存与使用逻辑**：
  - **写入方（持 `writer.lock`）**：每当 `events/YYYY-MM.jsonl` 追加新事件或 `suppressed.yaml` 增删条目时同步增量更新；全量重建时按 `YYYY-MM.jsonl` 文件名+物理行号重放。
  - **读取方**：
    1. `session_start`：执行 1 次毫秒级 SQL 生成 `Memory TOC`（当前项目池按 `project_key` 精确匹配、无 30 天硬门槛、`open_loops` 优先保活最多 5 席；全局近期池 30 天内、单外部项目 `<= 2` 席补满至 8 席）；
    2. `memory_search`：双路 FTS5 + `episode_vec`（余弦 `< 0.50` 且未命中精确实体/短语/路径标识符直接空返熔断；离线退纯 FTS5）→ 按理论上限 RRF 归一化 → `0.80 * relevance + 0.20 * 0.5^(d/45)` 软衰减排序；
    3. `memory_get(id, includeRaw?)`：查 `episode_cards` 返完整卡片，若 `includeRaw: true` 则凭 `raw_pointers_json` 去读 `evidence/sessions/<session_id>.jsonl` 活跃分支原文；
    4. M1 Merger：查 `suppressed_vec` 做 `>= 0.85` 防复生判定。

---

## 三、从磁盘到模型：关键 Prompt 投影态

理解了磁盘上的 20 类文件之后，最后一个拼图是：**这些静态文件如何投影装配成发往 DeepSeek API 的消息流，同时 100% 守住 KV Cache 命中率？**

### 3.1 静态前缀冻结区（`session_start` 一次投影，会话内字节级不变）

静态前缀按固定顺序由 5 类磁盘文件投影生成，渲染全文（不含 Tool Definitions）设软上限 **`<= 6,000 Tokens`**（超限告警但不静默截断，由 `/doctor` 输出分段体积明细）：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ [System Prompt 静态前缀 — session_start 锁定只读快照，本会话严禁修改]       │
│                                                                         │
│ 1. 自定义 preamble（替换 pi 默认 Coding preamble，剔除内置 docs）           │
│    + 5 级指令冲突铁律 + 事实/推断/假设区分纪律 + 不变环境常量(OS/Shell/ws)  │
│      ← 来源：内置模板 + assistant.config.json (Session-Locked)           │
│                                                                         │
│ 2. <user_profile>（<= 1,500 Tokens，仅投影 slot_key + content + scope）   │
│      ← 来源：knowledge/memory/profile/{6 slots}.yaml（mtime 内存缓存）    │
│    示例投影：                                                            │
│    <user_profile>                                                       │
│    - [hard_constraints] 导出供 Excel 打开的中文 CSV 默认使用 UTF-8-BOM，    │
│      金额保留两位小数 (scope: 仅限 CSV 导出，不适用于代码与 JSON)          │
│    </user_profile>                                                      │
│                                                                         │
│ 3. <memory_toc>（<= 8 席 / <= 400 Tokens；冷启动为空时不注入占位块）       │
│      ← 来源：index/memory_index.sqlite 一次双池 SQL（项目 5 席 + 全局 3 席）│
│    示例投影：                                                            │
│    <memory_toc>                                                         │
│    [evt-01JFQ8M9X2A4B6C8D0E2F4G6H8] 2026-11-26 Q4财务CSV导出规则改造 | 待办: 1 │
│    </memory_toc>                                                        │
│                                                                         │
│ 4. 项目规则 AGENTS.md（仅 ProjectTrustStore.get(cwd) === true 时注入）    │
│      ← 来源：~/.pi/agent/trust.json 门控 + <cwd>/AGENTS.md（不递归越仓根） │
│                                                                         │
│ 5. Skills 元数据目录（仅 name + description + 路径；正文按需 read）       │
│      ← 来源：已信任项目 Skill > knowledge/skills/ > 应用内置 Skills       │
├─────────────────────────────────────────────────────────────────────────┤
│ [Tool Definitions — 固定顺序；本会话停用工具只拦执行，下个会话才移除 schema] │
└─────────────────────────────────────────────────────────────────────────┘
```

> **为什么会话中途改记忆、切配置、停工具都不改这里？**
> 哪怕用户在对话中执行 `/memory off`、`/memory forget`、`profile_revoke`、修改 `Session-Locked` 配置或 `/tools disable`，变化都立即生效在工具拦截层/SQLite 索引层，但**绝不回改当前会话已锁定的静态前缀**，把前缀刷新推迟到下一次 `session_start`，从而保住整场会话的 DeepSeek Prompt Cache 命中率。

### 3.2 动态消息与 `<agent_status>` 冻结折叠态

每轮新用户输入经 3 步投影为严格 `user / assistant / tool` 交替的消息流：

1. **落盘形态**（`evidence/sessions/<id>.jsonl`）：`e01`（`role: "user"`，已由 `input` 钩子把图片和 `> 12KB` 超长粘贴替换为落盘预览）紧跟 `e02`（`custom_message`, `customType: "assistant_status"`, `display: false`）。因为 `display: false`，TUI 用户气泡零污染；因为已冻结落盘，内容永不随时间跳动。
2. **发送形态**（`context` 钩子发往 DeepSeek 前确定性拼接）：把紧邻的 `assistant_status` 拼接到 `user` 末尾形成单条 `user` 消息——历史轮次的折叠结果每轮字节级恒定，100% 命中缓存（下为已激活 Skill 与 `todo` 后的后续轮次折叠示意）：
   ```text
   role: "user"
   content: |
     以后导出给 Excel 的中文 CSV 统一用 UTF-8-BOM，金额保留两位小数。帮我按 q4-report.pdf 第12-14页规则改写 scripts/export_csv.py ...

     <agent_status>
     <time>2026-11-26 20:05 | idle: 0m</time>
     <run id="run-01JFQ8K0M1N2P3Q4R5S6T7V8W9" state="running"/>
     <env cwd="d:/webstormprojects/finance-tools" sandbox="docker" git="clean"/>
     <skills>local-data-processing</skills>
     <todos done="0">
       - [in_progress] t1: 核对 Q4 报表规则并改写 export_csv.py
     </todos>
     </agent_status>
   ```
3. **体积硬限（`<= 500 Tokens`）与四级保底裁剪**：超限时按 `P3（工具统计/交互间隔） → P2（activeSkills/cwd/Git） → P1（todo/FileStateTracker 新增漂移缩条数）` 依次裁减，`P0`（分钟时间、`runId`/状态、全部硬告警如 `tainted`/`Sandbox: off`/`Intent: degraded`/`Memory: read-only`）永不裁剪。
4. **同轮多步工具调用跳变尾注**：同轮工具调用之间严禁插 `user`/`system` 消息；仅当 `todo` 变更或连续报错时，在当步 `toolResult` 末尾追加单行永久提示（如 `[status: todo t1 -> completed (verified)]`）。

### 3.3 `[1B]` C2 结构化摘要固定挂载区块

当对话在 `turn_end` / `agent_before_settle` 触发双门限 `min(contextWindow * 0.70, 60_000)` 时（1A 阶段由 `pi` 原生 `usage` + `overflow` 兜底），由 DeepSeek 非思考模式同步生成 5 槽位摘要，并由代码**确定性挂载外置状态（绝不经 LLM 改写）**后原子写入 `evidence/sessions/<id>.jsonl` 的 `type: "compaction"` 节点：

```markdown
## Goal / Constraints / Decisions / Failed Attempts / Next Steps
（由 DeepSeek 非思考模式提炼；若单轮自身超阈值则切在完整 tool_calls+toolResults 之后，前半段写入 Progress In Current Turn）

<pinned_requirements>
<!-- 来自会话 JSONL custom(pinned_anchors)，总量硬上限 <= 压缩阈值 20% -->
- 所有金额字段必须使用 Decimal 四舍五入，禁止浮点误差
</pinned_requirements>

<external_state_snapshot note="todo/activeSkills 为压缩时刻快照，动态状态以最新 agent_status 为准">
  <active_skills>
    - local-data-processing (apps/personal-assistant/skills/local-data-processing/SKILL.md)
  </active_skills>
  <todos taskId="task-01JFQ8J8A0B1C2D3E4F5G6H7J8">
    - [completed, verified] t1: 核对 Q4 报表规则并改写 export_csv.py
  </todos>
  <source_index viewBudgetTokens="800">
    <!-- 校验侧全量仍留存会话 JSONL 供 PA-CTX-05；展示侧超 800T 时优先保已改文件/活跃文件/失败命令，折叠早期只读项 -->
    - [edit] d:/webstormprojects/finance-tools/scripts/export_csv.py
    - [pdf] evidence/raw_docs/finance/q4-report.pdf (p12-14)
    - [note] knowledge/notes/finance/csv-guide.md
  </source_index>
</external_state_snapshot>
```

> **防循环与兜底保护**：释放幅度 `< 15%` 进入冷却防抖；连续失败 2 次熔断（`COMPACTION_CIRCUIT_OPEN`），降级按 `0.90 * contextWindow` 逐步缩减保留轮数 N；原文在 `evidence/sessions/<id>.jsonl` 永存，模型可随时调用 `search_session_history` 沿活跃分支回查。

---

## 四、多文件协同工作全链路走查

下面用贯穿全文的同一套真实 ID，追踪 6 条最核心的端到端业务链路，看清每一步**读了哪个文件、写了哪个文件、靠什么主键联动**。

### 链路 1：冷启动与 `session_start` 冻结（进入可对话状态）

1. **读配置与解密凭证**：依次合并内置默认 ← `%APPDATA%\pi-assistant\assistant.config.json` ← `<ws>/assistant.config.json` ← CLI 参数（TypeBox 校验；失败则拦对话但放行 `/doctor`/`/setup`）→ 读 `%APPDATA%\pi-assistant\credentials.dat` 单次 PowerShell DPAPI 批量解密至内存。
2. **工作区写锁与崩溃自愈**：
   - 尝试获取 `state/writer.lock`（记录 `pid: 18420`, `startedAt`）；若锁存在则校验原进程是否存活——已死则被动接管，存活则本实例进入 `Memory: read-only`；
   - 打开 `state/state.sqlite`（WAL + 5s）：用同一存活函数扫描 `task_runs`（将已死进程的 `running`/`waiting_for_approval` 孤儿收敛为 `failed / process_crashed`）并清理 `active_sessions` 死租约；
   - 读 `runtime_flags.memory_enabled` 判断是否处于全局 `/memory off`。
3. **动态重算 `cwd` 上下文与静态前缀装配**（每次 `session_start` / `/resume` 切项目都重算）：
   - 规范化 `cwd = "d:/webstormprojects/finance-tools"`，计算 `project_key`；
   - 读 `~/.pi/agent/trust.json` 直查 `ProjectTrustStore.get(cwd) === true`，通过则加载 `<cwd>/AGENTS.md` 与已信任项目 Skills；
   - 对 `knowledge/memory/profile/*.yaml` 做 `mtime` 快检加载内存缓存，渲染 `<user_profile>`（`<= 1,500T`）；
   - 查 `index/memory_index.sqlite` 的 `episode_cards`（双池 SQL）渲染 `<memory_toc>`（`<= 400T`）；
   - 锁定整个静态前缀（软预算 `<= 6,000T`）与 `Session-Locked` 配置快照。
4. **会话登记与后台异步启动**：
   - 在 `state.sqlite` 写入 `sessions`（`session_id`, `project_key`）与 `active_sessions` 租约；
   - 后台异步拉起三件事（均不阻塞 TUI）：① 预热本地 Ollama `qwen3-4b`；② 持锁实例按 `file_manifest` 增量扫描 `notes/`/`experience/`/`raw_docs/`；③ 对比近期 `evidence/sessions/*.jsonl` 末节点与 `distill_watermarks`（跳过 `active_sessions` 他实例占用会话），对空闲超 30 分钟的漏蒸馏会话补建 `distill_jobs`。

---

### 链路 2：单轮前台对话、C1 落盘、防盲改与外部文件撤销（`/undo-edit`）

1. **用户输入入口（`e01` → `e02`）**：
   - `input` 钩子拦截剪贴板临时图，搬运至 `evidence/artifacts/2026-11-26-csv-pdf-clean/img-01.png`，在消息正文替换为纯文本路径提示；若文本 `> 12KB` 则折叠落盘并置确定性 `untrustedExternalInput = true`；
   - `[1B]` `before_agent_start` 调用 `intent-router`（`<= 1500ms` 同步屏障，逻辑 `OR` 合并 `untrustedExternalInput`）；
   - 冻结 `<agent_status>` 落盘为 `e02`（`custom_message`, `display: false`），发往 DeepSeek 前由 `context` 钩子折叠至 `e01` 末尾；在 `state.sqlite` 创建 `task_runs`（`run_id = run-01JFQ8K0...`, `status = running`）。
2. **工具执行与 C1 写时落盘（`e03` → `e04` → `e05..e07`）**：
   - 模型调 `search_knowledge` 返回 14.2KB > 8KB，触发 C1 写时落盘至 `evidence/artifacts/2026-11-26-csv-pdf-clean/art-01JFQ8K1.txt`，`e04` 仅存按条截断后的 Top-4 冻结预览；
   - 模型 `read` `SKILL.md` 和 `scripts/export_csv.py` → 经 `pi.appendEntry` 追加 `e05`（`active_skills`）、`e06`（`file_state` 记录 `mtimeMs/size/sha256`）与 `e07`（`source_index`）。
3. **防过期盲改 + 写前快照 + 同步验证**：
   - 模型调用 `edit` 修改 `scripts/export_csv.py`：先过 `FileStateTracker` 校验（若文件从未在本分支 `read` 或磁盘 `sha256` 已漂移，直接报错 `FILE_STALE_READ` 阻断盲改）；
   - 通过后且文件 `<= 20MB`，把旧内容（`1c9e...001a`）写入 `state/backups/blobs/` 并登记 `bak-01JFQ8K201`，清空该文件 `redoSlots`，执行写入并回填 `afterSha256 = 7d4a...882f`，更新 `e06`；
   - 模型将 `todo` `t1` 置 `completed` 时，Harness 当场在沙箱内同步跑 `verify_cmd`，退出码 0 置 `verified: true` 写入 `e07b`。
4. **运行收口与事后 `/undo-edit`**：
   - 助手输出带引用回答 `e08`，写入 `e09`（`turn_meta`），更新 `task_runs` 为 `completed (all_done)`，写账本至 `evidence/traces/`；
   - 若用户随后反悔执行 `/undo-edit`：查 `state/backups/` 找到 `export_csv.py` 最新一条 `active` 记录 `bak-01JFQ8K201` → 校验当前磁盘哈希等于 `7d4a...882f` → 写回 `1c9e...001a` → 标记 `undone` 并把 `7d4a...882f` 放入该文件独立 `redoSlots`（防下次 `/undo-edit` 乒乓）→ **不刷新 `FileStateTracker`**，下轮对话前两级快检立刻在 `<agent_status>` 提醒模型文件已变更、编辑前须重读。

---

### 链路 3：M1 核心画像全生命周期（抽取 → 候选池 → 合并 → 撤销防复生）

```mermaid
flowchart LR
    classDef ev fill:#e8f4fd,stroke:#1f6fb2,color:#111
    classDef st fill:#fff3e0,stroke:#e65100,color:#111
    classDef kn fill:#edf7ed,stroke:#2e7d32,color:#111
    classDef ix fill:#f3e8fd,stroke:#6a1b9a,color:#111

    S["evidence/sessions/<br/>2026-11-26-csv-pdf-clean.jsonl<br/>(e01 原文 + e09 turn_meta)"]:::ev
    Q["state.sqlite<br/>distill_jobs (profile_extract)<br/>+ distill_watermarks (m1)"]:::st
    C["state.sqlite<br/>profile_candidates<br/>(cand-01JFQ8K4: 2/3 会话)"]:::st
    M["state.sqlite<br/>profile_mutations<br/>(mut-01JFQ8K3)"]:::st
    P["knowledge/memory/profile/<br/>hard_constraints.yaml<br/>(pref-01JFQ8K2)"]:::kn
    A["knowledge/memory/profile/<br/>archive/2026.yaml<br/>(arc-01JFQ8K3)"]:::kn
    SUP["knowledge/memory/profile/<br/>suppressed.yaml<br/>(sup-01JFQ8...)"]:::kn
    MV["index/memory_index.sqlite<br/>suppressed_vec"]:::ix

    S -->|"切分未审轮次"| Q
    Q -->|"inferred 线索 (polars)"| C
    C -->|"distinct_sessions>=3 且 >=2天"| P
    Q -->|"explicit 规范 (UTF-8-BOM)"| P
    P -->|"冲突旧值归档"| A
    P -->|"写前 sha256 校验 + 逆向快照"| M
    M -->|"/memory undo 逆向恢复"| P
    M -->|"undo UPDATE 清重复归档"| A
    M -->|"undo ADD/UPDATE 写入抑制"| SUP
    SUP -->|"刷新防复生向量"| MV
    MV -.->|"Merger 落盘前 >=0.85 拦截"| Q
```

1. **触发与去重入队**：在 `session_shutdown`（所有 `reason` 均入队）、`/compact` 前或启动巡检时（`[1B]` 由 `intent-router` 的 `intent:async:memory_write` 单轮实时入队并记已审 `entry_id`），检查 `runtime_flags.memory_enabled === "true"` 后，按 `distill_watermarks (pipeline = 'm1_profile')` 截取未审轮次写入 `distill_jobs (job_type = 'profile_extract')`（`/fork` / `/clone` 继承父会话已审 `entry_id` 防刷 `distinct_sessions`）。
2. **无状态抽取与双路径分流**（持 `writer.lock`，前台流式时让路）：
   - 读 `e01` 用户原文（结合 `e09` 的 `hasExternalSource` 决定是否允许参考上一条助手消息），调云端 DeepSeek 非思考模式抽取并在服务端对 `evidence_quote` 做归一化容错校验；
   - **隐式线索**（“我觉得大表用 polars 更爽”）：`inferred` 禁直写画像，先入 `state.sqlite` 的 `profile_candidates`（按同槽位 Top-10 粗筛归并）；当前 `cand-01JFQ8K4` 累计 `distinct_sessions = 2`，等待第 3 个独立会话且跨度 `>= 2` 天后自动晋升；
   - **显式规范**（“以后导出给 Excel 的中文 CSV 统一用 UTF-8-BOM...”）：核验通过进入串行 Merger（`concurrency = 1`）。
3. **串行 Merger 落盘**：
   - 先查 `suppressed.yaml` + `memory_index.sqlite` `suppressed_vec`（若是 `explicit` 声明命中旧抑制项，自动从两处解除抑制）；
   - 读取 `hard_constraints.yaml` 并记快照 `sha256` → 写入新值 `pref-01JFQ8K2...` 前复核磁盘 `sha256`（防覆写用户手工编辑）→ 旧冲突值移入 `archive/2026.yaml`（`arc-01JFQ8K3`）→ 在 `state.sqlite` 的 `profile_mutations` 记逆向快照 `mut-01JFQ8K3` → 执行限定路径 `git add -- knowledge/memory/profile/... && git commit` → 推进 `distill_watermarks` → 下次 `session_start` 经 `mtime` 快检自动投影到 `<user_profile>`。
4. **撤销与即时撤回闭环**：
   - 执行 `/memory undo mut-01JFQ8K3`：校验 `hard_constraints.yaml` 当前值仍等于 `after_json` → 恢复旧值 → 删除 `archive/2026.yaml` 里的 `arc-01JFQ8K3` → 将被撤新值写入 `suppressed.yaml`（`reason: "user_undone"`）并刷新 `memory_index.sqlite` `suppressed_vec` → 打标 `implicit_correction = 1` → 限定路径 Git commit；
   - 对话中用户说“别记这个”调用 1A `profile_revoke`：直接同步删对应 YAML 条目 + 写 `suppressed.yaml (user_revoked)` + 清候选池 + 写 `profile_mutations`（不改写当前会话静态前缀）。

---

### 链路 4：M2 情景记忆蒸馏、物化与原文下钻（`memory_search` → `memory_get`）

1. **增量分片入队**：会话切换/退出或 `/compact` 前，按 `distill_watermarks (pipeline = 'm2_episode')` 找到当前活跃分支叶子与已蒸馏路径的最近公共祖先（分叉点），读取 `<= 2,000T` 只读背景 + `<= 10,000T` 新增片段（单批上限 `12,000T`，超长按完整用户轮拆多条有序 `distill_jobs`）。
2. **蒸馏决策与 Append-Only 落盘**：持锁 worker 调云端 DeepSeek 非思考模式，先查 `memory_index.sqlite` 的 Top-3 相似活跃卡片决定四选一（`ADD`/`UPDATE`/`SUPERSEDE`/`DELETE`）→ 以 Append-Only 仅向 `knowledge/memory/events/2026-11.jsonl` 末尾追加 `evt-01JFQ8M9...`（带 `raw_pointers: [{ session_id: "2026-11-26-csv-pdf-clean", start_entry_id: "e01", end_entry_id: "e08" }]`）→ 限定路径 Git commit。
3. **确定性物化与双池投影**：按 `YYYY-MM.jsonl` 文件名+行号序执行 Reducer 更新 `index/memory_index.sqlite` 的 `episode_cards`、`episode_fts` 与 `episode_vec`（P4 低优微批 `bge-m3`），推进 `distill_watermarks`；下次在 `finance-tools` 启动会话时，因 `project_key` 精确匹配且 `open_loops` 非空，该卡片直接进入静态前缀 `<memory_toc>` 当前项目池（前 5 席，不受 30 天窗口限制）。
4. **按需检索与活跃分支原文下钻**：
   - 模型调用 `memory_search("CSV 导出")` → `memory_index.sqlite` 双路召回 + `0.50` 余弦熔断 + RRF 理论上限归一化 + 45 天半衰期软衰减，返回 `evt-01JFQ8M9...` 摘要；
   - 模型需核对细节时调用 `memory_get("evt-01JFQ8M9...", includeRaw: true)` → 读 `episode_cards.raw_pointers_json` → 打开 `evidence/sessions/2026-11-26-csv-pdf-clean.jsonl`，沿 `parentId` 链精准抽取 `e01..e08` 活跃分支原文（完全隔绝 `/tree` 废弃分支；若该会话已被删除则平滑返回 `{ raw: null, reason: "session_deleted" }`）。

---

### 链路 5：资料与笔记入库、即时可见混合检索与引用核验（`PA-CTX-05`）

1. **原始资料入库与 `[1B]` OCR 缓存协同**：
   - `session_start` 或 `/reindex` 扫描 `evidence/raw_docs/finance/q4-report.pdf` → `mtime`/`size` 变动触发 `sha256 = 9f86d081...c4e2`；
   - **1A**：调 `scripts/parse_pdf.py`（`python3 + pymupdf`）逐页抽取，第 1–14 页切块入 `knowledge.sqlite`（`chunks` + `chunks_fts` + P4 `chunks_vec`），第 15 页 `< 30` 字判为扫描页，`file_manifest` 标 `status = "partial_needs_ocr"`, `pending_ocr_pages = "[15]"`；
   - **`[1B]`**：开启 OCR 后 `/reindex` 自动重扫 `partial_needs_ocr`，过 `<= 10` 页闸门调云端 OCR，先把第 15 页原文写进 `evidence/parsed_cache/9f86d081...c4e2.json`，再补切入 `knowledge.sqlite` 并置 `status = "indexed"`。日后若 `rm -rf index/` 重建，直接命中 `parsed_cache` 零 API 费。
2. **笔记审批落盘与写后即时可见**：
   - 模型通过 `apply_note_changeset` 修改 `knowledge/notes/finance/csv-guide.md`（或修改 `knowledge/experience/*.md` 强审）：预览时锁 `base_sha256` → 用户批准后落盘前 TOCTOU 复核 `sha256`（失败报 `FILE_STALE_READ`，中途写失败自动回滚已改文件）→ 写后校验 YAML frontmatter 与 `[[双链]]` → 刷新 `knowledge/notes/_index.md` 标记区 → 打包 1 条限定路径 Git commit；
   - **关键防旧向量残留协同**：持锁实例在落盘后毫秒级单事务更新 `knowledge.sqlite` 的 `chunks`、`chunks_fts` 和 `file_manifest`，并**立刻删除该文件旧的 `chunks_vec` 行、置 `vector_status = "pending"`**——紧接着的 `search_knowledge` 立刻能通过 FTS5 搜到新改的笔记且绝不会混出已删内容的旧向量，随后后台 P4 低优补算 `bge-m3` 新向量置 `ready`。
3. **混合检索与 5ms 引用锚点核验**：
   - `search_knowledge` 命中 `q4-report.pdf`（p12–14）、`csv-guide.md` 与 `excel-utf8-bom-pitfall.md`（整篇返回）；通过 `csv-guide.md` 的 `source_doc = "raw_docs/finance/q4-report.pdf"` 把两者归为同源簇限流 `<= 2` 席；
   - 检索结果自动记入会话 JSONL 的 `e07`（`source_index`）；
   - 助手流式输出 `e08` 完毕后 `<= 5ms` 内，代码剥离代码块并提取 `[来源: raw_docs/finance/q4-report.pdf#p12-14]`、`[来源: notes/finance/csv-guide.md#编码规范]`，经别名映射（`raw_docs/` ↔ `evidence/raw_docs/`、`notes/` ↔ `knowledge/notes/`）和标题/页码范围归一化校验，核对当前活跃分支的 `SourceIndex`：全命中则静默通过，若有编造路径或越界页码则仅在 TUI 尾部追加醒目警告并写入 `e09` 与 `evidence/traces/`（绝不修改发给后续 LLM 的持久化 `e08` 正文）。

---

### 链路 6：会话归档 / 安全删除、全局 `/memory off` 与灾难恢复

| 运维场景 | 读/校验的文件 | 变更/清理的文件 | 明确保持不动的文件（不变量） |
| :--- | :--- | :--- | :--- |
| **逻辑归档（`/sessions`）** | `state.sqlite` (`sessions`, `distill_watermarks`) | `state.sqlite.sessions` 打 `archived_at`；有未蒸馏增量则补入 1 次 `distill_jobs` 收尾 | `evidence/sessions/<id>.jsonl` 物理路径不动（保 M2 `raw_pointers` 零失效） |
| **安全删除会话（`/sessions`）** | 先查 `state.sqlite.active_sessions`（禁删活跃/他实例占用会话），再扫描 `memory_index.sqlite`、`profile/*.yaml`、`artifacts/<id>/` 展示影响面 | 物理删 `evidence/sessions/<id>.jsonl`、`evidence/artifacts/<id>/`、`state/backups/` 仅属该会话快照；清理 `state.sqlite` 中该会话的 `sessions`、`active_sessions`、`task_runs`、`distill_jobs`、`distill_watermarks` | 保留 `knowledge/` 全部 M1/M2/笔记（M2 下钻返回 `session_deleted`）、`evidence/parsed_cache/`、`evidence/traces/`（保 `/cost`）、`evidence/feedback/`（标失效）、`profile_candidates` 与 `profile_mutations`（清空悬空会话引用） |
| **全局 `/memory off`** | `state/writer.lock`（写前检查） | `state.sqlite.runtime_flags` 置 `memory_enabled = "false"`（跨实例持久）；暂停消费待处理 `distill_jobs`；关闭期间轮次推进 `distill_watermarks (skipped_memory_off)` 永不翻旧账 | 当前会话已锁定静态前缀 `<user_profile>`/`<memory_toc>` 保持冻结（下个会话停止注入）；已有 `knowledge/memory/` 文件不动 |
| **清空重建 `index/`（`rm -rf index/`）** | `knowledge/notes/`、`knowledge/experience/`、`evidence/raw_docs/`、`[1B] evidence/parsed_cache/`、`knowledge/memory/events/`、`suppressed.yaml` | 重建 `index/knowledge.sqlite` 与 `index/memory_index.sqlite`（全量文件序重放 + 重算向量；OCR 命中 `parsed_cache` 零扣费） | `knowledge/`、`evidence/`、`state/` 零数据损失 |
| **`state.sqlite` 损坏（`/doctor`）** | `PRAGMA integrity_check` 失败 → 扫描 `evidence/sessions/*.jsonl` | 备份坏库并新建空 `state/state.sqlite`；从 `evidence/sessions/` 恢复 `sessions` 登记与基础水位线（明示候选池与历史 `profile_mutations` 已重置） | 绝不触碰 `knowledge/`、`evidence/` 与 `%APPDATA%` 凭证 |

---

## 附录：高频操作 → 文件联动速查表

| 你想做什么 | 第一落点（主写文件） | 同步/异步联动更新的文件 |
| :--- | :--- | :--- |
| 修改模型参数 / 超时 / 预算 | `assistant.config.json` | `Hot-Reload` 即刻内存生效；`Session-Locked` 下个会话投影进静态前缀 |
| 录入/更换 API Key | `%APPDATA%\pi-assistant\credentials.dat` | 其他实例鉴权前经 `mtime` 自动重新批量解密 |
| 信任某个项目目录（`/trust`） | `~/.pi/agent/trust.json` | 下个会话 `session_start` 允许加载 `<cwd>/AGENTS.md` 与项目 Skills |
| 修改外部项目代码（`cwd`） | `<cwd>/**` + `state/backups/` | 会话 JSONL 追加 `file_state`、`source_index`；`/undo-edit` 写入独立 `redo` 槽 |
| 新建或批量整理笔记 | `knowledge/notes/**/*.md`（+ Git commit） | 刷新 `notes/_index.md` → 毫秒级更新 `knowledge.sqlite` FTS5 并删旧向量 → 低优补算 `bge-m3` |
| 沉淀或修改避坑经验 | `knowledge/experience/*.md`（强审 + Git） | 整篇单块同步入 `knowledge.sqlite`（无衰减）+ `<=25` 篇同步刷新 `_index.md` |
| 显式表达个人偏好 | `distill_jobs` → `knowledge/memory/profile/{slot}.yaml` | 冲突旧值进 `archive/YYYY.yaml` + 逆向快照进 `profile_mutations` + Git commit → 下会话注入 `<user_profile>` |
| 撤销/撤回误记画像 | `profile/{slot}.yaml` + `suppressed.yaml` | 清 `archive/YYYY.yaml` 重复项 + 更新 `profile_mutations` + 刷 `memory_index.sqlite` `suppressed_vec` |
| 结束长会话沉淀情景记忆 | `distill_jobs` → `knowledge/memory/events/YYYY-MM.jsonl` | 文件序 Reducer 刷新 `memory_index.sqlite` + 推进 `distill_watermarks` → 下会话进 `<memory_toc>` |
| 遗忘某条情景记忆（`/memory forget`） | 追加 `DELETE` 墓碑到当月 `events/YYYY-MM.jsonl` | 即时刷新 `memory_index.sqlite` 屏蔽活跃视图（不改写当前会话静态前缀） |

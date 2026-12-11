# 个人智能体助理 · 数据库 ER 图

从 [personal-assistant-data-model.md](../personal-assistant-data-model.md) 提取的**全部数据库表**，共 21 个对象、3 个 SQLite 库。

| 库 | 物理路径 | 对象数 | 性质 | 章节 |
| :--- | :--- | :--- | :--- | :--- |
| 运行态库 | `state/state.sqlite` | 10（9 张 1A + 1 张 `[1C挂点]`） | 不可随意删除，损坏走 `/doctor` 重建 | §17 |
| 知识检索库 | `index/knowledge.sqlite` | 5（3 实体表 + 1 FTS5 + 1 vec0） | 100% 纯派生，可 `rm -rf` 重建 | §19 |
| 记忆检索库 | `index/memory_index.sqlite` | 6（2 实体表 + 2 FTS5/vec0 + 2 抑制向量） | 100% 纯派生，可按事件文件序重放 | §20 |

## 产出文件

| 文件 | 用途 |
| :--- | :--- |
| [personal-assistant-er.xmi](./personal-assistant-er.xmi) | **XMI 2.1，EA 直接导入**：21 个 `uml:Class` 表 + 137 个属性列 + 14 条关联 + 一张已排版的 ER 图（含坐标与连线），带 `«table»`/`PK`/`FK` 与列注释 |
| [personal-assistant-er-labeled.xmi](./personal-assistant-er-labeled.xmi) | 同上，但**列名右侧直接带字段中文含义**（`session_id: TEXT [PK]  // 对应 evidence/sessions/(session_id).jsonl`），图上不用点进去就能读 |
| [personal-assistant-er.sql](./personal-assistant-er.sql) | DDL，走 EA 的 DDL 逆向工程（含主键、唯一键、外键与注释） |
| [personal-assistant-er.puml](./personal-assistant-er.puml) | PlantUML ER 图，按库分组，含 FTS5/vec0 派生表与逻辑外键 |
| 本文件 | Mermaid ER 图（按库拆分，便于直接预览）+ 表清单 + 跨库血缘 + EA 导入步骤 |

## 一、`state/state.sqlite` 运行态库

```mermaid
erDiagram
    sessions {
        TEXT session_id PK "对应 evidence/sessions/{session_id}.jsonl"
        TEXT project_key "规范化 cwd 或 NULL"
        TEXT project_label "展示名"
        TEXT title "会话标题，可异步生成"
        TEXT created_at
        TEXT updated_at
        TEXT archived_at "NULL=活跃，非NULL=逻辑归档"
    }

    active_sessions {
        TEXT session_id PK,FK
        INTEGER pid PK "占用实例 PID"
        TEXT started_at "实例创建时间，防 PID 复用"
        TEXT updated_at
    }

    task_runs {
        TEXT run_id PK "ULID"
        TEXT session_id FK
        TEXT parent_run_id FK "续跑/追问链"
        TEXT active_task_id "绑定未结 todo"
        TEXT status "running/waiting_for_approval/completed/partial/failed/cancelled/budget_exceeded"
        TEXT end_reason "如 all_done / process_crashed"
        INTEGER owner_pid "崩溃孤儿收敛"
        TEXT owner_started_at
        INTEGER iterations "上限 25"
        INTEGER active_duration_ms "上限 15m，扣审批等待"
        INTEGER tokens_used
        REAL cost_cny "含 Prompt Cache 折扣"
        INTEGER tainted "0/1"
        TEXT checkpoint_json
        TEXT created_at
        TEXT ended_at
    }

    profile_candidates {
        TEXT candidate_id PK "ULID"
        TEXT slot_key "6 槽位之一"
        TEXT normalized_content "同槽位 Top-10 粗筛"
        TEXT content "<= 80 Tokens"
        TEXT scope "<= 30 Tokens"
        TEXT backstory
        INTEGER distinct_sessions ">= 3 触发晋升"
        TEXT session_ids_json "防同会话重复计数"
        TEXT evidence_quotes_json
        TEXT first_seen_at
        TEXT last_seen_at "超 30 天未晋升清理"
        TEXT status "pending/promoted/closed/suppressed"
    }

    profile_mutations {
        TEXT mutation_id PK
        TEXT slot_key
        TEXT item_id "指向 {slot_key}.yaml 的 item"
        TEXT op "ADD/UPDATE/DELETE"
        TEXT before_json "ADD 时为 NULL"
        TEXT after_json "DELETE 时为 NULL"
        TEXT archive_id "archive/YYYY.yaml 副本 ID"
        TEXT source_candidate_id FK
        TEXT source_session_id FK
        INTEGER implicit_correction "被 undo 后打标 1"
        TEXT undone_at
        TEXT created_at
    }

    distill_jobs {
        TEXT job_id PK "对应 traces 的 jobId"
        TEXT session_id FK
        TEXT start_entry_id "固化切片起点"
        TEXT end_entry_id "固化切片终点"
        TEXT job_type "profile_extract / episode_distill"
        TEXT status "pending/running/done/failed"
        INTEGER retry_count "<= 3 次，超限死信"
        TEXT rate_limit_backoff_until "不消耗 retry_count"
        TEXT rate_limit_since
        TEXT last_error
        TEXT created_at
        TEXT updated_at
    }

    distill_watermarks {
        TEXT session_id PK,FK
        TEXT pipeline PK "m1_profile / m2_episode"
        TEXT branch_leaf_id "单调递增分支叶子"
        TEXT reviewed_entries_json "已审/已蒸馏 entry_id 集合"
        TEXT skip_reason "如 skipped_memory_off"
        TEXT updated_at
    }

    runtime_flags {
        TEXT flag_key PK "如 memory_enabled"
        TEXT flag_value "true / false"
        TEXT updated_at
    }

    idempotency_ledger {
        TEXT idempotency_key PK "hash(runId, toolCallId, canonicalArgs)"
        TEXT run_id FK
        TEXT tool_name
        TEXT result_summary
        TEXT created_at
    }

    hook_script_hashes {
        TEXT script_path PK "规范化脚本路径"
        TEXT sha256 "变更即停用待复核"
        TEXT approved_at
    }

    sessions ||--o{ active_sessions : session_id
    sessions ||--o{ task_runs : session_id
    task_runs ||--o{ task_runs : parent_run_id
    sessions ||--o{ distill_jobs : session_id
    sessions ||--o{ distill_watermarks : session_id
    task_runs ||--o{ idempotency_ledger : run_id
    sessions |o--o{ profile_mutations : source_session_id
    profile_candidates |o--o{ profile_mutations : source_candidate_id
```

## 二、`index/knowledge.sqlite` 知识检索库

```mermaid
erDiagram
    index_meta {
        TEXT key PK "schema_version/embedding_model/tokenizer/chunk_params/..."
        TEXT value
        TEXT updated_at
    }

    file_manifest {
        TEXT path PK "规范化相对工作区路径"
        INTEGER mtime_ms "一级快检"
        INTEGER size "一级快检"
        TEXT sha256 "mtime/size 变动才重算"
        TEXT status "indexed/partial_needs_ocr/skipped_*/failed_corrupted"
        TEXT vector_status "ready/pending"
        TEXT pending_ocr_pages "JSON 数组，如 [15]"
        TEXT error_reason "如 ENCODING_ERROR"
    }

    chunks {
        TEXT chunk_id PK
        TEXT path FK "ON DELETE CASCADE"
        TEXT doc_type "note/raw_doc/experience"
        INTEGER seq "相邻命中块合并"
        TEXT title
        TEXT section "H1 > H2 > H3 标题链"
        TEXT page_range "如 12-14"
        TEXT tags_json
        TEXT doc_date
        TEXT source_doc_json "同源簇席位限流"
        TEXT experience_status "active/deprecated"
        TEXT struct_prefix "文档 / 路径 / 章节 / 页码"
        TEXT content_raw
        TEXT content_segmented "Intl.Segmenter 预分词"
    }

    chunks_fts {
        TEXT chunk_id FK
        TEXT content_segmented "unicode61 分词"
    }

    chunks_vec {
        TEXT chunk_id PK,FK
        FLOAT embedding "bge-m3 1024 维"
    }

    file_manifest ||--o{ chunks : "path ON DELETE CASCADE"
    chunks ||--o| chunks_fts : chunk_id
    chunks ||--o| chunks_vec : chunk_id
```

## 三、`index/memory_index.sqlite` 记忆检索库

> 主文档 §20 中第 1 张表名为 `index_meta`，与知识检索库同名；下图加库前缀 `memory_index_meta` 以示区分，运行时仍叫 `index_meta`。

```mermaid
erDiagram
    memory_index_meta {
        TEXT key PK "schema_version/embedding_model/last_replayed_file/last_replayed_line"
        TEXT value
        TEXT updated_at
    }

    episode_cards {
        TEXT root_id PK "ADD 或 SUPERSEDE 建卡的 evt_id"
        TEXT status "active/superseded/deleted"
        TEXT project_key "双池 TOC 精确匹配"
        TEXT project_label
        TEXT topic
        TEXT summary
        TEXT context_prefix
        TEXT confidence
        TEXT decisions_json "UPDATE 覆写/清空"
        TEXT open_loops_json "项目池优先保活"
        TEXT entities_json "去重追加"
        TEXT artifacts_json "去重追加"
        TEXT raw_pointers_json "session_id+entry 区间，去重追加"
        TEXT expires_at "过期即屏蔽"
        TEXT created_at
        TEXT updated_at "软衰减天数基准"
    }

    episode_fts {
        TEXT root_id FK
        TEXT content_segmented "topic+summary+entities+decisions+open_loops"
    }

    episode_vec {
        TEXT root_id PK,FK
        FLOAT embedding "1024 维，0.50 余弦熔断"
    }

    suppressed_meta {
        TEXT sup_id PK "对应 suppressed.yaml 的 id"
        TEXT slot_key
        TEXT content
    }

    suppressed_vec {
        TEXT sup_id PK,FK
        FLOAT embedding "1024 维，>= 0.85 防复生"
    }

    episode_cards ||--o| episode_fts : root_id
    episode_cards ||--o| episode_vec : root_id
    suppressed_meta ||--o| suppressed_vec : sup_id
```

另有索引 `idx_episode_toc ON episode_cards(status, project_key, updated_at DESC)`，支撑双池 TOC 一次毫秒级 SQL。

## 四、跨库 / 跨文件逻辑外键

三个库物理隔离，无法声明跨库外键；下表是文档 §1.2「主键串联机制」与 §四「多文件协同全链路」中真实成立的引用来向，在 EA 中用「依赖」关系线手动画。

| 目标（非表真相源） | 被引用列 |
| :--- | :--- |
| `evidence/sessions/<session_id>.jsonl` | `sessions.session_id`、`active_sessions.session_id`、`task_runs.session_id`、`distill_jobs.session_id`、`distill_watermarks.session_id` |
| `evidence/parsed_cache/<file_sha256>.json` | `file_manifest.sha256`（命中即零 API 费重切） |
| `knowledge/memory/profile/{slot_key}.yaml` | `profile_candidates.slot_key`、`profile_mutations.slot_key` / `item_id` |
| `knowledge/memory/profile/suppressed.yaml` | `suppressed_meta.sup_id` |
| `knowledge/memory/events/YYYY-MM.jsonl` | `episode_cards.root_id`（Reducer 重放源）、`distill_watermarks.branch_leaf_id` |
| `knowledge/notes/**`、`knowledge/experience/*.md`、`evidence/raw_docs/**` | `file_manifest.path`、`chunks.path` |
| `state/backups/index.jsonl` | `sessions.session_id`（删会话仅清理归属该会话的快照） |
| `state/writer.lock`（`pid` + `startedAt`） | `active_sessions.pid` / `started_at`、`task_runs.owner_pid` / `owner_started_at`（同一存活判定函数） |

## 五、导入 Enterprise Architect

### 路线 A：XMI 2.1 导入（推荐）

1. Project Browser 里选中一个空 Package → Ribbon 右上角命令搜索框输入 `Import XMI`（EA 15）／右键 Package → `Import → Package from XMI`（EA 16）。
2. 选 [personal-assistant-er.xmi](./personal-assistant-er.xmi)，格式 `UML 2.1 (XMI 2.1)`，勾选导入图（*Import diagrams*）。
3. 导入后得到：三个子包（`state.sqlite 运行态库` / `knowledge.sqlite 知识检索库` / `memory_index.sqlite 记忆检索库`）、`数据类型` 包、以及一张已排好版的 **数据库 ER 图**（21 个表元素、14 条关联线、四列分群布局，画布约 1270×1320）。

> 图在 XMI 的 `xmi:Extension/diagrams` 块里，带绝对坐标和连线。如果 EA 没生成图（扩展块被忽略），模型元素仍然完整，手工重建只要 30 秒：新建 Class 图 → 在 Project Browser 里 Ctrl+A 选中三个包下的表元素 → 拖进图 → 右键 `Insert Related Elements`（深度 1）→ `Ctrl+Alt+L` 自动布局。

> **扩展块必须嵌在 `uml:Model` 里**，不能放在 `xmi:XMI` 根下——EA 15 只读前者。放错位置时表现为构造型、属性 Notes、图三样一起丢。当前文件已修正。

### labeled 版（字段中文含义直接上图）

[personal-assistant-er-labeled.xmi](./personal-assistant-er-labeled.xmi) 与主版结构一致（21 表 / 137 列 / 14 连线 / 1 张图），差异：

- 每个属性**名字**就是完整显示文本：`session_id: TEXT [PK]  // 对应 evidence/sessions/(session_id).jsonl`
- 因此不再挂单独的 datatype 引用（类型已含在标签文本里），EA 不会额外再拼一个 `: TEXT`
- 盒子宽度按每表最长标签自适应（240–760px），画布约 2518×1322，仍然四列分群、零重叠
- 注释超过 46 字截断为 `…`；**完整原文仍然写在属性 Notes 里**，两者不冲突
- 包名带“（带注释）”、图名“数据库 ER 图（带字段注释）”，可与主版共存于同一模型，方便对比后留一份

### 字段中文注释在哪看

EA 的类框只渲染 `列名: 类型`，**属性 Notes 不会画在框里**（EA 渲染规则，不是导入丢失）。每列的中文说明（`[规格明确]…` / `[工程补全]…`）落在属性的 Notes 字段，查看方式：双击表元素 → `Attributes` 标签 → 选中某列 → 下方 Notes 框；或在 Dock 的 `Properties` 窗口切到属性页。

若需要中文直接显示在图上，见下面“调成 puml 观感”表格的最后一招（注释并进列名）。

### 导入后调成 puml 那种观感

| 想要的效果 | EA 里的做法 |
| :--- | :--- |
| 只列列名、不显示操作 | 右键图空白处 → Properties → `Show Attributes` 开、`Show Operations` 关 |
| 显示 `«table»` 构造型 | 右键表元素 → Feature Visibility → 勾 `Stereotypes` |
| 三个库不同底色（对应 puml 的分组） | 选中同一库的表 → `F4`（Default Appearance）→ 设 Background 颜色，或者右键 → Appearance → Default Appearance |
| 列名右对齐、带类型 | 已在图里：每列是带类型的属性，形如 `session_id: TEXT` |
| 连线不走直角重叠 | 选中全部连线 → 右键 → `Line Style → Orthogonal - Square` |
| 让中文注释直接显示在图上 | 用 [personal-assistant-er-labeled.xmi](./personal-assistant-er-labeled.xmi)：列标签形如 `session_id: TEXT [PK]  // 对应 evidence/sessions/(session_id).jsonl`，注释超过 46 字截断，完整原文仍在属性 Notes 里 |

### 路线 B：DDL 逆向工程

1. Ribbon → **Develop → Database Builder**（EA 15 已内置）。
2. 点 **Import DDL**，选 [personal-assistant-er.sql](./personal-assistant-er.sql)，Database 选 **SQLite**（没有则选 MySQL / ANSI SQL，类型会原样保留）。
3. 勾选生成图的选项。若导入后关联线缺失，把列内联 `REFERENCES` 改写成表级 `CONSTRAINT ... FOREIGN KEY` 再导一次。
4. 若要一库一包，把 SQL 按 `库 1 / 库 2 / 库 3` 三段拆开分别导入。

两种路线导完都需手工补跨文件逻辑外键（SQL 附录 B 与上文第四节）。

需要图片版本时：

```bash
plantuml docs/diagrams/personal-assistant-er.puml -tpng
```

## 六、字段来源标注约定

保留主文档的标注口径，DDL 与 PlantUML 的列注释中逐列标注：

- `[规格明确]`：字段名、枚举或结构在 `personal-assistant-spec.md` 或 `pi` 底座源码中已规定。
- `[工程补全]`：规格仅定义业务语义，按工程可落地标准补全的推荐列名。
- `[1C挂点]`：仅预留表位，1C 阶段才启用（当前仅 `hook_script_hashes`）。

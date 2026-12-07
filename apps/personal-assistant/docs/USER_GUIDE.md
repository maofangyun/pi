# Personal Assistant 使用说明文档（Windows 本地版）

本应用是基于 `pi` 打造的 Windows 本地个人 AI 助理（`@earendil-works/pi-personal-assistant`），具备三层隔离工作区、Windows DPAPI 本地加密凭据、本地混合 RAG（SQLite FTS5 + Ollama 向量检索）、四层执行安全护栏 + Docker 强隔离沙箱、出站防外泄、跨会话日/月费用账本与离线进化能力。

---

## 1. 环境前置要求

| 组件 | 要求 | 用途 |
| :--- | :--- | :--- |
| Node.js | `>= 22.19.0`（含内置 `node:sqlite`） | 运行助理 CLI 与本地混合检索 |
| Git for Windows | 已安装并包含 Git Bash（默认 `C:\Program Files\Git\bin\bash.exe`） | `knowledge/` 版本控制与受控宿主机操作 |
| Ollama（本地） | 运行在 `http://127.0.0.1:11434` | 本地嵌入（如 `bge-m3`）、重排与安全 Sidecar |
| Docker（本地） | Docker Desktop 或 WSL2 Docker 引擎 | 隔离执行 Python/Shell 代码与多格式文档解析 |
| 主模型 API Key | 默认 DeepSeek（`DEEPSEEK_API_KEY`） | 主决策对话与长上下文推理 |

---

## 2. 本地安装

打包产物位于仓库根目录的 `.artifacts/personal-assistant-release/`，包含所有本地 `.tgz` 离线依赖包与一键安装脚本。

### 方式 A：一键安装到本地独立目录（推荐）

在 PowerShell 中执行：

```powershell
# 安装到默认目录：%LOCALAPPDATA%\pi-assistant-app，并自动加入用户 PATH
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\WebstormProjects\pi\.artifacts\personal-assistant-release\install-local.ps1" -AddToUserPath
```

如需指定自定义安装目录：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\WebstormProjects\pi\.artifacts\personal-assistant-release\install-local.ps1" -InstallDir "D:\Tools\pi-assistant" -AddToUserPath
```

安装完成后重开终端，即可直接使用 `pi-assistant` 命令（或直接运行 `<安装目录>\pi-assistant.cmd`）。

### 方式 B：在仓库内重新打包

如果后续修改了 `apps/personal-assistant/` 源码，可执行：

```powershell
npm --prefix apps/personal-assistant run pack:local
```

---

## 3. 首次初始化与配置

### 3.1 构建 Docker 沙箱镜像（首次一次）

在仓库根目录执行：

```powershell
docker build -t pi-assistant-sandbox:latest apps/personal-assistant/docker/sandbox
```

验证镜像已就绪：`docker images pi-assistant-sandbox:latest`。

### 3.2 初始化三层个人工作区

```powershell
pi-assistant --init --workspace D:\my-assistant-ws
```

工作区会自动创建三层隔离目录：
- `evidence/`（只读原始证据层）：`raw_pdfs/`、`sessions/`、`traces/`、`feedback/`、`artifacts/`
- `knowledge/`（Git 受控读写知识层）：`notes/`、`profile/`、`memory/events/`、`experience/`
- `index/`（可重建派生索引层）：`fts.sqlite`、`vectors.sqlite`、`manifest.json`

### 3.3 准备配置文件 `assistant.config.json`

安装目录已自动复制模板 `assistant.config.json`（也可从 `assistant.config.example.json` 复制到工作区目录）。

示例核心字段说明（注意：**严禁在配置文件中填写明文 API Key**，系统启动会主动拦截）：

```json
{
  "workspace": {
    "workspaceDir": "D:/my-assistant-ws"
  },
  "models": {
    "main": {
      "provider": "deepseek",
      "model": "deepseek-v4-pro",
      "thinking": "high",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "credentialRef": "deepseek_api_key"
    }
  },
  "ollama": {
    "baseUrl": "http://127.0.0.1:11434",
    "embedModel": "bge-m3:latest",
    "rerankModel": "qwen3:0.6b",
    "sidecarModel": "qwen3:0.6b"
  },
  "budget": {
    "maxTurnsPerTask": 25,
    "maxDurationMs": 1800000,
    "maxToolCallsPerTask": 80,
    "costWarnThresholdUsd": 1.0,
    "dailyLimitUsd": 5.0,
    "monthlyLimitUsd": 50.0,
    "budgetWarnRatio": 0.8
  },
  "cloudBoundary": {
    "denyDirs": ["private"],
    "ocrChannel": "local"
  },
  "egress": {
    "allowDomains": ["docs.python.org", "github.com"],
    "denyDomains": [],
    "maxParamLength": 512,
    "maxBodyLength": 8192
  }
}
```

> 提示：如果你本机 Ollama 已拉取 `bge-m3:latest` 与 `qwen3:0.6b`，可直接按上方填写；若希望使用默认重排/Sidecar 模型名，可执行 `ollama pull bge-reranker-v2-m3 && ollama pull qwen2.5:3b`。

### 3.4 安全录入 API Key（支持 3 种来源自动解析）

系统按以下优先级自动解析主模型凭据（**不需要单独全局安装 `pi`**，本地安装包已内置全部 `pi` 运行时依赖）：
1. **DPAPI 加密存储（最高优先级，推荐）**：启动交互模式后执行 `/credentials set pi-assistant/deepseek`，凭据将经 Windows `CurrentUser` DPAPI 加密保存于 `%APPDATA%\pi-assistant\credentials.dat`（位于工作区之外），启动时解密到主进程内存并自动注入运行时，不会写入明文也不透传给子进程/Docker。
2. **环境变量模式**：在 PowerShell 设置 `$env:DEEPSEEK_API_KEY="sk-..."`。
3. **复用 `pi` 原生认证文件（兜底）**：若本机此前使用过 `pi` 并已配置 `~/.pi/agent/auth.json`（如 `deepseek` 条目），`pi-assistant` 与 `/doctor` 会自动识别并无缝复用。

### 3.5 环境自检与启动

```powershell
# 1. 确定性环境自检（检查主模型、DPAPI、Ollama、Docker、Git Bash、RAG 索引、云端通道）
pi-assistant doctor --config D:\Tools\pi-assistant\assistant.config.json --workspace D:\my-assistant-ws

# 2. 启动交互式 TUI
pi-assistant --config D:\Tools\pi-assistant\assistant.config.json --workspace D:\my-assistant-ws
```

---

## 4. 常用斜杠命令速查

### 会话与上下文
- `/session list | rename <名称> | search <词> | export | archive | delete`：会话生命周期管理
- `/thinking off | low | medium | high`：动态切换主模型思考强度（不破坏 Prompt Cache 静态前缀）
- `/pin <内容>`：钉住关键约束，L3 压缩时原样保真
- `/rewind <轮次号>`：将对话与已修改文件同步回退至指定轮次，保留原分支并提示不可回滚副作用
- `/runs`、`/resume <runId>`：查看跨进程持久化任务检查点并安全续跑

### 知识库、导入与记忆
- `/setup [--batch 10] [--yes]`：首次冷启动向导，扫描笔记分布（md/pdf/docx/pptx/html/epub/图片）、披露云端外发通道、支持断点续建
- `/reindex [--full]`：增量同步（或 `--full` 全量重建）本地混合检索索引
- `/memory status | on | off | list | forget <id>`：控制本会话是否记录长期记忆、查看与遗忘记忆条目
- `/migrate [--dry-run]`：自动先备份后升级旧版 `schema_version` 数据文件

### 安全、工具与治理
- `/credentials set <名称> | list | remove <名称>`：管理 DPAPI 加密凭据（`list` 绝不回显明文）
- `/tools profile [minimal | standard | full]`：切换工具暴露档位（默认 `minimal` 仅暴露 8 个核心工具大幅降低首轮 token；`standard` 平衡模式；`full` 全量模式；未配置的后端工具自动隐藏）
- `/tools list | health | disable <工具名> | enable <工具名>`：查看受管工具元数据、运行健康度并按需单独启用/停用
- `/mcp list | permissions | revoke <server>`：查看并撤销 MCP 服务授权
- `/rollback [list | <快照ID>]`：一键恢复写前自动快照

### 观测、预算与进化
- `/cost [today | month | run <runId>]`：查看跨会话日/月费用及按模型、通道拆分
- `/trace [all | run <runId>]`：查看 Prompt Cache 命中率、TTFT、Token 消耗及完整 `runId` 审批审计链
- `/cleanup [--dry-run]`：按配置保留期清理过期 artifacts/backups/traces
- `/feedback <问题描述>`：记录纠错反馈，供离线进化复用
- `/evolve`：手动触发离线进化提案（独立分支生成最小 diff，受可信根保护）
- `/promote-skill`：将经过验证的流程沉淀为工作区 Skill
- `/doctor [--live]`：完整环境诊断（加 `--live` 实测主模型 API 连通性）
- `/assistant-status`：查看工作区路径、模型配置与特性开关

---

## 5. 无头自动化模式（CLI `run`）

支持在脚本、定时任务或 CI 中单次无头运行（非交互模式默认 fail-closed：遇到需要人工确认的高风险操作将直接拒绝并安全退出，不会挂起）：

```powershell
pi-assistant run --prompt "总结 knowledge/notes 下的项目进展" --json --workspace D:\my-assistant-ws
```

退出码约定：
- `0`：`completed`（全部验收条件满足）
- `1`：`failed` / `cancelled`
- `2`：`partially_completed`（部分完成，例如因高风险操作在无头模式下被 fail-closed 拦截）
- `3`：`budget_exceeded`（触发轮次/时长/工具次数或日/月费用上限）

---

## 6. 核心安全边界说明

1. **只读证据区红线**：`evidence/raw_pdfs`、`evidence/sessions`、`evidence/traces`、`evidence/feedback` 禁止一切写/改/删操作。
2. **云端外发边界（`cloud: deny`）**：在 Markdown YAML frontmatter 添加 `cloud: deny`，或将文件放入 `cloudBoundary.denyDirs` 指定目录（如 `private/`），`search_knowledge` 仅向云端模型暴露标题与路径而不外发正文，`analyze_visual` 直接拒绝上传该文件。
3. **出站防外泄与 `tainted` 隔离**：`fetch_url` 仅允许 `GET`、无 Cookie、拦截非 `http(s)` 重定向；一旦摄入外部网页内容，当前任务自动标记 `tainted=true`，首次访问非白名单域名必须经人工参数绑定确认；出站参数若包含明文凭据、高熵编码串或与本会话已读私有内容高度重合将被直接拦截。
4. **Docker 强隔离沙箱**：容器默认 `--network=none` 断网、非 root 用户 `sandbox` 运行、`/evidence` 只读挂载、宿主机所有 API Key 环境变量均不传入容器。
5. **受控用户扩展**：工作区根目录可放置 `AGENTS.md`（会话冻结加载）与 `prompts/*.md`（自动注册为 `/<文件名>` 命令）；用户钩子必须登记 SHA-256 哈希，且只能追加拦截/报错，永远无法放宽内置安全护栏。

---

## 7. 常见问题排查

- **`/doctor` 提示 Ollama 缺少模型**：确认 `assistant.config.json` 中 `ollama.embedModel`/`rerankModel`/`sidecarModel` 与 `ollama list` 输出一致，或运行 `ollama pull <模型名>`。
- **`/doctor` 提示 Docker 镜像不存在**：在仓库根目录执行 `docker build -t pi-assistant-sandbox:latest apps/personal-assistant/docker/sandbox`。
- **配置文件报错拦截明文 Key**：删除 `assistant.config.json` 中的 `apiKey`/`token`/`secret` 明文字段，改用 `credentialRef` + `/credentials set`。
- **更换 Windows 账号或重装系统后 DPAPI 凭据解密失败**：运行 `/credentials set <名称>` 重新录入即可。

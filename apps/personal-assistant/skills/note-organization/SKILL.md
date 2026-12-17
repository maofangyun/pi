---
name: note-organization
description: 个人 Markdown 笔记整理、PDF 提炼归档、YAML frontmatter（含 source_doc）规范化、双向链接、统一引用锚点与 _index.md 标记区维护的标准操作流程。当用户要求整理笔记、归档资料、提炼 PDF 笔记或批量重构知识库目录时使用。
---

# 个人笔记整理标准操作流程（SOP）

## 1. 四区边界与单仓无分支审批纪律

- **原始资料区（严格只读）**：`evidence/raw_docs/`、`evidence/parsed_cache/`、`evidence/artifacts/` 与 `evidence/sessions/` 严禁修改、覆盖或删除。
- **知识真相源（单一 Git 仓 `main` 分支）**：
  - `knowledge/notes/`：**单轮新建 `<= 3` 篇**（确认不重名、零覆盖风险）可免弹窗直接写入并自动限定路径 Git 提交；
  - 修改、移动、重命名或删除已有笔记，或**单轮批量新建/整理 `> 3` 篇笔记**，必须优先使用 **`apply_note_changeset(operations, commitMessage)`** 工具提交单次汇总 Diff 面板交用户审批；
  - `knowledge/experience/*.md`（程序记忆避坑经验）：**无论新建还是修改，一律强制人工 Diff 审批**，且必须包含 `title`、`when_to_use`、`tags`、`status: active | deprecated` frontmatter（单篇建议 `<= 600` 字）。

## 2. YAML Frontmatter 与 `source_doc` 同源关联

每篇新建或整理后的 `knowledge/notes/**/*.md` 顶部必须包含合法的 YAML frontmatter：

```yaml
---
title: "笔记主标题"
tags: ["领域标签", "主题标签"]
date: "2026-11-26"
aliases: ["常用别名"]
source_doc: "raw_docs/finance/q4-report.pdf"
---
```

1. `title`、`tags`、`date`（`YYYY-MM-DD`）为必填字段；
2. 若笔记提炼自 `evidence/raw_docs/` 中的一篇或多篇原始资料，必须填写 `source_doc`（字符串或字符串数组，支持 `raw_docs/...` 或 `evidence/raw_docs/...`），以便混合检索执行同源簇席位限流。

## 3. 标题树、双向链接与统一引用锚点（PA-CTX-05 / KNO-005）

1. **清晰标题层级**：正文遵循 `# H1` → `## H2` → `### H3`，避免跳级标题，保护代码块与表格完整。
2. **双向链接 `[[...]]`**：关联既有笔记使用 `[[子目录/文件名]]` 或 `[[子目录/文件名|显示别名]]`；遇到同名笔记必须补全相对 `knowledge/notes/` 的子目录路径消除歧义。
3. **统一结构化引用锚点**：
   - 笔记/章节：`[来源: notes/finance/csv-guide.md#编码规范]`
   - PDF 单页或跨页：`[来源: raw_docs/finance/q4-report.pdf#p12]`、`[来源: raw_docs/finance/q4-report.pdf#p12-14]`
   - 情景记忆：`[来源: memory:evt-01J...]`
   - 网页：`[来源: https://example.com/doc]`
4. **事实 / 推断 / 未验证假设区分（KNO-005）**：有明确锚点支撑的记为**事实**；跨源归纳显式标注为**推断**；证据不足或来源冲突必须单列为**待核验假设**。

## 4. `knowledge/notes/_index.md` 标记区维护

- `knowledge/notes/_index.md` 中 `<!-- auto-index:start -->` 与 `<!-- auto-index:end -->` 之间的内容由索引器自动同步刷新；
- 若需补充人工分类说明，请写在标记区之外，严禁破坏起止标记注释。

#!/usr/bin/env python3
"""Multi-format document parser (docx, pptx, html, epub) running inside the Docker sandbox (PA-MEM-05)."""

import json
import os
import re
import sys


def table_to_markdown(rows):
    cleaned = [[(c or "").strip().replace("\n", " ") for c in r] for r in rows if any((c or "").strip() for c in r)]
    if not cleaned:
        return ""
    header = cleaned[0]
    sep = ["---"] * len(header)
    lines = ["| " + " | ".join(header) + " |", "| " + " | ".join(sep) + " |"]
    for row in cleaned[1:]:
        padded = row + [""] * max(0, len(header) - len(row))
        lines.append("| " + " | ".join(padded[: len(header)]) + " |")
    return "\n".join(lines)


def parse_docx(path):
    from docx import Document

    doc = Document(path)
    title = os.path.splitext(os.path.basename(path))[0]
    sections = []
    heading_stack = []
    buf = []

    def flush():
        text = "\n\n".join(x for x in buf if x.strip()).strip()
        if text:
            sections.append({"headings": [h[1] for h in heading_stack] or [title], "text": text})
        buf.clear()

    for p in doc.paragraphs:
        txt = (p.text or "").strip()
        if not txt:
            continue
        style = (p.style.name or "").lower() if p.style else ""
        m = re.match(r"heading\s*(\d+)", style)
        if m:
            flush()
            lvl = int(m.group(1))
            if lvl == 1 and title == os.path.splitext(os.path.basename(path))[0]:
                title = txt
            while heading_stack and heading_stack[-1][0] >= lvl:
                heading_stack.pop()
            heading_stack.append((lvl, txt))
        else:
            buf.append(txt)

    for tbl in doc.tables:
        rows = [[cell.text for cell in row.cells] for row in tbl.rows]
        md = table_to_markdown(rows)
        if md:
            buf.append(md)

    flush()
    return {"source_type": "docx", "title": title, "sections": sections}


def parse_pptx(path):
    from pptx import Presentation

    prs = Presentation(path)
    title = os.path.splitext(os.path.basename(path))[0]
    sections = []
    for idx, slide in enumerate(prs.slides, start=1):
        slide_title = ""
        body_parts = []
        for shape in slide.shapes:
            if shape.has_text_frame:
                txt = shape.text_frame.text.strip()
                if not txt:
                    continue
                if shape == slide.shapes.title and not slide_title:
                    slide_title = txt
                else:
                    body_parts.append(txt)
            elif shape.has_table:
                rows = [[cell.text for cell in row.cells] for row in shape.table.rows]
                md = table_to_markdown(rows)
                if md:
                    body_parts.append(md)
        notes_text = ""
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            notes_text = slide.notes_slide.notes_text_frame.text.strip()
        if notes_text:
            body_parts.append(f"[备注] {notes_text}")
        combined = "\n\n".join(body_parts).strip()
        if combined or slide_title:
            heading = slide_title or f"Slide {idx}"
            sections.append(
                {
                    "headings": [title, heading],
                    "text": combined or heading,
                    "slide_range": [idx, idx],
                }
            )
    return {"source_type": "pptx", "title": title, "sections": sections}


def parse_html(path):
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        raw = f.read()
    title = os.path.splitext(os.path.basename(path))[0]
    m_title = re.search(r"<title[^>]*>([\s\S]*?)</title>", raw, re.I)
    if m_title:
        title = re.sub(r"\s+", " ", m_title.group(1)).strip() or title
    source_url = None
    m_url = re.search(r'<link[^>]+rel=["\']canonical["\'][^>]+href=["\']([^"\']+)["\']', raw, re.I)
    if m_url:
        source_url = m_url.group(1).strip()
    body = ""
    try:
        import trafilatura

        body = trafilatura.extract(raw, include_tables=True, output_format="markdown") or ""
    except Exception:
        body = re.sub(r"<(script|style|nav|footer|aside)[^>]*>[\s\S]*?</\1>", "", raw, flags=re.I)
        body = re.sub(r"<[^>]+>", "\n", body)
        body = re.sub(r"\n{3,}", "\n\n", body).strip()
    sections = [{"headings": [title], "text": body}] if body.strip() else []
    return {"source_type": "html", "title": title, "source_url": source_url, "sections": sections}


def parse_epub(path):
    from ebooklib import ITEM_DOCUMENT, epub

    book = epub.read_epub(path)
    title_meta = book.get_metadata("DC", "title")
    title = title_meta[0][0] if title_meta else os.path.splitext(os.path.basename(path))[0]
    sections = []
    chapter_idx = 0
    for item in book.get_items_of_type(ITEM_DOCUMENT):
        chapter_idx += 1
        html = item.get_content().decode("utf-8", errors="replace")
        m_h = re.search(r"<h[1-3][^>]*>([\s\S]*?)</h[1-3]>", html, re.I)
        chap_title = re.sub(r"<[^>]+>", "", m_h.group(1)).strip() if m_h else f"Chapter {chapter_idx}"
        text = re.sub(r"<(script|style)[^>]*>[\s\S]*?</\1>", "", html, flags=re.I)
        text = re.sub(r"<[^>]+>", "\n", text)
        text = re.sub(r"\n{3,}", "\n\n", text).strip()
        if text:
            sections.append({"headings": [title, chap_title], "text": text})
    return {"source_type": "epub", "title": title, "sections": sections}


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: parse_office.py <file_path>\n")
        sys.exit(2)
    path = sys.argv[1]
    ext = os.path.splitext(path)[1].lower()
    if ext == ".docx":
        out = parse_docx(path)
    elif ext == ".pptx":
        out = parse_pptx(path)
    elif ext in (".html", ".htm"):
        out = parse_html(path)
    elif ext == ".epub":
        out = parse_epub(path)
    else:
        sys.stderr.write(f"Unsupported format: {ext}\n")
        sys.exit(3)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    sys.stdout.write(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()

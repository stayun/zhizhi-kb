#!/usr/bin/env python3
"""执法指引知识库构建脚本（文本构建仅用 Python 3 标准库；语义向量索引由 .venv 子进程生成）。

读取 docs/*.md 与 demo/md/*.md：
  解析 front matter → 去 Markdown 标记得纯文本 → 按行首“第X条”切条
  → 废止预检 → 应用 data/status-override.json
  → 输出 dist/zhizhi-kb-intranet/data/kb-meta.js 与 kb-data.js（超阈值按 category 拆分）
  → 复制模板目录（默认 src/template-intranet/，可用 --template 指定）下全部文件到输出目录
  → 模板含 kb-semantic.js 时调用 src/semantic_index.py 生成 data/kb-sem/（--no-semantic 可跳过）
  → 写 reports/intranet/build-report.md 与 repeal-report.md
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import repeal_scan

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DOCS_DIR = ROOT / "docs"
DEFAULT_DEMO_DIR = ROOT / "demo" / "md"
DEFAULT_OUT_DIR = ROOT / "dist" / "zhizhi-kb-intranet"
DEFAULT_OVERRIDE = ROOT / "data" / "status-override.json"
DEFAULT_REPORTS_DIR = ROOT / "reports" / "intranet"
DEFAULT_TEMPLATE_DIR = ROOT / "src" / "template-intranet"
SEMANTIC_SRC = ROOT / "src" / "semantic"
SEMANTIC_SCRIPT = ROOT / "src" / "semantic_index.py"
SEMANTIC_VENV_PY = ROOT / ".venv" / "bin" / "python"

ALLOWED_STATUSES = ("valid", "repealed", "revised", "pending")
STATUS_LABELS = {
    "valid": "有效",
    "repealed": "已废止",
    "revised": "已修改",
    "pending": "尚未生效",
}
HEAD_FIELDS = [
    "id",
    "title",
    "category",
    "issuer",
    "docNo",
    "publishDate",
    "effectiveDate",
    "expiryDate",
    "status",
    "statusReason",
    "repealedBy",
    "repealDate",
    "tags",
]
ALIASES = {
    "id": "id",
    "title": "title",
    "category": "category",
    "issuer": "issuer",
    "doc_no": "docNo",
    "docNo": "docNo",
    "publish_date": "publishDate",
    "publishDate": "publishDate",
    "effective_date": "effectiveDate",
    "effectiveDate": "effectiveDate",
    "expiry_date": "expiryDate",
    "expiryDate": "expiryDate",
    "status": "status",
    "status_reason": "statusReason",
    "statusReason": "statusReason",
    "repealed_by": "repealedBy",
    "repealedBy": "repealedBy",
    "repeal_date": "repealDate",
    "repealDate": "repealDate",
    "tags": "tags",
    "source": "source",
}
MISSING_FIELDS = [
    ("issuer", "制定机关"),
    ("docNo", "文号"),
    ("publishDate", "公布日期"),
    ("effectiveDate", "施行日期"),
    ("expiryDate", "失效日期"),
    ("status", "效力状态（未显式指定 / auto）"),
    ("tags", "标签"),
    ("source", "来源"),
]

HEADING_RE = re.compile(r"^#{1,6}[ \t]+", re.M)
IMAGE_RE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]*\)")
ARTICLE_RE = re.compile(
    r"^第([零〇一二两三四五六七八九十百千0-9]+)条(?:之([一二三四五六七八九十]+))?",
    re.M,
)

CN_DIGITS = {
    "零": 0,
    "〇": 0,
    "一": 1,
    "二": 2,
    "两": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
}
CN_UNITS = {"十": 10, "百": 100, "千": 1000}


# ---------------------------------------------------------------- front matter


def _strip_comment(s: str) -> str:
    quote = None
    i = 0
    while i < len(s):
        c = s[i]
        if quote:
            if c == "\\" and quote == '"':
                i += 2
                continue
            if c == quote:
                quote = None
        else:
            if c in "\"'":
                quote = c
            elif c == "#" and (i == 0 or s[i - 1] in " \t"):
                return s[:i].rstrip()
        i += 1
    return s.rstrip()


def _unquote(v: str) -> str:
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] == '"':
        try:
            val = json.loads(v)
            if isinstance(val, str):
                return val
        except Exception:
            pass
        return v[1:-1]
    if len(v) >= 2 and v[0] == v[-1] == "'":
        return v[1:-1].replace("''", "'")
    return v


def _parse_list(v: str) -> list[str]:
    v = v.strip()
    if v.startswith("["):
        try:
            val = json.loads(v)
            if isinstance(val, list):
                return [str(x).strip() for x in val if str(x).strip()]
        except Exception:
            pass
        inner = v[1:-1] if v.endswith("]") else v[1:]
        items = [_unquote(x.strip()) for x in inner.split(",")]
        return [x for x in items if x]
    if not v:
        return []
    return [x.strip() for x in re.split(r"[,，]", _unquote(v)) if x.strip()]


def parse_front_matter(fm_text: str) -> tuple[dict, list[str]]:
    meta: dict = {}
    errors: list[str] = []
    for lineno, line in enumerate(fm_text.split("\n"), 2):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if line[:1] in (" ", "\t"):
            # 简单 YAML 子集不支持多行/缩进结构，跳过续行
            continue
        if ":" not in line:
            errors.append(f"front matter 第 {lineno} 行无法解析：{line!r}")
            continue
        key, _, val = line.partition(":")
        key = key.strip()
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            errors.append(f"front matter 第 {lineno} 行键名非法：{key!r}")
            continue
        val = _strip_comment(val)
        if key == "tags" or val.strip().startswith("["):
            meta[key] = _parse_list(val)
        else:
            meta[key] = _unquote(val)
    return meta, errors


# ------------------------------------------------------------- text processing


def normalize_date(value: str, field: str, filename: str, warnings: list[str]) -> str:
    v = (value or "").strip()
    if not v:
        return ""
    v_nfkc = unicodedata.normalize("NFKC", v).strip()
    m = re.match(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", v_nfkc)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m = re.match(r"^(\d{4})年(\d{1,2})月(\d{1,2})日", v_nfkc)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    warnings.append(f"{filename}：{field} 不是可识别的日期 {v!r}，原样保留")
    return v


def cn_to_int(s: str) -> int:
    if s.isdigit():
        return int(s)
    total = 0
    number = 0
    for ch in s:
        if ch in CN_DIGITS:
            number = CN_DIGITS[ch]
        elif ch in CN_UNITS:
            unit = CN_UNITS[ch]
            if number == 0:
                number = 1
            total += number * unit
            number = 0
        else:
            raise ValueError(f"无法识别中文数字：{s!r}")
    return total + number


def markdown_to_text(body: str, title: str) -> str:
    lines = body.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    cleaned = []
    for line in lines:
        line = HEADING_RE.sub("", line)
        line = IMAGE_RE.sub(r"\1", line)
        line = LINK_RE.sub(r"\1", line)
        line = line.replace("`", "").replace("**", "").replace("__", "")
        cleaned.append(line.rstrip())
    for idx, line in enumerate(cleaned):
        if line.strip():
            if line.strip() == (title or "").strip():
                cleaned.pop(idx)
            break
    while cleaned and not cleaned[0].strip():
        cleaned.pop(0)
    while cleaned and not cleaned[-1].strip():
        cleaned.pop()
    return "\n".join(cleaned)


def split_articles(text: str) -> list[dict]:
    matches = list(ARTICLE_RE.finditer(text))
    arts = []
    for idx, m in enumerate(matches):
        start = m.start()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
        base = cn_to_int(m.group(1))
        if m.group(2):
            n: int | str = f"{base}-{cn_to_int(m.group(2))}"
        else:
            n = base
        arts.append(
            {
                "n": n,
                "label": m.group(0),
                "text": text[start:end].rstrip(),
                "start": start,
            }
        )
    return arts


# --------------------------------------------------------------------- parsing


def parse_doc_file(path: Path) -> tuple[dict | None, list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    try:
        raw = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return None, [f"{path.name}：不是 UTF-8 编码，无法读取"], []
    if raw.startswith("\ufeff"):
        raw = raw[1:]
    raw = raw.replace("\r\n", "\n").replace("\r", "\n")
    if not raw.startswith("---"):
        return None, [f"{path.name}：缺少 YAML front matter（文件需以 --- 开头）"], []
    lines = raw.split("\n")
    end = None
    for i in range(1, len(lines)):
        if lines[i].strip() in ("---", "..."):
            end = i
            break
    if end is None:
        return None, [f"{path.name}：front matter 未闭合（缺少结束的 ---）"], []
    fm_text = "\n".join(lines[1:end])
    body = "\n".join(lines[end + 1 :])
    meta, fm_errors = parse_front_matter(fm_text)
    errors.extend(f"{path.name}：{e}" for e in fm_errors)

    data: dict = {}
    for key, val in meta.items():
        field = ALIASES.get(key)
        if field:
            data[field] = val

    doc_id = str(data.get("id") or "").strip() or path.stem
    title = str(data.get("title") or "").strip()
    category = str(data.get("category") or "").strip()
    if not title:
        errors.append(f"{path.name}：缺少必填字段 title")
    if not category:
        errors.append(f"{path.name}：缺少必填字段 category")
    if errors:
        return None, errors, warnings

    def s(key: str) -> str:
        v = data.get(key)
        return str(v).strip() if v is not None else ""

    status_raw = s("status").lower() or "auto"
    if status_raw not in ("auto",) + ALLOWED_STATUSES:
        warnings.append(f"{path.name}：未知 status {status_raw!r}，按 auto 处理")
        status_raw = "auto"

    tags = data.get("tags") or []
    if isinstance(tags, str):
        tags = re.split(r"[,，]", tags)
    tags = [str(t).strip() for t in tags if str(t).strip()]

    text = markdown_to_text(body, title)
    articles = split_articles(text)

    doc = {
        "id": doc_id,
        "title": title,
        "category": category,
        "issuer": s("issuer"),
        "docNo": s("docNo"),
        "publishDate": normalize_date(s("publishDate"), "publishDate", path.name, warnings),
        "effectiveDate": normalize_date(s("effectiveDate"), "effectiveDate", path.name, warnings),
        "expiryDate": normalize_date(s("expiryDate"), "expiryDate", path.name, warnings),
        "status": status_raw,
        "statusReason": s("statusReason"),
        "repealedBy": s("repealedBy"),
        "repealDate": normalize_date(s("repealDate"), "repealDate", path.name, warnings),
        "tags": tags,
        "text": text,
        "articles": articles,
        "source": s("source"),
    }
    return doc, errors, warnings


def load_documents(sources: list[tuple[str, Path]]):
    """sources: [(展示名, 目录)]。返回 (docs, errors, warnings, counts)。"""
    docs: list[dict] = []
    errors: list[str] = []
    warnings: list[str] = []
    counts: dict[str, int] = {}
    seen: dict[str, str] = {}
    for label, directory in sources:
        directory = Path(directory)
        files = sorted(p for p in directory.glob("*.md") if p.is_file()) if directory.is_dir() else []
        counts[label] = len(files)
        for p in files:
            doc, errs, warns = parse_doc_file(p)
            errors.extend(errs)
            warnings.extend(warns)
            if doc is None:
                continue
            if doc["id"] in seen:
                errors.append(f"重复 id {doc['id']!r}：{seen[doc['id']]} 与 {p}")
                continue
            seen[doc["id"]] = str(p)
            docs.append(doc)
    return docs, errors, warnings, counts


def load_override(path: Path) -> tuple[dict | None, list[str]]:
    if not path.exists():
        return {}, []
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}")
    except json.JSONDecodeError as e:
        return None, [f"{path} 不是合法 JSON：{e}"]
    if not isinstance(data, dict):
        return None, [f"{path} 顶层必须是 JSON 对象（按文档 id 覆盖）"]
    return data, []


# ------------------------------------------------------------------- source


def _extract_date(value) -> str:
    if not isinstance(value, str):
        return ""
    m = re.search(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", value)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m = re.search(r"(\d{4})年(\d{1,2})月(\d{1,2})日", value)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    return ""


def detect_fetch_date() -> str:
    """从 demo/raw/crawl-status.json 或抓取报告中取抓取日期，缺则当天。"""
    status_file = ROOT / "demo" / "raw" / "crawl-status.json"
    if status_file.exists():
        try:
            data = json.loads(status_file.read_text(encoding="utf-8"))
        except Exception:
            data = None
        if isinstance(data, dict):
            for key in (
                "fetchDate",
                "fetch_date",
                "fetchedAt",
                "fetched_at",
                "crawledAt",
                "crawled_at",
                "crawlDate",
                "crawl_date",
                "date",
                "finishedAt",
                "finished_at",
                "completedAt",
                "completed_at",
                "doneAt",
                "done_at",
                "updatedAt",
                "updated_at",
                "generatedAt",
                "generated_at",
                "lastUpdated",
            ):
                d = _extract_date(data.get(key))
                if d:
                    return d
            for k, v in data.items():
                kl = str(k).lower()
                if any(tok in kl for tok in ("date", "time", "at")):
                    d = _extract_date(v)
                    if d:
                        return d
    for p in (
        ROOT / "demo" / "raw" / "fetch-report.md",
        ROOT / "reports" / "fetch-report.md",
        ROOT / "demo" / "fetch-report.md",
        ROOT / "demo" / "raw" / "crawl-report.md",
    ):
        if p.exists():
            try:
                txt = p.read_text(encoding="utf-8", errors="replace")
            except Exception:
                continue
            m = re.search(r"抓取(?:日期|时间)[^\d]{0,10}(\d{4}-\d{1,2}-\d{1,2})", txt)
            if not m:
                m = re.search(r"(\d{4}-\d{1,2}-\d{1,2})", txt)
            if m:
                return _extract_date(m.group(1)) or m.group(1)
    return _dt.date.today().isoformat()


# ------------------------------------------------------------------ output


def js_dump(obj) -> str:
    s = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    s = re.sub(r"</script", r"<\\/script", s, flags=re.IGNORECASE)
    s = s.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    return s


def head_fields(doc: dict) -> dict:
    out = {}
    for k in HEAD_FIELDS:
        out[k] = doc.get(k, [] if k == "tags" else "")
    return out


def full_fields(doc: dict) -> dict:
    out = head_fields(doc)
    out["text"] = doc.get("text", "")
    out["articles"] = doc.get("articles", [])
    out["source"] = doc.get("source", "")
    return out


def write_outputs(out_dir: Path, docs: list[dict], gen_date: str, source: str, threshold_bytes: int) -> dict:
    data_dir = out_dir / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    for p in data_dir.glob("kb-*.js"):
        p.unlink()

    full_docs = [full_fields(d) for d in docs]
    payload = js_dump({"generatedAt": gen_date, "source": source, "docs": full_docs})
    payload_bytes = len(payload.encode("utf-8"))
    split = payload_bytes > threshold_bytes

    files: list[tuple[str, int]] = []
    parts: list[str] = []
    part_categories: list[tuple[str, str, int]] = []

    if not split:
        parts = ["data/kb-data.js"]
        p = data_dir / "kb-data.js"
        p.write_text("window.__KB_DATA__ = " + payload + ";\n", encoding="utf-8")
        files.append(("data/kb-data.js", p.stat().st_size))
    else:
        groups: dict[str, list[dict]] = {}
        for d in full_docs:
            groups.setdefault(d["category"], []).append(d)
        for idx, (category, items) in enumerate(groups.items()):
            name = f"kb-data-{idx}.js"
            body = (
                "window.__KB_PARTS__ = window.__KB_PARTS__ || []; "
                f"window.__KB_PARTS__[{idx}] = " + js_dump(items) + ";\n"
            )
            p = data_dir / name
            p.write_text(body, encoding="utf-8")
            files.append(("data/" + name, p.stat().st_size))
            parts.append("data/" + name)
            part_categories.append((category, "data/" + name, len(items)))

    meta = {
        "generatedAt": gen_date,
        "source": source,
        "parts": parts,
        "docs": [head_fields(d) for d in docs],
    }
    meta_path = data_dir / "kb-meta.js"
    meta_path.write_text("window.__KB_META__ = " + js_dump(meta) + ";\n", encoding="utf-8")
    files.insert(0, ("data/kb-meta.js", meta_path.stat().st_size))

    return {
        "split": split,
        "files": files,
        "payload_bytes": payload_bytes,
        "parts": parts,
        "part_categories": part_categories,
    }


def copy_template(template_dir: Path, out_dir: Path) -> tuple[list[str], list[str]]:
    copied: list[str] = []
    notes: list[str] = []
    if not template_dir.is_dir():
        return copied, [f"模板目录 {template_dir} 不存在，已跳过模板复制"]
    files = sorted(p for p in template_dir.rglob("*") if p.is_file())
    if not files:
        return copied, [f"模板目录 {template_dir} 为空，已跳过模板复制"]
    out_dir.mkdir(parents=True, exist_ok=True)
    for src in files:
        rel = src.relative_to(template_dir)
        dst = out_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied.append(rel.as_posix())
    for required in ("index.html", "app.css", "app.js", "README.txt"):
        if not (out_dir / required).exists():
            notes.append(f"模板缺少 {required}（已跳过，不影响构建）")
    return copied, notes


# ------------------------------------------------------------------ reports


def md_cell(value, limit: int | None = None) -> str:
    s = str("" if value is None else value)
    s = s.replace("\r", " ").replace("\n", " ").replace("|", "\\|").strip()
    if limit and len(s) > limit:
        s = s[:limit] + "…"
    return s


def md_table(headers: list[str], rows: list[list]) -> str:
    out = [
        "| " + " | ".join(headers) + " |",
        "|" + "|".join(["---"] * len(headers)) + "|",
    ]
    for r in rows:
        out.append("| " + " | ".join(md_cell(c) for c in r) + " |")
    return "\n".join(out)


def render_auto_table(auto: list[dict], by_id: dict) -> str:
    if not auto:
        return "无。"
    rows = []
    for f in auto:
        target = by_id.get(f.get("targetId"), {})
        rows.append(
            [
                f.get("targetId", ""),
                target.get("title", ""),
                f.get("sourceId", ""),
                f.get("sourceTitle", ""),
                f.get("sourceDate", ""),
                f.get("sentence", ""),
            ]
        )
    return md_table(
        ["目标 id", "目标标题", "来源 id", "来源标题", "废止日期", "命中原文"], rows
    )


def render_pending_table(pending: list[dict]) -> str:
    if not pending:
        return "无。"
    rows = []
    for f in pending:
        ids = f.get("candidates") or ([f["targetId"]] if f.get("targetId") else [])
        rows.append(
            [
                f.get("targetTitle", ""),
                f.get("targetNorm", ""),
                "、".join(ids),
                f.get("sourceId", ""),
                f.get("sourceTitle", ""),
                f.get("sourceDate", ""),
                f.get("reason", ""),
                f.get("sentence", ""),
            ]
        )
    return md_table(
        [
            "被废止文件名（书名号原文）",
            "归一化标题",
            "候选/目标 id",
            "来源 id",
            "来源标题",
            "来源日期",
            "原因",
            "命中原文",
        ],
        rows,
    )


def render_conflict_table(conflicts: list[dict], by_id: dict) -> str:
    if not conflicts:
        return "无。"
    rows = []
    for f in conflicts:
        target = by_id.get(f.get("targetId"), {})
        rows.append(
            [
                f.get("targetId", ""),
                target.get("title", ""),
                f.get("targetStatus", ""),
                f.get("sourceId", ""),
                f.get("sourceTitle", ""),
                f.get("sourceDate", ""),
                f.get("sentence", ""),
            ]
        )
    return md_table(
        [
            "目标 id",
            "目标标题",
            "目标显式状态",
            "来源 id",
            "来源标题",
            "来源日期",
            "命中原文",
        ],
        rows,
    )


def render_override_table(applied: list[dict]) -> str:
    if not applied:
        return "无。"
    rows = []
    for o in applied:
        rows.append(
            [
                o["id"],
                o.get("title", ""),
                o["before"].get("status", ""),
                o["patch"].get("status", o["before"].get("status", "")),
                ", ".join(o.get("keys", [])),
                o["patch"].get("statusReason", ""),
            ]
        )
    return md_table(["id", "标题", "覆盖前状态", "覆盖后状态", "覆盖字段", "statusReason"], rows)


def write_build_report(
    path: Path,
    *,
    generated_at: str,
    gen_date: str,
    source: str,
    sources: list[tuple[str, Path]],
    counts: dict[str, int],
    out_dir: Path,
    docs: list[dict],
    missing_stats: list[tuple[str, str, int]],
    short_docs: list[dict],
    scan_result: dict,
    overrides_applied: list[dict],
    overrides_unknown: list[str],
    output_info: dict,
    template_dir: Path,
    template_copied: list[str],
    template_notes: list[str],
    warnings: list[str],
    threshold_mb: float,
    errors: list[str],
) -> None:
    def rel(p: Path) -> str:
        try:
            return p.resolve().relative_to(ROOT).as_posix()
        except ValueError:
            return str(p)

    lines: list[str] = []
    lines.append("# 执法指引知识库 · 构建报告")
    lines.append("")
    lines.append(f"- 生成时间：{generated_at}")
    lines.append(f"- 生成日期（generatedAt）：{gen_date}")
    lines.append(f"- 数据来源标注（source）：{source}")
    src_desc = "、".join(f"{label}/（{counts.get(label, 0)} 篇）" for label, _ in sources)
    lines.append(f"- 输入：{src_desc}")
    lines.append(f"- 输出目录：{rel(out_dir)}")
    if errors:
        lines.append(f"- 结果：**构建失败**（{len(errors)} 个错误，未写入数据文件）")
    else:
        lines.append("- 结果：成功")
    lines.append("")

    if errors:
        lines.append("## 错误")
        lines.append("")
        for e in errors:
            lines.append(f"- {e}")
        lines.append("")
        if warnings:
            lines.append("## 警告")
            lines.append("")
            for w in warnings:
                lines.append(f"- {w}")
            lines.append("")
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return

    by_id = {d["id"]: d for d in docs}
    status_counts = Counter(d.get("status", "") for d in docs)
    cat_counts = Counter(d.get("category", "") for d in docs)
    total_articles = sum(len(d.get("articles", [])) for d in docs)

    lines.append("## 文档统计")
    lines.append("")
    lines.append(f"- 文档总数：{len(docs)}")
    lines.append(f"- 分类数：{len(cat_counts)}")
    lines.append(f"- 条文总数：{total_articles}")
    lines.append(f"- 数据来源抓取日期：{detect_fetch_date()}")
    lines.append("")

    lines.append("### 分类统计")
    lines.append("")
    cat_rows = [[c, n] for c, n in sorted(cat_counts.items(), key=lambda kv: (-kv[1], kv[0]))]
    lines.append(md_table(["分类", "文档数"], cat_rows))
    lines.append("")

    lines.append("### 状态统计（构建后最终状态）")
    lines.append("")
    status_rows = []
    for st in ALLOWED_STATUSES:
        status_rows.append([st, STATUS_LABELS.get(st, ""), status_counts.get(st, 0)])
    others = {k: v for k, v in status_counts.items() if k not in ALLOWED_STATUSES}
    for st, n in others.items():
        status_rows.append([st or "(空)", "(未知)", n])
    lines.append(md_table(["状态", "含义", "文档数"], status_rows))
    lines.append("")

    lines.append("### 缺失字段统计")
    lines.append("")
    lines.append(
        md_table(
            ["字段", "说明", "缺失/未填文档数"],
            [[key, label, n] for key, label, n in missing_stats],
        )
    )
    lines.append("")
    lines.append("说明：`status` 统计的是未显式指定（auto/缺失）的文档数；`tags` 统计空数组。")
    lines.append("")

    lines.append("## 少于 100 字的条目")
    lines.append("")
    lines.append(f"共 {len(short_docs)} 篇，最多列出 30 篇：")
    lines.append("")
    if short_docs:
        show = short_docs[:30]
        rows = [[d["id"], d["title"], len(d.get("text", ""))] for d in show]
        lines.append(md_table(["id", "标题", "字数"], rows))
        if len(short_docs) > len(show):
            lines.append("")
            lines.append(f"其余 {len(short_docs) - len(show)} 篇略，详见数据。")
    else:
        lines.append("无。")
    lines.append("")

    lines.append("## 废止预检与人工覆盖")
    lines.append("")
    lines.append(
        f"- 自动标记为已废止：{len(scan_result.get('auto', []))} 篇"
        "（仅覆盖 status 为 auto/缺失 的文档）"
    )
    lines.append(f"- 待确认：{len(scan_result.get('pending', []))} 条")
    lines.append(
        f"- 冲突（源数据显式状态与预检结论不一致，未覆盖）：{len(scan_result.get('conflicts', []))} 条"
    )
    lines.append(f"- 人工覆盖已应用：{len(overrides_applied)} 篇")
    lines.append(f"- 未匹配的覆盖 id：{len(overrides_unknown)} 个")
    lines.append("- 详细报告：`reports/repeal-report.md`")
    lines.append("")

    lines.append("### 自动标记为已废止")
    lines.append("")
    lines.append(render_auto_table(scan_result.get("auto", []), by_id))
    lines.append("")

    lines.append("### 待确认清单")
    lines.append("")
    lines.append(render_pending_table(scan_result.get("pending", [])))
    lines.append("")

    lines.append("### 冲突清单")
    lines.append("")
    lines.append(render_conflict_table(scan_result.get("conflicts", []), by_id))
    lines.append("")

    lines.append("### 人工覆盖")
    lines.append("")
    lines.append(render_override_table(overrides_applied))
    if overrides_unknown:
        lines.append("")
        lines.append("未匹配的覆盖 id：" + "、".join(overrides_unknown))
    lines.append("")

    lines.append("## 数据文件")
    lines.append("")
    file_rows = [[name, size] for name, size in output_info.get("files", [])]
    lines.append(md_table(["文件", "字节数"], file_rows))
    lines.append("")
    lines.append(
        f"- 文档数据 JSON（payload）字节数：{output_info.get('payload_bytes', 0)}"
    )
    split = output_info.get("split", False)
    if split:
        lines.append(
            f"- 拆分模式：**已启用**（payload > {threshold_mb:g} MB 阈值；按 category 拆为 "
            f"{len(output_info.get('parts', []))} 个文件）"
        )
        for cat, name, n in output_info.get("part_categories", []):
            lines.append(f"  - `{name}`：{cat}（{n} 篇）")
    else:
        lines.append(f"- 拆分模式：未启用（payload ≤ {threshold_mb:g} MB 阈值）")
    lines.append("")

    lines.append("## 模板文件")
    lines.append("")
    lines.append(f"- 模板目录：{rel(template_dir)}")
    if template_copied:
        lines.append("- 已复制：" + "、".join(f"`{x}`" for x in template_copied))
    else:
        lines.append("- 已复制：无")
    for n in template_notes:
        lines.append(f"- 提示：{n}")
    lines.append("")

    if warnings:
        lines.append("## 警告")
        lines.append("")
        for w in warnings:
            lines.append(f"- {w}")
        lines.append("")

    lines.append("## 人工覆盖文件说明")
    lines.append("")
    lines.append(
        "`data/status-override.json` 按文档 id 覆盖 "
        "`status` / `statusReason` / `repealedBy` / `repealDate`，优先级最高（先跑废止预检再应用）。"
    )
    lines.append("")
    lines.append("```json")
    lines.append(
        '{"FL-xxx": {"status": "valid", "statusReason": "人工确认：……"}}'
    )
    lines.append("```")
    lines.append("")
    lines.append("当前文件为空对象 `{}` 表示没有人工覆盖。")
    lines.append("")

    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_repeal_report(
    path: Path,
    *,
    generated_at: str,
    docs: list[dict],
    scan_result: dict,
    overrides_applied: list[dict],
    overrides_unknown: list[str],
) -> None:
    by_id = {d["id"]: d for d in docs}
    lines: list[str] = []
    lines.append("# 废止预检报告")
    lines.append("")
    lines.append(f"- 生成时间：{generated_at}")
    lines.append(f"- 扫描文档数：{len(docs)}")
    lines.append(
        f"- 自动标记为已废止：{len(scan_result.get('auto', []))} 篇（仅 status 为 auto/缺失 的文档）"
    )
    lines.append(f"- 待确认：{len(scan_result.get('pending', []))} 条")
    lines.append(
        f"- 冲突（显式状态与预检结论不一致，未覆盖）：{len(scan_result.get('conflicts', []))} 条"
    )
    lines.append(
        f"- 人工覆盖（data/status-override.json）：{len(overrides_applied)} 篇；"
        f"未匹配 id：{len(overrides_unknown)} 个"
    )
    lines.append("")
    lines.append("规则：按 effective_date（缺则 publish_date）从新到旧扫描；按 `。；;` 与换行切句，"
                 "找含“废止”且不含否定词（未废止/不予废止/尚未废止/不废止/未被废止）的句子；"
                 "从同句（无书名号则看相邻一句）的《…》提取被废止文件名并归一化匹配全库标题。"
                 "唯一匹配且来源日期不早于目标 → 自动标 repealed（仅对 status 为 auto/缺失 的文档）；"
                 "多个匹配或来源日期早于目标 → 待确认；显式状态非 repealed 且预检判应废止 → 冲突。")
    lines.append("")

    lines.append("## 一、自动标记为已废止")
    lines.append("")
    lines.append(render_auto_table(scan_result.get("auto", []), by_id))
    lines.append("")

    lines.append("## 二、待确认清单（未自动标记）")
    lines.append("")
    lines.append(render_pending_table(scan_result.get("pending", [])))
    lines.append("")

    lines.append("## 三、冲突清单（显式状态与预检不一致，未覆盖）")
    lines.append("")
    lines.append(render_conflict_table(scan_result.get("conflicts", []), by_id))
    lines.append("")

    lines.append("## 四、人工覆盖（人工确认后写入 data/status-override.json，优先级最高）")
    lines.append("")
    lines.append(render_override_table(overrides_applied))
    lines.append("")

    lines.append("## 五、未匹配的人工覆盖 id")
    lines.append("")
    if overrides_unknown:
        for doc_id in overrides_unknown:
            lines.append(f"- `{doc_id}`（库中不存在该 id，未生效）")
    else:
        lines.append("无。")
    lines.append("")

    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


# --------------------------------------------------------------------- main


def build_documents(
    sources: list[tuple[str, Path]], override_path: Path
) -> tuple[list[dict], list[str], list[str], dict, dict, list[dict], list[str], list[str], list[tuple[str, str, int]]]:
    docs, errors, warnings, counts = load_documents(sources)
    override_data, oerrors = load_override(override_path)
    errors.extend(oerrors)

    missing_stats: list[tuple[str, str, int]] = []
    for key, label in MISSING_FIELDS:
        if key == "status":
            n = sum(1 for d in docs if (d.get("status") or "auto") in ("", "auto"))
        elif key == "tags":
            n = sum(1 for d in docs if not d.get("tags"))
        else:
            n = sum(1 for d in docs if not str(d.get(key) or "").strip())
        missing_stats.append((key, label, n))

    if errors:
        return docs, errors, warnings, counts, {}, [], [], [], missing_stats

    scan_result = repeal_scan.scan(docs)
    repeal_scan.apply_auto(docs, scan_result)
    applied, unknown, oerrs = repeal_scan.apply_overrides(docs, override_data or {})
    if oerrs:
        errors.extend(oerrs)
        return docs, errors, warnings, counts, scan_result, applied, unknown, [], missing_stats

    for d in docs:
        st = (d.get("status") or "auto").strip().lower()
        d["status"] = st if st in ALLOWED_STATUSES else "valid"

    return docs, errors, warnings, counts, scan_result, applied, unknown, oerrs, missing_stats


def semantic_wanted(args: argparse.Namespace, template_dir: Path) -> bool:
    return (
        not args.no_semantic
        and (template_dir / "kb-semantic.js").is_file()
        and (SEMANTIC_SRC / "model.onnx").is_file()
    )


def build_semantic_index(out_dir: Path, docs: list[dict]) -> None:
    sem_dir = out_dir / "data" / "kb-sem"
    if sem_dir.exists():
        shutil.rmtree(sem_dir)
    py = os.environ.get("KB_SEMANTIC_PYTHON") or (
        str(SEMANTIC_VENV_PY) if SEMANTIC_VENV_PY.is_file() else sys.executable
    )
    payload = [
        {"title": d.get("title", ""), "text": d.get("text", ""), "articles": d.get("articles", [])}
        for d in docs
    ]
    tmp = tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".json", delete=False)
    try:
        json.dump(payload, tmp, ensure_ascii=False, separators=(",", ":"))
        tmp.close()
        rc = subprocess.run(
            [
                py, str(SEMANTIC_SCRIPT),
                "--docs", tmp.name,
                "--out", str(sem_dir),
                "--model", str(SEMANTIC_SRC / "model.onnx"),
                "--tokenizer", str(SEMANTIC_SRC / "tokenizer.json"),
                "--vocab", str(SEMANTIC_SRC / "vocab.txt"),
            ],
            check=False,
        )
        if rc.returncode != 0:
            raise RuntimeError(f"语义索引构建失败（退出码 {rc.returncode}），解释器：{py}")
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="执法指引知识库构建脚本")
    parser.add_argument("--docs-dir", default=str(DEFAULT_DOCS_DIR), help="真实指引目录，默认 docs/")
    parser.add_argument("--demo-dir", default=str(DEFAULT_DEMO_DIR), help="demo 法律 md 目录，默认 demo/md/")
    parser.add_argument("--no-demo", action="store_true", help="不读取 demo/md/*.md")
    parser.add_argument("--out", default=str(DEFAULT_OUT_DIR), help="输出目录，默认 dist/zhizhi-kb-intranet/")
    parser.add_argument(
        "--override", default=str(DEFAULT_OVERRIDE), help="人工覆盖 JSON，默认 data/status-override.json"
    )
    parser.add_argument("--reports-dir", default=str(DEFAULT_REPORTS_DIR), help="报告目录，默认 reports/intranet/")
    parser.add_argument(
        "--template", default=str(DEFAULT_TEMPLATE_DIR), help="模板目录，默认 src/template-intranet/"
    )
    parser.add_argument("--no-semantic", action="store_true", help="不生成语义向量索引（仅关键词检索）")
    parser.add_argument(
        "--split-threshold-mb",
        type=float,
        default=40.0,
        help="按 category 拆分的 payload 阈值（MB），默认 40；调小便于测试拆分模式",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    docs_dir = Path(args.docs_dir)
    demo_dir = Path(args.demo_dir)
    out_dir = Path(args.out)
    override_path = Path(args.override)
    reports_dir = Path(args.reports_dir)
    template_dir = Path(args.template)
    reports_dir.mkdir(parents=True, exist_ok=True)
    build_report_path = reports_dir / "build-report.md"
    repeal_report_path = reports_dir / "repeal-report.md"

    generated_at = _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    gen_date = _dt.date.today().isoformat()
    fetch_date = detect_fetch_date()
    source = f"国家法律法规数据库（flk.npc.gov.cn）国家级全量（抓取日期 {fetch_date}）+ 国家规章库（www.gov.cn）公安部部门规章"
    sources = [("docs", docs_dir)]
    if not args.no_demo:
        sources.append(("demo/md", demo_dir))

    (
        docs,
        errors,
        warnings,
        counts,
        scan_result,
        overrides_applied,
        overrides_unknown,
        _oerrs,
        missing_stats,
    ) = build_documents(sources, override_path)

    mirror_count = sum(1 for d in docs if "mirror:" in str(d.get("source", "")))
    source = f"国家法律法规数据库（flk.npc.gov.cn）国家级全量（抓取日期 {fetch_date}）+ 国家规章库（www.gov.cn）公安部部门规章"
    if mirror_count:
        source += f"；正文来自官方 docx（其中 {mirror_count} 篇经公开镜像仓补齐，元数据与效力状态取自官方列表）"

    if errors:
        write_build_report(
            build_report_path,
            generated_at=generated_at,
            gen_date=gen_date,
            source=source,
            sources=sources,
            counts=counts,
            out_dir=out_dir,
            docs=docs,
            missing_stats=missing_stats,
            short_docs=[],
            scan_result=scan_result,
            overrides_applied=overrides_applied,
            overrides_unknown=overrides_unknown,
            output_info={},
            template_dir=template_dir,
            template_copied=[],
            template_notes=[],
            warnings=warnings,
            threshold_mb=args.split_threshold_mb,
            errors=errors,
        )
        for e in errors:
            print(f"错误：{e}", file=sys.stderr)
        print(f"构建失败，错误已写入 {build_report_path}（共 {len(errors)} 个错误）", file=sys.stderr)
        return 1

    short_docs = sorted(
        (d for d in docs if len(d.get("text", "")) < 100),
        key=lambda d: (len(d.get("text", "")), d["id"]),
    )
    output_info = write_outputs(
        out_dir, docs, gen_date, source, int(args.split_threshold_mb * 1024 * 1024)
    )
    template_copied, template_notes = copy_template(template_dir, out_dir)
    semantic = semantic_wanted(args, template_dir)
    if semantic:
        try:
            build_semantic_index(out_dir, docs)
        except Exception as exc:
            print(f"构建失败：{exc}", file=sys.stderr)
            return 1
    else:
        shutil.rmtree(out_dir / "data" / "kb-sem", ignore_errors=True)
        if not args.no_semantic and (template_dir / "kb-semantic.js").is_file():
            print("提示：未找到 src/semantic/model.onnx，已跳过语义索引")

    write_build_report(
        build_report_path,
        generated_at=generated_at,
        gen_date=gen_date,
        source=source,
        sources=sources,
        counts=counts,
        out_dir=out_dir,
        docs=docs,
        missing_stats=missing_stats,
        short_docs=short_docs,
        scan_result=scan_result,
        overrides_applied=overrides_applied,
        overrides_unknown=overrides_unknown,
        output_info=output_info,
        template_dir=template_dir,
        template_copied=template_copied,
        template_notes=template_notes,
        warnings=warnings,
        threshold_mb=args.split_threshold_mb,
        errors=[],
    )
    write_repeal_report(
        repeal_report_path,
        generated_at=generated_at,
        docs=docs,
        scan_result=scan_result,
        overrides_applied=overrides_applied,
        overrides_unknown=overrides_unknown,
    )

    status_counts = Counter(d.get("status", "") for d in docs)
    print(f"构建完成：{len(docs)} 篇文档（{len(docs) - status_counts.get('valid', 0)} 篇非有效）")
    print("状态分布：" + "，".join(f"{k} {status_counts.get(k, 0)}" for k in ALLOWED_STATUSES))
    print(
        "自动标记废止 "
        f"{len(scan_result.get('auto', []))} 篇，待确认 {len(scan_result.get('pending', []))} 条，"
        f"冲突 {len(scan_result.get('conflicts', []))} 条，人工覆盖 {len(overrides_applied)} 篇"
    )
    total_bytes = sum(size for _name, size in output_info["files"])
    mode = "拆分" if output_info["split"] else "单文件"
    print(
        f"数据输出：{mode}，{len(output_info['files'])} 个文件，共 {total_bytes} 字节；"
        f"输出目录 {out_dir}"
    )
    if template_notes:
        for n in template_notes:
            print(f"提示：{n}")
    print(f"报告：{build_report_path}、{repeal_report_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

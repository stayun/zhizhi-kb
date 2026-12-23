#!/usr/bin/env python3
"""把镜像仓（lvyan-lawtext / lawtext/laws，均源自 flk.npc.gov.cn docx）转成统一 demo/md。

元数据一律以 demo/raw/list.json（2026-12-18 官方列表）为准；镜像仅提供正文。
用法：python3 src/ingest_mirror.py [--dry-run]
"""
from __future__ import annotations

import argparse
import collections
import glob
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch_laws as F

ROOT = Path(__file__).resolve().parent.parent
LIST_PATH = ROOT / "demo" / "raw" / "list.json"
MIRROR_DIR = ROOT / "demo" / "raw" / "mirrors"
MD_DIR = ROOT / "demo" / "md"
REPORT_PATH = ROOT / "reports" / "fetch-report.md"
REPORT_TAG = "## 镜像补齐记录"

STATUS_FROM_SXX = {1: "repealed", 2: "revised", 3: "valid", 4: "pending"}
FM_RE = re.compile(r"\A---\r?\n(.*?)\r?\n---\r?\n?", re.S)
TOC_RE = re.compile(r"^#{1,6}\s*目\s*录\s*$")
HEAD_RE = re.compile(r"^#{2,6}\s*(.*)$")
LIST_RE = re.compile(r"^[-*+]\s+(.*)$")
ARTICLE_LINE_RE = re.compile(r"^第[0-9０-９零〇一二两三四五六七八九十百千万]+条(?:之[0-9０-９零〇一二两三四五六七八九十百千万]+)?")


def yq(v) -> str:
    return json.dumps("" if v is None else str(v), ensure_ascii=False)


def parse_mirror_fm(text: str) -> dict:
    m = FM_RE.match(text)
    d = {}
    if not m:
        return d
    for line in m.group(1).splitlines():
        if ":" in line and not line.startswith((" ", "\t", "-")):
            k, v = line.split(":", 1)
            d[k.strip()] = v.strip().strip("'\"")
    return d


def clean_body(text: str, title: str) -> list[str]:
    """镜像 Markdown 正文 → 统一段落行（第X条独立成行，去目录/图片/表格/强调符）。"""
    m = FM_RE.match(text)
    body = text[m.end():] if m else text
    lines: list[str] = []
    skip_toc = False
    first = True
    for raw in body.splitlines():
        s = raw.strip()
        if not s:
            continue
        if re.fullmatch(r"-{3,}|\*{3,}|_{3,}", s):
            skip_toc = False
            continue
        # 目录块：从“## 目 录”起到下一个非列表行/分隔线
        if TOC_RE.match(s):
            skip_toc = True
            continue
        if skip_toc:
            if LIST_RE.match(s) or re.match(r"^第.+[章节编]", s):
                continue
            skip_toc = False
        if s.startswith("|"):  # 表格（抄送/印发等版记）
            continue
        if re.match(r"^!\[[^\]]*\]\([^)]*\)", s) or re.match(r"^\[!\[", s):
            continue
        s = re.sub(r"<[a-zA-Z/][^>]*>", "", s).strip()
        if not s:
            continue
        hm = HEAD_RE.match(s)
        if hm:
            h = hm.group(1).strip().strip("*").strip()
            if not h:
                continue
            if re.match(r"^目\s*录$", h):
                skip_toc = True
                continue
            lines.append("## " + h)
            first = False
            continue
        lm = LIST_RE.match(s)
        if lm:
            s = lm.group(1).strip()
        if s.startswith(">"):
            s = s.lstrip(">").strip()
        s = s.replace("**", "").replace("__", "").replace("###", "")
        s = re.sub(r"^>\s*", "", s).strip()
        if not s:
            continue
        if s.startswith("!["):
            continue
        s = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", s).strip()
        if not s:
            continue
        if first:
            first = False
            if s == title or re.fullmatch(re.escape(title) + r"[（(]\d{4}[）)]", s):
                continue
        lines.append(s)
    out: list[str] = []
    for ln in lines:
        if ln.startswith("## "):
            out.append(ln)
            continue
        for piece in F.split_glued(ln):
            piece = piece.strip()
            if piece:
                out.append(piece)
    return out


def build_md(row: dict, body_lines: list[str], mirror_name: str) -> str:
    title = (row.get("title") or "").strip()
    category = row.get("flxz") or ""
    issuer = row.get("zdjgName") or ""
    publish = F.safe_date(row.get("gbrq"))
    effective = F.safe_date(row.get("sxrq"))
    status = STATUS_FROM_SXX.get(row.get("sxx"), "valid")
    fm = "\n".join([
        "---",
        f"id: {yq('FL-' + row['bbbs'])}",
        f"title: {yq(title)}",
        f"category: {yq(category)}",
        f"issuer: {yq(issuer)}",
        'doc_no: ""',
        f'publish_date: "{publish}"',
        f'effective_date: "{effective}"',
        'expiry_date: ""',
        f"status: {yq(status)}",
        "tags: []",
        f"source: {yq('flk:' + row['bbbs'] + '|mirror:' + mirror_name)}",
        "---",
    ])
    parts = [fm, "", "# " + re.sub(r"\s+", " ", title).strip(), ""]
    if body_lines:
        parts.append("\n\n".join(body_lines))
        parts.append("")
    return "\n".join(parts)


def collect_mirror() -> dict[str, tuple[str, Path]]:
    found: dict[str, tuple[str, Path]] = {}
    lv = MIRROR_DIR / "lvyan"
    lt = MIRROR_DIR / "lawtext"
    for base, name in ((lv, "lvyan"), (lt, "lawtext")):
        if not base.exists():
            continue
        for p in base.rglob("*.md"):
            b = p.stem
            if re.fullmatch(r"[0-9a-f]{32}", b) and b not in found:
                found[b] = (name, p)
    return found


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    rows = json.load(open(LIST_PATH, encoding="utf-8"))["rows"]
    by = {r["bbbs"]: r for r in rows}
    mirrors = collect_mirror()
    stats = collections.Counter()
    skipped_date: list[dict] = []
    skipped_other: list[dict] = []
    written = 0
    for r in rows:
        b = r["bbbs"]
        md = MD_DIR / f"FL-{b}.md"
        if md.exists() and md.stat().st_size > 0:
            stats["already"] += 1
            continue
        hit = mirrors.get(b)
        if not hit:
            stats["no_mirror"] += 1
            continue
        name, path = hit
        txt = path.read_text(encoding="utf-8", errors="ignore")
        mfm = parse_mirror_fm(txt)
        m_pub = (mfm.get("publication_date") or "")[:10]
        m_eff = (mfm.get("effective_date") or "")[:10]
        l_pub = F.safe_date(r.get("gbrq"))
        l_eff = F.safe_date(r.get("sxrq"))
        if (m_pub and l_pub and m_pub != l_pub) or (m_eff and l_eff and m_eff != l_eff):
            skipped_date.append({"bbbs": b, "title": r.get("title"), "mirror": name,
                                 "m_pub": m_pub, "l_pub": l_pub, "m_eff": m_eff, "l_eff": l_eff})
            continue
        body = clean_body(txt, (r.get("title") or "").strip())
        if not body:
            skipped_other.append({"bbbs": b, "title": r.get("title"), "reason": "正文为空"})
            continue
        content = build_md(r, body, name)
        if not args.dry_run:
            MD_DIR.mkdir(parents=True, exist_ok=True)
            md.write_text(content, encoding="utf-8")
        written += 1
        stats[f"write_{name}"] += 1
    md_ids = {p.stem[3:] for p in MD_DIR.glob("FL-*.md")}
    missing = [r for r in rows if r["bbbs"] not in md_ids]
    print(f"written={written} stats={dict(stats)} md_total={len(md_ids)} missing={len(missing)}")
    if skipped_date:
        print(f"日期不一致跳过 {len(skipped_date)} 篇：")
        for x in skipped_date[:10]:
            print("  ", x["bbbs"], x["title"], x["m_eff"], "vs", x["l_eff"])
    if skipped_other:
        print(f"其他跳过 {len(skipped_other)} 篇：")
        for x in skipped_other[:10]:
            print("  ", x)
    if missing and not args.dry_run:
        print("缺口（前 15）：")
        for r in missing[:15]:
            print("  ", r["bbbs"], r.get("flxz"), r.get("title"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

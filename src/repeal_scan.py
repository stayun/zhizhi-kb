#!/usr/bin/env python3
"""废止预检：按项目书 2.5 扫描正文中的废止声明，给状态为 auto/缺失 的文档标 repealed。

可被 build.py import（scan / apply_auto / apply_overrides / normalize_title），也可单独运行：
    python3 src/repeal_scan.py [--docs-dir DIR] [--demo-dir DIR] [--no-demo] [--override FILE]
单独运行时不写任何文件，把扫描结果与人工覆盖结果以 JSON 打印到 stdout。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

NEGATIONS = ("未被废止", "不予废止", "尚未废止", "未废止", "不废止")
BOOK_RE = re.compile(r"《([^《》]+)》")
SENTENCE_END_RE = re.compile(r"[。；;\n]")
VERSION_SUFFIX_RE = re.compile(r"[（(]([^（）()]*(?:修正|修订|修改|通过)[^（）()]*)[）)]$")
CLAUSE_SPLIT_RE = re.compile(r"[，,：:；;。]")
PARTIAL_RE = re.compile(r"第[零〇一二两三四五六七八九十百千0-9]+(?:条|款|项|章|节)")
ARTICLE_LABEL_RE = re.compile(r"^第[零〇一二两三四五六七八九十百千0-9]+条(?:之[一二三四五六七八九十]+)?")

OVERRIDE_FIELDS = ("status", "statusReason", "repealedBy", "repealDate")
ALLOWED_STATUSES = ("valid", "repealed", "revised", "pending")


def normalize_title(title: str) -> tuple[str, str]:
    """归一化标题，返回 (归一化标题, 被剥掉的版本后缀)。

    去书名号、去空白、全半角统一（NFKC）、去末尾“（XXXX年修正/修订/修改/通过）”版本后缀。
    """
    t = (title or "").strip().strip("《》").strip()
    t = unicodedata.normalize("NFKC", t)
    t = re.sub(r"\s+", "", t)
    version = ""
    while True:
        m = VERSION_SUFFIX_RE.search(t)
        if not m:
            break
        version = m.group(1)
        t = t[: m.start()].strip()
    return t, version


def split_sentences(text: str) -> list[str]:
    """按 。；; 换行 切句，保留句末标点。"""
    out = []
    start = 0
    text = text or ""
    for m in SENTENCE_END_RE.finditer(text):
        out.append(text[start : m.end()])
        start = m.end()
    if start < len(text):
        out.append(text[start:])
    return out


def scan(docs: list[dict]) -> dict:
    """扫描废止关系。

    输入 docs 的字段使用构建后的 camelCase：id/title/status/effectiveDate/publishDate/text。
    返回 {"auto": [...], "pending": [...], "conflicts": [...]}，不修改 docs。
    """
    by_id = {d["id"]: d for d in docs}
    title_index: dict[str, list[str]] = {}
    for d in docs:
        norm, _ = normalize_title(d.get("title", ""))
        if norm:
            title_index.setdefault(norm, []).append(d["id"])

    def doc_date(d: dict) -> str:
        return d.get("effectiveDate") or d.get("publishDate") or ""

    # 从新到旧扫描；同日期按 id 稳定排序
    ordered = sorted(docs, key=lambda d: (doc_date(d), d["id"]), reverse=True)

    auto: list[dict] = []
    marked: dict[str, dict] = {}
    pending: list[dict] = []
    conflicts: list[dict] = []
    seen: set[tuple[str, str, str]] = set()

    for src in ordered:
        sents = split_sentences(src.get("text", ""))
        for i, sentence in enumerate(sents):
            s = sentence.strip()
            if "废止" not in s:
                continue
            clauses = [c.strip() for c in CLAUSE_SPLIT_RE.split(s) if c.strip()]
            for ci, clause in enumerate(clauses):
                # 关键词与否定词只看书名号外的文字：避免把《…修改和废止…的决定》这类
                # 被引用文件名自带的“废止”误当成废止声明。
                outside = BOOK_RE.sub("《》", clause)
                if "废止" not in outside:
                    continue
                if any(neg in outside for neg in NEGATIONS):
                    continue
                titles = [m.group(1) for m in BOOK_RE.finditer(clause)]
                if not titles:
                    # 同句相邻分句（如“决定废止以下文件：1.《A》”）
                    for cj in (ci - 1, ci + 1):
                        if 0 <= cj < len(clauses):
                            titles = [m.group(1) for m in BOOK_RE.finditer(clauses[cj])]
                            if titles:
                                break
                if not titles:
                    # 相邻一句
                    for sj in (i - 1, i + 1):
                        if 0 <= sj < len(sents):
                            titles = [m.group(1) for m in BOOK_RE.finditer(sents[sj])]
                            if titles:
                                break
                if not titles:
                    continue
                partial = bool(
                    PARTIAL_RE.search(ARTICLE_LABEL_RE.sub("", outside, count=1))
                )
                for raw_title in titles:
                    norm, version = normalize_title(raw_title)
                    if not norm:
                        continue
                    key = (src["id"], norm, s)
                    if key in seen:
                        continue
                    seen.add(key)
                    matches = [tid for tid in title_index.get(norm, []) if tid != src["id"]]
                    if not matches:
                        continue
                    finding = {
                        "targetTitle": raw_title.strip(),
                        "targetNorm": norm,
                        "versionSuffix": version,
                        "sourceId": src["id"],
                        "sourceTitle": src.get("title", ""),
                        "sourceDate": doc_date(src),
                        "sentence": s,
                    }
                    if partial:
                        finding["reason"] = (
                            "疑似仅废止部分条文（同分句出现 第X条/款/项/章/节），未自动标记"
                        )
                        pending.append(finding)
                        continue
                    if len(matches) > 1:
                        finding["candidates"] = matches
                        finding["reason"] = (
                            f"标题匹配到 {len(matches)} 篇文档（{'、'.join(matches)}），"
                            "无法确定唯一目标，未自动标记"
                        )
                        pending.append(finding)
                        continue
                    target = by_id[matches[0]]
                    finding["targetId"] = target["id"]
                    finding["targetDate"] = doc_date(target)
                    if (
                        finding["targetDate"]
                        and finding["sourceDate"]
                        and finding["sourceDate"] < finding["targetDate"]
                    ):
                        finding["reason"] = (
                            f"来源日期 {finding['sourceDate']} 早于目标文档日期 "
                            f"{finding['targetDate']}，疑似旧法引用，未自动标记"
                        )
                        pending.append(finding)
                        continue
                    status = (target.get("status") or "auto").strip().lower()
                    if status in ("", "auto"):
                        if target["id"] in marked:
                            marked[target["id"]].setdefault("alsoBy", []).append(src["id"])
                            continue
                        finding["targetStatusBefore"] = status or "auto"
                        marked[target["id"]] = finding
                        auto.append(finding)
                    elif status == "repealed":
                        # 源数据已显式标 repealed，与预检结论一致，不覆盖
                        continue
                    else:
                        finding["targetStatus"] = status
                        finding["reason"] = (
                            f"源数据显式状态为 {status}，与预检结论（应废止）不一致，未自动覆盖"
                        )
                        conflicts.append(finding)

    return {"auto": auto, "pending": pending, "conflicts": conflicts}


def apply_auto(docs: list[dict], result: dict) -> None:
    by_id = {d["id"]: d for d in docs}
    for f in result.get("auto", []):
        target = by_id.get(f["targetId"])
        if target is None:
            continue
        target["status"] = "repealed"
        target["repealedBy"] = f["sourceId"]
        target["repealDate"] = f.get("sourceDate", "")
        target["statusReason"] = f["sentence"]


def apply_overrides(docs: list[dict], overrides: dict) -> tuple[list[dict], list[str], list[str]]:
    """按 id 应用人工覆盖（最高优先级）。

    返回 (applied, unknown_ids, errors)。overrides 顶层必须是 {id: {字段: 值}}。
    """
    by_id = {d["id"]: d for d in docs}
    applied: list[dict] = []
    unknown: list[str] = []
    errors: list[str] = []
    if overrides is None:
        return applied, unknown, errors
    if not isinstance(overrides, dict):
        return applied, unknown, ["status-override.json 顶层必须是 JSON 对象"]
    for doc_id, patch in overrides.items():
        if str(doc_id).startswith("_"):
            continue
        if doc_id not in by_id:
            unknown.append(str(doc_id))
            continue
        if not isinstance(patch, dict):
            errors.append(f"override[{doc_id}] 必须是对象")
            continue
        target = by_id[doc_id]
        before = {k: target.get(k, "") for k in OVERRIDE_FIELDS}
        keys = []
        for k in OVERRIDE_FIELDS:
            if k not in patch:
                continue
            v = patch[k]
            if k == "status":
                v = str(v).strip().lower()
                if v not in ALLOWED_STATUSES:
                    errors.append(
                        f"override[{doc_id}].status 非法：{patch[k]!r}"
                        f"（允许 {'/'.join(ALLOWED_STATUSES)}）"
                    )
                    continue
            elif v is None:
                v = ""
            else:
                v = str(v)
            target[k] = v
            keys.append(k)
        applied.append(
            {
                "id": doc_id,
                "title": target.get("title", ""),
                "before": before,
                "patch": dict(patch),
                "keys": keys,
            }
        )
    return applied, unknown, errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="废止预检（只读，不写文件）")
    parser.add_argument("--docs-dir", default=str(ROOT / "docs"))
    parser.add_argument("--demo-dir", default=str(ROOT / "demo" / "md"))
    parser.add_argument("--no-demo", action="store_true")
    parser.add_argument("--override", default=str(ROOT / "data" / "status-override.json"))
    args = parser.parse_args(argv)

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import build

    sources = [("docs", Path(args.docs_dir))]
    if not args.no_demo:
        sources.append(("demo/md", Path(args.demo_dir)))
    docs, errors, warnings, _counts = build.load_documents(sources)
    if errors:
        for e in errors:
            print(e, file=sys.stderr)
        return 1
    override_data, oerrors = build.load_override(Path(args.override))
    if oerrors:
        for e in oerrors:
            print(e, file=sys.stderr)
        return 1
    result = scan(docs)
    apply_auto(docs, result)
    applied, unknown, oerrs = apply_overrides(docs, override_data or {})
    if oerrs:
        for e in oerrs:
            print(e, file=sys.stderr)
        return 1
    out = {
        "docs": len(docs),
        "auto": result["auto"],
        "pending": result["pending"],
        "conflicts": result["conflicts"],
        "overridesApplied": applied,
        "overridesUnknown": unknown,
        "warnings": warnings,
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

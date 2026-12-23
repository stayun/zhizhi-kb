#!/usr/bin/env python3
"""抓取国家规章库（www.gov.cn）公安部现行有效部门规章，转为统一 Markdown。

用法：
    python3 src/fetch_rules.py
    python3 src/fetch_rules.py --limit 5   # 调试
"""
from __future__ import annotations

import argparse
import base64
import json
import random
import re
import time
from datetime import datetime
from pathlib import Path

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent.parent
MD_DIR = ROOT / "demo" / "md"
REPORT_PATH = ROOT / "reports" / "rules-report.md"

API_URL = "https://sousuoht.www.gov.cn/athena/forward/BD8730CDDA12515E2D9E1B21AA11C0D6"
API_PUBKEY = "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCWGTHvPbNkzQNxTJwSZbsgHKyLl/OK11kCZNmVVSFK3lUbmHgh7Ain1gdaf7G/ETh/wQm/9BAO/U36yWPizzlwHCUcWJXBRsY10PsnYIlBXH/cjqQaEbmEghxcjdYtLtkudoMfoMDiJk+tPC7UEZd8TI2u26vttNF++6tHi1HdeQIDAQAB"
APP_SECRET = "f8f49ea85885466598c5261f7f8607fb"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
DEPARTMENT = "公安部"


class FetchError(RuntimeError):
    pass


def rsa_encrypt(secret: str) -> str:
    """国家规章库前端用 JSEncrypt（RSA PKCS#1 v1.5）生成 athenaAppKey。"""
    der = base64.b64decode(API_PUBKEY)
    idx = der.find(b"\x02\x81\x81\x00")
    n = int.from_bytes(der[idx + 4 : idx + 4 + 128], "big")
    msg = secret.encode()
    k = 128
    ps = bytes(random.randint(1, 255) for _ in range(k - 3 - len(msg)))
    block = b"\x00\x02" + ps + b"\x00" + msg
    return base64.b64encode(pow(int.from_bytes(block, "big"), 65537, n).to_bytes(k, "big")).decode()


def api_headers() -> dict:
    return {
        "content-type": "application/json;charset=UTF-8",
        "athenaappname": requests.utils.quote("规章库", safe=""),
        "athenaappkey": requests.utils.quote(rsa_encrypt(APP_SECRET), safe=""),
        "referer": "https://www.gov.cn/",
        "origin": "https://www.gov.cn",
        "user-agent": UA,
    }


def fetch_list() -> list[dict]:
    page = 1
    rows: list[dict] = []
    total = None
    while True:
        payload = {
            "code": "18258ab0ac9",
            "preference": None,
            "searchFields": [
                {"fieldName": "f_202328191239", "searchWord": DEPARTMENT, "withHighLight": True, "searchType": "TERM"},
                {"fieldName": "f_202321758948", "searchWord": "", "withHighLight": True},
                {"fieldName": "f_202321360426", "searchWord": "", "withHighLight": True},
            ],
            "sorts": [{}, {"sortField": "f_202321915922", "sortOrder": "DESC"}],
            "resultFields": [
                "f_20232124962", "f_202321124775", "f_202321360426", "f_202321758948",
                "f_202321807875", "f_202321915922", "f_202328191239", "f_202344311304", "doc_pub_url",
            ],
            "tableName": "t_1860c735d31",
            "trackTotalHits": "true",
            "pageNo": page,
            "pageSize": 50,
            "granularity": "ALL",
        }
        r = requests.post(API_URL, headers=api_headers(), data=json.dumps(payload, ensure_ascii=False).encode(), timeout=30)
        r.raise_for_status()
        data = r.json().get("result", {}).get("data", {})
        total = data.get("pager", {}).get("total")
        batch = data.get("list") or []
        rows.extend(batch)
        if not batch or len(rows) >= (total or 0):
            break
        page += 1
        time.sleep(0.3)
    if total is not None and len(rows) != total:
        raise FetchError(f"列表条数不一致：接口 total={total}，实际拿到 {len(rows)}")
    return rows


def clean_text(s: str) -> str:
    s = re.sub(r"<[^>]+>", "", s or "")
    return re.sub(r"\s+", " ", s).strip()


def fetch_page_paragraphs(url: str) -> list[str]:
    r = requests.get(url, headers={"User-Agent": UA}, timeout=30)
    r.raise_for_status()
    r.encoding = r.apparent_encoding
    soup = BeautifulSoup(r.text, "html.parser")
    c = soup.find(id="UCAP-CONTENT")
    if c is None:
        raise FetchError("页面缺少 UCAP-CONTENT 正文容器")
    paras = []
    for el in c.find_all(["p", "h1", "h2", "h3"]):
        tx = re.sub(r"\s+", " ", el.get_text(" ", strip=True)).strip()
        if tx:
            paras.append(tx)
    if not paras:
        raise FetchError("正文为空")
    return paras


def date_from_match(m: re.Match) -> str:
    return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"


DATE_RE = re.compile(r"(\d{4})年(\d{1,2})月(\d{1,2})日")
CN_DIGITS = {"〇": 0, "零": 0, "○": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
CN_DATE_RE = re.compile(r"自([〇零○一二三四五六七八九]{4})年([一二三四五六七八九十]{1,3})月([一二三四五六七八九十]{1,3})日(?:起)?(?:施行|实施|执行)")


def cn_int(s: str) -> int:
    if s.isdigit():
        return int(s)
    if "十" in s:
        a, _, b = s.partition("十")
        return (CN_DIGITS.get(a, 1) if a else 1) * 10 + (CN_DIGITS.get(b, 0) if b else 0)
    return CN_DIGITS.get(s, 0)


def parse_dates(meta: str, body: str) -> tuple[str, str]:
    m = DATE_RE.search(meta)
    publish = date_from_match(m) if m else ""
    explicit_meta = re.search(r"自(\d{4})年(\d{1,2})月(\d{1,2})日(?:起)?(?:施行|实施|执行)", meta)
    if explicit_meta:
        return publish, date_from_match(explicit_meta)
    if re.search(r"自(?:发布|公布|颁布)之日起(?:施行|实施|执行)|(?:发布|公布|颁布)施行", meta):
        return publish, publish
    head = r"本(?:规定|办法|条令|规范|规则|细则|标准)自"
    m = re.search(head + r"(\d{4})年(\d{1,2})月(\d{1,2})日(?:起)?(?:施行|实施|执行)", body)
    if m:
        return publish, date_from_match(m)
    m = re.search(head + r"([〇零○一二三四五六七八九]{4})年([一二三四五六七八九十]{1,3})月([一二三四五六七八九十]{1,3})日(?:起)?(?:施行|实施|执行)", body)
    if m:
        y, mo, d = m.groups()
        year = "".join(str(CN_DIGITS[c]) for c in y)
        return publish, f"{int(year):04d}-{cn_int(mo):02d}-{cn_int(d):02d}"
    if re.search(head + r"(?:发布|公布|颁布)之日(?:起)?(?:施行|实施|执行)", body):
        return publish, publish
    return publish, ""


def parse_meta(meta: str) -> tuple[str, str]:
    doc_no = ""
    issuer = DEPARTMENT
    m = re.search(r"日([\u4e00-\u9fa5]+(?:、[\u4e00-\u9fa5]+)*令第\d+号)", meta)
    if not m:
        m = re.search(r"((?:[\u4e00-\u9fa5]+、)*[\u4e00-\u9fa5]{1,12}令第\d+号)", meta)
    if m:
        doc_no = m.group(1)
        issuer = doc_no.split("令第", 1)[0]
    return issuer, doc_no


def body_to_markdown(paras: list[str], title: str) -> str:
    paras = list(paras)
    if paras:
        first = paras[0].strip()
        if first == title:
            paras.pop(0)
        elif first.startswith(title):
            rest = first[len(title):].strip()
            if rest:
                paras[0] = rest
            else:
                paras.pop(0)
    out = [f"# {title}", ""]
    for tx in paras:
        if re.fullmatch(r"目\s*录", tx):
            out.append("## 目录")
        elif re.match(r"^第[〇零一二三四五六七八九十百千0-9]+[编章节]", tx):
            out.append(f"## {tx}")
        else:
            out.append(tx)
        out.append("")
    return "\n".join(out).rstrip() + "\n"


def yaml_str(v: str) -> str:
    return json.dumps(v, ensure_ascii=False)


def write_doc(row: dict, paras: list[str]) -> tuple[str, dict]:
    title = clean_text(row.get("f_202321360426", ""))
    meta = clean_text(row.get("f_202344311304", "")).strip("()（） ")
    doc_id = f"GZ-{clean_text(row.get('f_202321124775', ''))}"
    url = (row.get("doc_pub_url") or "").replace("http://", "https://")
    if not title or not url:
        raise FetchError("缺少标题或详情 URL")
    body_text = "\n".join(paras)
    publish, effective = parse_dates(meta, body_text)
    issuer, doc_no = parse_meta(meta)
    fm = [
        "---",
        f"id: {yaml_str(doc_id)}",
        f"title: {yaml_str(title)}",
        'category: "部门规章"',
        f"issuer: {yaml_str(issuer)}",
        f"doc_no: {yaml_str(doc_no)}",
        f"publish_date: {yaml_str(publish)}",
        f"effective_date: {yaml_str(effective)}",
        'expiry_date: ""',
        'status: "valid"',
        "tags: []",
        f"source: {yaml_str('gzk:' + clean_text(row.get('f_202321124775', '')))}",
        "---",
        "",
    ]
    MD_DIR.mkdir(parents=True, exist_ok=True)
    (MD_DIR / f"{doc_id}.md").write_text("\n".join(fm) + body_to_markdown(paras, title), encoding="utf-8")
    return doc_id, {"title": title, "doc_no": doc_no, "issuer": issuer, "publish": publish, "effective": effective, "url": url}


def main() -> int:
    ap = argparse.ArgumentParser(description="抓取国家规章库公安部部门规章并转为 Markdown")
    ap.add_argument("--limit", type=int, default=0, help="只处理前 N 条（调试）")
    args = ap.parse_args()

    rows = fetch_list()
    if args.limit:
        rows = rows[: args.limit]
    done, failed = [], []
    for i, row in enumerate(rows, 1):
        title = clean_text(row.get("f_202321360426", ""))
        url = (row.get("doc_pub_url") or "").replace("http://", "https://")
        try:
            paras = fetch_page_paragraphs(url)
            doc_id, info = write_doc(row, paras)
            done.append({"id": doc_id, **info})
            print(f"[{i}/{len(rows)}] OK {title} ({len(paras)} 段)", flush=True)
        except Exception as e:
            failed.append({"title": title, "url": url, "error": str(e)})
            print(f"[{i}/{len(rows)}] FAIL {title}: {e}", flush=True)
        time.sleep(0.25)

    lines = [
        "# 公安部部门规章抓取报告",
        "",
        "- 数据源：国家规章库（中国政府网 https://www.gov.cn/zhengce/xxgk/gjgzk/）",
        f"- 筛选机关：{DEPARTMENT}",
        f"- 抓取时间：{datetime.now().astimezone().isoformat(timespec='seconds')}",
        f"- 列表总数：{len(rows)}；成功：{len(done)}；失败：{len(failed)}",
        "- 输出目录：demo/md/（文件前缀 GZ-）",
        "- 状态口径：国家规章库只收录现行有效规章，统一标为 valid；正文取自各规章在 gov.cn 的官方发布页。",
        "",
        "| 序号 | 标题 | 发文字号 | 公布日期 | 施行日期 | 官方页面 |",
        "|---|---|---|---|---|---|",
    ]
    for i, d in enumerate(done, 1):
        lines.append(f"| {i} | {d['title']} | {d['doc_no']} | {d['publish']} | {d['effective'] or '—'} | [{d['url']}]({d['url']}) |")
    if failed:
        lines += ["", "## 失败条目", ""]
        for f in failed:
            lines.append(f"- {f['title']}（{f['url']}）：{f['error']}")
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"完成：成功 {len(done)}，失败 {len(failed)}；报告 {REPORT_PATH}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())

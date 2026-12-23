#!/usr/bin/env python3
"""抓取国家法律法规数据库（flk.npc.gov.cn）国家级全量，并转换为统一 Markdown。

用法：
    python3 src/fetch_laws.py                # 断点续跑，跑完写报告与 crawl-status.json
    python3 src/fetch_laws.py --refresh-list # 重新抓列表
    python3 src/fetch_laws.py --limit 20     # 只处理前 20 条（调试，不写完成状态/报告）
    python3 src/fetch_laws.py --workers 8
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import html
import io
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import zipfile
from collections import Counter
from datetime import datetime
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
import waf_cookie  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "demo" / "raw"
DETAIL_DIR = RAW_DIR / "detail"
DOCX_DIR = RAW_DIR / "docx"
PDF_DIR = RAW_DIR / "pdf"
DOWNLOAD_DIR = RAW_DIR / "download"
MD_DIR = ROOT / "demo" / "md"
REPORT_PATH = ROOT / "reports" / "fetch-report.md"
LIST_PATH = RAW_DIR / "list.json"
STATUS_PATH = RAW_DIR / "crawl-status.json"
FAILURES_PATH = RAW_DIR / "failures.json"
COOKIE_PATH = RAW_DIR / "cookies.json"
WAF_PAGE_URL = "https://flk.npc.gov.cn/"

BASE = "https://flk.npc.gov.cn"
LIST_URL = f"{BASE}/law-search/search/list"
DETAIL_URL = f"{BASE}/law-search/search/flfgDetails"
DOWNLOAD_URL = f"{BASE}/law-search/download/pc"

HEADERS = {
    "Referer": "https://flk.npc.gov.cn/",
    "User-Agent": waf_cookie.USER_AGENT,
}

# 叶子分类码：宪法、法律、行政法规、监察法规、司法解释（不含地方性法规 221）
CODES = [100, 110, 120, 130, 140, 150, 155, 160, 170, 180, 190, 195, 200,
         210, 215, 220, 320, 330, 340, 350]
# 1/2/3/4 为官方状态码；-1 仅 1 条（标题带“失效”），按 repealed 处理
STATUS_MAP = {1: "repealed", 2: "revised", 3: "valid", 4: "pending", -1: "repealed"}

PAGE_SIZE = 50
TIMEOUT = 30
MAX_RETRIES = 3
DEFAULT_WORKERS = 2
_REQUEST_DELAY = 1.0
_abort = threading.Event()
_abort_info = {"reason": ""}

_thread_local = threading.local()


class FetchError(RuntimeError):
    pass


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _session() -> requests.Session:
    s = getattr(_thread_local, "session", None)
    if s is None:
        s = requests.Session()
        s.headers.update(HEADERS)
        _thread_local.session = s
    return s


class WafBlocked(FetchError):
    """命中官网 WAF/验证码页：立即中止本轮，保留断点，不记为数据失败。"""


_cookie_lock = threading.Lock()
_cookie_state = {"header": "", "refreshedAt": 0.0, "userAgent": waf_cookie.USER_AGENT}
_waf_target_url = WAF_PAGE_URL


def load_cookie() -> None:
    data = read_json(COOKIE_PATH)
    if isinstance(data, dict) and data.get("cookieHeader"):
        _cookie_state["header"] = data["cookieHeader"]
        _cookie_state["userAgent"] = data.get("userAgent") or waf_cookie.USER_AGENT


def current_cookie() -> tuple[str, str]:
    with _cookie_lock:
        return _cookie_state["header"], _cookie_state["userAgent"]


def _is_waf_challenge(resp: requests.Response) -> bool:
    ct = (resp.headers.get("Content-Type") or "").lower()
    if "text/html" in ct:
        return True
    head = resp.content[:4000].lstrip()
    return (head.startswith(b"<!DOCTYPE") or head.startswith(b"<html")
            or b"WZWS" in head or "访问验证".encode("utf-8") in head)


def http_request(method: str, url: str, want_json: bool = False, **kwargs):
    """单请求超时 30s，失败重试 3 次（指数退避），每次成功请求后按 _REQUEST_DELAY 限速。

    遇到 WAF/验证码页立即抛 WafBlocked（不重试、不自动刷新），由主流程中止本轮。
    """
    if _abort.is_set():
        raise WafBlocked("已中止")
    last = None
    attempt = 0
    while attempt <= MAX_RETRIES:
        if _abort.is_set():
            raise WafBlocked("已中止")
        cookie_header, ua = current_cookie()
        request_headers = dict(HEADERS)
        request_headers["User-Agent"] = ua or HEADERS["User-Agent"]
        if cookie_header:
            request_headers["Cookie"] = cookie_header
        request_headers.update(kwargs.get("headers") or {})
        req_kwargs = {k: v for k, v in kwargs.items() if k != "headers"}
        try:
            resp = _session().request(method, url, headers=request_headers, timeout=TIMEOUT, **req_kwargs)
            if resp.status_code != 200:
                if _is_waf_challenge(resp) or resp.status_code in (403, 429, 503):
                    raise WafBlocked(f"HTTP {resp.status_code}（疑似 WAF/验证码拦截）")
                raise FetchError(f"HTTP {resp.status_code}")
            if _is_waf_challenge(resp):
                raise WafBlocked("WAF/验证码挑战页（HTML）")
            data = resp.json() if want_json else None
            time.sleep(_REQUEST_DELAY)
            return resp, data
        except WafBlocked:
            raise
        except Exception as e:  # 网络错误、超时、JSON 解析错误
            last = e
            attempt += 1
            if attempt <= MAX_RETRIES:
                time.sleep(1.0 * (2 ** (attempt - 1)))
    raise FetchError(f"{type(last).__name__}: {last}")


def post_json(url: str, payload: dict) -> dict:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    _, data = http_request(
        "POST", url, data=body,
        headers={"Content-Type": "application/json;charset=utf-8"},
        want_json=True,
    )
    return data


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def read_json(path: Path):
    try:
        if path.exists() and path.stat().st_size > 0:
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    return None


# ---------------------------------------------------------------- 列表

def fetch_list(refresh: bool = False) -> dict:
    global _waf_target_url
    if not refresh:
        cached = read_json(LIST_PATH)
        if cached and cached.get("rows"):
            _waf_target_url = f"{DETAIL_URL}?bbbs={cached['rows'][0]['bbbs']}"
            return cached

    rows_by_bbbs: dict[str, dict] = {}
    started = now_iso()
    for code in CODES:
        page = 1
        seen_code = 0
        pages_total = None
        while True:
            # 实测分页参数是 pageNum（page 被忽略），每页条数参数是 pageSize（size 被忽略）
            payload = {
                "page": page, "pageNum": page, "pageSize": PAGE_SIZE, "size": PAGE_SIZE,
                "searchContent": "", "searchType": 1, "searchRange": 1,
                "sxrq": [], "gbrq": [], "sxx": [], "flfgCodeId": [code],
            }
            data = post_json(LIST_URL, payload)
            if not isinstance(data, dict):
                raise FetchError(f"列表返回格式异常 code={code} page={page}")
            page_rows = data.get("rows") or []
            total = int(data.get("total") or 0)
            for row in page_rows:
                bbbs = row.get("bbbs")
                if bbbs:
                    rows_by_bbbs.setdefault(bbbs, row)
            if rows_by_bbbs:
                _waf_target_url = f"{DETAIL_URL}?bbbs={next(iter(rows_by_bbbs))}"
            # 接口以实际返回条数为准分页（实测 pageNum/pageSize 生效，page/size 被忽略）
            if page_rows:
                seen_code += len(page_rows)
                if pages_total is None:
                    pages_total = max(1, math.ceil(total / len(page_rows)))
            print(f"[列表] code={code} page={page}/{pages_total or 1} rows={len(page_rows)} total={total}", flush=True)
            if (not page_rows or seen_code >= total
                    or (pages_total is not None and page >= pages_total)):
                break
            page += 1
            time.sleep(0.35)

    out = {"fetchedAt": started, "total": len(rows_by_bbbs), "rows": list(rows_by_bbbs.values())}
    atomic_write(LIST_PATH, json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8"))
    print(f"[列表] 去重后共 {len(rows_by_bbbs)} 条，已保存 {LIST_PATH}", flush=True)
    return out


# ---------------------------------------------------------------- 详情 / 下载

def get_detail(bbbs: str) -> dict:
    path = DETAIL_DIR / f"{bbbs}.json"
    cached = read_json(path)
    if cached and isinstance(cached.get("data"), dict):
        return cached
    _, data = http_request("GET", DETAIL_URL, params={"bbbs": bbbs}, want_json=True)
    if not isinstance(data, dict) or not isinstance(data.get("data"), dict):
        raise FetchError(f"详情响应异常: {str(data)[:120]}")
    atomic_write(path, json.dumps(data, ensure_ascii=False).encode("utf-8"))
    return data


def download_binary(bbbs: str, fmt: str, file_path: str, cache_path: Path, dest_path: Path) -> bytes:
    """取签名下载地址并下载文件；响应缓存到 cache_path，文件缓存到 dest_path。"""
    if dest_path.exists() and dest_path.stat().st_size > 0:
        return dest_path.read_bytes()

    cached = read_json(cache_path)
    url = None
    if cached and isinstance(cached.get("data"), dict):
        url = cached["data"].get("url")

    errors: list[str] = []
    for _ in range(2):  # 缓存的签名地址失效时重取一次
        if not url:
            _, resp_json = http_request(
                "GET", DOWNLOAD_URL,
                params={"bbbs": bbbs, "format": fmt, "filePath": file_path},
                want_json=True,
            )
            atomic_write(cache_path, json.dumps(resp_json, ensure_ascii=False).encode("utf-8"))
            data = resp_json.get("data") if isinstance(resp_json, dict) else None
            url = (data or {}).get("url") if isinstance(data, dict) else None
            if not url:
                errors.append(f"下载接口无 url: {str(resp_json)[:120]}")
                break
        try:
            resp, _ = http_request("GET", url)
            content = resp.content
            if not content:
                raise FetchError("下载内容为空")
            atomic_write(dest_path, content)
            return content
        except Exception as e:
            errors.append(f"文件下载失败({type(e).__name__}: {e})")
            url = None
    raise FetchError("; ".join(errors) or "下载失败")


# ---------------------------------------------------------------- 文本抽取

PARA_RE = re.compile(r"<w:p(?:\s[^>]*)?>.*?</w:p>", re.S)
TOKEN_RE = re.compile(
    r"<w:t(?:\s[^>]*)?>(.*?)</w:t>|<w:br(?:\s[^>]*)?/?>|<w:tab(?:\s[^>]*)?/?>", re.S
)


def parse_docx_paragraphs(blob: bytes) -> list[str]:
    try:
        zf = zipfile.ZipFile(io.BytesIO(blob))
    except zipfile.BadZipFile as e:
        raise FetchError(f"docx 非法 zip: {e}")
    try:
        xml = zf.read("word/document.xml").decode("utf-8", errors="replace")
    except KeyError:
        raise FetchError("docx 缺少 word/document.xml")

    paras: list[str] = []
    for m in PARA_RE.finditer(xml):
        out: list[str] = []
        for t in TOKEN_RE.finditer(m.group(0)):
            if t.group(1) is not None:
                out.append(html.unescape(t.group(1)))
            elif t.group(0).startswith("<w:br"):
                out.append("\n")
            else:
                out.append("\t")
        text = "".join(out).strip()
        if text:
            paras.append(text)
    return paras


def _cfb_stream(blob: bytes, name: str) -> bytes | None:
    """从 OLE 复合文档（旧版 .doc）中读取指定名字的流。"""
    if blob[:8] != b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        return None
    sector_shift = struct.unpack_from("<H", blob, 0x1E)[0]
    mini_shift = struct.unpack_from("<H", blob, 0x20)[0]
    sector_size = 1 << sector_shift
    mini_size = 1 << mini_shift
    first_dir = struct.unpack_from("<I", blob, 0x30)[0]
    cutoff = struct.unpack_from("<I", blob, 0x38)[0]
    first_minifat = struct.unpack_from("<I", blob, 0x3C)[0]
    first_difat = struct.unpack_from("<I", blob, 0x44)[0]
    num_difat = struct.unpack_from("<I", blob, 0x48)[0]
    per = sector_size // 4
    difat = list(struct.unpack_from("<109I", blob, 0x4C))
    sec = first_difat
    cnt = 0
    while sec < 0xFFFFFFFA and cnt <= num_difat + 2:
        off = 512 + sec * sector_size
        if off + sector_size > len(blob):
            break
        vals = struct.unpack_from(f"<{per}I", blob, off)
        difat.extend(vals[:-1])
        sec = vals[-1]
        cnt += 1
    fat: list[int] = []
    for fs in difat:
        if fs >= 0xFFFFFFFA:
            continue
        off = 512 + fs * sector_size
        if off + sector_size > len(blob):
            continue
        fat.extend(struct.unpack_from(f"<{per}I", blob, off))

    def chain_bytes(start: int, size: int | None = None) -> bytes:
        out = bytearray()
        s = start
        seen: set[int] = set()
        while s < 0xFFFFFFFA and s not in seen:
            seen.add(s)
            off = 512 + s * sector_size
            out += blob[off:off + sector_size]
            if s >= len(fat):
                break
            s = fat[s]
        return bytes(out[:size] if size is not None else out)

    dir_data = chain_bytes(first_dir)
    entries = []
    for i in range(0, len(dir_data) - 127, 128):
        e = dir_data[i:i + 128]
        name_len = struct.unpack_from("<H", e, 0x40)[0]
        nm = e[:max(0, name_len - 2)].decode("utf-16-le", errors="ignore")
        typ = e[0x42]
        start = struct.unpack_from("<I", e, 0x74)[0]
        if sector_shift == 9:
            size = struct.unpack_from("<I", e, 0x78)[0]
        else:
            size = struct.unpack_from("<Q", e, 0x78)[0]
        entries.append((nm, typ, start, size))
    if not entries:
        return None
    root = entries[0]
    target = next((e for e in entries if e[0] == name and e[1] == 2), None)
    if not target:
        return None
    if target[3] < cutoff and target[0] != "Root Entry":
        ministream = chain_bytes(root[2], root[3])
        mf_data = chain_bytes(first_minifat)
        minifat = list(struct.unpack(f"<{len(mf_data) // 4}I", mf_data))
        out = bytearray()
        s = target[2]
        seen: set[int] = set()
        while s < 0xFFFFFFFA and s not in seen and s < len(minifat):
            seen.add(s)
            off = s * mini_size
            out += ministream[off:off + mini_size]
            s = minifat[s]
        return bytes(out[:target[3]])
    return chain_bytes(target[2], target[3])


def parse_legacy_doc_paragraphs(blob: bytes) -> list[str]:
    """解析旧版 Word 二进制 .doc（OLE 复合文档，Word 97+ 的 piece table）。"""
    wd = _cfb_stream(blob, "WordDocument")
    if wd is None:
        raise FetchError("doc 缺少 WordDocument 流")
    flags = struct.unpack_from("<H", wd, 0x0A)[0]
    table_name = "1Table" if (flags & 0x0200) else "0Table"
    table = _cfb_stream(blob, table_name) or b""
    fc_clx, lcb_clx = struct.unpack_from("<II", wd, 0x01A2)
    pieces: list[str] = []
    if lcb_clx and table and fc_clx + lcb_clx <= len(table):
        clx = table[fc_clx:fc_clx + lcb_clx]
        pos = 0
        plc = None
        while pos < len(clx):
            if clx[pos] == 1:
                cb = struct.unpack_from("<H", clx, pos + 1)[0]
                pos += 3 + cb
            elif clx[pos] == 2:
                lcb = struct.unpack_from("<I", clx, pos + 1)[0]
                plc = clx[pos + 5:pos + 5 + lcb]
                break
            else:
                break
        if plc and len(plc) >= 16:
            n = (len(plc) - 4) // 12
            cps = struct.unpack_from(f"<{n + 1}I", plc, 0)
            pcd_off = 4 * (n + 1)
            for i in range(n):
                fc_raw = struct.unpack_from("<I", plc, pcd_off + i * 8 + 2)[0]
                ln = cps[i + 1] - cps[i]
                if fc_raw & 0x40000000:
                    fc = (fc_raw & 0x3FFFFFFF) // 2
                    txt = wd[fc:fc + ln].decode("cp1252", errors="ignore")
                else:
                    fc = fc_raw & 0x3FFFFFFF
                    txt = wd[fc:fc + ln * 2].decode("utf-16-le", errors="ignore")
                pieces.append(txt)
    if not pieces:
        fc_min, fc_mac = struct.unpack_from("<II", wd, 0x18)
        raw = wd[fc_min:fc_mac]
        pieces = [raw.decode("utf-16-le", errors="ignore")]
    text = "".join(pieces)

    out: list[str] = []
    state = "text"
    for ch in text:
        if ch == "\x13":
            state = "instr"
            continue
        if ch == "\x14":
            state = "result"
            continue
        if ch == "\x15":
            state = "text"
            continue
        if state == "instr":
            continue
        if ch in "\r\x0b\x0c\x07":
            out.append("\n")
        elif ch == "\t":
            out.append("\t")
        elif ch == "\x1e":
            out.append("-")
        elif ch == "\x1f":
            continue
        elif ord(ch) < 0x20 and ch != "\n":
            continue
        else:
            out.append(ch)
    paras = [p.strip() for p in re.split(r"\n+", "".join(out)) if p.strip()]
    return [p for p in paras if not re.fullmatch(r"[—\-–\s]*\d{1,3}[—\-–\s]*", p)]


def parse_word_paragraphs(blob: bytes) -> list[str]:
    if blob[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        return parse_legacy_doc_paragraphs(blob)
    return parse_docx_paragraphs(blob)


def parse_pdf_paragraphs(pdf_path: Path) -> list[str]:
    exe = shutil.which("pdftotext")
    if not exe:
        raise FetchError("本机无 pdftotext，无法回退 pdf")
    try:
        proc = subprocess.run(
            [exe, "-enc", "UTF-8", str(pdf_path), "-"],
            capture_output=True, timeout=120,
        )
    except Exception as e:
        raise FetchError(f"pdftotext 调用失败: {e}")
    if proc.returncode != 0:
        raise FetchError(f"pdftotext 退出码 {proc.returncode}")
    text = proc.stdout.decode("utf-8", errors="replace").replace("\f", "\n")

    paras: list[str] = []
    buf = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            if buf:
                paras.append(buf)
                buf = ""
            continue
        if buf and (ARTICLE_START_RE.match(line) or HEADING_RE.match(line)):
            paras.append(buf)
            buf = ""
        buf += line
        if buf.endswith(("。", "！", "？", "：", "；", ":", ";")):
            paras.append(buf)
            buf = ""
    if buf:
        paras.append(buf)
    return [p for p in paras if not re.fullmatch(r"[—\-–\s]*\d{1,3}[—\-–\s]*", p)]


# ---------------------------------------------------------------- Markdown 转换

NUM = r"0-9０-９零〇一二两三四五六七八九十百千万"
ARTICLE_RE = re.compile(rf"第[{NUM}]+条(?:之[{NUM}]+)?")
ARTICLE_START_RE = re.compile(rf"^第[{NUM}]+条(?:之[{NUM}]+)?")
HEADING_RE = re.compile(rf"^第[{NUM}]+[编章节]")
HEADING_ANY_RE = re.compile(rf"第[{NUM}]+[编章节]")
DATE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})")


def split_glued(text: str) -> list[str]:
    """一段里挤了多条（“。第二条 …”）时在条号前切开；句中引用（“依照第X条规定”）不切。"""
    cuts: set[int] = set()
    for rx in (ARTICLE_RE, HEADING_ANY_RE):
        for m in rx.finditer(text):
            i = m.start()
            if i > 0 and text[i - 1] in "。！？":
                cuts.add(i)
    if not cuts:
        return [text]
    out: list[str] = []
    prev = 0
    for i in sorted(cuts):
        if i <= prev:
            continue
        piece = text[prev:i].strip()
        if piece:
            out.append(piece)
        prev = i
    tail = text[prev:].strip()
    if tail:
        out.append(tail)
    return out


def normalize_paragraphs(paras: list[str], title: str) -> list[str]:
    result: list[str] = []
    title = (title or "").strip()
    first_checked = False
    for para in paras:
        for line in para.splitlines():
            line = line.strip()
            if not line:
                continue
            if not first_checked:
                first_checked = True
                if line == title:
                    continue
            for piece in split_glued(line):
                piece = piece.strip()
                if not piece:
                    continue
                if HEADING_RE.match(piece):
                    result.append("## " + piece)
                else:
                    result.append(piece)
    return result


def safe_date(value) -> str:
    if value is None:
        return ""
    m = DATE_RE.match(str(value).strip())
    return m.group(1) if m else ""


def status_from(sxx) -> str:
    if isinstance(sxx, str) and sxx.strip().isdigit():
        sxx = int(sxx.strip())
    return STATUS_MAP.get(sxx, "valid")


def yq(value) -> str:
    return json.dumps("" if value is None else str(value), ensure_ascii=False)


def build_front_matter(row: dict, data: dict) -> str:
    bbbs = str(row["bbbs"])
    title = row.get("title") or data.get("title") or ""
    category = row.get("flxz") or data.get("flxz") or ""
    issuer = row.get("zdjgName") or data.get("zdjgName") or ""
    publish = safe_date(row.get("gbrq") or data.get("gbrq"))
    effective = safe_date(row.get("sxrq") or data.get("sxrq"))
    sxx = row.get("sxx")
    if sxx is None:
        sxx = data.get("sxx")
    status = status_from(sxx)
    lines = [
        "---",
        f"id: {yq('FL-' + bbbs)}",
        f"title: {yq(title)}",
        f"category: {yq(category)}",
        f"issuer: {yq(issuer)}",
        'doc_no: ""',
        f'publish_date: "{publish}"' if publish else 'publish_date: ""',
        f'effective_date: "{effective}"' if effective else 'effective_date: ""',
        'expiry_date: ""',
        f"status: {yq(status)}",
        "tags: []",
        f"source: {yq('flk:' + bbbs)}",
        "---",
    ]
    return "\n".join(lines)


def build_markdown(row: dict, data: dict, paras: list[str]) -> str:
    title = (row.get("title") or data.get("title") or "").strip()
    heading = "# " + re.sub(r"\s+", " ", title).strip()
    body = normalize_paragraphs(paras, title)
    parts = [build_front_matter(row, data), "", heading, ""]
    if body:
        parts.append("\n\n".join(body))
        parts.append("")
    return "\n".join(parts)


# ---------------------------------------------------------------- 单条处理

def process_item(row: dict, failures: dict, lock: threading.Lock) -> tuple[str, str]:
    if _abort.is_set():
        raise WafBlocked("已中止")
    bbbs = row["bbbs"]
    md_path = MD_DIR / f"FL-{bbbs}.md"
    if md_path.exists() and md_path.stat().st_size > 0:
        with lock:
            failures.pop(bbbs, None)
        return "skip", ""

    docx_path = DOCX_DIR / f"{bbbs}.docx"
    try:
        detail = get_detail(bbbs)
        data = detail["data"]
        oss = data.get("ossFile") or {}
        title = row.get("title") or data.get("title") or ""
        if not title:
            raise FetchError("标题为空")

        paras = None
        errors: list[str] = []

        wp = oss.get("ossWordPath")
        if wp:
            try:
                blob = download_binary(
                    bbbs, "docx", wp, DOWNLOAD_DIR / f"{bbbs}.json", docx_path
                )
                paras = parse_word_paragraphs(blob)
                if not paras:
                    raise FetchError("docx/doc 正文为空")
            except Exception as e:
                errors.append(f"docx: {e}")
                paras = None
                try:
                    docx_path.unlink(missing_ok=True)  # 防止损坏文件阻断续跑
                except OSError:
                    pass
        else:
            errors.append("docx: 详情无 ossWordPath")

        if paras is None:
            pp = oss.get("ossPdfPath")
            if not pp:
                errors.append("pdf: 详情无 ossPdfPath")
                raise FetchError("；".join(errors))
            try:
                pdf_path = PDF_DIR / f"{bbbs}.pdf"
                download_binary(
                    bbbs, "pdf", pp, DOWNLOAD_DIR / f"{bbbs}.pdf.json", pdf_path
                )
                paras = parse_pdf_paragraphs(pdf_path)
                if not paras:
                    raise FetchError("pdf 抽取正文为空")
            except Exception as e:
                errors.append(f"pdf: {e}")
                raise FetchError("；".join(errors))

        md = build_markdown(row, data, paras)
        atomic_write(md_path, md.encode("utf-8"))
        with lock:
            failures.pop(bbbs, None)
        return "ok", ""

    except WafBlocked:
        raise
    except Exception as e:
        msg = (str(e) or type(e).__name__)[:500]
        with lock:
            failures[bbbs] = {"bbbs": bbbs, "title": row.get("title", ""), "reason": msg}
        return "fail", msg


# ---------------------------------------------------------------- 报告

def body_stats(md_text: str) -> tuple[int, int]:
    """返回 (正文字符数, 条数)，正文字符数按去空白计，不含 front matter 与标题。"""
    parts = md_text.split("---", 2)
    body = parts[2] if len(parts) >= 3 else md_text
    lines = []
    for line in body.splitlines():
        s = line.strip()
        if not s or s.startswith("# "):
            continue
        if s.startswith("## "):
            s = s[3:]
        lines.append(s)
    text = "".join(lines)
    chars = len(re.sub(r"\s+", "", text))
    # 每条独立成行，直接按行首匹配
    articles = sum(1 for line in lines if ARTICLE_START_RE.match(line))
    return chars, articles


def generate_report(list_data: dict, started_at: str, finished_at: str,
                    elapsed: float, failures: dict) -> dict:
    rows = list_data["rows"]
    total = len(rows)
    cat_counts = Counter((r.get("flxz") or "") for r in rows)
    status_counts = Counter(status_from(r.get("sxx")) for r in rows)
    code_counts = Counter(r.get("flfgCodeId") for r in rows)
    code_cat: dict = {}
    for r in rows:
        code_cat.setdefault(r.get("flfgCodeId"), r.get("flxz") or "")

    md_files = sorted(MD_DIR.glob("FL-*.md"))
    md_ids = set()
    short_items = []
    used_pdf = 0
    used_docx = 0
    used_legacy = 0
    empty_body = []
    for p in md_files:
        bbbs = p.stem[3:]
        md_ids.add(bbbs)
        text = p.read_text(encoding="utf-8", errors="replace")
        chars, articles = body_stats(text)
        if chars < 100:
            title = ""
            m = re.search(r'^title:\s*"((?:[^"\\]|\\.)*)"', text, re.M)
            if m:
                try:
                    title = json.loads('"' + m.group(1) + '"')
                except Exception:
                    title = m.group(1)
            short_items.append({"bbbs": bbbs, "title": title, "chars": chars, "articles": articles})
            if chars == 0:
                empty_body.append(bbbs)
        if bbbs in failures:
            continue
        raw_word = DOCX_DIR / f"{bbbs}.docx"
        if raw_word.exists():
            try:
                with raw_word.open("rb") as fh:
                    magic = fh.read(8)
            except OSError:
                magic = b""
            if magic == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
                used_legacy += 1
            else:
                used_docx += 1
        elif (PDF_DIR / f"{bbbs}.pdf").exists():
            used_pdf += 1

    # 失败清单 = failures.json + 列表里没有生成 md 的
    fail_rows = []
    for r in rows:
        bbbs = r["bbbs"]
        if bbbs in md_ids:
            continue
        info = failures.get(bbbs) or {}
        fail_rows.append({
            "bbbs": bbbs,
            "title": r.get("title", ""),
            "reason": info.get("reason", "未生成 md（原因未知）"),
        })

    success = len([b for b in md_ids if any(r["bbbs"] == b for r in rows)])
    md_count = len(md_ids)
    rate = (success / total * 100) if total else 0.0
    status_cn = {"valid": "有效", "repealed": "已废止", "revised": "已修改", "pending": "尚未生效"}
    sxx_by_status = {"valid": 3, "repealed": 1, "revised": 2, "pending": 4}

    lines = [
        "# 抓取报告：国家法律法规数据库（国家级全量）",
        "",
        f"- 抓取开始：{started_at}",
        f"- 抓取结束：{finished_at}",
        f"- 耗时：{elapsed:.1f} 秒",
        "- 数据源：国家法律法规数据库 https://flk.npc.gov.cn/（全国人大常委会办公厅维护）",
        "- 抓取范围：国家级全量——宪法、法律、行政法规、监察法规、司法解释；不含地方性法规",
        "- 接口：`POST /law-search/search/list`、`GET /law-search/search/flfgDetails`、`GET /law-search/download/pc`",
        "- 原始缓存：`demo/raw/list.json`、`demo/raw/detail/`、`demo/raw/download/`、`demo/raw/docx/`（pdf 回退在 `demo/raw/pdf/`）",
        "- 转换输出：`demo/md/FL-<bbbs>.md`（ASCII 文件名）",
        "",
        "## 总览",
        "",
        f"- 列表总条数（按 bbbs 去重）：**{total}**",
        f"- 成功生成 md：**{md_count}**（成功率 {rate:.2f}%）",
        f"- 失败：**{len(fail_rows)}**",
        f"- 转换来源：docx {used_docx} 篇；旧版 doc {used_legacy} 篇；pdf 回退 {used_pdf} 篇",
        f"- 正文 < 100 字的条目：**{len(short_items)}**（全部保留；其中正文为空 {len(empty_body)} 篇）",
        "",
        "## 各分类条数",
        "",
        "| 分类（flxz） | 条数 |",
        "|---|---:|",
    ]
    for cat, n in cat_counts.most_common():
        lines.append(f"| {cat or '（空）'} | {n} |")
    lines += [
        "",
        "## 分类码（flfgCodeId）条数",
        "",
        "| flfgCodeId | 分类 | 条数 |",
        "|---:|---|---:|",
    ]
    for code, n in sorted(code_counts.items(), key=lambda kv: (kv[0] is None, kv[0] or 0)):
        lines.append(f"| {code} | {code_cat.get(code, '')} | {n} |")

    lines += [
        "",
        "## 效力状态分布（sxx）",
        "",
        "| 状态 | 含义 | sxx | 条数 |",
        "|---|---|---:|---:|",
    ]
    for st in ("valid", "pending", "revised", "repealed"):
        lines.append(f"| {st} | {status_cn[st]} | {sxx_by_status[st]} | {status_counts.get(st, 0)} |")
    n_none = sum(1 for r in rows if r.get("sxx") is None)
    n_neg = sum(1 for r in rows if r.get("sxx") not in (None, 1, 2, 3, 4))
    if n_none or n_neg:
        lines += [
            "",
            f"说明：列表接口 sxx 缺失（null）{n_none} 条（多为“决定”类文件），按项目书默认规则记为 `valid`；"
            f"sxx 为其他值（-1，共 {n_neg} 条，标题带“失效”）按 `repealed` 处理。",
        ]

    lines += ["", "## 失败清单", ""]
    if fail_rows:
        lines += ["| bbbs | 标题 | 原因 |", "|---|---|---|"]
        for f in fail_rows:
            title = str(f["title"]).replace("|", "\\|")
            reason = str(f["reason"]).replace("|", "\\|").replace("\n", " ")
            lines.append(f"| {f['bbbs']} | {title} | {reason} |")
    else:
        lines.append("无。")

    lines += ["", "## 正文 < 100 字的条目", ""]
    if short_items:
        lines += ["| bbbs | 标题 | 正文字符数（去空白） | 条数 |", "|---|---|---:|---:|"]
        for s in short_items:
            title = str(s["title"]).replace("|", "\\|")
            lines.append(f"| {s['bbbs']} | {title} | {s['chars']} | {s['articles']} |")
    else:
        lines.append("无。")

    lines += [
        "",
        "## 数据来源与转换说明",
        "",
        "- 数据来源：国家法律法规数据库（https://flk.npc.gov.cn/），国家级现行有效及历史文件全量，含已废止/已修改/尚未生效条目。",
        "- 抓取日期：见上方抓取开始/结束时间；原始响应缓存于 `demo/raw/`，支持断点续跑。",
        "- 元数据映射：`title`←列表 title，`category`←flxz，`issuer`←zdjgName，`publish_date`←gbrq，`effective_date`←sxrq，`status`←sxx（1→repealed、2→revised、3→valid、4→pending），`source`←`flk:<bbbs>`，`id`←`FL-<bbbs>`。",
        "- 正文抽取：docx 用标准库 zipfile 读取 `word/document.xml`，按 `<w:p>` 段落取 `<w:t>` 文本（XML 实体已反转义），忽略页眉页脚与空段；docx 不可用时回退 pdf（`pdftotext`）。",
        "- 正文规则：首行 `# 标题`；首个非空段落等于标题则跳过；`第X章/第X节/第X编` 行前加 `## `；每一条 `第X条`（含 `第X条之一`）独立成行，原段落内挤了多条时在条号前插换行，段落内文字不改。",
    ]
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return {
        "total": total, "mdCount": md_count, "success": success,
        "failed": len(fail_rows), "short": len(short_items),
        "docx": used_docx, "legacy": used_legacy, "pdf": used_pdf,
    }


# ---------------------------------------------------------------- 主流程

def main() -> int:
    ap = argparse.ArgumentParser(description="抓取国家法律法规数据库国家级全量并转 Markdown")
    ap.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    ap.add_argument("--delay", type=float, default=1.0, help="每个成功请求后的限速间隔秒数（默认 1.0）")
    ap.add_argument("--probe", action="store_true", help="仅发 1 次 detail 请求探测 WAF 是否解除")
    ap.add_argument("--refresh-list", action="store_true")
    ap.add_argument("--limit", type=int, default=None, help="只处理前 N 条（调试用，不写完成状态与报告）")
    ap.add_argument("--report-only", action="store_true", help="不抓取，仅按现有 md 与缓存重新生成报告/状态")
    args = ap.parse_args()

    global _REQUEST_DELAY
    _REQUEST_DELAY = max(0.0, args.delay)

    if args.probe:
        load_cookie()
        cached = read_json(LIST_PATH) or {}
        rows = cached.get("rows") or []
        bbbs = rows[0]["bbbs"] if rows else "2c909fdd678bf17901678bf59da8002d"
        cookie, ua = current_cookie()
        headers = dict(HEADERS)
        headers["User-Agent"] = ua
        if cookie:
            headers["Cookie"] = cookie
        t0 = time.time()
        try:
            r = requests.get(DETAIL_URL, params={"bbbs": bbbs}, headers=headers, timeout=TIMEOUT)
            body = r.text[:240].replace("\n", " ")
            print(f"[探测] HTTP {r.status_code} content-type={r.headers.get('Content-Type')} "
                  f"耗时={time.time()-t0:.2f}s body={body!r}", flush=True)
            if (r.status_code == 200
                    and "application/json" in (r.headers.get("Content-Type") or "").lower()
                    and r.text.lstrip().startswith("{")):
                print("[探测] 正常：detail 返回 JSON，可开始慢速续跑", flush=True)
                return 0
            print("[探测] 仍被 WAF/验证码拦截，请继续冷却", flush=True)
            return 2
        except Exception as e:
            print(f"[探测] 请求失败: {type(e).__name__}: {e}", flush=True)
            return 3

    if args.report_only:
        list_data = read_json(LIST_PATH)
        if not list_data or not list_data.get("rows"):
            print("缺少 demo/raw/list.json，无法生成报告", file=sys.stderr)
            return 1
        failures = read_json(FAILURES_PATH) or {}
        old_status = read_json(STATUS_PATH) or {}
        if not old_status.get("done"):
            print("[报告] 抓取尚未完成（crawl-status.json done=false），不生成最终报告", file=sys.stderr)
            return 1
        finished = old_status.get("fetchedAt") or now_iso()
        started = old_status.get("startedAt") or list_data.get("fetchedAt") or finished
        elapsed = float(old_status.get("durationSec") or 0)
        stats = generate_report(list_data, started, finished, elapsed, failures if isinstance(failures, dict) else {})
        status = {
            "done": True, "fetchedAt": finished, "total": stats["total"],
            "mdCount": stats["mdCount"], "success": stats["success"],
            "failed": stats["failed"], "durationSec": round(elapsed, 1),
        }
        atomic_write(STATUS_PATH, json.dumps(status, ensure_ascii=False, indent=2).encode("utf-8"))
        print(f"[报告已重生成] total={stats['total']} md={stats['mdCount']} success={stats['success']} "
              f"failed={stats['failed']} short={stats['short']} docx={stats['docx']} pdf={stats['pdf']}", flush=True)
        return 0

    RAW_DIR.mkdir(parents=True, exist_ok=True)
    for d in (DETAIL_DIR, DOCX_DIR, PDF_DIR, DOWNLOAD_DIR, MD_DIR, REPORT_PATH.parent):
        d.mkdir(parents=True, exist_ok=True)

    started_at = now_iso()
    t0 = time.time()

    load_cookie()
    list_data = fetch_list(refresh=args.refresh_list)
    rows = list_data["rows"]
    if rows:
        globals()["_waf_target_url"] = f"{DETAIL_URL}?bbbs={rows[0]['bbbs']}"
    if args.limit is not None:
        rows = rows[: args.limit]
    total = len(rows)
    print(f"[开始] 共 {total} 条，workers={args.workers}", flush=True)

    failures = read_json(FAILURES_PATH) or {}
    if not isinstance(failures, dict):
        failures = {}
    lock = threading.Lock()
    counts = {"done": 0, "ok": 0, "skip": 0, "fail": 0}

    if args.limit is None:
        atomic_write(STATUS_PATH, json.dumps({
            "done": False, "startedAt": started_at, "fetchedAt": started_at,
            "total": total, "mdCount": len(list(MD_DIR.glob("FL-*.md"))),
        }, ensure_ascii=False, indent=2).encode("utf-8"))

    def worker(row: dict):
        if _abort.is_set():
            return
        try:
            result, _msg = process_item(row, failures, lock)
        except WafBlocked as e:
            with lock:
                if not _abort.is_set():
                    _abort.set()
                    _abort_info["reason"] = str(e)
                    print(f"[中止] 命中 WAF/验证码页，停止后续请求：{e}", flush=True)
            return
        with lock:
            counts["done"] += 1
            counts[result] += 1
            done = counts["done"]
            if done % 100 == 0 or done == total:
                elapsed = time.time() - t0
                print(
                    f"[进度] {done}/{total} ok={counts['ok']} skip={counts['skip']} "
                    f"fail={counts['fail']} 用时={elapsed:.0f}s",
                    flush=True,
                )
                atomic_write(FAILURES_PATH, json.dumps(failures, ensure_ascii=False, indent=2).encode("utf-8"))

    with cf.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futures = [ex.submit(worker, row) for row in rows]
        for fut in cf.as_completed(futures):
            exc = fut.exception()
            if exc:
                print(f"[异常] {exc!r}", flush=True)

    finished_at = now_iso()
    elapsed = time.time() - t0
    atomic_write(FAILURES_PATH, json.dumps(failures, ensure_ascii=False, indent=2).encode("utf-8"))

    if args.limit is not None:
        print(f"[调试] limit={args.limit} 完成：ok={counts['ok']} skip={counts['skip']} fail={counts['fail']} 用时={elapsed:.1f}s", flush=True)
        return 0

    if _abort.is_set():
        md_count = len(list(MD_DIR.glob("FL-*.md")))
        reason = _abort_info["reason"] or "WAF/验证码拦截"
        status = {
            "done": False, "aborted": True, "blockedAt": finished_at,
            "startedAt": started_at, "fetchedAt": finished_at,
            "total": total, "mdCount": md_count,
            "success": counts["ok"], "skip": counts["skip"], "failed": counts["fail"],
            "durationSec": round(elapsed, 1), "reason": reason,
        }
        atomic_write(STATUS_PATH, json.dumps(status, ensure_ascii=False, indent=2).encode("utf-8"))
        print(f"[中止] {reason}；已落盘 md={md_count}/{total}，本轮 ok={counts['ok']} skip={counts['skip']} "
              f"fail={counts['fail']} 用时={elapsed:.1f}s；已保留断点，不写 done=true、不生成最终报告", flush=True)
        return 2

    stats = generate_report(list_data, started_at, finished_at, elapsed, failures)
    status = {
        "done": True,
        "fetchedAt": finished_at,
        "total": stats["total"],
        "mdCount": stats["mdCount"],
        "success": stats["success"],
        "failed": stats["failed"],
        "durationSec": round(elapsed, 1),
    }
    atomic_write(STATUS_PATH, json.dumps(status, ensure_ascii=False, indent=2).encode("utf-8"))
    print(f"[完成] total={stats['total']} md={stats['mdCount']} success={stats['success']} "
          f"failed={stats['failed']} short={stats['short']} 用时={elapsed:.1f}s", flush=True)
    print(f"[报告] {REPORT_PATH}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

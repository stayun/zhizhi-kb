#!/usr/bin/env python3
"""获取国家法律法规数据库（WZWS WAF）的 wzws_cid cookie。

flk.npc.gov.cn 的 detail/download 接口在触发 WAF 时会返回 200 + JS 挑战页（HTML）。
本模块用本机 headless Chrome 打开页面执行挑战脚本，通过 CDP 读取 cookie 与
navigator.userAgent（cookie 绑定 UA），供 requests 复用。

可单独运行：
    python3 src/waf_cookie.py [--target URL] [--out demo/raw/cookies.json]
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "demo" / "raw" / "cookies.json"
DEFAULT_TARGET = "https://flk.npc.gov.cn/"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36"
)

HELPER_JS = r"""
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const CHROME = process.env.WAF_CHROME;
const TARGET = process.env.WAF_TARGET || 'https://flk.npc.gov.cn/';
const OUT = process.env.WAF_OUT;
const UA = process.env.WAF_UA;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

(async () => {
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flk-waf-'));
  const child = spawn(CHROME, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
    '--user-agent=' + UA, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore'] });

  let wsUrl = null;
  for (let i = 0; i < 100; i++) {
    try {
      const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      wsUrl = v.webSocketDebuggerUrl;
      break;
    } catch (e) { await sleep(150); }
  }
  if (!wsUrl) { child.kill('SIGKILL'); throw new Error('devtools not ready'); }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id; pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });

  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Network.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url: TARGET }, sessionId);

    let cookieSeenAt = 0;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const c = await send('Network.getAllCookies', {}, sessionId);
      const has = (c.cookies || []).some(x => x.name === 'wzws_cid' && x.domain.includes('npc.gov.cn'));
      if (has && !cookieSeenAt) cookieSeenAt = Date.now();
      if (cookieSeenAt && Date.now() - cookieSeenAt >= 2500) break;
    }

    const c = await send('Network.getAllCookies', {}, sessionId);
    const cookies = (c.cookies || []).filter(x => x.domain.includes('npc.gov.cn'));
    if (!cookies.some(x => x.name === 'wzws_cid')) throw new Error('wzws_cid not obtained');

    let ua = UA;
    try {
      const r = await send('Runtime.evaluate', { expression: 'navigator.userAgent', returnByValue: true }, sessionId);
      if (r.result && r.result.value) ua = r.result.value;
    } catch (e) {}

    fs.writeFileSync(OUT, JSON.stringify({
      userAgent: ua,
      cookies: cookies.map(x => ({
        name: x.name, value: x.value, domain: x.domain, path: x.path,
        expires: x.expires, httpOnly: x.httpOnly, secure: x.secure, sameSite: x.sameSite
      }))
    }, null, 2));
  } finally {
    try { ws.close(); } catch (e) {}
    try { child.kill('SIGKILL'); } catch (e) {}
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(0);
})().catch(e => {
  console.error('waf bootstrap failed:', (e && e.message) || e);
  process.exit(1);
});
"""


def find_chrome() -> str | None:
    candidates: list[str] = []
    env = os.environ.get("FLK_CHROME")
    if env:
        candidates.append(env)
    for name in ("chrome-headless-shell", "google-chrome", "google-chrome-stable",
                 "chromium", "chromium-browser"):
        p = shutil.which(name)
        if p:
            candidates.append(p)
    for pattern in (
        str(Path.home() / ".cache/ms-playwright" / "*" / "chrome-headless-shell-linux64" / "chrome-headless-shell"),
        str(Path.home() / ".cache/ms-playwright" / "*" / "chrome-linux" / "chrome"),
        str(Path.home() / ".cache/ms-playwright" / "*" / "chrome-linux64" / "chrome"),
    ):
        candidates.extend(sorted(glob.glob(pattern), reverse=True))
    for c in candidates:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return None


def bootstrap_cookie(target: str | None = None, timeout: int = 90) -> dict:
    """用 headless Chrome 通过 WAF 挑战，返回 {userAgent, cookieHeader, cookies, target}。"""
    chrome = find_chrome()
    if not chrome:
        raise RuntimeError("未找到可用的 Chrome/Chromium（headless）")
    node = shutil.which("node")
    if not node:
        raise RuntimeError("未找到 node，无法通过 CDP 读取浏览器 cookie")
    target = target or DEFAULT_TARGET
    with tempfile.TemporaryDirectory(prefix="flk-waf-out-") as td:
        out = Path(td) / "cookies.json"
        env = {**os.environ, "WAF_CHROME": chrome, "WAF_TARGET": target,
               "WAF_OUT": str(out), "WAF_UA": USER_AGENT}
        proc = subprocess.run([node, "-"], input=HELPER_JS.encode("utf-8"),
                              env=env, capture_output=True, timeout=timeout)
        if proc.returncode != 0 or not out.exists():
            err = (proc.stderr or b"").decode("utf-8", "replace").strip()
            raise RuntimeError(f"WAF cookie 获取失败: {err[:400] or 'exit ' + str(proc.returncode)}")
        data = json.loads(out.read_text(encoding="utf-8"))
    cookies = data.get("cookies") or []
    header = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
    if not header:
        raise RuntimeError("未获取到 cookie")
    return {
        "userAgent": data.get("userAgent") or USER_AGENT,
        "cookieHeader": header,
        "cookies": cookies,
        "target": target,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="获取 flk.npc.gov.cn 的 WZWS WAF cookie")
    ap.add_argument("--target", default=None, help="用于过挑战的页面 URL")
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    args = ap.parse_args()
    try:
        res = bootstrap_cookie(args.target)
    except Exception as e:
        print(f"失败: {e}", file=sys.stderr)
        return 1
    res["obtainedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wzws_cid 已获取，cookie 数={len(res['cookies'])}，已写入 {out}")
    print("UA:", res["userAgent"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

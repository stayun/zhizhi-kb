#!/usr/bin/env python3
"""执法指引知识库：本地总结后端（标准库，Python 3.8+）。

监听 127.0.0.1:8782（KB_LLM_PORT），上游为 llama-server（KB_LLAMA_URL）。
"""
import http.client
import json
import os
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

MAX_BODY = 64 * 1024
MAX_QUERY = 200
MAX_ITEMS = 5
MAX_TEXT = 600
MAX_FIELD = 120
MAX_STATUS = 40
HEALTH_TIMEOUT = 1.0
CHAT_TIMEOUT = float(os.environ.get('KB_LLM_TIMEOUT', '180'))

SYSTEM_PROMPT = (
    '你是执法指引知识库的检索总结助手。只能依据给出的条文材料作答，不得使用外部知识或编造内容；'
    '材料不足以回答时明确说明；用简洁要点（不超过5条）归纳，每条要点末尾用[编号]标注来源。'
)
NOT_READY = '本地总结模型尚未就绪'


def log(msg):
    sys.stderr.write('[kb-llm] %s\n' % msg)
    sys.stderr.flush()


def upstream_target():
    raw = (os.environ.get('KB_LLAMA_URL') or 'http://127.0.0.1:18080').strip()
    parts = urlsplit(raw)
    scheme = parts.scheme or 'http'
    host = parts.hostname or '127.0.0.1'
    port = parts.port or (443 if scheme == 'https' else 80)
    prefix = parts.path.rstrip('/')
    return scheme, host, port, prefix


def upstream_connection(timeout):
    scheme, host, port, _ = upstream_target()
    if scheme == 'https':
        return http.client.HTTPSConnection(host, port, timeout=timeout)
    return http.client.HTTPConnection(host, port, timeout=timeout)


def check_health():
    try:
        conn = upstream_connection(HEALTH_TIMEOUT)
        try:
            conn.request('GET', upstream_target()[3] + '/health')
            resp = conn.getresponse()
            body = resp.read(4096)
            if resp.status != 200:
                return False
            if not body.strip():
                return True
            try:
                data = json.loads(body.decode('utf-8', 'replace'))
            except ValueError:
                return True
            if isinstance(data, dict) and data.get('status') not in (None, 'ok'):
                return False
            return True
        finally:
            conn.close()
    except Exception:
        return False


def clip(value, limit):
    if not isinstance(value, str):
        return ''
    return value.strip()[:limit]


def build_messages(query, items):
    query_text = clip(query, MAX_QUERY)
    lines = []
    for idx, item in enumerate(items[:MAX_ITEMS], 1):
        title = clip(item.get('title'), MAX_FIELD) or '（无标题）'
        article = clip(item.get('article'), MAX_FIELD)
        status = clip(item.get('status'), MAX_STATUS) or '未知'
        text = clip(item.get('text'), MAX_TEXT)
        head = '[%d]《%s》%s（%s）' % (idx, title, article, status)
        lines.append(head + '\n' + text)
    user_prompt = (
        '检索词/问题：' + query_text + '\n\n'
        '条文材料：\n' + '\n\n'.join(lines) + '\n\n'
        '请仅依据上述条文材料，用不超过5条要点总结，每条要点末尾用[编号]标注来源。'
    )
    return [
        {'role': 'system', 'content': SYSTEM_PROMPT},
        {'role': 'user', 'content': user_prompt},
    ]


def parse_request(raw):
    data = json.loads(raw.decode('utf-8'))
    if not isinstance(data, dict):
        raise ValueError('请求体必须是 JSON 对象')
    query = data.get('query')
    items = data.get('items')
    if not isinstance(query, str) or not query.strip():
        raise ValueError('缺少检索词 query')
    if not isinstance(items, list) or not items:
        raise ValueError('缺少条文材料 items')
    clean_items = [it for it in items[:MAX_ITEMS] if isinstance(it, dict)]
    if not clean_items:
        raise ValueError('条文材料格式不正确')
    return query, clean_items


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'

    def log_message(self, fmt, *args):
        log('%s %s' % (self.client_address[0], fmt % args))

    def _cors_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')

    def _send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self._response_started = True
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Content-Length', str(len(body)))
        self._cors_headers()
        self.end_headers()
        try:
            self.wfile.write(body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout):
            log('client disconnected while sending error response')

    def do_OPTIONS(self):
        self._response_started = True
        self.send_response(204)
        self._cors_headers()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        path = urlsplit(self.path).path
        if path != '/health':
            self._send_json(404, {'error': 'not found'})
            return
        self._send_json(200, {'ok': True, 'ready': check_health()})

    def _drain(self, length):
        left = min(length, 1024 * 1024)
        while left > 0:
            chunk = self.rfile.read(min(65536, left))
            if not chunk:
                break
            left -= len(chunk)

    def do_POST(self):
        self._response_started = False
        try:
            self._handle_summarize()
        except Exception as exc:
            log('internal error: %s: %s' % (type(exc).__name__, exc))
            if not self._response_started:
                try:
                    self._send_json(500, {'error': '服务内部错误'})
                except Exception:
                    pass

    def _handle_summarize(self):
        path = urlsplit(self.path).path
        if path != '/api/summarize':
            self._send_json(404, {'error': 'not found'})
            return

        length_header = self.headers.get('Content-Length')
        try:
            length = int(length_header)
        except (TypeError, ValueError):
            self._send_json(400, {'error': '缺少或无效的 Content-Length'})
            return
        if length < 0:
            self._send_json(400, {'error': '缺少或无效的 Content-Length'})
            return
        if length > MAX_BODY:
            self._drain(length)
            self._send_json(413, {'error': '请求体过大（上限 64KB）'})
            return
        raw = self.rfile.read(length)
        if len(raw) < length:
            self._send_json(400, {'error': '请求体不完整'})
            return
        try:
            query, items = parse_request(raw)
        except (ValueError, UnicodeDecodeError) as exc:
            self._send_json(400, {'error': '请求 JSON 不合法：%s' % exc})
            return

        if not check_health():
            self._send_json(503, {'error': NOT_READY})
            return

        payload = {
            'model': os.environ.get('KB_LLM_MODEL') or 'kb-summarizer',
            'messages': build_messages(query, items),
            'stream': True,
            'temperature': 0.3,
            'top_p': 0.8,
            'max_tokens': 240,
            'min_p': 0.0,
            'chat_template_kwargs': {'enable_thinking': False},
        }
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        conn = None
        resp = None
        try:
            conn = upstream_connection(CHAT_TIMEOUT)
            conn.request('POST', upstream_target()[3] + '/v1/chat/completions', body, {
                'Content-Type': 'application/json',
                'Accept': 'text/event-stream',
            })
            resp = conn.getresponse()
        except (OSError, http.client.HTTPException) as exc:
            log('upstream unavailable: %s' % exc)
            if conn is not None:
                conn.close()
            self._send_json(503, {'error': NOT_READY})
            return

        try:
            if resp.status == 503:
                self._send_json(503, {'error': NOT_READY})
                return
            if resp.status != 200:
                detail = resp.read(2048).decode('utf-8', 'replace').strip()
                log('upstream HTTP %d: %s' % (resp.status, detail[:200]))
                self._send_json(502, {'error': '上游模型服务错误（HTTP %d）' % resp.status})
                return
            self._stream_response(resp)
        finally:
            try:
                resp.close()
            except Exception:
                pass
            try:
                conn.close()
            except Exception:
                pass

    def _stream_response(self, resp):
        self._response_started = True
        self.send_response(200)
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.send_header('Cache-Control', 'no-cache')
        self._cors_headers()
        self.end_headers()
        ctype = (resp.getheader('Content-Type') or '').lower()
        if 'application/json' in ctype and 'event-stream' not in ctype:
            data = resp.read(1024 * 1024)
            try:
                obj = json.loads(data.decode('utf-8', 'replace'))
                content = obj['choices'][0]['message']['content']
                if isinstance(content, str) and content:
                    self.wfile.write(content.encode('utf-8'))
                    self.wfile.flush()
            except (ValueError, KeyError, IndexError, TypeError):
                log('upstream returned malformed JSON response')
            return
        try:
            while True:
                raw = resp.readline()
                if not raw:
                    break
                line = raw.decode('utf-8', 'replace').strip()
                if not line or line.startswith(':'):
                    continue
                if not line.startswith('data:'):
                    continue
                data = line[5:].strip()
                if data == '[DONE]':
                    break
                try:
                    obj = json.loads(data)
                except ValueError:
                    continue
                choices = obj.get('choices') or []
                if not choices:
                    continue
                delta = choices[0].get('delta') or {}
                content = delta.get('content')
                if not isinstance(content, str) or not content:
                    continue
                try:
                    self.wfile.write(content.encode('utf-8'))
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout):
                    log('client disconnected during stream')
                    return
        except (OSError, http.client.HTTPException) as exc:
            log('upstream stream error: %s: %s' % (type(exc).__name__, exc))


def main():
    port = int(os.environ.get('KB_LLM_PORT') or '8782')
    httpd = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    httpd.daemon_threads = True
    log('listening on http://127.0.0.1:%d (upstream %s)' % (port, os.environ.get('KB_LLAMA_URL') or 'http://127.0.0.1:18080'))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""构建语义向量索引：docs JSON → 按条分块 → bge-small-zh-v1.5(CLS, int8 量化) → index.bin + meta.json。

由 src/build.py 调用（需 .venv 中的 numpy/onnxruntime/tokenizers）。
"""
from __future__ import annotations
import argparse, json, os, re, shutil, sys, time
from pathlib import Path
import numpy as np

CHUNK_CHARS = 360
MAX_SEQ = 512


def clean(s: str) -> str:
    return re.sub(r'\s+', ' ', s or '').strip()


def build_chunks(docs: list[dict]):
    meta = []
    texts = []
    for di, doc in enumerate(docs):
        title = clean(str(doc.get('title') or ''))
        text = str(doc.get('text') or '')
        spans = []
        for a in doc.get('articles') or []:
            st = a.get('start'); at = a.get('text')
            if isinstance(st, int) and st >= 0 and isinstance(at, str) and at.strip():
                en = min(len(text), st + len(at))
                if st < en:
                    spans.append((st, en))
        if not spans and text.strip():
            spans = [(0, len(text))]
        cur_start = cur_end = None
        def flush():
            nonlocal cur_start, cur_end
            if cur_start is not None and cur_end > cur_start:
                raw = clean(text[cur_start:cur_end])
                if raw:
                    meta.extend((di, cur_start, cur_end - cur_start))
                    texts.append((title + '\n' + raw) if title else raw)
            cur_start = cur_end = None
        for st, en in spans:
            pos = st
            while pos < en:
                if cur_start is None:
                    cur_start = pos; cur_end = pos
                if cur_end < pos:
                    cur_end = pos
                room = CHUNK_CHARS - (cur_end - cur_start)
                if room <= 0:
                    flush(); continue
                take = min(en - pos, room)
                cur_end = pos + take
                pos += take
                if cur_end - cur_start >= CHUNK_CHARS:
                    flush()
        flush()
    return meta, texts


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--docs', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--model', required=True)
    ap.add_argument('--tokenizer', required=True)
    ap.add_argument('--vocab', required=True)
    ap.add_argument('--batch-size', type=int, default=16)
    args = ap.parse_args()
    t0 = time.time()
    docs = json.loads(Path(args.docs).read_text(encoding='utf-8'))
    meta, texts = build_chunks(docs)
    count = len(texts)
    if not count:
        print('语义索引：没有可向量化的正文', file=sys.stderr); return 1
    from tokenizers import Tokenizer, Truncation, Padding
    import onnxruntime as ort
    tok = Tokenizer.from_file(args.tokenizer)
    tok.truncation = Truncation(max_length=MAX_SEQ)
    tok.padding = Padding(pad_id=0, pad_token='[PAD]')
    tok = tok.compile()
    so = ort.SessionOptions()
    so.intra_op_num_threads = max(1, min(8, os.cpu_count() or 4))
    sess = ort.InferenceSession(args.model, sess_options=so, providers=['CPUExecutionProvider'])
    dim = int(sess.get_outputs()[0].shape[-1])
    q = np.empty((count, dim), dtype=np.int8)
    scales = np.empty((count,), dtype='<f4')
    bs = max(1, args.batch_size)
    for start in range(0, count, bs):
        batch = texts[start:start + bs]
        encs = tok.encode_batch(batch)
        ids = np.array([e.ids for e in encs], dtype=np.int64)
        mask = np.array([e.attention_mask for e in encs], dtype=np.int64)
        ttype = np.array([e.type_ids for e in encs], dtype=np.int64)
        out = sess.run(None, {'input_ids': ids, 'attention_mask': mask, 'token_type_ids': ttype})[0]
        cls = out[:, 0, :].astype(np.float32)
        norms = np.linalg.norm(cls, axis=1, keepdims=True)
        cls = cls / np.maximum(norms, 1e-12)
        mx = np.max(np.abs(cls), axis=1)
        sc = mx / 127.0
        sc[sc == 0] = 1.0
        qi = np.rint(cls / sc[:, None]).clip(-127, 127).astype(np.int8)
        q[start:start + len(batch)] = qi
        scales[start:start + len(batch)] = sc.astype('<f4')
        if (start // bs) % 50 == 0:
            print(f'语义索引：{min(start + bs, count)}/{count}', file=sys.stderr)
    out_dir = Path(args.out); out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / 'index.bin').write_bytes(scales.tobytes() + q.tobytes())
    (out_dir / 'meta.json').write_text(json.dumps({
        'version': 1, 'model': 'bge-small-zh-v1.5-int8', 'dim': dim, 'count': count, 'docs': len(docs),
        'chunkChars': CHUNK_CHARS, 'chunks': meta,
    }, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    shutil.copy2(args.model, out_dir / 'model.onnx')
    shutil.copy2(args.vocab, out_dir / 'vocab.txt')
    mb = (out_dir / 'index.bin').stat().st_size / 1048576
    print(f'语义索引完成：{count} 块，dim={dim}，index.bin {mb:.1f} MB，用时 {time.time() - t0:.1f}s')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

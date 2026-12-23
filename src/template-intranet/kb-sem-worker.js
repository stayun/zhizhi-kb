'use strict';

var O = null;
var session = null;
var outputName = '';
var vocab = null;
var meta = null;
var chunkFlat = null;
var count = 0;
var docCount = 0;
var dim = 512;
var scales = null;
var vec = null;
var readyPromise = null;
var TOP_K = 20;
var MIN_SCORE = 0.42;
var QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';

function posOf(url) {
  return new URL(url, self.location.href).href;
}

function isCJK(c) {
  var x = c.charCodeAt(0);
  return (x >= 0x4e00 && x <= 0x9fff) || (x >= 0x3400 && x <= 0x4dbf) ||
    (x >= 0x20000 && x <= 0x2a6df) || (x >= 0x2a700 && x <= 0x2b73f) ||
    (x >= 0x2b740 && x <= 0x2b81f) || (x >= 0x2b820 && x <= 0x2ceaf) ||
    (x >= 0xf900 && x <= 0xfaff) || (x >= 0x2f800 && x <= 0x2fa1f);
}

function isPunct(ch) {
  var c = ch.charCodeAt(0);
  if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) return true;
  try { return /\p{P}/u.test(ch); } catch (e) {
    return /[，。！？；：、（）【】《》“”‘’…—·]/.test(ch);
  }
}

function isControl(ch) {
  var c = ch.charCodeAt(0);
  if (c === 0 || c === 0xfffd || (c >= 1 && c <= 8) || c === 11 || c === 12 ||
      (c >= 14 && c <= 31) || (c >= 127 && c <= 159)) return true;
  try { return /\p{Cf}/u.test(ch); } catch (e) { return false; }
}

function basicTokens(raw) {
  var s = String(raw == null ? '' : raw);
  var out = '';
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (/\s/.test(ch)) { out += ' '; continue; }
    if (isControl(ch)) continue;
    out += ch;
  }
  var spaced = '';
  for (var j = 0; j < out.length; j++) {
    var c = out.charAt(j);
    spaced += isCJK(c) ? (' ' + c + ' ') : c;
  }
  var words = spaced.split(/\s+/);
  var tokens = [];
  for (var w = 0; w < words.length; w++) {
    var word = words[w];
    if (!word) continue;
    var cur = '';
    for (var k = 0; k < word.length; k++) {
      var cc = word.charAt(k);
      if (isPunct(cc)) {
        if (cur) { tokens.push(cur); cur = ''; }
        tokens.push(cc);
      } else {
        cur += cc;
      }
    }
    if (cur) tokens.push(cur);
  }
  return tokens;
}

function wordpiece(tokens) {
  var ids = [];
  var unk = vocab.get('[UNK]');
  for (var t = 0; t < tokens.length; t++) {
    var tok = tokens[t];
    if (tok.length > 100) { ids.push(unk); continue; }
    var start = 0;
    var pieces = [];
    var bad = false;
    while (start < tok.length) {
      var end = tok.length;
      var found = null;
      while (start < end) {
        var sub = tok.slice(start, end);
        if (start > 0) sub = '##' + sub;
        if (vocab.has(sub)) { found = vocab.get(sub); break; }
        end--;
      }
      if (found === null) { bad = true; break; }
      pieces.push(found);
      start = end;
    }
    if (bad) ids.push(unk);
    else for (var p = 0; p < pieces.length; p++) ids.push(pieces[p]);
  }
  return ids;
}

function encodeIds(text) {
  var pieces = wordpiece(basicTokens(text));
  var ids = [vocab.get('[CLS]')];
  var max = 510;
  for (var i = 0; i < pieces.length && i < max; i++) ids.push(pieces[i]);
  ids.push(vocab.get('[SEP]'));
  return ids;
}

async function embed(text) {
  var ids = encodeIds(text);
  var n = ids.length;
  var ids64 = new BigInt64Array(n);
  var mask64 = new BigInt64Array(n);
  var type64 = new BigInt64Array(n);
  for (var i = 0; i < n; i++) {
    ids64[i] = BigInt(ids[i]);
    mask64[i] = 1n;
    type64[i] = 0n;
  }
  var feeds = {};
  feeds.input_ids = new O.Tensor('int64', ids64, [1, n]);
  feeds.attention_mask = new O.Tensor('int64', mask64, [1, n]);
  feeds.token_type_ids = new O.Tensor('int64', type64, [1, n]);
  var out = await session.run(feeds);
  var data = out[outputName].data;
  var q = new Float32Array(dim);
  var norm = 0;
  for (var j = 0; j < dim; j++) {
    var v = data[j];
    q[j] = v;
    norm += v * v;
  }
  var inv = 1 / Math.sqrt(norm || 1);
  for (var k = 0; k < dim; k++) q[k] *= inv;
  return q;
}

function searchVector(q) {
  var best = new Float32Array(docCount);
  for (var d = 0; d < docCount; d++) best[d] = -2;
  var bestChunk = new Int32Array(docCount);
  for (var ci = 0; ci < count; ci++) {
    var off = ci * dim;
    var s = 0;
    for (var j = 0; j < dim; j++) s += q[j] * vec[off + j];
    s *= scales[ci];
    var di = chunkFlat[ci * 3];
    if (s > best[di]) { best[di] = s; bestChunk[di] = ci; }
  }
  var hits = [];
  for (var d2 = 0; d2 < docCount; d2++) {
    if (best[d2] >= MIN_SCORE) hits.push([best[d2], d2, bestChunk[d2]]);
  }
  hits.sort(function (a, b) { return b[0] - a[0]; });
  var out = [];
  for (var h = 0; h < hits.length && h < TOP_K; h++) {
    var ch = hits[h][2];
    out.push({
      docIdx: hits[h][1],
      score: Math.round(hits[h][0] * 10000) / 10000,
      chunk: ch,
      start: chunkFlat[ch * 3 + 1],
      len: chunkFlat[ch * 3 + 2]
    });
  }
  return out;
}

async function init(base, ortBase) {
  if (readyPromise) return readyPromise;
  readyPromise = (async function () {
    var t0 = performance.now();
    importScripts(posOf(ortBase + 'ort.wasm.min.js'));
    O = self.ort;
    if (!O) throw new Error('ONNX Runtime Web 未加载');
    var wasmDir = posOf(ortBase);
    O.env.wasm.wasmPaths = wasmDir;
    O.env.wasm.numThreads = 1;
    O.env.wasm.proxy = false;
    var baseUrl = posOf(base);
    var responses = await Promise.all([
      fetch(baseUrl + 'vocab.txt'),
      fetch(baseUrl + 'meta.json'),
      fetch(baseUrl + 'index.bin'),
      fetch(baseUrl + 'model.onnx')
    ]);
    for (var r = 0; r < responses.length; r++) {
      if (!responses[r].ok) throw new Error('语义资源加载失败：' + responses[r].url + ' (' + responses[r].status + ')');
    }
    var vocabText = await responses[0].text();
    meta = await responses[1].json();
    var bin = await responses[2].arrayBuffer();
    var modelBuf = await responses[3].arrayBuffer();
    vocab = new Map();
    var lines = vocabText.split(/\r?\n/);
    for (var l = 0; l < lines.length; l++) {
      if (lines[l]) vocab.set(lines[l], l);
    }
    chunkFlat = Int32Array.from(meta.chunks);
    count = meta.count;
    dim = meta.dim;
    docCount = meta.docs;
    scales = new Float32Array(bin, 0, count);
    vec = new Int8Array(bin, count * 4, count * dim);
    session = await O.InferenceSession.create(new Uint8Array(modelBuf), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
    outputName = session.outputNames[0];
    return { count: count, dim: dim, initMs: Math.round(performance.now() - t0) };
  })();
  return readyPromise;
}

var chain = Promise.resolve();
self.onmessage = function (ev) {
  var msg = ev.data || {};
  chain = chain.then(async function () {
    if (msg.type === 'init') {
      try {
        var info = await init(msg.base, msg.ortBase);
        self.postMessage({ type: 'ready', count: info.count, dim: info.dim, initMs: info.initMs });
      } catch (err) {
        self.postMessage({ type: 'init-error', message: String(err && err.message || err) });
      }
    } else if (msg.type === 'search') {
      try {
        if (!session) throw new Error('语义模型尚未就绪');
        var t0 = performance.now();
        var q = await embed(QUERY_PREFIX + String(msg.query || ''));
        var t1 = performance.now();
        var results = searchVector(q);
        self.postMessage({
          type: 'result', id: msg.id, results: results,
          embedMs: Math.round(t1 - t0), scanMs: Math.round(performance.now() - t1)
        });
      } catch (err) {
        self.postMessage({ type: 'error', id: msg.id, message: String(err && err.message || err) });
      }
    }
  }).catch(function () { /* 队列继续 */ });
};

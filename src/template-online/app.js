(function () {
  'use strict';

  var STATUS_LABEL = { valid: '有效', repealed: '已废止', revised: '已修改', pending: '尚未生效' };
  var STATUS_WEIGHT = { valid: 6, pending: 4, revised: 2, repealed: 0 };
  var STATUS_ALIAS = { '有效': 'valid', '已废止': 'repealed', '已修改': 'revised', '尚未生效': 'pending' };
  var STOPWORDS = {
    '的': 1, '了': 1, '和': 1, '与': 1, '及': 1, '或': 1, '是': 1, '在': 1, '对': 1, '有': 1,
    '什么': 1, '怎么': 1, '怎么办': 1, '如何': 1, '吗': 1, '呢': 1, '吧': 1, '请': 1, '问': 1,
    '哪些': 1, '哪个': 1, '这个': 1, '那个': 1, '等': 1
  };
  var CN_DIGIT = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  var CN_CHARS = '零〇一二两三四五六七八九十百千';
  var ARTICLE_RE_SRC = '第\\s*([0-9零〇一二两三四五六七八九十百千]+)\\s*条(?:\\s*之\\s*([一二三四五六七八九十]+))?';
  var HIT_CAP_TEXT = 500;
  var RENDER_SOFT_LIMIT = 200;
  var RENDER_TOP = 50;
  var OVERVIEW_MAX_SENTENCES = 6;
  var OVERVIEW_SCAN_DOCS = 30;
  var OVERVIEW_SENTENCE_MAX = 150;
  var STATUS_ORDER = { valid: 0, pending: 1, revised: 2, repealed: 3 };
  var LEGAL_RANK = { '地方性法规': 70, '部门规章': 60, '地方政府规章': 60, '执法指引': 40 };
  var LEGAL_RANK_OTHER = 40;
  var PARTIAL_EXPAND_PRIMARY = 30;
  var PARTIAL_MIN_COVERAGE = 0.3;
  var PARTIAL_EXPAND_MINOR = 5;

  var els = {};
  var state = {
    view: 'search',
    ready: false,
    gen: 0,
    query: '',
    status: '',
    category: '',
    year: '',
    lastScrollY: 0,
    docs: [],
    docMap: {},
    docCount: 0,
    validCount: 0,
    generatedAt: '',
    source: '',
    cache: null,
    results: [],
    partialResults: [],
    totalMatched: 0,
    partialMatched: 0,
    showPartial: false,
    lastElapsedMs: 0,
    semAvailable: false,
    semEnabled: true,
    semInitialized: false,
    semInit: 'idle',
    semQuery: '',
    semQueryStatus: 'idle',
    semResults: [],
    semShown: 0,
    semMerged: false,
    semActiveMap: {},
    semSeq: 0,
    semError: ''
  };
  var debounceTimer = null;
  var composing = false;
  var collator = null;
  var segmenter;
  var nativeSegmenterChecked = false;

  function now() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') return performance.now();
    return Date.now();
  }

  function nfkc(s) {
    try { return String(s).normalize('NFKC'); } catch (e) { return String(s); }
  }

  function normText(s) {
    return nfkc(s == null ? '' : s).toLowerCase();
  }

  function str(v) {
    return v == null ? '' : String(v);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      if (c === '&') return '&amp;';
      if (c === '<') return '&lt;';
      if (c === '>') return '&gt;';
      if (c === '"') return '&quot;';
      return '&#39;';
    });
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function cleanText(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
  }

  function hasAsciiLetter(term) {
    return /[a-z]/.test(term);
  }

  function normalizeStatus(s) {
    var raw = str(s).trim();
    var low = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(STATUS_WEIGHT, low)) return low;
    if (Object.prototype.hasOwnProperty.call(STATUS_ALIAS, raw)) return STATUS_ALIAS[raw];
    return 'valid';
  }

  function cnToInt(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return NaN;
    if (/^[0-9]+$/.test(s)) return parseInt(s, 10);
    var total = 0;
    var section = 0;
    var num = 0;
    var seen = false;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (Object.prototype.hasOwnProperty.call(CN_DIGIT, ch)) {
        num = CN_DIGIT[ch];
        seen = true;
      } else if (ch === '十') {
        section += (num || 1) * 10;
        num = 0;
        seen = true;
      } else if (ch === '百') {
        section += (num || 1) * 100;
        num = 0;
        seen = true;
      } else if (ch === '千') {
        section += (num || 1) * 1000;
        num = 0;
        seen = true;
      } else {
        return NaN;
      }
    }
    if (!seen) return NaN;
    return total + section + num;
  }

  function parseArticleLabel(text) {
    var s = String(text == null ? '' : text);
    var re = new RegExp('^\\s*' + ARTICLE_RE_SRC);
    var m = re.exec(s);
    if (!m) return null;
    var num = cnToInt(m[1]);
    if (!isFinite(num)) return null;
    var suffix = m[2] ? cnToInt(m[2]) : 0;
    if (!isFinite(suffix)) suffix = 0;
    var key = suffix ? (num + '-' + suffix) : String(num);
    return { num: num, suffix: suffix, key: key, raw: m[0].replace(/^\s+/, '') };
  }

  function articleInfo(art) {
    if (!art || typeof art !== 'object') return null;
    var num = NaN;
    var suffix = 0;
    var n = art.n;
    if (typeof n === 'number' && isFinite(n)) {
      num = Math.floor(n);
    } else {
      var ns = str(n);
      var mm = /^(\d+)(?:-(\d+))?$/.exec(ns);
      if (mm) {
        num = parseInt(mm[1], 10);
        suffix = mm[2] ? parseInt(mm[2], 10) : 0;
      }
    }
    var label = str(art.label);
    var parsed = label ? parseArticleLabel(label) : null;
    if (!isFinite(num) && parsed) {
      num = parsed.num;
      suffix = parsed.suffix;
    }
    if (isFinite(num) && !suffix && parsed && parsed.num === num && parsed.suffix) suffix = parsed.suffix;
    if (!isFinite(num)) return null;
    var key = suffix ? (num + '-' + suffix) : String(num);
    return { num: num, suffix: suffix, key: key, label: label || parsed && parsed.raw || '' };
  }

  function getSegmenter() {
    if (!nativeSegmenterChecked) {
      nativeSegmenterChecked = true;
      segmenter = null;
      try {
        if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
          var candidate = new Intl.Segmenter('zh-Hans', { granularity: 'word' });
          // 部分 WebView 缺少中文词典，会把中文切成单字，退回按空白/标点分块
          var probes = ['正当防卫', '未成年人'];
          var degraded = false;
          for (var p = 0; p < probes.length && !degraded; p++) {
            var tokens = Array.from(candidate.segment(probes[p])).filter(function (x) { return x.isWordLike; });
            if (tokens.length > 1) {
              degraded = tokens.every(function (x) { return /^[\u3400-\u9fff]$/.test(x.segment); });
            }
          }
          if (!degraded) segmenter = candidate;
        }
      } catch (e) {
        segmenter = null;
      }
    }
    return segmenter;
  }

  function splitChunk(chunk, seg) {
    var words = [];
    if (seg) {
      try {
        var parts = Array.from(seg.segment(chunk));
        for (var i = 0; i < parts.length; i++) {
          if (parts[i] && parts[i].isWordLike) words.push(parts[i].segment);
        }
        if (words.length) return words;
      } catch (e) {
        words = [];
      }
    }
    return chunk.split(/[\s，。、；：？！“”‘’（）《》〈〉【】—…·,.;:?!()\[\]"'<>]+/);
  }

  function parseQuery(raw) {
    var normalized = normText(raw).trim();
    var refs = [];
    var terms = [];
    var seenRef = {};
    var seenTerm = {};
    if (!normalized) {
      return { key: '', normalized: '', refs: refs, terms: terms, plain: '', empty: true };
    }
    var re = new RegExp(ARTICLE_RE_SRC, 'g');
    var rest = normalized.replace(re, function (m, numStr, sufStr) {
      var num = cnToInt(numStr);
      if (!isFinite(num)) return m;
      var suffix = sufStr ? cnToInt(sufStr) : 0;
      if (!isFinite(suffix)) suffix = 0;
      var key = suffix ? (num + '-' + suffix) : String(num);
      if (!seenRef[key]) {
        seenRef[key] = true;
        refs.push({
          num: num,
          suffix: suffix,
          key: key,
          display: '第' + num + '条' + (suffix ? '之' + sufStr : '')
        });
      }
      return ' ';
    });

    function addTerm(t) {
      var v = normText(t).trim();
      if (!v) return;
      if (seenTerm[v]) return;
      seenTerm[v] = true;
      terms.push(v);
    }

    var seg = getSegmenter();
    var chunks = rest.split(/[\s\u3000]+/);
    for (var c = 0; c < chunks.length; c++) {
      var chunk = chunks[c].trim();
      if (!chunk) continue;
      var words = splitChunk(chunk, seg);
      var kept = [];
      for (var w = 0; w < words.length; w++) {
        var word = normText(words[w]).trim();
        if (!word) continue;
        if (Object.prototype.hasOwnProperty.call(STOPWORDS, word)) continue;
        kept.push(word);
      }
      if (!kept.length) {
        addTerm(chunk);
      } else {
        for (var k = 0; k < kept.length; k++) addTerm(kept[k]);
      }
    }
    var rawPlain = rest.replace(/[\s\u3000，。、；：？！“”‘’（）《》〈〉【】—…·,.;:?!()\[\]"'<>]+/g, '');
    var keptPlain = terms.join('');
    var phraseCandidates = [];
    if (rawPlain && rawPlain.length >= 2) phraseCandidates.push(rawPlain);
    if (keptPlain && keptPlain.length >= 2 && keptPlain !== rawPlain) phraseCandidates.push(keptPlain);
    return {
      key: normalized,
      normalized: normalized,
      refs: refs,
      terms: terms,
      plain: keptPlain || rawPlain,
      phraseCandidates: phraseCandidates,
      empty: refs.length === 0 && terms.length === 0
    };
  }

  function countHitsIn(hay, term, cap) {
    if (!hay || !term) return 0;
    var n = 0;
    var i;
    if (hasAsciiLetter(term)) {
      var re = new RegExp(escapeRegExp(term), 'gi');
      var m;
      while ((m = re.exec(hay)) !== null) {
        n++;
        if (n >= cap) break;
        if (m[0].length === 0) re.lastIndex++;
      }
      return n;
    }
    i = hay.indexOf(term);
    while (i !== -1) {
      n++;
      if (n >= cap) break;
      i = hay.indexOf(term, i + term.length);
    }
    return n;
  }

  function findPositions(text, term, cap) {
    var out = [];
    if (!text || !term) return out;
    var i;
    if (hasAsciiLetter(term)) {
      var re = new RegExp(escapeRegExp(term), 'gi');
      var m;
      while ((m = re.exec(text)) !== null) {
        out.push(m.index);
        if (out.length >= cap) break;
        if (m[0].length === 0) re.lastIndex++;
      }
      return out;
    }
    i = text.indexOf(term);
    while (i !== -1 && out.length < cap) {
      out.push(i);
      i = text.indexOf(term, i + term.length);
    }
    return out;
  }

  function highlightHtml(raw, terms, extra) {
    raw = String(raw == null ? '' : raw);
    if (!raw) return '';
    var intervals = [];
    if (extra && extra.end > extra.start) intervals.push([extra.start, extra.end]);
    if (terms && terms.length) {
      for (var t = 0; t < terms.length; t++) {
        var term = terms[t];
        if (!term) continue;
        var ps = findPositions(raw, term, 400);
        for (var p = 0; p < ps.length; p++) intervals.push([ps[p], ps[p] + term.length]);
      }
    }
    if (!intervals.length) return escapeHtml(raw);
    intervals.sort(function (a, b) {
      if (a[0] !== b[0]) return a[0] - b[0];
      return a[1] - b[1];
    });
    var merged = [];
    for (var j = 0; j < intervals.length; j++) {
      var cur = intervals[j];
      if (merged.length && cur[0] <= merged[merged.length - 1][1]) {
        if (cur[1] > merged[merged.length - 1][1]) merged[merged.length - 1][1] = cur[1];
      } else {
        merged.push([cur[0], cur[1]]);
      }
    }
    var out = '';
    var pos = 0;
    for (var k = 0; k < merged.length; k++) {
      var s = merged[k][0];
      var e = merged[k][1];
      if (s < pos) s = pos;
      if (e <= s) continue;
      if (s > pos) out += escapeHtml(raw.slice(pos, s));
      out += '<mark>' + escapeHtml(raw.slice(s, e)) + '</mark>';
      pos = e;
    }
    if (pos < raw.length) out += escapeHtml(raw.slice(pos));
    return out;
  }

  function normalizeFilters(f) {
    f = f || {};
    return {
      status: str(f.status),
      category: str(f.category),
      year: str(f.year)
    };
  }

  function matchesFilters(doc, f) {
    if (f.status && doc.status !== f.status) return false;
    if (f.category && doc.category !== f.category) return false;
    if (f.year && doc.year !== f.year) return false;
    return true;
  }

  function legalRankOfDoc(doc) {
    var cat = doc.category || '';
    var issuer = doc.issuer || '';
    var title = doc.title || '';
    if (cat === '宪法') return 100;
    if (cat === '法律' || cat === '法律解释' || cat === '修正案') return 90;
    if (cat === '行政法规') return 85;
    if (cat === '监察法规') return 84;
    if (cat === '司法解释') return isNonFormalInterpretation(title) ? 75 : 80;
    if (cat === '修改、废止的决定') {
      if (/最高人民法院|最高人民检察院/.test(issuer)) return 80;
      if (/国务院/.test(issuer)) return 85;
      return 90;
    }
    if (cat === '有关法律问题和重大问题的决定（部分）') {
      if (/政治协商会议|中央人民政府委员会/.test(issuer)) return 60;
      if (/修改|废止|解释|授权|清理/.test(title)) return 90;
      return 60;
    }
    if (Object.prototype.hasOwnProperty.call(LEGAL_RANK, cat)) return LEGAL_RANK[cat];
    return LEGAL_RANK_OTHER;
  }

  function isNonFormalInterpretation(title) {
    if (/印发《[^》]*的(?:解释|规定|规则|批复|决定)》/.test(title)) return false;
    return /电话答复|复函|答复|会议纪要|座谈会纪要|纪要|通知|意见|解答/.test(title);
  }

  function formOrderOfDoc(doc, rank) {
    var cat = doc.category || '';
    if (cat === '法律') return doc.issuer === '全国人民代表大会' ? 0 : 1;
    if (cat === '法律解释') return 1;
    if (cat === '修正案') return 2;
    if (cat === '有关法律问题和重大问题的决定（部分）') return rank === 90 ? 2 : 0;
    if (cat === '修改、废止的决定') return 3;
    if (cat === '司法解释') return /决定$/.test(doc.title || '') ? 1 : 0;
    return 0;
  }

  function countPhraseHits(doc, parsed) {
    var best = { title: 0, text: 0, weighted: 0 };
    var cands = parsed.phraseCandidates || (parsed.plain ? [parsed.plain] : []);
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i];
      if (!c) continue;
      var t = countHitsIn(doc.titleNorm, c, 50);
      var x = countHitsIn(doc.text, c, HIT_CAP_TEXT);
      var w = 2 * t + x;
      if (w > best.weighted) best = { title: t, text: x, weighted: w };
    }
    return best;
  }

  function matchDoc(doc, parsed) {
    var refs = parsed.refs;
    var terms = parsed.terms;
    var i;
    if (refs.length) {
      for (i = 0; i < refs.length; i++) {
        var arr = doc._artMap[refs[i].key];
        if (!arr || !arr.length) return null;
      }
    }
    var titleHits = 0;
    var textHits = 0;
    var tc = [];
    var bc = [];
    var matched = [];
    for (i = 0; i < terms.length; i++) {
      var term = terms[i];
      var th = countHitsIn(doc.titleNorm, term, 50);
      var xh = countHitsIn(doc.text, term, HIT_CAP_TEXT);
      tc.push(th);
      bc.push(xh);
      if (th > 0 || xh > 0) {
        matched.push(term);
        titleHits += th;
        textHits += xh;
      }
    }
    if (terms.length) {
      if (!matched.length) return null;
      if (refs.length && matched.length < terms.length) return null;
    }
    var refHits = null;
    if (refs.length) {
      refHits = [];
      for (i = 0; i < refs.length; i++) {
        var arts = doc._artMap[refs[i].key];
        var art = arts[0];
        var info = articleInfo(art);
        refHits.push({
          ref: refs[i],
          art: art,
          key: info ? info.key : refs[i].key,
          label: refs[i].display
        });
      }
    }
    var item = {
      doc: doc,
      score: 0,
      relevance: 0,
      titleHits: titleHits,
      textHits: textHits,
      refHits: refHits,
      matchedTerms: matched,
      matchKinds: matched.length,
      hasTerms: terms.length > 0,
      termTitle: tc,
      termText: bc,
      phraseTitleHits: 0,
      phraseHits: 0,
      phraseTf: 0,
      termScore: 0,
      coverage: 0,
      tier: 0,
      minorOnly: false,
      _sn: null
    };
    if (terms.length >= 2 && matched.length === terms.length) {
      var ph = countPhraseHits(doc, parsed);
      item.phraseTitleHits = ph.title;
      item.phraseHits = ph.text;
      item.phraseTf = ph.weighted;
    }
    return item;
  }

  function getCollator() {
    if (collator === null) {
      collator = false;
      try {
        if (typeof Intl !== 'undefined' && typeof Intl.Collator === 'function') collator = new Intl.Collator('zh-Hans-CN');
      } catch (e) {
        collator = false;
      }
    }
    return collator || null;
  }

  function compareTitleId(a, b) {
    var ta = a.doc.title || '';
    var tb = b.doc.title || '';
    var col = getCollator();
    var c = col ? col.compare(ta, tb) : (ta < tb ? -1 : (ta > tb ? 1 : 0));
    if (c !== 0) return c;
    var ia = a.doc.id || '';
    var ib = b.doc.id || '';
    return ia < ib ? -1 : (ia > ib ? 1 : 0);
  }

  function compareItems(a, b) {
    if (!a.hasTerms && !b.hasTerms) {
      var wa = STATUS_WEIGHT[a.doc.status] || 0;
      var wb = STATUS_WEIGHT[b.doc.status] || 0;
      if (wa !== wb) return wb - wa;
      var da0 = a.doc.effectiveDate || '';
      var db0 = b.doc.effectiveDate || '';
      if (da0 !== db0) {
        if (!da0) return 1;
        if (!db0) return -1;
        return da0 < db0 ? 1 : -1;
      }
      return compareTitleId(a, b);
    }
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier >= 2 && Math.abs(b.coverage - a.coverage) > 1e-9) return b.coverage - a.coverage;
    var sa = STATUS_ORDER[a.doc.status];
    var sb = STATUS_ORDER[b.doc.status];
    if (sa === undefined) sa = 9;
    if (sb === undefined) sb = 9;
    if (sa !== sb) return sa - sb;
    if (a.doc.legalRank !== b.doc.legalRank) return b.doc.legalRank - a.doc.legalRank;
    if (a.relevance !== b.relevance) return b.relevance - a.relevance;
    if (a.doc.formOrder !== b.doc.formOrder) return a.doc.formOrder - b.doc.formOrder;
    var da = a.doc.effectiveDate || a.doc.publishDate || '';
    var db = b.doc.effectiveDate || b.doc.publishDate || '';
    if (da !== db) {
      if (!da) return 1;
      if (!db) return -1;
      return da < db ? 1 : -1;
    }
    var pa = a.doc.publishDate || '';
    var pb = b.doc.publishDate || '';
    if (pa !== pb) {
      if (!pa) return 1;
      if (!pb) return -1;
      return pa < pb ? 1 : -1;
    }
    return compareTitleId(a, b);
  }

  function gatherItems(parsed) {
    var terms = parsed.terms;
    var docs = state.docs;
    var scanned = [];
    var df = [];
    var i, t;
    for (t = 0; t < terms.length; t++) df.push(0);
    for (i = 0; i < docs.length; i++) {
      var item = matchDoc(docs[i], parsed);
      if (!item) continue;
      for (t = 0; t < terms.length; t++) {
        if (item.termTitle[t] + item.termText[t] > 0) df[t]++;
      }
      scanned.push(item);
    }
    var N = docs.length;
    var idf = [];
    var primaryIdx = -1;
    var primaryWeight = -1;
    var totalWeight = 0;
    for (t = 0; t < terms.length; t++) {
      var w = df[t] > 0 ? Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5)) : 0;
      idf.push(w);
      if (df[t] > 0) totalWeight += w;
      if (df[t] > 0 && (w > primaryWeight + 1e-12 ||
          (Math.abs(w - primaryWeight) <= 1e-12 && primaryIdx >= 0 && terms[t].length > terms[primaryIdx].length))) {
        primaryWeight = w;
        primaryIdx = t;
      }
    }
    var missingTerms = [];
    for (t = 0; t < terms.length; t++) {
      if (df[t] === 0) missingTerms.push(terms[t]);
    }
    var full = [];
    var partial = [];
    for (i = 0; i < scanned.length; i++) {
      var it = scanned[i];
      var allHit = !terms.length || it.matchKinds === terms.length;
      if (!terms.length || terms.length === 1) {
        it.tier = 0;
      } else if (allHit) {
        it.tier = it.phraseTf > 0 ? 0 : 1;
      } else {
        var hasPrimary = primaryIdx >= 0 && (it.termTitle[primaryIdx] + it.termText[primaryIdx] > 0);
        it.tier = 2;
        it.minorOnly = !hasPrimary;
      }
      var ts = 0;
      var matchedW = 0;
      for (t = 0; t < terms.length; t++) {
        var weighted = 3 * it.termTitle[t] + it.termText[t];
        if (weighted > 50) weighted = 50;
        ts += idf[t] * weighted;
        if (it.termTitle[t] + it.termText[t] > 0) matchedW += idf[t];
      }
      it.termScore = ts;
      it.relevance = 100 * Math.log(1 + it.phraseTf) / Math.LN2 + 20 * Math.log(1 + ts) / Math.LN2;
      it.score = it.relevance;
      it.coverage = totalWeight > 0 ? matchedW / totalWeight : 0;
      it.hasTerms = terms.length > 0;
      if (terms.length && !allHit) {
        if (it.coverage >= PARTIAL_MIN_COVERAGE) partial.push(it);
      } else full.push(it);
    }
    full.sort(compareItems);
    partial.sort(compareItems);
    var partialOnly = false;
    var items = full;
    var partialItems = partial;
    if (full.length === 0 && terms.length >= 2 && parsed.refs.length === 0 && partial.length) {
      partialOnly = true;
      items = partial;
      partialItems = [];
    }
    return { items: items, partialItems: partialItems, partial: partialOnly, missingTerms: missingTerms };
  }

  function scanCore(query) {
    var t0 = now();
    var parsed = parseQuery(query);
    var g = gatherItems(parsed);
    return {
      query: String(query == null ? '' : query),
      gen: state.gen,
      parsed: parsed,
      items: g.items,
      partialItems: g.partialItems,
      partial: g.partial,
      missingTerms: g.partial ? g.missingTerms : [],
      elapsed: now() - t0
    };
  }

  function filterItems(items, f) {
    var out = [];
    for (var i = 0; i < items.length; i++) {
      if (matchesFilters(items[i].doc, f)) out.push(items[i]);
    }
    return out;
  }

  function diagSearch(query, filters) {
    if (!state.ready) return { ms: 0, total: 0, ids: [], partial: false, partialTotal: 0, missingTerms: [] };
    var t0 = now();
    var core = scanCore(query);
    var f = normalizeFilters(filters);
    var out = filterItems(core.items, f);
    var pout = filterItems(core.partialItems || [], f);
    var ms = now() - t0;
    var ids = [];
    for (var j = 0; j < out.length && j < RENDER_TOP; j++) ids.push(out[j].doc.id);
    return {
      ms: ms,
      total: out.length,
      ids: ids,
      partial: !!core.partial,
      partialTotal: pout.length,
      missingTerms: core.missingTerms ? core.missingTerms.slice() : []
    };
  }

  /* ---------- 摘要 ---------- */

  function buildKeywordSnippets(doc, terms, maxCount) {
    var text = doc.text || '';
    if (!text) return [];
    var W = 100;
    var positions = [];
    for (var ti = 0; ti < terms.length; ti++) {
      var ps = findPositions(text, terms[ti], 60);
      for (var j = 0; j < ps.length; j++) positions.push({ pos: ps[j], ti: ti });
    }
    if (!positions.length) return [];
    positions.sort(function (a, b) { return a.pos - b.pos; });
    var used = [];
    for (var u = 0; u < positions.length; u++) used.push(false);
    var windows = [];
    var snippets = [];
    for (var s = 0; s < maxCount; s++) {
      var best = null;
      for (var i = 0; i < positions.length; i++) {
        if (used[i]) continue;
        var start = positions[i].pos;
        var end = start + W;
        var hits = 0;
        var distinct = {};
        var dcount = 0;
        for (var k = i; k < positions.length; k++) {
          if (positions[k].pos >= end) break;
          if (used[k]) continue;
          hits++;
          if (!distinct[positions[k].ti]) {
            distinct[positions[k].ti] = 1;
            dcount++;
          }
        }
        if (!best || dcount > best.dcount || (dcount === best.dcount && hits > best.hits)) {
          best = { idx: i, dcount: dcount, hits: hits, start: start };
        }
      }
      if (!best) break;
      var winStart = best.start - 20;
      if (winStart < 0) winStart = 0;
      for (var w = 0; w < windows.length; w++) {
        if (winStart < windows[w].e && winStart + W > windows[w].s) winStart = windows[w].e;
      }
      if (winStart >= text.length) break;
      var winEnd = Math.min(text.length, winStart + W);
      var any = false;
      for (var q = 0; q < positions.length; q++) {
        if (positions[q].pos >= winStart && positions[q].pos < winEnd) {
          used[q] = true;
          any = true;
        }
      }
      if (!any) break;
      windows.push({ s: winStart, e: winEnd });
      var raw = text.slice(winStart, winEnd);
      var prefix = winStart > 0 ? '…' : '';
      var suffix = winEnd < text.length ? '…' : '';
      snippets.push(prefix + highlightHtml(cleanText(raw), terms) + suffix);
    }
    return snippets;
  }

  function excerptSnippets(doc, len) {
    var t = cleanText(doc.text || '');
    if (!t) return [];
    return [escapeHtml(t.slice(0, len)) + (t.length > len ? '…' : '')];
  }

  function buildArticleSnippets(item, len) {
    var doc = item.doc;
    var text = doc.text || '';
    var out = [];
    var seen = {};
    for (var i = 0; i < item.refHits.length && out.length < 2; i++) {
      var rh = item.refHits[i];
      var art = rh.art;
      var raw = '';
      var more = false;
      if (art && typeof art.start === 'number' && art.start >= 0 && art.start < text.length) {
        raw = text.slice(art.start, art.start + len);
        more = text.length > art.start + len;
      } else if (art && typeof art.text === 'string') {
        raw = art.text.slice(0, len);
        more = art.text.length > len;
      }
      raw = cleanText(raw);
      if (!raw || seen[raw]) continue;
      seen[raw] = true;
      out.push(escapeHtml(raw) + (more ? '…' : ''));
    }
    return out;
  }

  function itemTerms(item, parsed) {
    if (item.matchedTerms && item.matchedTerms.length) return item.matchedTerms;
    return parsed.terms || [];
  }

  function getSnippets(item, parsed) {
    if (item._sn && item._sn.key === parsed.key) return item._sn.v;
    if (item.semSnippet) return [escapeHtml(item.semSnippet)];
    var terms = itemTerms(item, parsed);
    var snips = [];
    if (terms.length) {
      snips = buildKeywordSnippets(item.doc, terms, 2);
      if (!snips.length) snips = excerptSnippets(item.doc, 110);
    } else if (item.refHits && item.refHits.length) {
      snips = buildArticleSnippets(item, 130);
    } else {
      snips = excerptSnippets(item.doc, 110);
    }
    item._sn = { key: parsed.key, v: snips };
    return snips;
  }

  /* ---------- 内容概述：汇总现行有效法律的命中段落 ---------- */

  function isClosingPunct(ch) {
    return ch === '”' || ch === '’' || ch === '）' || ch === '》' || ch === '」' || ch === '』' || ch === '】';
  }

  function splitSentences(text) {
    var out = [];
    var start = 0;
    var i = 0;
    var n = text.length;
    while (i < n) {
      var ch = text.charAt(i);
      if (ch === '。' || ch === '；' || ch === '！' || ch === '？' || ch === ';' || ch === '!' || ch === '?') {
        var end = i + 1;
        while (end < n && isClosingPunct(text.charAt(end))) end++;
        out.push({ text: text.slice(start, end), start: start, end: end });
        start = end;
        i = end;
      } else {
        i++;
      }
    }
    if (start < n) {
      var rest = text.slice(start);
      if (cleanText(rest)) out.push({ text: rest, start: start, end: n });
    }
    return out;
  }

  function scoreTermText(text, terms, plain) {
    var norm = normText(text);
    var distinct = 0;
    var hits = 0;
    for (var i = 0; i < terms.length; i++) {
      var term = terms[i];
      if (!term) continue;
      var c = countHitsIn(norm, term, 50);
      if (c > 0) {
        distinct++;
        hits += c;
      }
    }
    return { distinct: distinct, hits: hits, phrase: !!(plain && norm.indexOf(plain) !== -1) };
  }

  function isBoilerplateSentence(text) {
    var t = cleanText(text);
    if (!t) return true;
    if (/^目\s*录/.test(t)) return true;
    if (/^\s*（?\d{4}\s*年.*?(会议|通过|修正|修订|公布)/.test(t)) return true;
    if (/根据本决定.*?(修改|重新公布)/.test(t)) return true;
    if (/^[一二三四五六七八九十]+、/.test(t) && /(作出修改|修正|修订|重新公布)/.test(t)) return true;
    if (t.length <= 24 && isHeadingLine(t)) return true;
    return false;
  }

  function scanOverviewParagraphs(doc, terms, refKeys, plain) {
    var text = doc.text || '';
    var out = [];
    var re = /[^\r\n]+/g;
    var m;
    var curArt = '';
    while ((m = re.exec(text)) !== null) {
      var content = cleanText(m[0]);
      if (!content) continue;
      var art = parseArticleLabel(content);
      if (art) {
        curArt = art.key;
      } else if (isHeadingLine(content) || /^目\s*录/.test(content)) {
        continue;
      }
      var sc = scoreTermText(content, terms, plain);
      if (!sc.distinct) continue;
      out.push({
        text: content,
        artKey: curArt,
        distinct: sc.distinct,
        hits: sc.hits,
        phrase: sc.phrase ? 1 : 0,
        ref: (refKeys && refKeys.indexOf(curArt) !== -1) ? 1 : 0,
        start: m.index
      });
    }
    return out;
  }

  function collectOverviewSentences(doc, terms, refKeys, plain, maxCount) {
    var paras = scanOverviewParagraphs(doc, terms, refKeys, plain);
    if (!paras.length) return [];
    paras.sort(function (a, b) {
      if (b.distinct !== a.distinct) return b.distinct - a.distinct;
      if (b.phrase !== a.phrase) return b.phrase - a.phrase;
      if (b.ref !== a.ref) return b.ref - a.ref;
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.start - b.start;
    });
    var cands = [];
    var seen = {};
    var limit = Math.min(paras.length, 8);
    for (var p = 0; p < limit; p++) {
      var para = paras[p];
      var sents = splitSentences(para.text);
      for (var s = 0; s < sents.length; s++) {
        var raw = cleanText(sents[s].text);
        if (!raw || isBoilerplateSentence(raw)) continue;
        var sc = scoreTermText(raw, terms, plain);
        if (!sc.distinct) continue;
        var key = normText(raw).replace(/\s+/g, '').slice(0, 48);
        if (!key || seen[key]) continue;
        seen[key] = 1;
        cands.push({
          text: raw,
          distinct: sc.distinct,
          hits: sc.hits,
          phrase: sc.phrase ? 1 : 0,
          ref: para.ref,
          artKey: para.artKey,
          pos: para.start + sents[s].start
        });
      }
    }
    cands.sort(function (a, b) {
      if (b.distinct !== a.distinct) return b.distinct - a.distinct;
      if (b.phrase !== a.phrase) return b.phrase - a.phrase;
      if (b.ref !== a.ref) return b.ref - a.ref;
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.pos - b.pos;
    });
    return cands.slice(0, maxCount);
  }

  function clampOverviewSentence(raw, terms) {
    var t = cleanText(raw);
    if (t.length <= OVERVIEW_SENTENCE_MAX) return t;
    var pos = -1;
    for (var i = 0; i < terms.length; i++) {
      var ps = findPositions(t, terms[i], 5);
      if (ps.length && (pos < 0 || ps[0] < pos)) pos = ps[0];
    }
    var start = pos > 50 ? pos - 50 : 0;
    var end = Math.min(t.length, start + OVERVIEW_SENTENCE_MAX);
    if (start > 0) {
      var head = t.slice(start, Math.min(end, start + 12));
      var hm = /[，。；：、,.;:]/.exec(head);
      if (hm) start += hm.index + 1;
    }
    if (end < t.length) {
      var tail = t.slice(Math.max(start, end - 16), end);
      var cut = -1;
      for (var c = 0; c < tail.length; c++) {
        if ('，、；。'.indexOf(tail.charAt(c)) !== -1) cut = c;
      }
      if (cut >= 0) end = Math.max(start, end - tail.length + cut + 1);
    }
    return (start > 0 ? '…' : '') + t.slice(start, end) + (end < t.length ? '…' : '');
  }

  function buildOverview(parsed) {
    var out = { totalValid: 0, sentences: [] };
    if (!parsed || parsed.empty || !parsed.terms || !parsed.terms.length) return out;
    var results = state.results || [];
    var partial = !!(state.cache && state.cache.partial);
    var maxKinds = 0;
    var i;
    for (i = 0; i < results.length; i++) {
      var ri = results[i];
      if (!ri.doc || ri.doc.status !== 'valid' || ri.textHits <= 0) continue;
      if (partial) {
        var mk = ri.matchedTerms ? ri.matchedTerms.length : 0;
        if (mk > maxKinds) maxKinds = mk;
      }
    }
    var validItems = [];
    for (i = 0; i < results.length; i++) {
      var it = results[i];
      if (!it.doc || it.doc.status !== 'valid' || it.textHits <= 0) continue;
      if (partial && maxKinds > 0 && (!it.matchedTerms || it.matchedTerms.length < maxKinds)) continue;
      validItems.push(it);
    }
    out.totalValid = validItems.length;
    if (!validItems.length) return out;
    var all = [];
    var scan = Math.min(validItems.length, OVERVIEW_SCAN_DOCS);
    for (var k = 0; k < scan; k++) {
      var item = validItems[k];
      var terms = itemTerms(item, parsed);
      if (!terms || !terms.length) continue;
      var refKeys = [];
      if (item.refHits && item.refHits.length) {
        for (var r = 0; r < item.refHits.length; r++) refKeys.push(item.refHits[r].key);
      }
      var cands = collectOverviewSentences(item.doc, terms, refKeys, parsed.plain, 2);
      for (var c = 0; c < cands.length; c++) {
        cands[c].doc = item.doc;
        cands[c].terms = terms;
        cands[c].docRank = k;
        cands[c].coverage = cands[c].distinct / terms.length;
        all.push(cands[c]);
      }
    }
    if (!all.length) return out;
    var bestCoverage = 0;
    for (i = 0; i < all.length; i++) {
      if (all[i].coverage > bestCoverage) bestCoverage = all[i].coverage;
    }
    var pool = [];
    for (i = 0; i < all.length; i++) {
      if (all[i].coverage >= bestCoverage - 0.001) pool.push(all[i]);
    }
    var phrasePool = [];
    for (i = 0; i < pool.length; i++) {
      if (pool[i].phrase) phrasePool.push(pool[i]);
    }
    if (phrasePool.length) pool = phrasePool;
    pool.sort(function (a, b) {
      if (b.coverage !== a.coverage) return b.coverage - a.coverage;
      if (b.phrase !== a.phrase) return b.phrase - a.phrase;
      if (b.ref !== a.ref) return b.ref - a.ref;
      if (a.docRank !== b.docRank) return a.docRank - b.docRank;
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.pos - b.pos;
    });
    var seen = {};
    var picked = [];
    var perDoc = {};
    var pass, p;
    for (pass = 0; pass < 2; pass++) {
      for (p = 0; p < pool.length && picked.length < OVERVIEW_MAX_SENTENCES; p++) {
        var cand = pool[p];
        var key = normText(cand.text).replace(/\s+/g, '').slice(0, 48);
        if (!key || seen[key]) continue;
        var docKey = cand.doc.id;
        var used = perDoc[docKey] || 0;
        if (pass === 0 ? used > 0 : used > 1) continue;
        seen[key] = 1;
        perDoc[docKey] = used + 1;
        picked.push({
          doc: cand.doc,
          terms: cand.terms,
          artKey: cand.artKey || '',
          text: clampOverviewSentence(cand.text, cand.terms)
        });
      }
    }
    out.sentences = picked;
    return out;
  }

  function overviewArtLabel(doc, key) {
    if (!key) return '';
    var arr = doc._artMap && doc._artMap[key];
    if (arr && arr.length) {
      var info = articleInfo(arr[0]);
      if (info && info.label) return info.label;
    }
    var m = /^(\d+)(?:-(\d+))?$/.exec(String(key));
    return m ? ('第' + m[1] + '条' + (m[2] ? '之' + m[2] : '')) : '';
  }

  function aiAnswerShowing() {
    var textEl = document.getElementById('aiAnswerText');
    if (!textEl) return false;
    return textEl.textContent.replace(/\s+/g, '') !== '';
  }

  function refreshOverview() {
    if (!state.ready || state.view === 'doc') return;
    var parsed = state.cache ? state.cache.parsed : parseQuery(state.query || '');
    renderOverview(parsed);
  }

  function renderOverview(parsed) {
    if (!els.overview) return;
    if (aiAnswerShowing()) {
      els.overview.hidden = true;
      els.overview.innerHTML = '';
      return;
    }
    var ov = buildOverview(parsed);
    if (!ov.sentences.length) {
      els.overview.hidden = true;
      els.overview.innerHTML = '';
      return;
    }
    var partial = !!(state.cache && state.cache.partial) && !state.semMerged;
    var missing = (state.cache && state.cache.missingTerms) ? state.cache.missingTerms : [];
    var meta = '根据 ' + ov.totalValid + ' 部现行有效法律' + (partial ? '（命中关键词最多的一批）' : '') +
      '的命中内容自动汇总，摘录 ' + ov.sentences.length + ' 句';
    if (partial) meta += '（按部分关键词汇总' + (missing.length ? '，未命中：' + missing.join('、') : '') + '）';
    meta += ' · 点击任意一句即可进入对应法条原文';
    var html = '<div class="overview-head"><span class="overview-title">内容概述</span><span class="overview-meta">' + escapeHtml(meta) + '</span></div>';
    var q = cleanText(state.query || '');
    if (q.length > 30) q = q.slice(0, 30) + '…';
    html += '<p class="overview-text">';
    if (q) html += '<span class="overview-lead">关于“' + escapeHtml(q) + '”，现行有效法律中的相关规定：</span>';
    for (var i = 0; i < ov.sentences.length; i++) {
      var s = ov.sentences[i];
      var href = '#doc=' + encodeURIComponent(s.doc.id) + (s.artKey ? '&art=' + encodeURIComponent(s.artKey) : '');
      var txt = s.text.replace(/[。；;，,]+$/, '');
      var label = overviewArtLabel(s.doc, s.artKey);
      html += '<a class="ov-link" href="' + escapeHtml(href) + '" title="点击查看《' + escapeHtml(s.doc.title) + '》原文">' +
        highlightHtml(txt, s.terms) +
        '<span class="ov-src">——《' + escapeHtml(s.doc.title) + '》' + escapeHtml(label) + '</span></a>';
      html += (i === ov.sentences.length - 1) ? '。' : '；';
    }
    html += '</p>';
    els.overview.innerHTML = html;
    els.overview.hidden = false;
  }

  /* ---------- 渲染：结果列表 ---------- */

  function resultItemHtml(item, parsed) {
    var doc = item.doc;
    var semInfo = state.semActiveMap && state.semActiveMap[doc.id];
    var terms = item.semantic ? [] : itemTerms(item, parsed);
    var docHref = '#doc=' + encodeURIComponent(doc.id);
    var firstArt = (item.refHits && item.refHits.length) ? item.refHits[0].key : '';
    var html = '<article class="result-item' + (doc.status === 'repealed' ? ' is-repealed' : '') + '" data-doc-id="' + escapeHtml(doc.id) + '"' +
      (firstArt ? ' data-first-art="' + escapeHtml(firstArt) + '"' : '') + '>';
    html += '<div class="result-top"><h3 class="result-title"><a href="' + escapeHtml(docHref) + '">' + highlightHtml(doc.title, terms) + '</a></h3>';
    html += '<span class="badge badge-' + doc.status + '">' + STATUS_LABEL[doc.status] + '</span>';
    if (semInfo) html += '<span class="badge badge-semantic" title="由本地语义模型召回，与关键词结果融合排序">语义关联</span>';
    html += '</div>';

    var meta = [];
    if (doc.year) meta.push(escapeHtml(doc.year) + ' 年');
    if (doc.category) meta.push(escapeHtml(doc.category));
    if (doc.issuer) meta.push(escapeHtml(doc.issuer));
    if (meta.length) html += '<div class="result-meta">' + meta.join('<span class="dot">·</span>') + '</div>';

    var bits = [];
    if (terms.length) {
      if (item.textHits > 0) {
        bits.push('<span class="hit-stat">正文命中 ' + (item.textHits >= HIT_CAP_TEXT ? HIT_CAP_TEXT + '+' : item.textHits) + ' 次</span>');
      } else if (item.titleHits > 0) {
        bits.push('<span class="hit-stat">标题命中 ' + (item.titleHits >= 50 ? '50+' : item.titleHits) + ' 次</span>');
      }
    }
    if (item.refHits && item.refHits.length) {
      for (var r = 0; r < item.refHits.length; r++) {
        var rh = item.refHits[r];
        var ah = '#doc=' + encodeURIComponent(doc.id) + '&art=' + encodeURIComponent(rh.key);
        bits.push('<a class="hit-chip" href="' + escapeHtml(ah) + '" data-art="' + escapeHtml(rh.key) + '">命中 ' + escapeHtml(rh.label) + '</a>');
      }
    }
    if (item.tier >= 2 && item.matchedTerms && item.matchedTerms.length) {
      bits.push('<span class="hit-stat">仅命中：' + escapeHtml(item.matchedTerms.join('、')) + '</span>');
    }
    if (bits.length) html += '<div class="result-hits">' + bits.join('') + '</div>';

    var snips = getSnippets(item, parsed);
    if (snips.length) {
      html += '<div class="snippet">';
      for (var s = 0; s < snips.length; s++) html += '<p class="snippet-line">' + snips[s] + '</p>';
      html += '</div>';
    }
    html += '</article>';
    return html;
  }

  function renderResults() {
    var total = state.totalMatched;
    var partialMatched = state.partialMatched || 0;
    var hasFilter = !!(state.status || state.category || state.year);
    var parsed = state.cache ? state.cache.parsed : parseQuery('');
    if (parsed.empty && !hasFilter) {
      els.guide.hidden = false;
      els.results.innerHTML = '';
      els.resultCount.textContent = '';
      renderOverview(parsed);
      return;
    }
    els.guide.hidden = true;
    if (total === 0 && partialMatched === 0) {
      els.resultCount.textContent = '共 0 条结果';
      renderOverview(parsed);
      els.results.innerHTML = '<div class="empty-state">' +
        '<div class="empty-title">未找到相关指引</div>' +
        '<p class="empty-tip">请尝试更短的关键词、换一种说法，或清空筛选条件。</p>' +
        '<p class="empty-tip">也可以试试：' +
        '<button type="button" class="chip chip-small" data-query="精神病肇事肇祸">精神病肇事肇祸</button>' +
        '<button type="button" class="chip chip-small" data-query="第16条">第16条</button>' +
        '<button type="button" class="chip chip-small" data-query="正当防卫">正当防卫</button>' +
        '<button type="button" class="chip chip-small" data-query="肇祸的定义是什么">肇祸的定义是什么</button>' +
        '</p></div>';
      return;
    }
    var partial = !!(state.cache && state.cache.partial) && !state.semMerged;
    var missing = (state.cache && state.cache.missingTerms) ? state.cache.missingTerms : [];
    var limit = partial ? Math.min(total, RENDER_TOP) : (total > RENDER_SOFT_LIMIT ? RENDER_TOP : total);
    if (partial) {
      els.resultCount.innerHTML = '共 <strong>' + total + '</strong> 条结果（部分匹配，仅显示前 50 条）';
    } else if (partialMatched > 0) {
      els.resultCount.innerHTML = '共 <strong>' + total + '</strong> 条' +
        (state.semMerged ? '结果（关键词+语义融合）' : '完整匹配结果') + '，另有 ' + partialMatched + ' 条仅部分匹配' +
        (total > RENDER_SOFT_LIMIT ? '（仅显示前 ' + limit + ' 条）' : '');
    } else {
      els.resultCount.innerHTML = '共 <strong>' + total + '</strong> 条结果' +
        (state.semMerged ? '（关键词+语义融合）' : '') +
        (total > RENDER_SOFT_LIMIT ? '，仅显示前 ' + limit + ' 条' : '');
    }
    var notice = '';
    if (partial) {
      notice = '<div class="partial-notice" role="status">未找到同时包含全部关键词的文档；以下为部分关键词命中的结果' +
        (missing.length ? '（未命中：' + escapeHtml(missing.join('、')) + '）' : '') + '。</div>';
    }
    var html = '';
    for (var i = 0; i < limit; i++) {
      html += resultItemHtml(state.results[i], parsed);
    }
    if (!partial && partialMatched > 0) {
      html += '<div class="partial-section">';
      html += '<button type="button" class="partial-toggle" data-partial-toggle="1" aria-expanded="' +
        (state.showPartial ? 'true' : 'false') + '">' +
        (state.showPartial ? '收起仅命中部分关键词的结果' : '展开仅命中部分关键词的结果（' + partialMatched + ' 条）') + '</button>';
      if (state.showPartial) {
        html += '<div class="partial-notice partial-tail" role="status">以下为仅命中部分关键词的结果（未同时包含全部关键词）</div>';
        var list = state.partialResults || [];
        var shown = 0;
        var minorShown = 0;
        for (var j = 0; j < list.length; j++) {
          var pit = list[j];
          if (pit.minorOnly) {
            if (minorShown >= PARTIAL_EXPAND_MINOR) continue;
            minorShown++;
          } else {
            if (shown >= PARTIAL_EXPAND_PRIMARY) continue;
            shown++;
          }
          html += resultItemHtml(pit, parsed);
        }
      }
      html += '</div>';
    }
    els.results.innerHTML = notice + html;
    renderOverview(parsed);
  }

  /* ---------- 渲染：阅读页 ---------- */

  function metaItemHtml(k, v) {
    return '<span class="meta-item"><span class="meta-k">' + escapeHtml(k) + '</span>' + escapeHtml(v) + '</span>';
  }

  function readerMetaHtml(doc) {
    var out = [];
    out.push('<span class="meta-item"><span class="meta-k">状态</span><span class="badge badge-' + doc.status + '">' + STATUS_LABEL[doc.status] + '</span></span>');
    if (doc.category) out.push(metaItemHtml('类别', doc.category));
    if (doc.issuer) out.push(metaItemHtml('制定机关', doc.issuer));
    if (doc.docNo) out.push(metaItemHtml('文号', doc.docNo));
    if (doc.publishDate) out.push(metaItemHtml('公布日期', doc.publishDate));
    if (doc.effectiveDate) out.push(metaItemHtml('施行日期', doc.effectiveDate));
    if (doc.expiryDate) out.push(metaItemHtml('失效日期', doc.expiryDate));
    return out.join('');
  }

  function bannerHtml(doc) {
    var isRevised = doc.status === 'revised';
    if (doc.status !== 'repealed' && !isRevised) return '';
    var verb = isRevised ? '修改' : '废止';
    var html = '<div class="banner-title">' + (isRevised ? '本文件已被修改' : '本文件已废止') + '</div>';
    var target = null;
    if (doc.repealedBy) target = state.docMap[doc.repealedBy] || null;
    if (target) {
      html += '<div class="banner-line">被<a class="banner-link" href="#doc=' + escapeHtml(encodeURIComponent(target.id)) + '">《' + escapeHtml(target.title) + '》</a>' + verb +
        (doc.repealDate ? '（' + escapeHtml(doc.repealDate) + '）' : '') + '</div>';
    } else if (doc.repealedBy) {
      html += '<div class="banner-line">被《' + escapeHtml(doc.repealedBy) + '》' + verb + '（来源文件未收录，仅保留来源编号）</div>';
    }
    if (doc.statusReason) {
      html += '<div class="banner-reason">依据：' + escapeHtml(doc.statusReason) + '</div>';
    }
    return html;
  }

  function isHeadingLine(s) {
    if (s.length > 40) return false;
    if (/^附\s*则$/.test(s)) return true;
    return /^第[0-9零〇一二两三四五六七八九十百千]+(?:分)?(?:编|章|节)/.test(s);
  }

  function readerBodyHtml(doc, terms, artKey) {
    var text = doc.text || '';
    if (!text.replace(/\s+/g, '')) {
      return '<p class="para doc-empty">（本篇正文为空）</p>';
    }
    var lines = text.split(/\r?\n/);
    var html = [];
    var seenAnchors = {};
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line.replace(/\s+/g, '')) continue;
      var content = line.replace(/^\s+/, '').replace(/\s+$/, '');
      if (!content) continue;
      var art = parseArticleLabel(content);
      if (art) {
        var key = art.key;
        var already = !!seenAnchors[key];
        var isTarget = !!(artKey && key === artKey && !already);
        seenAnchors[key] = true;
        var idAttr = already ? '' : ' id="' + escapeHtml('art-' + key) + '"';
        var extra = isTarget ? { start: 0, end: art.raw.length } : null;
        html.push('<p class="para article' + (isTarget ? ' is-target' : '') + '"' + idAttr + '>' +
          highlightHtml(content, terms, extra) + '</p>');
      } else if (isHeadingLine(content)) {
        html.push('<p class="para doc-heading">' + highlightHtml(content, terms) + '</p>');
      } else {
        html.push('<p class="para">' + highlightHtml(content, terms) + '</p>');
      }
    }
    return html.join('\n');
  }

  function scrollToElement(el, offset) {
    if (!el) return false;
    var rect = el.getBoundingClientRect();
    var top = rect.top + (window.pageYOffset || document.documentElement.scrollTop || 0);
    var y = top - (offset || 0);
    if (y < 0) y = 0;
    window.scrollTo(0, y);
    return true;
  }

  function renderReader(docId, artKey) {
    if (state.view !== 'doc') {
      if (state.view === 'search') {
        state.lastScrollY = window.pageYOffset || document.documentElement.scrollTop || 0;
      }
    }
    state.view = 'doc';
    clearSummarize();
    els.viewHome.hidden = true;
    els.viewDoc.hidden = false;

    var doc = state.docMap[docId];
    var parsed = state.cache ? state.cache.parsed : parseQuery(state.query);
    var terms = parsed.terms || [];
    if (!doc) {
      els.docTitle.textContent = '未找到文档';
      els.docMeta.innerHTML = '';
      els.docBanner.hidden = true;
      els.docBanner.innerHTML = '';
      els.docBody.innerHTML = '<p class="para">未找到该文档（ID：' + escapeHtml(docId || '') + '）。数据可能已更新，请返回重新搜索。</p>';
      document.title = '未找到文档 - 执法指引知识库';
      window.scrollTo(0, 0);
      return;
    }
    document.title = doc.title + ' - 执法指引知识库';
    els.docTitle.innerHTML = highlightHtml(doc.title, terms);
    els.docMeta.innerHTML = readerMetaHtml(doc);

    var banner = bannerHtml(doc);
    if (banner) {
      els.docBanner.className = 'banner ' + (doc.status === 'revised' ? 'banner-revised' : 'banner-repealed');
      els.docBanner.innerHTML = banner;
      els.docBanner.hidden = false;
    } else {
      els.docBanner.className = 'banner';
      els.docBanner.innerHTML = '';
      els.docBanner.hidden = true;
    }

    els.docBody.innerHTML = readerBodyHtml(doc, terms, artKey);

    if (artKey) {
      var target = document.getElementById('art-' + artKey);
      if (target) {
        scrollToElement(target, 84);
        return;
      }
    }
    if (terms.length) {
      var mk = els.docBody.querySelector('mark');
      if (mk) {
        scrollToElement(mk, 120);
        return;
      }
    }
    window.scrollTo(0, 0);
  }

  function showHome() {
    state.view = 'search';
    els.viewDoc.hidden = true;
    els.viewHome.hidden = false;
    document.title = '执法指引知识库';
    notifySummarize();
    var y = state.lastScrollY || 0;
    window.scrollTo(0, y);
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(function () {
        if (state.view === 'search') window.scrollTo(0, y);
      });
    }
  }

  function parseHash() {
    var h = location.hash || '';
    if (h.charAt(0) === '#') h = h.slice(1);
    if (!h) return null;
    var out = { doc: '', art: '' };
    var parts = h.split('&');
    for (var i = 0; i < parts.length; i++) {
      var pair = parts[i];
      var eq = pair.indexOf('=');
      if (eq < 0) continue;
      var k = pair.slice(0, eq);
      var v = pair.slice(eq + 1);
      try { v = decodeURIComponent(v); } catch (e) { /* 保留原值 */ }
      if (k === 'doc') out.doc = v;
      else if (k === 'art') out.art = v;
    }
    return out.doc ? out : null;
  }

  function navigateDoc(docId, artKey) {
    if (!docId) return;
    var h = '#doc=' + encodeURIComponent(docId) + (artKey ? '&art=' + encodeURIComponent(artKey) : '');
    if ((location.hash || '') === h) {
      renderReader(docId, artKey || '');
    } else {
      location.hash = h;
    }
  }

  function onHashChange() {
    if (!state.ready) return;
    var t = parseHash();
    if (t) {
      renderReader(t.doc, t.art || '');
    } else if (state.view === 'doc') {
      showHome();
    }
  }

  /* ---------- 数据加载 ---------- */

  function getParts(meta) {
    var parts = meta && meta.parts;
    if (typeof parts === 'string') return [parts];
    if (Array.isArray(parts)) {
      var out = [];
      for (var i = 0; i < parts.length; i++) {
        if (typeof parts[i] === 'string' && parts[i]) out.push(parts[i]);
      }
      return out;
    }
    return [];
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = false;
      var done = false;
      s.onload = function () {
        if (done) return;
        done = true;
        resolve();
      };
      s.onerror = function () {
        if (done) return;
        done = true;
        reject(new Error('无法加载数据文件：' + src));
      };
      document.head.appendChild(s);
    });
  }

  function loadParts(parts) {
    var i = 0;
    function step() {
      if (i >= parts.length) return Promise.resolve();
      var src = parts[i];
      return loadScript(src).then(function () {
        i++;
        setLoadingText(i, parts.length);
        return step();
      });
    }
    setLoadingText(0, parts.length);
    return Promise.resolve().then(step);
  }

  function setLoadingText(done, total) {
    if (els.resultCount) els.resultCount.textContent = '正在加载数据… ' + done + '/' + total;
  }

  function loadStoreOverlay() {
    var store = window.__KB_STORE__;
    if (!store || typeof store.loadOverlay !== 'function') return Promise.resolve(null);
    try {
      return Promise.resolve(store.loadOverlay()).then(function (overlay) {
        return (overlay && typeof overlay === 'object') ? overlay : null;
      }).catch(function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function mergeOverlay(rawDocs, overlay) {
    if (!overlay || typeof overlay !== 'object' || !Array.isArray(rawDocs)) return rawDocs;
    var deleted = (overlay.deleted && typeof overlay.deleted === 'object') ? overlay.deleted : {};
    var extra = Array.isArray(overlay.docs) ? overlay.docs : [];
    var seen = {};
    var out = [];
    var i, doc, id;
    for (i = 0; i < rawDocs.length; i++) {
      doc = rawDocs[i];
      id = (doc && doc.id != null) ? String(doc.id) : '';
      if (id && deleted[id]) continue;
      if (id) seen[id] = true;
      out.push(doc);
    }
    for (i = 0; i < extra.length; i++) {
      doc = extra[i];
      if (!doc || typeof doc !== 'object') continue;
      id = (doc.id != null) ? String(doc.id) : '';
      if (!id || deleted[id] || seen[id]) continue;
      seen[id] = true;
      out.push(doc);
    }
    return out;
  }

  function collectDocs() {
    if (window.__KB_DATA__ && Array.isArray(window.__KB_DATA__.docs)) return window.__KB_DATA__.docs;
    if (window.__KB_PARTS__ && typeof window.__KB_PARTS__.length === 'number') {
      var out = [];
      for (var i = 0; i < window.__KB_PARTS__.length; i++) {
        if (Array.isArray(window.__KB_PARTS__[i])) out = out.concat(window.__KB_PARTS__[i]);
      }
      return out;
    }
    return [];
  }

  function normalizeDoc(d, idx) {
    var id = (d.id != null && String(d.id) !== '') ? String(d.id) : ('doc-' + idx);
    var title = (d.title != null && String(d.title) !== '') ? String(d.title) : '(无标题)';
    var text = typeof d.text === 'string' ? d.text : '';
    var arts = Array.isArray(d.articles) ? d.articles : [];
    var doc = {
      id: id,
      title: title,
      category: str(d.category),
      issuer: str(d.issuer),
      docNo: str(d.docNo),
      publishDate: str(d.publishDate),
      effectiveDate: str(d.effectiveDate),
      expiryDate: str(d.expiryDate),
      status: normalizeStatus(d.status),
      statusReason: str(d.statusReason),
      repealedBy: str(d.repealedBy),
      repealDate: str(d.repealDate),
      tags: Array.isArray(d.tags) ? d.tags : [],
      source: str(d.source),
      text: text,
      articles: arts,
      titleNorm: normText(title),
      titleFlat: '',
      year: '',
      _artMap: {}
    };
    doc.titleFlat = doc.titleNorm.replace(/\s+/g, '');
    var ym = /^(\d{4})/.exec(doc.effectiveDate) || /^(\d{4})/.exec(doc.publishDate);
    doc.year = ym ? ym[1] : '';
    for (var i = 0; i < arts.length; i++) {
      var info = articleInfo(arts[i]);
      if (!info) continue;
      if (!doc._artMap[info.key]) doc._artMap[info.key] = [];
      doc._artMap[info.key].push(arts[i]);
    }
    doc.legalRank = legalRankOfDoc(doc);
    doc.formOrder = formOrderOfDoc(doc, doc.legalRank);
    return doc;
  }

  function normalizeHeads(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      if (!d || typeof d !== 'object') continue;
      var eff = str(d.effectiveDate);
      var pub = str(d.publishDate);
      var ym = /^(\d{4})/.exec(eff) || /^(\d{4})/.exec(pub);
      out.push({
        category: str(d.category),
        effectiveDate: eff,
        publishDate: pub,
        status: normalizeStatus(d.status),
        year: ym ? ym[1] : ''
      });
    }
    return out;
  }

  function sortStringsZh(arr) {
    var col = getCollator();
    arr.sort(function (a, b) {
      return col ? col.compare(a, b) : (a < b ? -1 : (a > b ? 1 : 0));
    });
    return arr;
  }

  function populateFilters(list) {
    var cats = [];
    var seenCat = {};
    var years = [];
    var seenYear = {};
    for (var i = 0; i < list.length; i++) {
      var c = list[i].category;
      if (c && !seenCat[c]) { seenCat[c] = 1; cats.push(c); }
      var y = list[i].year;
      if (y && !seenYear[y]) { seenYear[y] = 1; years.push(y); }
    }
    sortStringsZh(cats);
    years.sort(function (a, b) { return a < b ? 1 : (a > b ? -1 : 0); });
    var curCat = els.filterCategory.value || '';
    var curYear = els.filterYear.value || '';
    var html = '<option value="">全部类别</option>';
    for (var c2 = 0; c2 < cats.length; c2++) html += '<option value="' + escapeHtml(cats[c2]) + '">' + escapeHtml(cats[c2]) + '</option>';
    els.filterCategory.innerHTML = html;
    els.filterCategory.value = (curCat && seenCat[curCat]) ? curCat : '';
    state.category = els.filterCategory.value;
    html = '<option value="">全部年份</option>';
    for (var y2 = 0; y2 < years.length; y2++) html += '<option value="' + escapeHtml(years[y2]) + '">' + escapeHtml(years[y2]) + ' 年</option>';
    els.filterYear.innerHTML = html;
    els.filterYear.value = (curYear && seenYear[curYear]) ? curYear : '';
    state.year = els.filterYear.value;
  }

  function renderSubtitle() {
    if (!els.subtitle) return;
    els.subtitle.textContent = '收录 ' + state.docCount + ' 篇 · 现行有效 ' + state.validCount + ' 篇 · 数据更新 ' + (state.generatedAt || '—');
  }

  function renderFooter() {
    if (!els.footer) return;
    var verMeta = document.querySelector('meta[name="kb-version"]');
    var ver = verMeta ? String(verMeta.getAttribute('content') || '') : '';
    els.footer.textContent = '数据来源：' + (state.source || '未注明') +
      ' · 抓取/构建日期：' + (state.generatedAt || '未注明') +
      (ver ? ' · 版本 ' + ver : '') +
      ' · 仅供内部学习与演示使用，具体条文以官方发布文本为准。';
  }

  function renderGuideStats() {
    if (!els.guideStats) return;
    els.guideStats.textContent = '当前共收录 ' + state.docCount + ' 篇，其中现行有效 ' + state.validCount + ' 篇。';
  }

  function applyMeta(meta) {
    state.generatedAt = str(meta.generatedAt);
    state.source = str(meta.source);
    state.docCount = 0;
    state.validCount = 0;
    if (Array.isArray(meta.docs)) {
      var heads = normalizeHeads(meta.docs);
      state.docCount = heads.length;
      for (var i = 0; i < heads.length; i++) {
        if (heads[i].status === 'valid') state.validCount++;
      }
      populateFilters(heads);
    } else if (typeof meta.docsCount === 'number') {
      state.docCount = meta.docsCount;
      state.validCount = (typeof meta.validCount === 'number') ? meta.validCount : 0;
    }
    if (!state.validCount && meta.statusCounts && typeof meta.statusCounts.valid === 'number') {
      state.validCount = meta.statusCounts.valid;
    }
    renderSubtitle();
    renderFooter();
    renderGuideStats();
  }

  function finishLoad(rawDocs, info) {
    var docs = [];
    for (var i = 0; i < rawDocs.length; i++) {
      var raw = rawDocs[i];
      if (!raw || typeof raw !== 'object') continue;
      docs.push(normalizeDoc(raw, docs.length));
    }
    state.docs = docs;
    state.docMap = {};
    for (var j = 0; j < docs.length; j++) {
      if (!state.docMap[docs[j].id]) state.docMap[docs[j].id] = docs[j];
    }
    state.gen++;
    state.cache = null;
    state.docCount = docs.length;
    var valid = 0;
    for (var v = 0; v < docs.length; v++) if (docs[v].status === 'valid') valid++;
    state.validCount = valid;
    if (info && info.generatedAt) state.generatedAt = info.generatedAt;
    if (info && info.source) state.source = info.source;
    if (!state.generatedAt && window.__KB_DATA__ && window.__KB_DATA__.generatedAt) state.generatedAt = str(window.__KB_DATA__.generatedAt);
    if (!state.source && window.__KB_DATA__ && window.__KB_DATA__.source) state.source = str(window.__KB_DATA__.source);

    populateFilters(docs);
    renderSubtitle();
    renderFooter();
    renderGuideStats();
    setControlsDisabled(false);

    state.ready = true;
    document.documentElement.dataset.kbState = 'ready';
    dispatchKbEvent('kb:ready', { docCount: docs.length });
    if (window.__KB_DIAG__) window.__KB_DIAG__.docCount = docs.length;
    if (els.resultCount) els.resultCount.textContent = '';
    if (!state.semInitialized) {
      state.semInitialized = true;
      initSemantic();
    }

    state.query = els.searchInput.value || '';
    var target = parseHash();
    if (target) {
      state.cache = scanCore(state.query);
      renderReader(target.doc, target.art || '');
    } else {
      showHomeInitial();
      runSearchNow();
      try { els.searchInput.focus(); } catch (e) { /* 忽略 */ }
    }
  }

  function showHomeInitial() {
    state.view = 'search';
    els.viewDoc.hidden = true;
    els.viewHome.hidden = false;
    document.title = '执法指引知识库';
  }

  function showLoadError(msg) {
    state.ready = false;
    document.documentElement.dataset.kbState = 'error';
    clearSummarize();
    setControlsDisabled(true);
    if (els.subtitle) els.subtitle.textContent = '数据加载失败';
    if (els.guide) els.guide.hidden = true;
    if (els.overview) { els.overview.hidden = true; els.overview.innerHTML = ''; }
    if (els.resultCount) els.resultCount.textContent = '';
    if (els.results) {
      els.results.innerHTML = '<div class="empty-state error-state">' +
        '<div class="empty-title">数据加载失败</div>' +
        '<p class="empty-tip">' + escapeHtml(msg || '未知错误') + '</p>' +
        '<p class="empty-tip">请确认 data/kb-meta.js 与数据文件（data/kb-data*.js）和 index.html 位于同一目录且完整无缺。</p>' +
        '</div>';
    }
    if (els.footer) els.footer.textContent = '数据加载失败：' + (msg || '未知错误');
  }

  /* ---------- 搜索调度 ---------- */

  function semUsable() {
    return !!(state.semAvailable && state.semEnabled && state.semInit === 'ready' &&
      state.semQuery === state.query && state.semQueryStatus === 'ready' && state.semResults.length);
  }

  function updateSemanticNote() {
    var el = els.semanticNote;
    if (!el) return;
    var parsedNow = state.cache && state.cache.parsed;
    if (!state.semAvailable || !state.semEnabled || !cleanText(state.query || '') ||
        (parsedNow && !parsedNow.terms.length)) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    var msg = '';
    if (state.semInit === 'error' || state.semQueryStatus === 'error') {
      msg = '语义补充暂不可用，当前仅关键词结果';
    } else if (state.semInit !== 'ready' || state.semQueryStatus === 'loading') {
      msg = '语义补充：正在匹配相关条文…';
    } else if (state.semQueryStatus === 'ready') {
      msg = state.semShown > 0
        ? '语义补充：命中 ' + state.semShown + ' 篇相关条文，已与关键词结果融合排序'
        : '语义补充：未发现额外相关条文';
    }
    if (!msg) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = msg;
  }

  function requestSemantic(force) {
    if (!state.semAvailable || !state.semEnabled) return;
    var q = cleanText(state.query || '');
    var parsedNow = state.cache && state.cache.parsed;
    if (!q || (parsedNow && !parsedNow.terms.length)) {
      state.semSeq++;
      state.semQuery = '';
      state.semResults = [];
      state.semShown = 0;
      state.semQueryStatus = 'idle';
      updateSemanticNote();
      return;
    }
    if (state.semInit !== 'ready') {
      updateSemanticNote();
      return;
    }
    if (!force && state.semQuery === q && (state.semQueryStatus === 'loading' || state.semQueryStatus === 'ready')) return;
    state.semQuery = q;
    state.semResults = [];
    state.semShown = 0;
    state.semQueryStatus = 'loading';
    var seq = ++state.semSeq;
    updateSemanticNote();
    window.KbSemantic.search(q).then(function (res) {
      if (seq !== state.semSeq) return;
      var metaDocs = (window.__KB_META__ && window.__KB_META__.docs) || [];
      var arr = (res && res.results) || [];
      var mapped = [];
      for (var i = 0; i < arr.length; i++) {
        var head = metaDocs[arr[i].docIdx];
        if (!head || head.id == null) continue;
        mapped.push({ docId: String(head.id), score: arr[i].score, start: arr[i].start, len: arr[i].len });
      }
      state.semResults = mapped;
      state.semQueryStatus = 'ready';
      if (state.ready && state.semQuery === state.query) applyFiltersAndRender();
    }).catch(function (err) {
      if (seq !== state.semSeq) return;
      state.semQueryStatus = 'error';
      state.semError = String((err && err.message) || err);
      state.semResults = [];
      if (state.ready && state.semQuery === state.query) applyFiltersAndRender();
    });
  }

  function initSemantic() {
    var sem = window.KbSemantic;
    state.semAvailable = !!(sem && typeof sem.available === 'function' && sem.available());
    if (!state.semAvailable) {
      if (els.semControl) els.semControl.hidden = true;
      if (els.semanticNote) {
        els.semanticNote.hidden = true;
        els.semanticNote.textContent = '';
      }
      return;
    }
    state.semEnabled = (typeof sem.getEnabled === 'function') ? !!sem.getEnabled() : true;
    if (els.semControl) els.semControl.hidden = false;
    if (els.semToggle) {
      els.semToggle.checked = state.semEnabled;
      els.semToggle.disabled = false;
    }
    if (!state.semEnabled) {
      state.semInit = 'disabled';
      updateSemanticNote();
      return;
    }
    if (state.semInit === 'ready' || state.semInit === 'error' || state.semInit === 'loading') return;
    state.semInit = 'loading';
    updateSemanticNote();
    sem.init().then(function () {
      state.semInit = 'ready';
      if (state.ready && state.semEnabled) requestSemantic();
      else updateSemanticNote();
    }).catch(function (err) {
      state.semInit = 'error';
      state.semError = String((err && err.message) || err);
      updateSemanticNote();
    });
  }

  function onSemToggle() {
    state.semEnabled = !!(els.semToggle && els.semToggle.checked);
    if (window.KbSemantic && typeof window.KbSemantic.setEnabled === 'function') {
      window.KbSemantic.setEnabled(state.semEnabled);
    }
    state.semSeq++;
    state.semQuery = '';
    state.semResults = [];
    state.semShown = 0;
    state.semQueryStatus = 'idle';
    if (state.semEnabled) {
      if (state.semInit === 'disabled' || state.semInit === 'idle') {
        state.semInit = 'idle';
        initSemantic();
      } else if (state.semInit === 'ready') {
        requestSemantic(true);
      }
    }
    applyFiltersAndRender();
  }

  /* ---------- AI 总结：组装当前筛选后前 5 条结果 ---------- */

  function summarizeLabelFromKey(key) {
    var m = /^(\d+)(?:-(\d+))?$/.exec(String(key || ''));
    if (!m) return '';
    return '第' + m[1] + '条' + (m[2] ? '之' + m[2] : '');
  }

  function summarizeArticleForPos(doc, pos) {
    var arts = doc.articles || [];
    var found = null;
    for (var i = 0; i < arts.length; i++) {
      var a = arts[i];
      if (!a || typeof a.start !== 'number') continue;
      if (a.start <= pos) found = a;
      else break;
    }
    return found;
  }

  function summarizePick(item, doc, terms) {
    var raw = '';
    var article = '';
    var art = null;
    if (item.refHits && item.refHits.length) {
      var rh = item.refHits[0];
      if (rh) {
        article = str(rh.label);
        art = rh.art || null;
        if (art && typeof art.text === 'string' && art.text) raw = art.text;
        else if (art && typeof art.start === 'number' && art.start >= 0) {
          raw = (doc.text || '').slice(art.start, Math.min((doc.text || '').length, art.start + 600));
        }
        if (!article && art) {
          var ai = articleInfo(art);
          if (art.label) article = str(art.label);
          else if (ai && ai.label) article = ai.label;
        }
        if (!article) article = summarizeLabelFromKey(rh.key);
      }
    }
    if (!raw) {
      var useTerms = (item.matchedTerms && item.matchedTerms.length) ? item.matchedTerms : terms;
      var bestArt = null;
      var bestScore = 0;
      if (useTerms && useTerms.length) {
        var arts = doc.articles || [];
        for (var i = 0; i < arts.length; i++) {
          var a = arts[i];
          if (!a || typeof a.text !== 'string' || !a.text) continue;
          var at = normText(a.text);
          var sc = 0;
          for (var t = 0; t < useTerms.length; t++) sc += countHitsIn(at, useTerms[t], 50);
          if (sc > bestScore) { bestScore = sc; bestArt = a; }
        }
      }
      if (!bestArt && item.semSnippet) {
        var probe = cleanText(item.semSnippet).replace(/…$/, '');
        var pos = probe ? (doc.text || '').indexOf(probe) : -1;
        if (pos >= 0) bestArt = summarizeArticleForPos(doc, pos);
      }
      if (bestArt) {
        art = bestArt;
        raw = typeof bestArt.text === 'string' ? bestArt.text : '';
        if (!raw && typeof bestArt.start === 'number') {
          raw = (doc.text || '').slice(bestArt.start, Math.min((doc.text || '').length, bestArt.start + 600));
        }
        if (!article) {
          var bi = articleInfo(bestArt);
          if (bestArt.label) article = str(bestArt.label);
          else if (bi && bi.label) article = bi.label;
        }
      }
    }
    if (!raw && item.semSnippet) raw = item.semSnippet;
    if (!raw && terms && terms.length) {
      var text = doc.text || '';
      for (var q = 0; q < terms.length; q++) {
        var ps = findPositions(text, terms[q], 1);
        if (ps && ps.length) {
          var start = ps[0] - 80;
          if (start < 0) start = 0;
          raw = text.slice(start, start + 560);
          if (!article) {
            var pa = summarizeArticleForPos(doc, ps[0]);
            if (pa) {
              var pi = articleInfo(pa);
              if (pa.label) article = str(pa.label);
              else if (pi && pi.label) article = pi.label;
            }
          }
          break;
        }
      }
    }
    if (!raw) raw = doc.text || '';
    raw = cleanText(raw);
    if (raw.length > 500) raw = raw.slice(0, 500);
    return { article: article || '', text: raw };
  }

  function buildSummarizePayload() {
    var q = cleanText(state.query || '');
    var items = [];
    if (q && state.results && state.results.length) {
      var valid = [];
      var other = [];
      for (var i = 0; i < state.results.length; i++) {
        var it = state.results[i];
        if (!it || !it.doc) continue;
        if (it.doc.status === 'valid') valid.push(it);
        else other.push(it);
      }
      var ordered = valid.concat(other);
      var parsed = state.cache && state.cache.parsed;
      var terms = (parsed && parsed.terms) ? parsed.terms : [];
      for (var k = 0; k < ordered.length && items.length < 5; k++) {
        var item = ordered[k];
        var doc = item.doc;
        var picked = summarizePick(item, doc, terms);
        items.push({
          title: str(doc.title),
          article: picked.article,
          text: picked.text,
          status: STATUS_LABEL[doc.status] || '有效'
        });
      }
    }
    return {
      query: q,
      items: items,
      filterKey: [state.status || '', state.category || '', state.year || ''].join('|')
    };
  }

  function notifySummarize() {
    var api = window.KbSummarize;
    if (!api || typeof api.update !== 'function') return;
    if (semanticPending()) return;
    try { api.update(buildSummarizePayload()); } catch (e) { /* 总结面板异常不影响检索 */ }
  }

  function semanticPending() {
    if (!state.semAvailable || !state.semEnabled) return false;
    if (state.semInit === 'error' || state.semInit === 'disabled') return false;
    if (state.semInit !== 'ready') return true;
    return state.semQuery === state.query && state.semQueryStatus === 'loading';
  }

  function clearSummarize() {
    var api = window.KbSummarize;
    if (!api || typeof api.clear !== 'function') return;
    try { api.clear(); } catch (e) { /* 总结面板异常不影响检索 */ }
  }

  function runSearchNow() {
    if (!state.ready) return;
    state.query = els.searchInput.value || '';
    state.cache = scanCore(state.query);
    state.lastElapsedMs = state.cache.elapsed;
    state.showPartial = false;
    clearSummarize();
    requestSemantic();
    applyFiltersAndRender();
    dispatchKbEvent('kb:search', { query: state.query });
  }

  function applyFiltersAndRender() {
    if (!state.ready) return;
    if (!state.cache) {
      state.cache = scanCore(state.query);
    }
    var f = { status: state.status, category: state.category, year: state.year };
    var kwItems = filterItems(state.cache.items, f);
    var rawPartials = filterItems(state.cache.partialItems || [], f);
    var partialOnly = !!(state.cache && state.cache.partial);
    var kwFull = partialOnly ? [] : kwItems;
    var keywordPartials = partialOnly ? kwItems : rawPartials;
    var semResults = state.semResults || [];
    var semActive = !!(semUsable() && semResults.length);
    var semMap = {};
    var semList = [];
    if (semActive) {
      for (var i = 0; i < semResults.length; i++) {
        var r = semResults[i];
        var doc = state.docMap[r.docId];
        if (!doc || !matchesFilters(doc, f)) continue;
        var semItem = {
          doc: doc, refHits: [], textHits: 0, titleHits: 0, tier: 3,
          matchedTerms: [], semantic: true, semSnippet: ''
        };
        var rawText = doc.text || '';
        if (typeof r.start === 'number' && typeof r.len === 'number' && r.start >= 0 && r.len > 0) {
          var snip = cleanText(rawText.slice(r.start, r.start + r.len));
          if (snip.length > 180) snip = snip.slice(0, 180) + '…';
          if (snip) semItem.semSnippet = snip;
        }
        semList.push({ rank: i + 1, docId: r.docId, item: semItem });
        semMap[r.docId] = { rank: i + 1, score: r.score };
      }
    }
    state.semActiveMap = semMap;
    state.semMerged = false;
    state.semShown = semList.length;
    if (semActive && semList.length) {
      var merged = [];
      var kwSeen = {};
      for (var k = 0; k < kwFull.length; k++) {
        var kwItem = kwFull[k];
        var kid = kwItem.doc.id;
        kwSeen[kid] = true;
        var sm = semMap[kid];
        merged.push({
          item: kwItem,
          score: 1 / (61 + k) + (sm ? 1 / (60 + sm.rank) : 0),
          kwRank: k + 1,
          semRank: sm ? sm.rank : 0
        });
      }
      for (var s = 0; s < semList.length; s++) {
        var se = semList[s];
        if (kwSeen[se.docId]) continue;
        merged.push({ item: se.item, score: 1 / (60 + se.rank), kwRank: 0, semRank: se.rank });
      }
      merged.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        if (a.kwRank && b.kwRank) return a.kwRank - b.kwRank;
        if (a.kwRank) return -1;
        if (b.kwRank) return 1;
        return a.semRank - b.semRank;
      });
      state.results = [];
      for (var m = 0; m < merged.length; m++) state.results.push(merged[m].item);
      state.totalMatched = state.results.length;
      state.partialResults = keywordPartials;
      state.partialMatched = keywordPartials.length;
      state.semMerged = true;
    } else {
      state.results = kwItems;
      state.totalMatched = kwItems.length;
      state.partialResults = rawPartials;
      state.partialMatched = rawPartials.length;
    }
    renderResults();
    updateSemanticNote();
    notifySummarize();
  }

  function scheduleSearch() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      runSearchNow();
    }, 150);
  }

  function executeFromInput() {
    state.query = els.searchInput.value || '';
    if (!state.ready) return;
    runSearchNow();
  }

  function onFilterChange() {
    state.status = els.filterStatus.value || '';
    state.category = els.filterCategory.value || '';
    state.year = els.filterYear.value || '';
    if (!state.ready) return;
    if ((els.searchInput.value || '') !== state.query) {
      state.query = els.searchInput.value || '';
      runSearchNow();
      return;
    }
    applyFiltersAndRender();
  }

  function setControlsDisabled(disabled) {
    var list = [els.searchBtn, els.filterStatus, els.filterCategory, els.filterYear, els.clearFilters];
    for (var i = 0; i < list.length; i++) {
      if (list[i]) list[i].disabled = !!disabled;
    }
  }

  function bindEvents() {
    els.searchInput.addEventListener('input', function () {
      if (composing) return;
      scheduleSearch();
    });
    els.searchInput.addEventListener('compositionstart', function () { composing = true; });
    els.searchInput.addEventListener('compositionend', function () {
      composing = false;
      scheduleSearch();
    });
    els.searchInput.addEventListener('search', function () {
      if (composing) return;
      scheduleSearch();
    });
    els.searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.keyCode === 13) {
        e.preventDefault();
        if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
        executeFromInput();
        dispatchKbEvent('kb:submit', { query: state.query });
      }
    });
    els.searchBtn.addEventListener('click', function () {
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      executeFromInput();
      dispatchKbEvent('kb:submit', { query: state.query });
      els.searchInput.focus();
    });
    els.filterStatus.addEventListener('change', onFilterChange);
    els.filterCategory.addEventListener('change', onFilterChange);
    els.filterYear.addEventListener('change', onFilterChange);
    els.clearFilters.addEventListener('click', function () {
      state.status = '';
      state.category = '';
      state.year = '';
      els.filterStatus.value = '';
      els.filterCategory.value = '';
      els.filterYear.value = '';
      if (!state.ready) return;
      applyFiltersAndRender();
    });
    if (els.semToggle) els.semToggle.addEventListener('change', onSemToggle);
    els.results.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('[data-partial-toggle]')) {
        e.preventDefault();
        state.showPartial = !state.showPartial;
        applyFiltersAndRender();
        return;
      }
      var item = t.closest('.result-item');
      if (!item) return;
      var chip = t.closest('[data-art]');
      var docId = item.getAttribute('data-doc-id') || '';
      var artKey = '';
      if (chip) artKey = chip.getAttribute('data-art') || '';
      else artKey = item.getAttribute('data-first-art') || '';
      e.preventDefault();
      navigateDoc(docId, artKey || '');
    });
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var chip = t.closest('.chip[data-query]');
      if (!chip) return;
      e.preventDefault();
      var q = chip.getAttribute('data-query') || '';
      els.searchInput.value = q;
      state.query = q;
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      if (!state.ready) return;
      runSearchNow();
      if (state.view === 'search') els.searchInput.focus();
    });
    els.backBtn.addEventListener('click', function () {
      if (location.hash) {
        var base = location.href.replace(/#.*$/, '');
        var cleared = false;
        try {
          if (window.history && typeof history.replaceState === 'function') {
            history.replaceState(null, '', base);
            cleared = true;
          }
        } catch (err) {
          cleared = false;
        }
        if (!cleared) {
          try { location.hash = ''; } catch (err2) { /* 忽略 */ }
        }
      }
      showHome();
    });
    window.addEventListener('hashchange', onHashChange);
  }

  function cacheElements() {
    els.searchInput = document.getElementById('searchInput');
    els.searchBtn = document.getElementById('searchBtn');
    els.filterStatus = document.getElementById('filterStatus');
    els.filterCategory = document.getElementById('filterCategory');
    els.filterYear = document.getElementById('filterYear');
    els.clearFilters = document.getElementById('clearFilters');
    els.results = document.getElementById('results');
    els.resultCount = document.getElementById('resultCount');
    els.viewHome = document.getElementById('viewHome');
    els.viewDoc = document.getElementById('viewDoc');
    els.backBtn = document.getElementById('backBtn');
    els.docTitle = document.getElementById('docTitle');
    els.docMeta = document.getElementById('docMeta');
    els.docBody = document.getElementById('docBody');
    els.docBanner = document.getElementById('docBanner');
    els.subtitle = document.getElementById('subtitle');
    els.footer = document.getElementById('footer');
    els.guide = document.getElementById('guide');
    els.guideStats = document.getElementById('guideStats');
    els.overview = document.getElementById('overview');
    els.semControl = document.getElementById('semControl');
    els.semToggle = document.getElementById('semToggle');
    els.semanticNote = document.getElementById('semanticNote');
  }

  /* ---------- 外网版 AI 钩子（仅 template-online 使用） ---------- */

  function dispatchKbEvent(name, detail) {
    try {
      if (typeof window.CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
      }
    } catch (e) { /* 忽略 */ }
  }

  function clampAnswerText(raw, max) {
    var t = cleanText(raw);
    if (t.length <= max) return t;
    return t.slice(0, max) + '…';
  }

  // 只从现行有效(status==='valid')且有正文命中的文档取命中句，供 AI 回答做唯一上下文来源。
  function buildAnswerSources(query, opts) {
    opts = opts || {};
    var maxSources = parseInt(opts.maxSources, 10);
    if (!(maxSources > 0)) maxSources = 6;
    if (maxSources > 12) maxSources = 12;
    var contextChars = parseInt(opts.contextChars, 10);
    if (!(contextChars > 0)) contextChars = 6000;
    var entryChars = parseInt(opts.entryChars, 10);
    if (!(entryChars > 0)) entryChars = 180;
    var core = scanCore(query);
    var parsed = core.parsed;
    var out = {
      query: String(query == null ? '' : query),
      sources: [],
      totalValid: 0,
      partial: !!core.partial,
      missingTerms: core.missingTerms ? core.missingTerms.slice() : [],
      hasTerms: !!(parsed && parsed.terms && parsed.terms.length),
      refOnly: !!(parsed && (!parsed.terms || !parsed.terms.length) && parsed.refs && parsed.refs.length)
    };
    if (!parsed || parsed.empty || !out.hasTerms) return out;
    var items = core.items || [];
    var maxKinds = 0;
    var i;
    if (out.partial) {
      for (i = 0; i < items.length; i++) {
        var it0 = items[i];
        if (!it0.doc || it0.doc.status !== 'valid' || it0.textHits <= 0) continue;
        var mk = it0.matchedTerms ? it0.matchedTerms.length : 0;
        if (mk > maxKinds) maxKinds = mk;
      }
    }
    var validItems = [];
    for (i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it.doc || it.doc.status !== 'valid' || it.textHits <= 0) continue;
      if (out.partial && maxKinds > 0 && (!it.matchedTerms || it.matchedTerms.length < maxKinds)) continue;
      validItems.push(it);
    }
    out.totalValid = validItems.length;
    var used = 0;
    for (var k = 0; k < validItems.length && out.sources.length < maxSources && used < contextChars; k++) {
      var item = validItems[k];
      var terms = itemTerms(item, parsed);
      if (!terms || !terms.length) continue;
      var refKeys = [];
      if (item.refHits && item.refHits.length) {
        for (var r = 0; r < item.refHits.length; r++) refKeys.push(item.refHits[r].key);
      }
      var cands = collectOverviewSentences(item.doc, terms, refKeys, parsed.plain, 1);
      if (!cands.length) continue;
      var text = clampAnswerText(cands[0].text, entryChars);
      if (!text) continue;
      var artKey = cands[0].artKey || '';
      out.sources.push({
        docId: item.doc.id,
        artKey: artKey,
        title: item.doc.title || '',
        label: overviewArtLabel(item.doc, artKey),
        text: text
      });
      used += text.length;
    }
    return out;
  }

  function exposeAppApi() {
    window.__KB_APP__ = {
      isReady: function () { return !!state.ready; },
      getQuery: function () { return state.query || ''; },
      getDocCount: function () { return state.docCount; },
      getValidCount: function () { return state.validCount; },
      parseQuery: parseQuery,
      scanAll: function (q) { return scanCore(q); },
      buildAnswerSources: buildAnswerSources,
      refreshOverview: refreshOverview,
      navigateDoc: navigateDoc,
      escapeHtml: escapeHtml,
      cleanText: cleanText
    };
  }

  function init() {
    if (/[?&]manage=1(?:&|$)/.test(location.search)) {
      document.documentElement.dataset.kbState = 'manage';
      return;
    }
    cacheElements();
    document.documentElement.dataset.kbState = 'loading';
    window.__KB_DIAG__ = { docCount: 0, search: diagSearch };
    exposeAppApi();
    bindEvents();
    setControlsDisabled(true);

    var meta = window.__KB_META__;
    if (!meta || typeof meta !== 'object') {
      showLoadError('未找到数据描述文件 data/kb-meta.js');
      return;
    }
    applyMeta(meta);

    if (window.__KB_DATA__ && Array.isArray(window.__KB_DATA__.docs)) {
      loadStoreOverlay().then(function (overlay) {
        finishLoad(mergeOverlay(window.__KB_DATA__.docs, overlay), { generatedAt: state.generatedAt, source: state.source });
      }).catch(function (err) {
        showLoadError((err && err.message) ? err.message : String(err));
      });
      return;
    }
    var parts = getParts(meta);
    if (!parts.length) {
      showLoadError('数据描述文件未列出数据分片（parts）');
      return;
    }
    loadParts(parts).then(function () {
      var docs = collectDocs();
      if (!docs || !docs.length) {
        showLoadError('数据分片已加载，但未读到文档；请检查 data/kb-data*.js 是否完整');
        return;
      }
      return loadStoreOverlay().then(function (overlay) {
        finishLoad(mergeOverlay(docs, overlay), { generatedAt: state.generatedAt, source: state.source });
      });
    }).catch(function (err) {
      showLoadError((err && err.message) ? err.message : String(err));
    });
  }

  try {
    init();
  } catch (e) {
    try { showLoadError('初始化失败：' + (e && e.message ? e.message : String(e))); } catch (e2) { /* 忽略 */ }
  }
})();

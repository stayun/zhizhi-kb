(function () {
  'use strict';

  // PDF 本机转 Markdown：只提取文字层（不联网、不加载外部字体/CMap、不依赖页面脚本顺序）。
  // 依赖：vendor/pdfjs/pdf.js + vendor/pdfjs/pdf.worker.js（pdfjs-dist 3.11.174 legacy 构建）。

  var WORKER_REL_PATH = 'vendor/pdfjs/pdf.worker.js';
  var SCRIPT_BASE = resolveScriptBase();
  var WORKER_SRC = SCRIPT_BASE + WORKER_REL_PATH;
  var pdfjsConfigured = false;

  // CJK 部首补充区（U+2E80–U+2EFF）在部分 PDF 字体 ToUnicode 中会替代常用简化字；
  // 康熙部首区（U+2F00–U+2FDF）与兼容汉字区交给逐字符 NFKC 处理。
  var RADICAL_MAP = {
    '\u2E9F': '母',
    '\u2EA0': '民',
    '\u2EC1': '虎',
    '\u2EC4': '西',
    '\u2EC5': '见',
    '\u2EC9': '贝',
    '\u2ECB': '车',
    '\u2ED3': '长',
    '\u2ED4': '门',
    '\u2ED8': '青',
    '\u2ED9': '韦',
    '\u2EDA': '页',
    '\u2EDB': '风',
    '\u2EDC': '飞',
    '\u2EE2': '马',
    '\u2EE3': '骨',
    '\u2EE4': '鬼',
    '\u2EE5': '鱼',
    '\u2EE6': '鸟',
    '\u2EE7': '卤',
    '\u2EE8': '麦',
    '\u2EE9': '黄',
    '\u2EEA': '黾',
    '\u2EEC': '齐',
    '\u2EEE': '齿',
    '\u2EF0': '龙',
    '\u2EF3': '龟'
  };

  function resolveScriptBase() {
    var src = '';
    try {
      if (document.currentScript && document.currentScript.src) src = document.currentScript.src;
      if (!src) {
        var scripts = document.getElementsByTagName('script');
        for (var i = scripts.length - 1; i >= 0; i--) {
          var s = scripts[i] && scripts[i].src ? scripts[i].src : '';
          if (/kb-convert-pdf\.js(?:[?#]|$)/.test(s)) { src = s; break; }
        }
      }
    } catch (e) { /* 回退到页面目录 */ }
    if (src) {
      src = src.replace(/[?#].*$/, '');
      var slash = src.lastIndexOf('/');
      if (slash >= 0) return src.slice(0, slash + 1);
    }
    try {
      var href = String(document.baseURI || (window.location && window.location.href) || '').replace(/[?#].*$/, '');
      var idx = href.lastIndexOf('/');
      if (idx >= 0) return href.slice(0, idx + 1);
    } catch (e2) { /* ignore */ }
    return '';
  }

  function fail(msg, warnings) {
    var e = new Error(msg);
    e.__kb = true;
    if (warnings && warnings.length) e.warnings = warnings.slice();
    return e;
  }

  function getPdfLib() {
    var lib = window.pdfjsLib || null;
    if (!lib || typeof lib.getDocument !== 'function') {
      throw fail('PDF 转换模块未加载（缺少 vendor/pdfjs/pdf.js）');
    }
    if (!pdfjsConfigured) {
      try {
        if (lib.GlobalWorkerOptions) lib.GlobalWorkerOptions.workerSrc = WORKER_SRC;
      } catch (e) { /* 若全局配置不可写，仍尝试 pdf.js 默认回退 */ }
      pdfjsConfigured = true;
    }
    return lib;
  }

  function mapPdfError(err) {
    if (err && err.__kb) return err;
    var name = err && err.name ? String(err.name) : '';
    var msg = err && err.message ? String(err.message) : String(err == null ? '未知错误' : err);
    if (name === 'PasswordException' || /password/i.test(msg)) {
      return fail('该 PDF 已加密，需要密码才能打开，请先解除密码保护后再导入');
    }
    if (name === 'InvalidPDFException' || name === 'FormatError' || /invalid pdf|format error|no \/root|xref|corrupt/i.test(msg)) {
      return fail('PDF 文件已损坏或格式不正确，无法解析');
    }
    if (name === 'MissingPDFException') {
      return fail('PDF 文件缺失或无法读取');
    }
    if (/fake worker|cannot load script|worker/i.test(msg)) {
      return fail('PDF 解析组件加载失败（缺少 vendor/pdfjs/pdf.worker.js 或路径不可访问）');
    }
    return fail('PDF 解析失败：' + (msg || '未知错误'));
  }

  function normalizeCompatText(raw) {
    var s = raw == null ? '' : String(raw);
    if (!s) return '';
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      var code = s.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
        var low = s.charCodeAt(i + 1);
        if (low >= 0xDC00 && low <= 0xDFFF) {
          var cp = (code - 0xD800) * 0x400 + (low - 0xDC00) + 0x10000;
          if (cp >= 0x2F800 && cp <= 0x2FA1F) {
            var pair = ch + s.charAt(i + 1);
            try {
              var pn = pair.normalize('NFKC');
              out += pn || pair;
            } catch (e) { out += pair; }
          } else {
            out += ch + s.charAt(i + 1);
          }
          i++;
          continue;
        }
      }
      if (RADICAL_MAP[ch]) { out += RADICAL_MAP[ch]; continue; }
      if ((code >= 0x2F00 && code <= 0x2FDF) || (code >= 0xF900 && code <= 0xFAFF)) {
        var n = '';
        try { n = ch.normalize('NFKC'); } catch (e2) { n = ''; }
        out += (n && n.length === 1) ? n : ch;
        continue;
      }
      out += ch;
    }
    return out;
  }

  function isCjkChar(ch) {
    if (!ch) return false;
    var c = ch.charCodeAt(0);
    return (c >= 0x3400 && c <= 0x4DBF) || (c >= 0x4E00 && c <= 0x9FFF) ||
      (c >= 0xF900 && c <= 0xFAFF) || (c >= 0x20000 && c <= 0x2FA1F) ||
      (c >= 0x3000 && c <= 0x303F) || (c >= 0xFF00 && c <= 0xFFEF);
  }

  function needsSpace(a, b) {
    if (!a || !b || a === ' ' || b === ' ') return false;
    var asciiA = /[\x21-\x7e]/.test(a);
    var asciiB = /[\x21-\x7e]/.test(b);
    if (asciiA && asciiB) return true;
    return isCjkChar(a) !== isCjkChar(b);
  }

  function itemMeta(it) {
    var t = it && it.transform ? it.transform : null;
    var x = t && t.length >= 6 ? Number(t[4]) : 0;
    var y = t && t.length >= 6 ? Number(t[5]) : 0;
    var size = 0;
    if (t && t.length >= 4) {
      size = Math.sqrt(Number(t[2]) * Number(t[2]) + Number(t[3]) * Number(t[3]));
    }
    if (!size || !isFinite(size)) size = Number(it && it.height) || 0;
    if (!size || !isFinite(size)) size = 10;
    var width = Number(it && it.width);
    if (!isFinite(width)) width = 0;
    return {
      str: it && it.str != null ? String(it.str) : '',
      x: isFinite(x) ? x : 0,
      y: isFinite(y) ? y : 0,
      size: size,
      width: width
    };
  }

  function buildLines(items) {
    var list = [];
    for (var i = 0; i < items.length; i++) {
      var m = itemMeta(items[i]);
      if (!m.str) continue;
      m.idx = i;
      list.push(m);
    }
    list.sort(function (a, b) {
      if (b.y !== a.y) return b.y - a.y;
      if (a.x !== b.x) return a.x - b.x;
      return a.idx - b.idx;
    });

    var lines = [];
    for (var j = 0; j < list.length; j++) {
      var it = list[j];
      var line = lines.length ? lines[lines.length - 1] : null;
      var tol = line ? Math.max(1.5, Math.min(line.size, it.size) * 0.4) : 0;
      if (line && Math.abs(line.y - it.y) <= tol) {
        line.items.push(it);
        if (it.size > line.size) line.size = it.size;
      } else {
        lines.push({ y: it.y, size: it.size, items: [it], text: '' });
      }
    }

    for (var k = 0; k < lines.length; k++) {
      var ln = lines[k];
      ln.items.sort(function (a, b) {
        if (a.x !== b.x) return a.x - b.x;
        return a.idx - b.idx;
      });
      var out = '';
      var prev = null;
      for (var q = 0; q < ln.items.length; q++) {
        var item = ln.items[q];
        var s = normalizeCompatText(item.str);
        if (!s) continue;
        if (!out && !s.replace(/\s+/g, '')) continue;
        if (prev) {
          var gap = item.x - (prev.x + prev.width);
          var refSize = Math.max(prev.size, item.size, 1);
          if (gap > refSize * 0.25 && !/\s$/.test(out) && !/^\s/.test(s)) {
            if (needsSpace(out.charAt(out.length - 1), s.charAt(0))) out += ' ';
          }
        }
        out += s;
        prev = item;
      }
      out = out.replace(/[ \t\u00a0]+/g, ' ').replace(/^ +| +$/g, '');
      ln.text = out;
    }
    return lines;
  }

  function joinLines(lines) {
    var out = '';
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].text;
      if (!t) continue;
      if (!out) { out = t; continue; }
      if (needsSpace(out.charAt(out.length - 1), t.charAt(0))) out += ' ';
      out += t;
    }
    return out;
  }

  function buildParagraphs(lines) {
    var valid = [];
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].text && lines[i].text.replace(/\s+/g, '')) valid.push(lines[i]);
    }
    var paras = [];
    var cur = [];
    var prev = null;
    function flush() {
      if (cur.length) {
        paras.push(joinLines(cur));
        cur = [];
      }
    }
    for (var j = 0; j < valid.length; j++) {
      var ln = valid[j];
      if (prev) {
        var gap = prev.y - ln.y;
        var ref = Math.max(prev.size, ln.size, 1);
        var bigGap = gap > ref * 1.9;
        var newArticle = /^第[0-9零〇一二两三四五六七八九十百千]+条/.test(ln.text);
        if (bigGap || newArticle) flush();
      }
      cur.push(ln);
      prev = ln;
    }
    flush();
    return paras;
  }

  function baseName(filename) {
    var base = String(filename == null ? '' : filename).replace(/\\/g, '/');
    var slash = base.lastIndexOf('/');
    if (slash >= 0) base = base.slice(slash + 1);
    var dot = base.lastIndexOf('.');
    if (dot > 0) base = base.slice(0, dot);
    return base.replace(/^ +| +$/g, '');
  }

  function cleanTitle(raw) {
    var s = normalizeCompatText(raw == null ? '' : String(raw));
    s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').replace(/^ +| +$/g, '');
    if (!s) return '';
    if (/^(untitled|无标题|未命名)$/i.test(s)) return '';
    if (s.length > 200) s = s.slice(0, 200).replace(/ +$/, '');
    return s;
  }

  function extractDocument(doc, filename) {
    var warnings = [];
    var metaTitle = '';
    var pageCount = doc.numPages || 0;
    var pages = [];
    var n;

    var metaPromise = Promise.resolve();
    try {
      metaPromise = doc.getMetadata().then(function (metadata) {
        var infoObj = metadata && metadata.info ? metadata.info : null;
        if (infoObj && infoObj.Title) metaTitle = cleanTitle(String(infoObj.Title));
      }, function () {
        warnings.push('PDF 元数据读取失败，标题已改用文件名');
      });
    } catch (e) {
      warnings.push('PDF 元数据读取失败，标题已改用文件名');
    }

    if (!pageCount) {
      return Promise.reject(fail('PDF 文件已损坏或格式不正确，无法解析'));
    }

    return metaPromise.then(function () {
      var chain = Promise.resolve();
      for (n = 1; n <= pageCount; n++) {
        (function (pageNo) {
          chain = chain.then(function () {
            return doc.getPage(pageNo).then(function (page) {
              return page.getTextContent().then(function (tc) {
                var lines = buildLines(tc && tc.items ? tc.items : []);
                var paras = buildParagraphs(lines);
                var text = paras.join('\n\n').replace(/[ \t]+\n/g, '\n').replace(/^\s+|\s+$/g, '');
                pages.push(text);
                if (!text.replace(/\s+/g, '')) {
                  warnings.push('第 ' + pageNo + ' 页未提取到文字（可能是图片或扫描页）');
                }
              }, function (err) {
                pages.push('');
                warnings.push('第 ' + pageNo + ' 页文字提取失败，已跳过');
                if (err && err.name === 'PasswordException') throw err;
              }).then(function () {
                try { if (page && typeof page.cleanup === 'function') page.cleanup(); } catch (e3) { /* ignore */ }
              }, function (err) {
                try { if (page && typeof page.cleanup === 'function') page.cleanup(); } catch (e3) { /* ignore */ }
                if (err && err.name === 'PasswordException') throw err;
                pages.push('');
                warnings.push('第 ' + pageNo + ' 页文字提取失败，已跳过');
              });
            }, function (err) {
              if (err && err.name === 'PasswordException') throw err;
              pages.push('');
              warnings.push('第 ' + pageNo + ' 页读取失败，已跳过');
            });
          });
        })(n);
      }
      return chain;
    }).then(function () {
      var hasText = false;
      for (var i = 0; i < pages.length; i++) {
        if (pages[i] && pages[i].replace(/\s+/g, '')) { hasText = true; break; }
      }
      if (!hasText) {
        throw fail('该 PDF 未包含可提取的文字层（可能是扫描件或图片型 PDF），请先进行 OCR 识别后再导入', warnings);
      }
      var title = metaTitle || baseName(filename) || 'PDF 文档';
      var parts = ['# ' + title];
      if (pages.length > 1) {
        for (var p = 0; p < pages.length; p++) {
          var head = '## 第 ' + (p + 1) + ' 页';
          parts.push(pages[p] ? head + '\n\n' + pages[p] : head);
        }
      } else {
        parts.push(pages[0] || '');
      }
      var markdown = parts.join('\n\n').replace(/\n{3,}/g, '\n\n').replace(/^\s+|\s+$/g, '') + '\n';
      return { markdown: markdown, warnings: warnings, title: title };
    });
  }

  function convert(filename, bytes) {
    return Promise.resolve().then(function () {
      var lib = getPdfLib();
      var data = bytes;
      if (data && typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) {
        data = new Uint8Array(data);
      }
      if (!data || !data.length) throw fail('文件为空，没有可导入的内容');
      var task;
      try {
        task = lib.getDocument({
          data: data,
          isEvalSupported: false,
          useWorkerFetch: false,
          disableFontFace: true,
          verbosity: 0
        });
      } catch (e) {
        throw mapPdfError(e);
      }
      return task.promise.then(function (doc) {
        return extractDocument(doc, filename).then(function (res) {
          try { doc.destroy(); } catch (e) { /* ignore */ }
          return res;
        }, function (err) {
          try { doc.destroy(); } catch (e) { /* ignore */ }
          throw err;
        });
      }, function (err) {
        try { if (task && typeof task.destroy === 'function') task.destroy(); } catch (e) { /* ignore */ }
        throw mapPdfError(err);
      });
    }).catch(function (err) {
      throw mapPdfError(err);
    });
  }

  window.__KB_CONVERT_PDF__ = { convert: convert };
})();

(function () {
  'use strict';

  // 本机 Office/文本格式转 Markdown：全部在浏览器内同步解析（不联网、不执行文档脚本）。
  // 依赖：window.fflate（vendor/fflate.min.js）仅用于 zip 解压；HTML 用 DOMParser 惰性解析。

  var MAX_ZIP_ENTRIES = 2000;
  var MAX_ZIP_TOTAL = 128 * 1024 * 1024;
  var MAX_ZIP_SINGLE = 48 * 1024 * 1024;
  var MAX_TABLE_ROWS = 3000;
  var MAX_TABLE_COLS = 80;

  // ---------- 基础工具 ----------

  function fail(msg) {
    var e = new Error(msg);
    e.__kb = true;
    return e;
  }

  function isKbError(e) {
    return !!(e && e.__kb);
  }

  function errMsg(e) {
    if (e && typeof e === 'object' && e.message) return String(e.message);
    return String(e == null ? '未知错误' : e);
  }

  function extOf(filename) {
    var base = String(filename == null ? '' : filename).replace(/\\/g, '/');
    var slash = base.lastIndexOf('/');
    if (slash >= 0) base = base.slice(slash + 1);
    var dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
  }

  function baseName(filename) {
    var base = String(filename == null ? '' : filename).replace(/\\/g, '/');
    var slash = base.lastIndexOf('/');
    if (slash >= 0) base = base.slice(slash + 1);
    var dot = base.lastIndexOf('.');
    if (dot > 0) base = base.slice(0, dot);
    return base || '未命名文档';
  }

  function addWarn(list, msg) {
    if (!list || !msg) return;
    for (var i = 0; i < list.length; i++) {
      if (list[i] === msg) return;
    }
    list.push(msg);
  }

  function readU16(b, o) {
    if (o < 0 || o + 1 >= b.length) return 0;
    return b[o] | (b[o + 1] << 8);
  }

  function readU32(b, o) {
    if (o < 0 || o + 3 >= b.length) return 0;
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }

  function repeatStr(s, n) {
    var out = '';
    for (var i = 0; i < n; i++) out += s;
    return out;
  }

  function normNewlines(s) {
    return String(s == null ? '' : s).replace(/\r\n?/g, '\n');
  }

  function stripControl(s) {
    return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  }

  // ---------- 文本解码（UTF-8 / UTF-16 BOM / GB18030） ----------

  function makeDecoder(label, fatal) {
    if (typeof TextDecoder === 'undefined') return null;
    try {
      return fatal ? new TextDecoder(label, { fatal: true }) : new TextDecoder(label);
    } catch (e) {
      return null;
    }
  }

  function tryDecode(label, bytes, fatal) {
    var d = makeDecoder(label, fatal);
    if (!d) return null;
    try {
      return d.decode(bytes);
    } catch (e) {
      return null;
    }
  }

  function decodeUtf8Manual(bytes) {
    var out = '';
    var i = 0;
    while (i < bytes.length) {
      var c = bytes[i++];
      if (c < 0x80) { out += String.fromCharCode(c); continue; }
      var need = 0;
      var cp = 0;
      if ((c & 0xE0) === 0xC0) { need = 1; cp = c & 0x1F; }
      else if ((c & 0xF0) === 0xE0) { need = 2; cp = c & 0x0F; }
      else if ((c & 0xF8) === 0xF0) { need = 3; cp = c & 0x07; }
      else { out += '\uFFFD'; continue; }
      if (i + need > bytes.length) { out += '\uFFFD'; break; }
      var ok = true;
      for (var k = 0; k < need; k++) {
        var b = bytes[i + k];
        if ((b & 0xC0) !== 0x80) { ok = false; break; }
        cp = (cp << 6) | (b & 0x3F);
      }
      if (!ok) { out += '\uFFFD'; continue; }
      i += need;
      if (cp > 0xFFFF) {
        cp -= 0x10000;
        out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
      } else {
        out += String.fromCharCode(cp);
      }
    }
    return out;
  }

  function normEncodingLabel(label) {
    var l = String(label || '').toLowerCase().replace(/[_-]/g, '');
    if (l === 'gbk' || l === 'gb2312' || l === 'gb18030' || l === 'cp936' || l === 'xgbk') return 'gb18030';
    if (l === 'big5' || l === 'big5hkscs' || l === 'cp950') return 'big5';
    if (l === 'utf8') return 'utf-8';
    if (l === 'utf16le') return 'utf-16le';
    if (l === 'utf16be') return 'utf-16be';
    if (/^cp\d+$/.test(l)) return 'windows-' + l.slice(2);
    return String(label || 'utf-8');
  }

  function decodeText(bytes) {
    if (!bytes || !bytes.length) return { text: '', encoding: 'utf-8' };
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      var u8 = tryDecode('utf-8', bytes.subarray(3), true);
      if (u8 == null) u8 = decodeUtf8Manual(bytes.subarray(3));
      return { text: u8, encoding: 'utf-8' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
      var u16le = tryDecode('utf-16le', bytes.subarray(2), false);
      if (u16le == null) {
        // 手写 UTF-16LE 解码兜底
        var s = '';
        for (var i = 2; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
        u16le = s;
      }
      return { text: u16le, encoding: 'utf-16le' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      var u16be = tryDecode('utf-16be', bytes.subarray(2), false);
      if (u16be == null) {
        var s2 = '';
        for (var j = 2; j + 1 < bytes.length; j += 2) s2 += String.fromCharCode((bytes[j] << 8) | bytes[j + 1]);
        u16be = s2;
      }
      return { text: u16be, encoding: 'utf-16be' };
    }
    var u8s = tryDecode('utf-8', bytes, true);
    if (u8s != null) return { text: u8s, encoding: 'utf-8' };
    var gbk = tryDecode('gb18030', bytes, false);
    if (gbk != null) return { text: gbk, encoding: 'gb18030' };
    if (typeof TextDecoder === 'undefined') return { text: decodeUtf8Manual(bytes), encoding: 'utf-8' };
    var loose = tryDecode('utf-8', bytes, false);
    return { text: loose == null ? '' : loose, encoding: 'utf-8' };
  }

  function decodeXmlBytes(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      return decodeText(bytes).text;
    }
    if (bytes.length >= 2 && ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF))) {
      return decodeText(bytes).text;
    }
    var u8 = tryDecode('utf-8', bytes, true);
    if (u8 != null) return u8;
    var head = '';
    var n = Math.min(bytes.length, 300);
    for (var i = 0; i < n; i++) head += String.fromCharCode(bytes[i]);
    var m = /encoding\s*=\s*["']([A-Za-z0-9_\-]+)["']/i.exec(head);
    if (m) {
      var label = normEncodingLabel(m[1]);
      var d = tryDecode(label, bytes, false);
      if (d != null) return d;
    }
    var g = tryDecode('gb18030', bytes, false);
    if (g != null) return g;
    return decodeText(bytes).text;
  }

  // ---------- XML / DOM 辅助 ----------

  function parseXml(bytesOrText, what) {
    var text = typeof bytesOrText === 'string' ? bytesOrText : decodeXmlBytes(bytesOrText);
    if (!text || !text.replace(/^\uFEFF/, '').trim()) throw fail((what || 'XML') + '内容为空');
    var doc;
    try {
      doc = new DOMParser().parseFromString(text, 'application/xml');
    } catch (e) {
      throw fail((what || 'XML') + '解析失败：' + errMsg(e));
    }
    var perr = doc.getElementsByTagName('parsererror');
    if (perr && perr.length) throw fail((what || 'XML') + '内容损坏，无法解析（可能是文件不完整或已损坏）');
    if (!doc.documentElement) throw fail((what || 'XML') + '解析失败（没有根节点）');
    return doc;
  }

  function isEl(node) {
    return !!node && node.nodeType === 1;
  }

  function localOf(node) {
    if (!node) return '';
    if (node.localName) return node.localName;
    var n = node.nodeName || '';
    var c = n.indexOf(':');
    return c >= 0 ? n.slice(c + 1) : n;
  }

  function childEls(el, local) {
    var out = [];
    if (!el) return out;
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (isEl(ch) && localOf(ch) === local) out.push(ch);
    }
    return out;
  }

  function firstChild(el, local) {
    if (!el) return null;
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (isEl(ch) && localOf(ch) === local) return ch;
    }
    return null;
  }

  function descendants(el, local, out) {
    out = out || [];
    if (!el) return out;
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (!isEl(ch)) continue;
      if (localOf(ch) === local) out.push(ch);
      descendants(ch, local, out);
    }
    return out;
  }

  function attrLocal(el, local) {
    if (!el || !el.attributes) return '';
    var a = el.attributes;
    for (var i = 0; i < a.length; i++) {
      var at = a[i];
      if (at.localName === local || at.name === local) return at.value == null ? '' : String(at.value);
    }
    return '';
  }

  // 关系命名空间属性（r:id），避免与同名普通 id 属性（如 p:sldId 的 id）混淆
  function attrRelId(el) {
    if (!el || !el.attributes) return '';
    var a = el.attributes;
    var i;
    for (i = 0; i < a.length; i++) {
      var at = a[i];
      if (at.localName === 'id' && at.namespaceURI && /relationships/.test(at.namespaceURI)) {
        return String(at.value == null ? '' : at.value);
      }
    }
    var direct = el.getAttribute && el.getAttribute('r:id');
    return direct ? String(direct) : '';
  }

  function textOf(el) {
    return el ? String(el.textContent == null ? '' : el.textContent) : '';
  }

  // ---------- Markdown 拼装 ----------

  function escapeCell(s) {
    return String(s == null ? '' : s)
      .replace(/\r\n?/g, '\n')
      .replace(/\|/g, '\\|')
      .replace(/\n/g, '<br>');
  }

  function rowIsEmpty(row) {
    if (!row || !row.length) return true;
    for (var i = 0; i < row.length; i++) {
      if (String(row[i] == null ? '' : row[i]).replace(/\s+/g, '')) return false;
    }
    return true;
  }

  function mdTable(rows, warnings) {
    if (!rows || !rows.length) return '';
    var clean = [];
    var maxCol = 0;
    var i, j;
    for (i = 0; i < rows.length; i++) {
      var src = rows[i] || [];
      var r = [];
      for (j = 0; j < src.length; j++) {
        var v = String(src[j] == null ? '' : src[j]).replace(/\r\n?/g, '\n').trim();
        r.push(v);
        if (r[j]) maxCol = Math.max(maxCol, j + 1);
      }
      clean.push(r);
    }
    while (clean.length && rowIsEmpty(clean[clean.length - 1])) clean.pop();
    if (!clean.length || !maxCol) return '';
    if (clean.length > MAX_TABLE_ROWS) {
      clean = clean.slice(0, MAX_TABLE_ROWS);
      addWarn(warnings, '表格行数过多，仅导入前 ' + MAX_TABLE_ROWS + ' 行');
    }
    if (maxCol > MAX_TABLE_COLS) {
      maxCol = MAX_TABLE_COLS;
      addWarn(warnings, '表格列数过多，仅导入前 ' + MAX_TABLE_COLS + ' 列');
    }
    if (rowIsEmpty(clean[0])) clean.unshift([]);
    var lines = [];
    for (i = 0; i < clean.length; i++) {
      var cells = [];
      for (j = 0; j < maxCol; j++) {
        cells.push(escapeCell(clean[i][j] == null ? '' : clean[i][j]));
      }
      lines.push('| ' + cells.join(' | ') + ' |');
      if (i === 0) {
        var sep = [];
        for (j = 0; j < maxCol; j++) sep.push('---');
        lines.push('| ' + sep.join(' | ') + ' |');
      }
    }
    return lines.join('\n');
  }

  function cleanupMarkdown(md) {
    var s = normNewlines(md);
    s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    s = s.replace(/[ \t]+\n/g, '\n');
    s = s.replace(/\n{3,}/g, '\n\n');
    return s.replace(/^\s+|\s+$/g, '');
  }

  function isListBlock(b) {
    return /^[ \t]*(?:[-*+]|\d+\.)\s/.test(b);
  }

  function joinBlocks(blocks) {
    var out = '';
    var prevList = false;
    for (var i = 0; i < blocks.length; i++) {
      var b = String(blocks[i] == null ? '' : blocks[i]);
      b = b.replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
      if (!isListBlock(b)) b = b.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
      if (!b) continue;
      var list = isListBlock(b);
      if (!out) out = b;
      else if (list && prevList) out += '\n' + b;
      else out += '\n\n' + b;
      prevList = list;
    }
    return cleanupMarkdown(out);
  }

  function titleFromBlocks(blocks) {
    for (var i = 0; i < blocks.length; i++) {
      var m = /^#{1,6}\s+(.+)$/m.exec(String(blocks[i] || ''));
      if (m && m[1].trim()) return m[1].replace(/\s+/g, ' ').trim();
    }
    return '';
  }

  // ---------- ZIP 层（含大小上限校验，防 zip 炸弹） ----------

  function getFflate() {
    var f = null;
    if (typeof window !== 'undefined' && window.fflate) f = window.fflate;
    else if (typeof self !== 'undefined' && self.fflate) f = self.fflate;
    if (!f || typeof f.unzipSync !== 'function') {
      throw fail('压缩包解压模块未加载（缺少 vendor/fflate.min.js）');
    }
    return f;
  }

  function isZip(bytes) {
    if (!bytes || bytes.length < 4) return false;
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4B) return false;
    return (bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08);
  }

  function isOle(bytes) {
    if (!bytes || bytes.length < 8) return false;
    return bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0 &&
      bytes[4] === 0xA1 && bytes[5] === 0xB1 && bytes[6] === 0x1A && bytes[7] === 0xE1;
  }

  function isRtfText(bytes) {
    var i = 0;
    while (i < bytes.length && i < 64) {
      var c = bytes[i];
      if (c === 0x20 || c === 0x09 || c === 0x0D || c === 0x0A) { i++; continue; }
      break;
    }
    return bytes.length - i >= 5 &&
      bytes[i] === 0x7B && bytes[i + 1] === 0x5C &&
      bytes[i + 2] === 0x72 && bytes[i + 3] === 0x74 && bytes[i + 4] === 0x66;
  }

  function normZipName(name) {
    var s = String(name || '').replace(/\\/g, '/');
    while (s.indexOf('./') === 0) s = s.slice(2);
    return s;
  }

  function normPath(p) {
    var parts = String(p || '').replace(/\\/g, '/').split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') { if (out.length) out.pop(); continue; }
      out.push(seg);
    }
    return out.join('/');
  }

  function resolveZipPath(baseDir, target) {
    var t = String(target || '').replace(/\\/g, '/');
    if (t.charAt(0) === '/') return normPath(t);
    return normPath(baseDir + '/' + t);
  }

  function buildZipInfo(bytes, label) {
    var l = bytes.length;
    if (l < 22) throw fail((label || '压缩包') + '已损坏（文件过小，不是有效的 ZIP）');
    var e = l - 22;
    var minE = Math.max(0, l - 65557);
    while (e >= minE) {
      if (readU32(bytes, e) === 0x06054b50) break;
      e--;
    }
    if (e < minE) throw fail((label || '压缩包') + '已损坏或不是有效的 ZIP 格式（未找到目录结构）');
    var count = readU16(bytes, e + 10);
    var cdSize = readU32(bytes, e + 12);
    var cdOff = readU32(bytes, e + 16);
    if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) {
      throw fail((label || '压缩包') + '使用了 ZIP64 格式或体积过大，暂不支持');
    }
    if (cdOff + cdSize > l || cdOff + 4 > l) {
      throw fail((label || '压缩包') + '已损坏（目录偏移越界）');
    }
    if (count > MAX_ZIP_ENTRIES) {
      throw fail('压缩包内文件数量异常（超过 ' + MAX_ZIP_ENTRIES + ' 个），已中止处理');
    }
    var entries = [];
    var p = cdOff;
    var totalUsize = 0;
    var encrypted = false;
    for (var i = 0; i < count; i++) {
      if (p + 46 > l || readU32(bytes, p) !== 0x02014b50) {
        throw fail((label || '压缩包') + '已损坏（ZIP 目录项结构异常）');
      }
      var flags = readU16(bytes, p + 8);
      var method = readU16(bytes, p + 10);
      var csize = readU32(bytes, p + 20);
      var usize = readU32(bytes, p + 24);
      var nameLen = readU16(bytes, p + 28);
      var extraLen = readU16(bytes, p + 30);
      var commentLen = readU16(bytes, p + 32);
      if (flags & 0x0001) encrypted = true;
      if (csize === 0xFFFFFFFF || usize === 0xFFFFFFFF) {
        throw fail((label || '压缩包') + '使用了 ZIP64 格式或体积过大，暂不支持');
      }
      if (p + 46 + nameLen > l) throw fail((label || '压缩包') + '已损坏（文件名越界）');
      var nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
      var name = tryDecode('utf-8', nameBytes, false);
      if (name == null) {
        var sb = '';
        for (var q = 0; q < nameBytes.length; q++) sb += String.fromCharCode(nameBytes[q]);
        name = sb;
      }
      var nm = normZipName(name);
      if (usize > MAX_ZIP_SINGLE) {
        throw fail('压缩包内存在过大的文件（"' + nm + '" 解压后超过 ' + Math.floor(MAX_ZIP_SINGLE / 1048576) + 'MB 安全上限），已中止处理');
      }
      totalUsize += usize;
      if (totalUsize > MAX_ZIP_TOTAL) {
        throw fail('压缩包解压后总大小超过安全上限（' + Math.floor(MAX_ZIP_TOTAL / 1048576) + 'MB），已中止处理（可能是异常压缩包）');
      }
      entries.push({
        name: nm,
        nameLower: nm.toLowerCase(),
        flags: flags,
        method: method,
        csize: csize,
        usize: usize
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (encrypted) {
      throw fail('压缩包已加密（受密码保护），请先解除密码后再导入');
    }
    var byLower = {};
    for (var k = 0; k < entries.length; k++) {
      if (!byLower[entries[k].nameLower]) byLower[entries[k].nameLower] = entries[k].name;
    }
    return {
      entries: entries,
      byLower: byLower,
      has: function (name) { return !!byLower[String(name || '').toLowerCase()]; },
      find: function (re) {
        var out = [];
        for (var z = 0; z < entries.length; z++) {
          if (re.test(entries[z].nameLower)) out.push(entries[z].name);
        }
        return out;
      }
    };
  }

  function unzipSelected(bytes, info, wantFn) {
    var wanted = {};
    var names = [];
    var i;
    for (i = 0; i < info.entries.length; i++) {
      var e = info.entries[i];
      if (wantFn(e.nameLower, e)) {
        wanted[e.nameLower] = e.name;
        names.push(e.nameLower);
      }
    }
    var out = {};
    if (!names.length) return out;
    var fflateLib = getFflate();
    var files;
    try {
      files = fflateLib.unzipSync(bytes, {
        filter: function (f) {
          return !!wanted[normZipName(f.name).toLowerCase()];
        }
      });
    } catch (e2) {
      if (isKbError(e2)) throw e2;
      throw fail('压缩包解压失败（文件可能已损坏）：' + errMsg(e2));
    }
    var total = 0;
    for (var k in files) {
      if (!Object.prototype.hasOwnProperty.call(files, k)) continue;
      var key = normZipName(k).toLowerCase();
      var data = files[k];
      if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
      if (data.length > MAX_ZIP_SINGLE) {
        throw fail('压缩包内文件解压后超过安全上限（' + Math.floor(MAX_ZIP_SINGLE / 1048576) + 'MB），已中止处理');
      }
      total += data.length;
      if (total > MAX_ZIP_TOTAL) {
        throw fail('压缩包解压后总大小超过安全上限（' + Math.floor(MAX_ZIP_TOTAL / 1048576) + 'MB），已中止处理');
      }
      out[key] = data;
    }
    return out;
  }

  function zipText(files, lowerName) {
    var b = files[String(lowerName).toLowerCase()];
    return b ? decodeXmlBytes(b) : '';
  }

  // ---------- CSV ----------

  function detectDelimiter(text) {
    var line = '';
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (ch === '\n' || ch === '\r') break;
      line += ch;
    }
    var counts = { ',': 0, ';': 0, '\t': 0 };
    var inQ = false;
    for (var j = 0; j < line.length; j++) {
      var c = line.charAt(j);
      if (c === '"') { inQ = !inQ; continue; }
      if (inQ) continue;
      if (c === ',' || c === ';' || c === '\t') counts[c]++;
    }
    if (counts['\t'] > counts[','] && counts['\t'] > counts[';']) return '\t';
    if (counts[';'] > counts[',']) return ';';
    return ',';
  }

  function parseCsv(text, delim) {
    var rows = [];
    var row = [];
    var cell = '';
    var inQ = false;
    var i = 0;
    var n = text.length;
    var quotedCell = false;
    while (i < n) {
      var c = text.charAt(i);
      if (inQ) {
        if (c === '"') {
          if (i + 1 < n && text.charAt(i + 1) === '"') { cell += '"'; i += 2; continue; }
          inQ = false; i++; continue;
        }
        cell += c; i++; continue;
      }
      if (c === '"' && cell === '') { inQ = true; quotedCell = true; i++; continue; }
      if (c === delim) {
        row.push(quotedCell ? cell : cell.trim());
        cell = ''; quotedCell = false; i++; continue;
      }
      if (c === '\r' || c === '\n') {
        if (c === '\r' && i + 1 < n && text.charAt(i + 1) === '\n') i++;
        row.push(quotedCell ? cell : cell.trim());
        rows.push(row);
        row = []; cell = ''; quotedCell = false; i++;
        continue;
      }
      cell += c; i++;
    }
    if (cell !== '' || quotedCell || row.length) {
      row.push(quotedCell ? cell : cell.trim());
      rows.push(row);
    }
    // 去掉末尾完全空白的行
    while (rows.length && rowIsEmpty(rows[rows.length - 1])) rows.pop();
    return rows;
  }

  function convertCsv(bytes, ctx) {
    var res = decodeText(bytes);
    var text = normNewlines(res.text).replace(/^\uFEFF/, '');
    if (!text.trim()) throw fail('CSV 文件为空，没有可导入的内容');
    var delim = detectDelimiter(text);
    var rows = parseCsv(text, delim);
    if (!rows.length) throw fail('CSV 文件为空，没有可导入的内容');
    var table = mdTable(rows, ctx.warnings);
    if (!table) throw fail('CSV 文件为空，没有可导入的内容');
    return { markdown: table, title: baseName(ctx.filename) };
  }

  // ---------- HTML（DOMParser 惰性解析，绝不执行脚本） ----------

  function safeHref(h) {
    var s = String(h || '').trim();
    if (!s) return '';
    if (/^javascript:/i.test(s) || /^vbscript:/i.test(s) || /^data:/i.test(s)) return '';
    return s.replace(/[)\s]/g, function (c) { return encodeURIComponent(c); });
  }

  function htmlInline(node) {
    var out = '';
    var kids = node.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (ch.nodeType === 3) { out += String(ch.nodeValue == null ? '' : ch.nodeValue).replace(/[\r\n\t ]+/g, ' '); continue; }
      if (ch.nodeType !== 1) continue;
      var ln = (ch.localName || ch.nodeName || '').toLowerCase();
      if (ln === 'script' || ln === 'style' || ln === 'noscript' || ln === 'template') continue;
      if (ln === 'br') { out += '\u0001'; continue; }
      if (ln === 'img') {
        var alt = ch.getAttribute('alt');
        if (alt) out += alt;
        continue;
      }
      if (ln === 'strong' || ln === 'b') {
        var tb = htmlInline(ch);
        out += tb.replace(/\s+/g, ' ').trim() ? '**' + tb + '**' : tb;
        continue;
      }
      if (ln === 'em' || ln === 'i') {
        var ti = htmlInline(ch);
        out += ti.replace(/\s+/g, ' ').trim() ? '*' + ti + '*' : ti;
        continue;
      }
      if (ln === 'code' || ln === 'kbd' || ln === 'tt' || ln === 'samp') {
        var tc = htmlInline(ch);
        if (!tc) continue;
        if (tc.indexOf('`') >= 0) out += tc;
        else out += '`' + tc + '`';
        continue;
      }
      if (ln === 'a') {
        var href = safeHref(ch.getAttribute('href'));
        var ta = htmlInline(ch);
        if (href && ta.replace(/\s+/g, ' ').trim()) out += '[' + ta + '](' + href + ')';
        else out += ta;
        continue;
      }
      if (ln === 'input' || ln === 'select' || ln === 'textarea' || ln === 'button') continue;
      out += htmlInline(ch);
    }
    return out;
  }

  function htmlNorm(s) {
    return String(s || '')
      .replace(/\u00A0/g, ' ')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\u0001 */g, '\n')
      .replace(/ *\n */g, '\n')
      .replace(/ {2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\s+|\s+$/g, '');
  }

  function htmlCellText(cell) {
    return htmlNorm(htmlInline(cell)).replace(/\n/g, '<br>');
  }

  function htmlTableRows(tbl) {
    var rows = [];
    var trs = descendants(tbl, 'tr');
    for (var i = 0; i < trs.length; i++) {
      var tr = trs[i];
      // 跳过嵌套表格里的行：只取最近表格为当前 tbl 的行
      var anc = tr.parentNode;
      var nested = false;
      while (anc && anc !== tbl) {
        if ((anc.localName || anc.nodeName || '').toLowerCase() === 'table') { nested = true; break; }
        anc = anc.parentNode;
      }
      if (nested) continue;
      var cells = [];
      var kids = tr.childNodes;
      for (var j = 0; j < kids.length; j++) {
        var td = kids[j];
        if (!isEl(td)) continue;
        var ln = (td.localName || td.nodeName || '').toLowerCase();
        if (ln !== 'td' && ln !== 'th') continue;
        var span = parseInt(td.getAttribute('colspan') || '1', 10);
        if (!(span >= 1)) span = 1;
        if (span > 30) span = 30;
        var txt = htmlCellText(td);
        cells.push(txt);
        for (var k = 1; k < span; k++) cells.push('');
      }
      if (cells.length) rows.push(cells);
    }
    return rows;
  }

  function htmlList(el, ordered, depth, out, warnings) {
    var liEls = childEls(el, 'li');
    var idx = 0;
    for (var i = 0; i < liEls.length; i++) {
      var li = liEls[i];
      idx++;
      var indent = repeatStr('  ', Math.min(depth, 4));
      var marker = ordered ? (idx + '. ') : '- ';
      var textParts = [];
      var inlineBuf = '';
      var nestedLists = [];
      var kids = li.childNodes;
      var j;
      function flushInline() {
        var t = htmlNorm(inlineBuf);
        inlineBuf = '';
        if (t) textParts.push(t);
      }
      for (j = 0; j < kids.length; j++) {
        var ch = kids[j];
        if (ch.nodeType === 3) { inlineBuf += String(ch.nodeValue == null ? '' : ch.nodeValue).replace(/[\r\n\t ]+/g, ' '); continue; }
        if (!isEl(ch)) continue;
        var ln = (ch.localName || ch.nodeName || '').toLowerCase();
        if (ln === 'ul' || ln === 'ol') { flushInline(); nestedLists.push(ch); continue; }
        if (ln === 'p' || ln === 'div' || ln === 'pre' || ln === 'blockquote' || ln === 'table' || /^h[1-6]$/.test(ln)) {
          flushInline();
          var bt = ln === 'table' ? '' : htmlNorm(htmlInline(ch));
          if (bt) textParts.push(bt);
          if (ln === 'table') {
            var trs = htmlTableRows(ch);
            var tblMd = mdTable(trs, warnings);
            if (tblMd) textParts.push(tblMd);
          }
          continue;
        }
        if (ln === 'script' || ln === 'style' || ln === 'template' || ln === 'noscript') continue;
        inlineBuf += htmlInline(ch);
      }
      flushInline();
      var body = textParts.join('\n');
      var firstLine = body.split('\n')[0] || '';
      out.push(indent + marker + firstLine);
      for (j = 1; j < body.split('\n').length; j++) {
        var restLine = body.split('\n')[j];
        if (restLine.trim()) out.push(indent + '  ' + restLine);
      }
      for (j = 0; j < nestedLists.length; j++) {
        var nln = (nestedLists[j].localName || nestedLists[j].nodeName || '').toLowerCase();
        htmlList(nestedLists[j], nln === 'ol', depth + 1, out, warnings);
      }
    }
  }

  function htmlWalk(el, out, warnings, depth) {
    var inlineBuf = '';
    function flushInline() {
      var t = htmlNorm(inlineBuf);
      inlineBuf = '';
      if (t) out.push(t);
    }
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (ch.nodeType === 3) { inlineBuf += String(ch.nodeValue == null ? '' : ch.nodeValue).replace(/[\r\n\t ]+/g, ' '); continue; }
      if (ch.nodeType !== 1) continue;
      var ln = (ch.localName || ch.nodeName || '').toLowerCase();
      if (ln === 'script' || ln === 'style' || ln === 'noscript' || ln === 'template' ||
        ln === 'head' || ln === 'title' || ln === 'meta' || ln === 'link' ||
        ln === 'svg' || ln === 'iframe' || ln === 'canvas' || ln === 'object' || ln === 'embed' || ln === 'map') {
        continue;
      }
      if (/^h[1-6]$/.test(ln)) {
        flushInline();
        var level = parseInt(ln.charAt(1), 10);
        var ht = htmlNorm(htmlInline(ch)).replace(/\n+/g, ' ');
        if (ht) out.push(repeatStr('#', level) + ' ' + ht);
        continue;
      }
      if (ln === 'p') {
        flushInline();
        var pt = htmlNorm(htmlInline(ch));
        if (pt) out.push(pt);
        continue;
      }
      if (ln === 'ul' || ln === 'ol') {
        flushInline();
        htmlList(ch, ln === 'ol', depth, out, warnings);
        continue;
      }
      if (ln === 'table') {
        flushInline();
        var rows = htmlTableRows(ch);
        var md = mdTable(rows, warnings);
        if (md) out.push(md);
        continue;
      }
      if (ln === 'blockquote') {
        flushInline();
        var inner = [];
        htmlWalk(ch, inner, warnings, depth);
        var joined = joinBlocks(inner);
        if (joined) out.push(joined.split('\n').map(function (l) { return '> ' + l; }).join('\n'));
        continue;
      }
      if (ln === 'pre') {
        flushInline();
        var code = String(ch.textContent == null ? '' : ch.textContent).replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
        if (code) out.push('```\n' + code + '\n```');
        continue;
      }
      if (ln === 'hr') { flushInline(); out.push('---'); continue; }
      if (ln === 'div' || ln === 'section' || ln === 'article' || ln === 'main' || ln === 'header' ||
        ln === 'footer' || ln === 'aside' || ln === 'nav' || ln === 'form' || ln === 'fieldset' ||
        ln === 'details' || ln === 'summary' || ln === 'figure' || ln === 'figcaption' ||
        ln === 'address' || ln === 'center' || ln === 'dl' || ln === 'dt' || ln === 'dd') {
        flushInline();
        if (ln === 'dt' || ln === 'dd') {
          var dt = htmlNorm(htmlInline(ch));
          if (dt) out.push(ln === 'dt' ? '**' + dt + '**' : '- ' + dt);
        } else {
          htmlWalk(ch, out, warnings, depth);
        }
        continue;
      }
      if (ln === 'br') { inlineBuf += '\n'; continue; }
      inlineBuf += htmlInline(ch);
    }
    flushInline();
  }

  function convertHtml(bytes, ctx) {
    var res = decodeText(bytes);
    var html = res.text.replace(/^\uFEFF/, '');
    if (!html.trim()) throw fail('HTML 文件为空，没有可导入的内容');
    var doc;
    try {
      // DOMParser('text/html') 生成惰性文档：不执行脚本、不加载外部资源
      doc = new DOMParser().parseFromString(html, 'text/html');
    } catch (e) {
      throw fail('HTML 解析失败：' + errMsg(e));
    }
    if (!doc) throw fail('HTML 解析失败');
    var title = doc.title ? String(doc.title).replace(/\s+/g, ' ').trim() : '';
    var root = doc.body || doc.documentElement;
    if (!root) throw fail('HTML 文件没有可提取的内容');
    var blocks = [];
    htmlWalk(root, blocks, ctx.warnings, 0);
    var md = joinBlocks(blocks);
    if (!md) throw fail('未从 HTML 文档中提取到文字内容');
    return { markdown: md, title: title || titleFromBlocks(blocks) || baseName(ctx.filename) };
  }

  // ---------- DOCX / DOCM / DOTX（OOXML） ----------

  function parseStylesXml(xmlBytes) {
    var map = {};
    if (!xmlBytes) return map;
    try {
      var doc = parseXml(xmlBytes, 'Word 样式表');
      var styles = descendants(doc, 'style');
      for (var i = 0; i < styles.length; i++) {
        var st = styles[i];
        var id = attrLocal(st, 'styleId');
        if (!id) continue;
        var nameEl = firstChild(st, 'name');
        var basedEl = firstChild(st, 'basedOn');
        map[id.toLowerCase()] = {
          id: id,
          idLower: id.toLowerCase(),
          name: nameEl ? attrLocal(nameEl, 'val') : '',
          nameLower: (nameEl ? attrLocal(nameEl, 'val') : '').toLowerCase(),
          basedOn: basedEl ? attrLocal(basedEl, 'val') : ''
        };
      }
    } catch (e) {
      // 样式表损坏不致命，退化为按 styleId 猜测标题
    }
    return map;
  }

  function headingLevelFromName(s) {
    var low = String(s || '').toLowerCase().replace(/\s+/g, '');
    var m = /^(?:heading|标题|標題)([1-9])/.exec(low);
    if (m) return parseInt(m[1], 10);
    if (low === 'title' || low === '标题' || low === '標題' || low === '題名') return 1;
    return 0;
  }

  function styleHeadingLevel(styleId, styles, depth) {
    depth = depth || 0;
    if (!styleId || depth > 8) return 0;
    var key = String(styleId).toLowerCase();
    var st = styles[key];
    if (st) {
      var lv = headingLevelFromName(st.nameLower) || headingLevelFromName(st.idLower);
      if (lv) return lv;
      if (st.basedOn) return styleHeadingLevel(st.basedOn, styles, depth + 1);
      return 0;
    }
    return headingLevelFromName(key);
  }

  function parseNumberingXml(xmlBytes) {
    var numToAbs = {};
    var absFmt = {};
    if (!xmlBytes) return { isOrdered: function () { return false; } };
    try {
      var doc = parseXml(xmlBytes, 'Word 编号定义');
      var nums = descendants(doc, 'num');
      var i;
      for (i = 0; i < nums.length; i++) {
        var nid = attrLocal(nums[i], 'numId');
        var absEl = firstChild(nums[i], 'abstractNumId');
        if (nid != null && absEl) numToAbs[String(nid)] = attrLocal(absEl, 'val');
      }
      var absList = descendants(doc, 'abstractNum');
      for (i = 0; i < absList.length; i++) {
        var aid = attrLocal(absList[i], 'abstractNumId');
        var lvls = childEls(absList[i], 'lvl');
        for (var j = 0; j < lvls.length; j++) {
          var ilvl = attrLocal(lvls[j], 'ilvl') || '0';
          var fmtEl = firstChild(lvls[j], 'numFmt');
          var fmt = fmtEl ? attrLocal(fmtEl, 'val') : '';
          absFmt[aid + ':' + ilvl] = fmt;
        }
      }
    } catch (e) {
      // 编号定义损坏时退化为无序列表
    }
    return {
      isOrdered: function (numId, ilvl) {
        var abs = numToAbs[String(numId)];
        if (abs == null) return false;
        var fmt = absFmt[abs + ':' + String(ilvl || 0)];
        if (!fmt) return false;
        return fmt !== 'bullet' && fmt !== 'none';
      }
    };
  }

  function parseRelsXml(xmlBytes) {
    var map = {};
    if (!xmlBytes) return map;
    try {
      var doc = parseXml(xmlBytes, '关系表');
      var rels = descendants(doc, 'Relationship');
      for (var i = 0; i < rels.length; i++) {
        var id = attrLocal(rels[i], 'Id');
        var target = attrLocal(rels[i], 'Target');
        if (id && target) map[id] = target;
      }
    } catch (e) { /* ignore */ }
    return map;
  }

  function docxRunText(el, rctx) {
    var out = '';
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (ch.nodeType === 3) continue;
      if (ch.nodeType !== 1) continue;
      var ln = localOf(ch);
      if (ln === 'del' || ln === 'moveFrom' || ln === 'instrText' || ln === 'delText' ||
        ln === 'commentReference' || ln === 'annotationRef' || ln === 'softHyphen' || ln === 'fallback') {
        continue;
      }
      if (ln === 'footnoteReference' || ln === 'endnoteReference') {
        if (rctx) rctx.notes = true;
        continue;
      }
      if (ln === 't') { out += textOf(ch); continue; }
      if (ln === 'tab') { out += '\t'; continue; }
      if (ln === 'br' || ln === 'cr') { out += '\n'; continue; }
      if (ln === 'noBreakHyphen') { out += '-'; continue; }
      if (ln === 'drawing' || ln === 'pict' || ln === 'object') {
        if (rctx) rctx.media = true;
        continue;
      }
      if (ln === 'hyperlink') {
        var inner = docxRunText(ch, rctx);
        var rid = attrRelId(ch);
        var target = rid && rctx && rctx.rels ? rctx.rels[rid] : '';
        if (target && inner.trim()) {
          out += '[' + inner + '](' + target.replace(/\s+/g, '%20') + ')';
        } else {
          out += inner;
        }
        continue;
      }
      out += docxRunText(ch, rctx);
    }
    return out;
  }

  function docxCellText(tc, rctx) {
    var parts = [];
    var kids = tc.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (!isEl(ch)) continue;
      var ln = localOf(ch);
      if (ln === 'p') {
        var t = docxRunText(ch, rctx).replace(/\n+/g, ' ').trim();
        if (t) parts.push(t);
      } else if (ln === 'tbl') {
        var rows = docxTableRows(ch, rctx);
        for (var r = 0; r < rows.length; r++) {
          var cs = [];
          for (var c = 0; c < rows[r].length; c++) if (rows[r][c]) cs.push(rows[r][c]);
          if (cs.length) parts.push(cs.join(' '));
        }
      } else if (ln === 'sdt') {
        var content = firstChild(ch, 'sdtContent');
        if (content) parts.push(docxCellText(content, rctx));
      } else if (ln === 'tcPr' || ln === 'bookmarkStart' || ln === 'bookmarkEnd') {
        continue;
      }
    }
    return parts.join('<br>').replace(/<br><br>/g, '<br>');
  }

  function docxTableRows(tbl, rctx) {
    var rows = [];
    function collectTr(container) {
      var kids = container.childNodes;
      for (var i = 0; i < kids.length; i++) {
        var ch = kids[i];
        if (!isEl(ch)) continue;
        var ln = localOf(ch);
        if (ln === 'tr') {
          var cells = [];
          var cellContainers = [];
          var tkids = ch.childNodes;
          for (var j = 0; j < tkids.length; j++) {
            var tc = tkids[j];
            if (!isEl(tc)) continue;
            var tln = localOf(tc);
            if (tln === 'tc') cellContainers.push(tc);
            else if (tln === 'sdt') {
              var sc = firstChild(tc, 'sdtContent');
              if (sc) {
                var innerTcs = childEls(sc, 'tc');
                for (var q = 0; q < innerTcs.length; q++) cellContainers.push(innerTcs[q]);
              }
            }
          }
          for (var k = 0; k < cellContainers.length; k++) {
            var tcEl = cellContainers[k];
            var txt = docxCellText(tcEl, rctx);
            var span = 1;
            var tcPr = firstChild(tcEl, 'tcPr');
            if (tcPr) {
              var gs = firstChild(tcPr, 'gridSpan');
              if (gs) span = parseInt(attrLocal(gs, 'val'), 10) || 1;
            }
            if (span < 1) span = 1;
            if (span > 30) span = 30;
            cells.push(txt);
            for (var s = 1; s < span; s++) cells.push('');
          }
          rows.push(cells);
        } else if (ln === 'sdt') {
          var content = firstChild(ch, 'sdtContent');
          if (content) collectTr(content);
        } else if (ln === 'customXml' || ln === 'ins' || ln === 'tbl') {
          if (ln !== 'tbl') collectTr(ch);
        }
      }
    }
    collectTr(tbl);
    return rows;
  }

  function docxParagraphBlock(p, ctx, rctx, styles, numbering, nstate) {
    var pPr = firstChild(p, 'pPr');
    var styleId = '';
    var numId = '';
    var ilvl = 0;
    var outline = -1;
    if (pPr) {
      var pStyle = firstChild(pPr, 'pStyle');
      if (pStyle) styleId = attrLocal(pStyle, 'val');
      var numPr = firstChild(pPr, 'numPr');
      if (numPr) {
        var numIdEl = firstChild(numPr, 'numId');
        var ilvlEl = firstChild(numPr, 'ilvl');
        if (numIdEl) numId = attrLocal(numIdEl, 'val');
        if (ilvlEl) ilvl = parseInt(attrLocal(ilvlEl, 'val'), 10) || 0;
      }
      var olEl = firstChild(pPr, 'outlineLvl');
      if (olEl) {
        var ov = parseInt(attrLocal(olEl, 'val'), 10);
        if (ov >= 0 && ov <= 8) outline = ov;
      }
    }
    var level = 0;
    if (outline >= 0) level = outline + 1;
    else if (styleId) level = styleHeadingLevel(styleId, styles, 0);
    var text = docxRunText(p, rctx);
    if (!text.replace(/\s+/g, '')) return '';
    if (level) {
      var ht = text.replace(/\s+/g, ' ').trim();
      return repeatStr('#', Math.min(level, 6)) + ' ' + ht;
    }
    var out = text.replace(/[ \t]+$/gm, '').replace(/^\s+|\s+$/g, '');
    if (numId && numId !== '0') {
      var indent = repeatStr('  ', Math.min(ilvl, 4));
      var ordered = numbering.isOrdered(numId, ilvl);
      var marker = '- ';
      if (ordered) {
        var key = numId + ':' + ilvl;
        var n = (nstate.counters[key] || 0) + 1;
        nstate.counters[key] = n;
        var prefixKey = numId + ':';
        for (var k in nstate.counters) {
          if (Object.prototype.hasOwnProperty.call(nstate.counters, k) && k !== key && k.indexOf(prefixKey) === 0) {
            var lv = parseInt(k.slice(prefixKey.length), 10);
            if (lv > ilvl) delete nstate.counters[k];
          }
        }
        marker = n + '. ';
      }
      out = indent + marker + out.replace(/\n/g, '\n' + indent + '  ');
    } else if (nstate) {
      nstate.counters = {};
    }
    return out;
  }

  function walkDocxBlocks(container, blocks, ctx, rctx, styles, numbering, nstate) {
    var kids = container.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (!isEl(ch)) continue;
      var ln = localOf(ch);
      if (ln === 'p') {
        var b = docxParagraphBlock(ch, ctx, rctx, styles, numbering, nstate);
        if (b) blocks.push(b);
      } else if (ln === 'tbl') {
        var rows = docxTableRows(ch, rctx);
        var md = mdTable(rows, ctx.warnings);
        if (md) blocks.push(md);
        if (nstate) nstate.counters = {};
      } else if (ln === 'sdt') {
        var content = firstChild(ch, 'sdtContent');
        if (content) walkDocxBlocks(content, blocks, ctx, rctx, styles, numbering, nstate);
      } else if (ln === 'sectPr' || ln === 'tcPr' || ln === 'tblPr' || ln === 'trPr') {
        continue;
      } else if (ln === 'customXml' || ln === 'ins' || ln === 'smartTag') {
        walkDocxBlocks(ch, blocks, ctx, rctx, styles, numbering, nstate);
      }
    }
  }

  function convertDocx(bytes, ctx) {
    if (isOle(bytes)) {
      throw fail('文档已加密（受密码保护），请先解除密码后再导入');
    }
    if (isRtfText(bytes)) {
      addWarn(ctx.warnings, '文件扩展名为 Word 文档，但内容为 RTF 文本，已按 RTF 解析');
      return convertRtf(bytes, ctx);
    }
    if (!isZip(bytes)) {
      throw fail('不是有效的 Word 文档（文件内容不是 ZIP/OOXML 格式），可能已损坏或扩展名不符');
    }
    var info = buildZipInfo(bytes, 'Word 文档');
    if (!info.has('word/document.xml')) {
      throw fail('不是有效的 Word 文档（缺少 word/document.xml），可能已损坏或扩展名不符');
    }
    var hasHeader = info.find(/^word\/(header|footer)\d*\.xml$/);
    if (hasHeader.length) addWarn(ctx.warnings, '文档中的页眉/页脚内容未导入');
    var hasMedia = info.find(/^word\/media\//);
    if (hasMedia.length) addWarn(ctx.warnings, '文档中的图片/媒体未转换为文本，已忽略');
    var files = unzipSelected(bytes, info, function (nm) {
      return nm === 'word/document.xml' || nm === 'word/styles.xml' ||
        nm === 'word/numbering.xml' || nm === 'word/_rels/document.xml.rels' ||
        nm === 'docprops/core.xml';
    });
    var docBytes = files['word/document.xml'];
    if (!docBytes) throw fail('Word 文档内容缺失（无法读取 word/document.xml）');
    var doc;
    try {
      doc = parseXml(docBytes, 'Word 正文');
    } catch (e) {
      if (isKbError(e)) throw e;
      throw fail('Word 正文解析失败（文件可能已损坏）');
    }
    var styles = parseStylesXml(files['word/styles.xml']);
    var numbering = parseNumberingXml(files['word/numbering.xml']);
    var rels = parseRelsXml(files['word/_rels/document.xml.rels']);
    var root = doc.documentElement;
    var body = firstChild(root, 'body');
    if (!body) body = root;
    var blocks = [];
    var rctx = { media: false, notes: false, rels: rels };
    var nstate = { counters: {} };
    walkDocxBlocks(body, blocks, ctx, rctx, styles, numbering, nstate);
    if (rctx.media) addWarn(ctx.warnings, '文档中的图片/图形未转换为文本，已忽略');
    if (rctx.notes) addWarn(ctx.warnings, '文档中的脚注/尾注内容未导入');
    var md = joinBlocks(blocks);
    if (!md) throw fail('Word 文档为空或未提取到文字内容');
    var title = '';
    var core = files['docprops/core.xml'];
    if (core) {
      try {
        var cdoc = parseXml(core, '文档属性');
        var tEl = firstChild(cdoc.documentElement, 'title');
        if (tEl) title = textOf(tEl).trim();
      } catch (e2) { /* ignore */ }
    }
    return { markdown: md, title: title || titleFromBlocks(blocks) || baseName(ctx.filename) };
  }

  // ---------- OLE 复合文档 + DOC/DOT ----------

  function parseOle(bytes) {
    if (!isOle(bytes)) throw fail('不是有效的 Word 97-2003 文档（OLE 复合文档）');
    if (bytes.length < 512) throw fail('旧版 Word 文档结构不完整（文件过小）');
    var sectorSize = 1 << readU16(bytes, 30);
    var miniSize = 1 << readU16(bytes, 32);
    if (sectorSize < 128 || sectorSize > 65536 || miniSize < 8 || miniSize > sectorSize) {
      throw fail('旧版 Word 文档结构异常（扇区大小非法）');
    }
    var numFatSects = readU32(bytes, 44);
    var firstDir = readU32(bytes, 48);
    var miniCutoff = readU32(bytes, 56);
    var firstMiniFat = readU32(bytes, 60);
    var numMiniFat = readU32(bytes, 64);
    var firstDifat = readU32(bytes, 68);
    var numDifat = readU32(bytes, 72);
    if (numFatSects > 500000 || numDifat > 100000) throw fail('旧版 Word 文档结构异常（扇区表过大）');
    var i;
    var fatSects = [];
    for (i = 0; i < 109; i++) {
      var fs0 = readU32(bytes, 76 + i * 4);
      if (fs0 < 0xFFFFFFFC) fatSects.push(fs0);
    }
    var difatSect = firstDifat;
    var guard = 0;
    while (difatSect < 0xFFFFFFFC && guard < 10000) {
      guard++;
      var doff = (difatSect + 1) * sectorSize;
      if (doff + sectorSize > bytes.length) break;
      var per = sectorSize / 4 - 1;
      for (i = 0; i < per; i++) {
        var fs1 = readU32(bytes, doff + i * 4);
        if (fs1 < 0xFFFFFFFC) fatSects.push(fs1);
      }
      difatSect = readU32(bytes, doff + sectorSize - 4);
    }
    if (numFatSects && fatSects.length > numFatSects) fatSects = fatSects.slice(0, numFatSects);
    var fat = [];
    for (i = 0; i < fatSects.length; i++) {
      var fo = (fatSects[i] + 1) * sectorSize;
      if (fo < 0 || fo + sectorSize > bytes.length) continue;
      for (var j = 0; j < sectorSize; j += 4) fat.push(readU32(bytes, fo + j));
    }
    if (!fat.length) throw fail('旧版 Word 文档结构损坏（缺少 FAT 表）');

    function readChain(start, table, unit, data, limit, maxSectors) {
      var parts = [];
      var total = 0;
      var sect = start;
      var seen = {};
      var count = 0;
      while (sect < 0xFFFFFFFC) {
        if (seen[sect]) throw fail('旧版 Word 文档结构损坏（扇区链存在循环）');
        seen[sect] = true;
        if (count++ > maxSectors) throw fail('旧版 Word 文档结构异常（扇区链过长）');
        var off = (sect + 1) * unit;
        if (off < 0 || off >= data.length) break;
        var end = Math.min(data.length, off + unit);
        parts.push(data.subarray(off, end));
        total += end - off;
        if (limit != null && total >= limit) break;
        if (sect >= table.length) break;
        sect = table[sect];
      }
      var want = limit == null ? total : Math.min(total, limit);
      var out = new Uint8Array(want);
      var pos = 0;
      for (var p = 0; p < parts.length && pos < want; p++) {
        var take = Math.min(parts[p].length, want - pos);
        out.set(parts[p].subarray(0, take), pos);
        pos += take;
      }
      return out;
    }

    var dirBytes = readChain(firstDir, fat, sectorSize, bytes, null, 65536);
    var entries = [];
    for (var d = 0; d + 128 <= dirBytes.length; d += 128) {
      var nameLen = readU16(dirBytes, d + 64);
      if (!nameLen) continue;
      var type = dirBytes[d + 66];
      var startSect = readU32(dirBytes, d + 116);
      var size = readU32(dirBytes, d + 120);
      var high = readU32(dirBytes, d + 124);
      if (high) size = high * 4294967296 + size;
      var name = '';
      var maxChars = Math.min(31, Math.floor(nameLen / 2) - 1);
      for (var k = 0; k < maxChars; k++) {
        var code = readU16(dirBytes, d + k * 2);
        if (!code) break;
        name += String.fromCharCode(code);
      }
      entries.push({ name: name, type: type, start: startSect, size: size });
    }
    var rootEntry = null;
    var byName = {};
    for (i = 0; i < entries.length; i++) {
      if (entries[i].type === 5) rootEntry = entries[i];
      if (entries[i].type === 2) byName[entries[i].name] = entries[i];
    }
    var miniStream = new Uint8Array(0);
    if (rootEntry && rootEntry.size > 0) {
      miniStream = readChain(rootEntry.start, fat, sectorSize, bytes, Math.min(rootEntry.size, MAX_ZIP_SINGLE), 65536);
    }
    var miniFat = [];
    if (firstMiniFat < 0xFFFFFFFC && numMiniFat > 0) {
      var miniFatBytes = readChain(firstMiniFat, fat, sectorSize, bytes, Math.min(numMiniFat * sectorSize, MAX_ZIP_TOTAL), 65536);
      for (i = 0; i + 3 < miniFatBytes.length; i += 4) miniFat.push(readU32(miniFatBytes, i));
    }

    function getStream(name) {
      var entry = byName[name];
      if (!entry) return null;
      if (entry.size === 0) return new Uint8Array(0);
      if (entry.size > MAX_ZIP_SINGLE) throw fail('文档内部数据流过大，无法处理');
      if (entry.size < miniCutoff) {
        var out = new Uint8Array(entry.size);
        var pos = 0;
        var sect = entry.start;
        var seen2 = {};
        var guard2 = 0;
        while (sect < 0xFFFFFFFC && pos < entry.size) {
          if (seen2[sect] || guard2++ > 1000000) throw fail('旧版 Word 文档结构损坏（迷你扇区链异常）');
          seen2[sect] = true;
          var off = sect * miniSize;
          if (off < 0 || off >= miniStream.length) break;
          var take = Math.min(miniSize, entry.size - pos, miniStream.length - off);
          out.set(miniStream.subarray(off, off + take), pos);
          pos += take;
          sect = sect < miniFat.length ? miniFat[sect] : 0xFFFFFFFE;
        }
        if (pos < entry.size) return out.subarray(0, pos);
        return out;
      }
      return readChain(entry.start, fat, sectorSize, bytes, entry.size, 1 << 20);
    }

    return { entries: entries, byName: byName, getStream: getStream };
  }

  function ansiLabelForLid(lid) {
    if (lid === 2052 || lid === 4100) return 'gb18030';
    if (lid === 1024 || lid === 3076) return 'big5';
    if (lid === 1041) return 'shift_jis';
    if (lid === 1042) return 'euc-kr';
    return 'windows-1252';
  }

  function decodeAnsiBytes(bytes, lid) {
    var label = ansiLabelForLid(lid);
    var s = tryDecode(label, bytes, false);
    if (s == null) s = tryDecode('windows-1252', bytes, false);
    if (s == null) {
      s = '';
      for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    }
    if (label === 'gb18030' && s.indexOf('\uFFFD') >= 0) {
      var cp = tryDecode('windows-1252', bytes, false);
      if (cp != null && cp.indexOf('\uFFFD') < 0) {
        // 若 GBK 解码失败而 cp1252 干净，说明其实是西文压缩片段
        s = cp;
      }
    }
    return s;
  }

  function decodeUtf16Piece(bytes, start, byteLen) {
    var s = '';
    var end = Math.min(bytes.length, start + byteLen);
    for (var i = start; i + 1 < end; i += 2) {
      s += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
    }
    return s;
  }

  function convertDoc(bytes, ctx) {
    if (isRtfText(bytes)) {
      addWarn(ctx.warnings, '文件扩展名为旧版 Word 文档，但内容为 RTF 文本，已按 RTF 解析');
      return convertRtf(bytes, ctx);
    }
    if (!isOle(bytes)) {
      throw fail('不是有效的 Word 97-2003 文档（文件内容不是 OLE 复合文档），可能已损坏或扩展名不符');
    }
    var ole;
    try {
      ole = parseOle(bytes);
    } catch (e) {
      if (isKbError(e)) throw e;
      throw fail('无法解析旧版 Word 文档结构（文件可能已损坏）：' + errMsg(e));
    }
    var wordStream = null;
    try {
      wordStream = ole.getStream('WordDocument');
    } catch (e2) {
      if (isKbError(e2)) throw e2;
      throw fail('无法读取旧版 Word 文档正文流');
    }
    if (!wordStream) {
      if (ctx.ext === 'wps' || ctx.ext === 'wpt') {
        throw fail('该 WPS 文件不是与 Word 兼容的格式（可能为 WPS 专有格式），请用 WPS 或 Word 打开后另存为 .docx 再导入');
      }
      throw fail('不是有效的 Word 97-2003 文档（缺少 WordDocument 数据流），可能已损坏或扩展名不符');
    }
    var fib = wordStream;
    if (fib.length < 68) throw fail('旧版 Word 文档结构不完整（FIB 头部缺失）');
    var wIdent = readU16(fib, 0);
    if (wIdent !== 0xA5EC) {
      if (wIdent === 0xA5DC) {
        throw fail('暂不支持 Word 6.0/95 或更早格式的 .doc，请用 Word 另存为 .docx 后导入');
      }
      throw fail('不是有效的 Word 97-2003 文档（文件头标识不正确）');
    }
    var flags = readU16(fib, 0x0A);
    if (flags & 0x0100) {
      throw fail('文档已加密（受密码保护），请先解除密码后再导入');
    }
    var lid = readU16(fib, 0x06);
    // FibRgFcLcb 偏移解析
    var pos = 32;
    var csw = readU16(fib, pos);
    pos += 2 + csw * 2;
    var cslw = readU16(fib, pos);
    pos += 2;
    var rgLwStart = pos;
    if (rgLwStart + cslw * 4 + 2 > fib.length) throw fail('旧版 Word 文档结构不完整（FIB 数据区越界）');
    pos += cslw * 4;
    var cbRgFcLcb = readU16(fib, pos);
    pos += 2;
    if (cbRgFcLcb <= 33) throw fail('旧版 Word 文档结构异常（缺少正文分片表）');
    var ccpText = readU32(fib, rgLwStart + 12);
    var clxOff = pos + 33 * 8;
    if (clxOff + 8 > fib.length) throw fail('旧版 Word 文档结构不完整（分片表偏移越界）');
    var fcClx = readU32(fib, clxOff);
    var lcbClx = readU32(fib, clxOff + 4);
    if (!lcbClx) {
      throw fail('旧版 Word 文档缺少正文分片表，无法提取文字（可能为 Word 6.0/95 等旧格式），请另存为 .docx 后导入');
    }
    var tableName = (flags & 0x0200) ? '1Table' : '0Table';
    var tableStream = null;
    try {
      tableStream = ole.getStream(tableName);
      if (!tableStream) tableStream = ole.getStream(tableName === '1Table' ? '0Table' : '1Table');
    } catch (e3) {
      if (isKbError(e3)) throw e3;
      tableStream = null;
    }
    if (!tableStream || !tableStream.length) {
      throw fail('旧版 Word 文档缺少表格数据流（' + tableName + '），可能已损坏');
    }
    if (fcClx < 0 || fcClx + lcbClx > tableStream.length) {
      throw fail('旧版 Word 文档结构损坏（正文分片表越界）');
    }
    // 解析 Clx：跳过 Prc，找到 Pcdt（0x02）
    var p = fcClx;
    var end = fcClx + lcbClx;
    var plcOff = -1;
    var plcLen = 0;
    while (p < end) {
      var kind = tableStream[p];
      if (kind === 0x01) {
        if (p + 3 > end) break;
        var cbGrpprl = readU16(tableStream, p + 1);
        p += 3 + cbGrpprl;
        continue;
      }
      if (kind === 0x02) {
        if (p + 5 > end) break;
        plcLen = readU32(tableStream, p + 1);
        plcOff = p + 5;
        break;
      }
      // 未知簇，尝试向后寻找
      p++;
    }
    if (plcOff < 0 || plcOff + plcLen > tableStream.length) {
      throw fail('旧版 Word 文档结构损坏（未找到有效的正文分片表）');
    }
    if (plcLen < 4 || ((plcLen - 4) % 12) !== 0) {
      throw fail('旧版 Word 文档结构损坏（正文分片表长度异常）');
    }
    var pieceCount = (plcLen - 4) / 12;
    if (pieceCount > 200000) throw fail('旧版 Word 文档分片过多，无法处理');
    var cpBase = plcOff;
    var pcdBase = plcOff + 4 * (pieceCount + 1);
    var raw = '';
    var cpLimit = ccpText > 0 ? ccpText : null;
    var prevCp = readU32(tableStream, cpBase);
    for (var pi = 0; pi < pieceCount; pi++) {
      var cpStart = prevCp;
      var cpEnd = readU32(tableStream, cpBase + (pi + 1) * 4);
      prevCp = cpEnd;
      if (cpEnd < cpStart) throw fail('旧版 Word 文档结构损坏（正文分片顺序异常）');
      var pcd = pcdBase + pi * 8;
      if (pcd + 8 > tableStream.length) break;
      var fcRaw = readU32(tableStream, pcd + 2);
      var compressed = (fcRaw & 0x40000000) !== 0;
      var fc = fcRaw & 0x3FFFFFFF;
      var s0 = cpStart;
      var s1 = cpEnd;
      if (cpLimit != null) {
        if (s0 >= cpLimit) break;
        if (s1 > cpLimit) s1 = cpLimit;
      }
      var chars = s1 - s0;
      if (chars <= 0) continue;
      if (compressed) {
        fc = Math.floor(fc / 2);
        if (fc < 0 || fc >= fib.length) continue;
        var len = Math.min(chars, fib.length - fc);
        raw += decodeAnsiBytes(fib.subarray(fc, fc + len), lid);
      } else {
        if (fc < 0 || fc >= fib.length) continue;
        var byteLen = Math.min(chars * 2, fib.length - fc);
        raw += decodeUtf16Piece(fib, fc, byteLen);
      }
    }
    // 处理域（\x13 指令 \x14 结果 \x15）与特殊控制符
    var text = '';
    var fieldStack = [];
    var i;
    for (i = 0; i < raw.length; i++) {
      var ch = raw.charAt(i);
      var code = ch.charCodeAt(0);
      if (code === 0x13) { fieldStack.push('instr'); continue; }
      if (code === 0x14) { if (fieldStack.length) fieldStack[fieldStack.length - 1] = 'result'; continue; }
      if (code === 0x15) { if (fieldStack.length) fieldStack.pop(); continue; }
      var emit = true;
      for (var fi = 0; fi < fieldStack.length; fi++) {
        if (fieldStack[fi] === 'instr') { emit = false; break; }
      }
      if (!emit) continue;
      if (code === 0x0D) { text += '\n'; continue; }
      if (code === 0x0B || code === 0x0C) { text += '\n'; continue; }
      if (code === 0x07) { text += '\t'; continue; }
      if (code === 0x09) { text += '\t'; continue; }
      if (code === 0x1E) { text += '-'; continue; }
      if (code === 0x1F) continue;
      if (code < 0x20) continue;
      text += ch;
    }
    var lines = normNewlines(text).split('\n');
    var cleaned = [];
    var blankRun = 0;
    for (i = 0; i < lines.length; i++) {
      var L = lines[i].replace(/[ \t]+$/g, '').replace(/^\s+|\s+$/g, '');
      if (!L) {
        blankRun++;
        if (blankRun <= 1 && cleaned.length) cleaned.push('');
        continue;
      }
      blankRun = 0;
      cleaned.push(L);
    }
    while (cleaned.length && cleaned[cleaned.length - 1] === '') cleaned.pop();
    var md = cleanupMarkdown(cleaned.join('\n'));
    if (!md) throw fail('未从 Word 文档中提取到文字内容（文档可能为空或仅包含图片）');
    addWarn(ctx.warnings, '旧版 Word 文档仅提取文字内容，图片、复杂版式与精确表格可能丢失');
    return { markdown: md, title: baseName(ctx.filename) };
  }

  // ---------- RTF ----------

  var RTF_SKIP_DESTS = {
    fonttbl: 1, colortbl: 1, stylesheet: 1, info: 1, pict: 1, object: 1,
    listtable: 1, listoverridetable: 1, revtbl: 1, rsidtbl: 1, generator: 1,
    themedata: 1, colorschememapping: 1, latentstyles: 1, datastore: 1, xmlnstbl: 1,
    filetbl: 1, fldinst: 1, shp: 1, shpinst: 1, nonshppict: 1, bkmkstart: 1, bkmkend: 1,
    xe: 1, tc: 1, rxe: 1, tcn: 1, pgdsctbl: 1, mmathPr: 1, header: 1, footer: 1,
    headerl: 1, headerr: 1, headerf: 1, footerl: 1, footerr: 1, footerf: 1,
    pntext: 1, pn: 1, pnseclvl: 1, pntxta: 1, pntxtb: 1, objectdata: 1,
    oldcprops: 1, oldpprops: 1, oldsprops: 1, oldtprops: 1, operator: 1
  };

  function rtfDecodeBytes(arr, label) {
    if (!arr.length) return '';
    var bytes = new Uint8Array(arr);
    var s = tryDecode(label, bytes, false);
    if (s == null) s = tryDecode('windows-1252', bytes, false);
    if (s == null) {
      s = '';
      for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    }
    return s;
  }

  function convertRtf(bytes, ctx) {
    var src = '';
    for (var off = 0; off < bytes.length; off += 8192) {
      var chunk = bytes.subarray(off, Math.min(bytes.length, off + 8192));
      var tmp = '';
      for (var q = 0; q < chunk.length; q++) tmp += String.fromCharCode(chunk[q]);
      src += tmp;
    }
    if (!/^\s*\{\\rtf/i.test(src)) {
      throw fail('不是有效的 RTF 文档（缺少 {\\rtf 文件头）');
    }
    var st = {
      skip: false,
      uc: 1,
      codepage: 'windows-1252',
      heading: 0,
      listText: '',
      inTable: false,
      rowActive: false
    };
    var stack = [];
    var bytesAcc = [];
    var listTextBuf = '';
    var inListText = false;
    var cur = '';
    var cellParts = [];
    var rowCells = [];
    var rows = [];
    var blocks = [];
    var skipChars = 0;
    var pendingStar = false;

    function flushBytes() {
      if (!bytesAcc.length) return;
      var s = rtfDecodeBytes(bytesAcc, st.codepage);
      bytesAcc = [];
      if (inListText) listTextBuf += s;
      else if (!st.skip) cur += s;
    }

    function appendStr(s) {
      if (!s) return;
      flushBytes();
      if (inListText) listTextBuf += s;
      else if (!st.skip) cur += s;
    }

    function appendByte(b) {
      if (st.skip) return;
      bytesAcc.push(b);
    }

    function pushTableIfAny() {
      if (!rows.length) return;
      var md = mdTable(rows, ctx.warnings);
      if (md) blocks.push(md);
      rows = [];
    }

    function emitParagraph() {
      flushBytes();
      var text = cur;
      cur = '';
      if (st.skip) return;
      var listPrefix = '';
      if (listTextBuf) {
        var lt = listTextBuf.replace(/\t/g, ' ').replace(/\s+/g, ' ').trim();
        if (lt) {
          if (/^[•·▪◦○●\-–—]$/.test(lt)) listPrefix = '- ';
          else if (/^[0-9]+[.)、]?$/.test(lt)) listPrefix = lt.replace(/[.)、]$/, '') + '. ';
          else if (/^[a-zA-Z][.)]$/.test(lt)) listPrefix = lt + ' ';
          else listPrefix = '- ';
        }
      }
      listTextBuf = '';
      if (st.inTable || st.rowActive || cellParts.length) {
        var t = text.replace(/\n+/g, ' ').trim();
        if (listPrefix) t = listPrefix + t;
        if (t) cellParts.push(t);
        return;
      }
      var clean = text.replace(/[ \t]+$/gm, '').replace(/^\s+|\s+$/g, '');
      if (!clean) return;
      if (listPrefix) clean = listPrefix + clean.replace(/\n/g, ' ');
      pushTableIfAny();
      if (st.heading > 0 && !listPrefix) {
        blocks.push(repeatStr('#', Math.min(st.heading, 6)) + ' ' + clean.replace(/\n+/g, ' '));
      } else {
        blocks.push(clean);
      }
    }

    function finishCell() {
      flushBytes();
      var text = cur;
      cur = '';
      if (text.replace(/\s+/g, '')) {
        var t = text.replace(/\n+/g, ' ').trim();
        if (t) cellParts.push(t);
      }
      var cell = cellParts.join('<br>');
      rowCells.push(cell);
      cellParts = [];
      listTextBuf = '';
    }

    function finishRow() {
      flushBytes();
      if (cur.replace(/\s+/g, '')) {
        var t = cur.replace(/\n+/g, ' ').trim();
        if (t) cellParts.push(t);
        cur = '';
      }
      if (cellParts.length) {
        rowCells.push(cellParts.join('<br>'));
        cellParts = [];
      }
      if (rowCells.length) rows.push(rowCells);
      rowCells = [];
      st.rowActive = false;
      st.inTable = false;
      st.heading = 0;
    }

    function setDest(name) {
      if (RTF_SKIP_DESTS[name]) {
        st.skip = true;
      }
      if (name === 'listtext') {
        inListText = true;
        listTextBuf = '';
      }
    }

    var n = src.length;
    var i = 0;
    while (i < n) {
      var c = src.charAt(i);
      if (c === '{') {
        flushBytes();
        stack.push({
          skip: st.skip, uc: st.uc, codepage: st.codepage, heading: st.heading,
          inTable: st.inTable, rowActive: st.rowActive
        });
        if (inListText) inListText = false;
        pendingStar = false;
        i++;
        continue;
      }
      if (c === '}') {
        flushBytes();
        if (inListText) inListText = false;
        if (stack.length) {
          var prev = stack.pop();
          st.skip = prev.skip;
          st.uc = prev.uc;
          st.codepage = prev.codepage;
          st.heading = prev.heading;
          st.inTable = prev.inTable;
          st.rowActive = prev.rowActive;
        }
        i++;
        continue;
      }
      if (c === '\r' || c === '\n') { i++; continue; }
      if (c !== '\\') {
        if (skipChars > 0) { skipChars--; i++; continue; }
        if (st.skip) { i++; continue; }
        if (inListText) { listTextBuf += c; i++; continue; }
        flushBytes();
        cur += c;
        i++;
        continue;
      }
      // 反斜杠控制序列
      i++;
      if (i >= n) break;
      var c2 = src.charAt(i);
      if (c2 === '\'') {
        // \'hh
        if (i + 2 >= n) { i++; continue; }
        var hex = src.substr(i + 1, 2);
        var val = parseInt(hex, 16);
        i += 3;
        if (isNaN(val)) continue;
        if (skipChars > 0) { skipChars--; continue; }
        if (st.skip) continue;
        appendByte(val);
        continue;
      }
      if (c2 === '\\' || c2 === '{' || c2 === '}') {
        if (skipChars > 0) { skipChars--; i++; continue; }
        appendStr(c2);
        i++;
        continue;
      }
      if (c2 === '*') {
        flushBytes();
        st.skip = true;
        i++;
        continue;
      }
      if (c2 === '~') { appendStr('\u00A0'); i++; continue; }
      if (c2 === '_') { appendStr('-'); i++; continue; }
      if (c2 === '-') { i++; continue; }
      if (c2 === '\r' || c2 === '\n') { i++; continue; }
      if (!/[a-zA-Z]/.test(c2)) {
        // 未知控制符号，跳过
        i++;
        continue;
      }
      // 读控制字
      var j = i;
      while (j < n && /[a-zA-Z]/.test(src.charAt(j))) j++;
      var word = src.slice(i, j);
      var numStr = '';
      if (j < n && src.charAt(j) === '-') { numStr = '-'; j++; }
      var isNum = false;
      while (j < n && src.charAt(j) >= '0' && src.charAt(j) <= '9') { numStr += src.charAt(j); j++; isNum = true; }
      var param = isNum || numStr === '-' ? parseInt(numStr, 10) : 0;
      if (numStr === '-' || isNaN(param)) param = 0;
      if (j < n && src.charAt(j) === ' ') j++;
      i = j;
      var wl = word.toLowerCase();
      if (RTF_SKIP_DESTS[wl]) {
        flushBytes();
        setDest(wl);
        continue;
      }
      if (wl === 'ansicpg') {
        var lab = normEncodingLabel('cp' + param);
        if (param === 936) lab = 'gb18030';
        else if (param === 950) lab = 'big5';
        else if (param === 932) lab = 'shift_jis';
        else if (param === 949) lab = 'euc-kr';
        else if (param === 65001) lab = 'utf-8';
        var probe = makeDecoder(lab, false);
        if (probe) {
          flushBytes();
          st.codepage = lab;
        }
        continue;
      }
      if (wl === 'uc') {
        st.uc = isNum && param >= 0 ? param : 1;
        continue;
      }
      if (wl === 'u') {
        if (st.skip) { skipChars = Math.max(0, st.uc); continue; }
        var code = param;
        if (code < 0) code += 65536;
        if (!isFinite(code) || code < 0) continue;
        appendStr(String.fromCharCode(code));
        skipChars = Math.max(0, st.uc);
        continue;
      }
      if (wl === 'listtext') {
        flushBytes();
        inListText = true;
        listTextBuf = '';
        continue;
      }
      if (st.skip) continue;
      if (wl === 'par' || wl === 'sect') {
        emitParagraph();
        continue;
      }
      if (wl === 'line') {
        if (inListText) continue;
        appendStr('\n');
        continue;
      }
      if (wl === 'page') {
        emitParagraph();
        continue;
      }
      if (wl === 'tab') {
        if (!inListText) appendStr('\t');
        continue;
      }
      if (wl === 'cell') {
        finishCell();
        continue;
      }
      if (wl === 'row') {
        finishRow();
        continue;
      }
      if (wl === 'trowd') {
        flushBytes();
        st.inTable = true;
        st.rowActive = true;
        rowCells = [];
        cellParts = [];
        continue;
      }
      if (wl === 'pard') {
        flushBytes();
        st.heading = 0;
        listTextBuf = '';
        continue;
      }
      if (wl === 'plain') {
        continue;
      }
      if (wl === 'outlinelevel') {
        if (isNum && param >= 0 && param <= 8) st.heading = param + 1;
        continue;
      }
      if (wl === 's') {
        if (isNum && param >= 1 && param <= 9 && !st.heading) st.heading = param;
        continue;
      }
      if (wl === 'emdash') { appendStr('—'); continue; }
      if (wl === 'endash') { appendStr('–'); continue; }
      if (wl === 'lquote') { appendStr('\u2018'); continue; }
      if (wl === 'rquote') { appendStr('\u2019'); continue; }
      if (wl === 'ldblquote') { appendStr('\u201C'); continue; }
      if (wl === 'rdblquote') { appendStr('\u201D'); continue; }
      if (wl === 'bullet') { appendStr('•'); continue; }
      if (wl === 'intbl') { st.inTable = true; continue; }
      // 其他控制字忽略
    }
    flushBytes();
    if (cur.replace(/\s+/g, '') || cellParts.length) {
      if (st.rowActive) finishCell();
      else emitParagraph();
    }
    if (rows.length) pushTableIfAny();
    var md = joinBlocks(blocks);
    if (!md) throw fail('未从 RTF 文档中提取到文字内容（文档可能为空）');
    return { markdown: md, title: titleFromBlocks(blocks) || baseName(ctx.filename) };
  }

  // ---------- ODT ----------

  function odtInlineText(el) {
    var out = '';
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (ch.nodeType === 3) { out += ch.nodeValue; continue; }
      if (ch.nodeType !== 1) continue;
      var ln = localOf(ch);
      if (ln === 's') {
        var c = parseInt(attrLocal(ch, 'c'), 10);
        if (!(c >= 1)) c = 1;
        if (c > 50) c = 50;
        out += repeatStr(' ', c);
        continue;
      }
      if (ln === 'tab') { out += '\t'; continue; }
      if (ln === 'line-break') { out += '\n'; continue; }
      if (ln === 'note') continue;
      out += odtInlineText(ch);
    }
    return out;
  }

  function odtCellText(cell) {
    var parts = [];
    var kids = cell.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (!isEl(ch)) continue;
      var ln = localOf(ch);
      if (ln === 'p' || ln === 'h') {
        var t = odtInlineText(ch).replace(/\s+/g, ' ').trim();
        if (t) parts.push(t);
      } else if (ln === 'list') {
        var lb = [];
        odtListBlocks(ch, 0, lb, [], {});
        for (var q = 0; q < lb.length; q++) parts.push(lb[q]);
      } else if (ln === 'table') {
        var tbl = odtTableRows(ch);
        if (tbl.length) {
          for (var r = 0; r < tbl.length; r++) {
            var cs = [];
            for (var c2 = 0; c2 < tbl[r].length; c2++) if (tbl[r][c2]) cs.push(tbl[r][c2]);
            if (cs.length) parts.push(cs.join(' '));
          }
        }
      }
    }
    return parts.join('<br>');
  }

  function odtStyleIsOrdered(name) {
    var s = String(name || '').replace(/_20_/g, ' ').toLowerCase();
    return /number|ordered|enum|decimal/.test(s);
  }

  function odtListIsOrdered(listEl) {
    if (odtStyleIsOrdered(attrLocal(listEl, 'style-name'))) return true;
    var items = childEls(listEl, 'list-item');
    for (var i = 0; i < items.length; i++) {
      var ps = childEls(items[i], 'p');
      for (var j = 0; j < ps.length; j++) {
        if (odtStyleIsOrdered(attrLocal(ps[j], 'style-name'))) return true;
      }
    }
    return false;
  }

  function odtListBlocks(listEl, depth, out, warnings, opts) {
    var kids = listEl.childNodes;
    var ordered = odtListIsOrdered(listEl);
    var itemIdx = 0;
    for (var i = 0; i < kids.length; i++) {
      var item = kids[i];
      if (!isEl(item) || localOf(item) !== 'list-item') continue;
      itemIdx++;
      var marker = ordered ? (itemIdx + '. ') : '- ';
      var nested = [];
      var gotText = false;
      var itemKids = item.childNodes;
      var indent = repeatStr('  ', Math.min(depth, 4));
      for (var j = 0; j < itemKids.length; j++) {
        var ch = itemKids[j];
        if (!isEl(ch)) continue;
        var ln = localOf(ch);
        if (ln === 'p' || ln === 'h') {
          var t = odtInlineText(ch).replace(/[ \t]+$/gm, '').replace(/^\s+|\s+$/g, '');
          if (t) {
            if (!gotText) out.push(indent + marker + t.replace(/\n/g, ' '));
            else out.push(indent + '  ' + t.replace(/\n/g, ' '));
            gotText = true;
          }
        } else if (ln === 'list') {
          nested.push(ch);
        }
      }
      for (var k = 0; k < nested.length; k++) {
        odtListBlocks(nested[k], depth + 1, out, warnings, opts);
      }
    }
  }

  function odtTableRows(tbl) {
    var rows = [];
    function collectRows(container) {
      var kids = container.childNodes;
      for (var i = 0; i < kids.length; i++) {
        var ch = kids[i];
        if (!isEl(ch)) continue;
        var ln = localOf(ch);
        if (ln === 'table-row') {
          var cells = [];
          collectCells(ch, cells);
          if (cells.length) {
            var rep = parseInt(attrLocal(ch, 'number-rows-repeated'), 10);
            if (!(rep >= 1)) rep = 1;
            if (rep > 50) rep = 50;
            for (var r = 0; r < rep; r++) rows.push(cells.slice());
          }
        } else if (ln === 'table-header-rows' || ln === 'table-rows' || ln === 'table-row-group') {
          collectRows(ch);
        }
      }
    }
    function collectCells(tr, cells) {
      var kids = tr.childNodes;
      for (var i = 0; i < kids.length; i++) {
        var ch = kids[i];
        if (!isEl(ch)) continue;
        var ln = localOf(ch);
        if (ln !== 'table-cell' && ln !== 'covered-table-cell') continue;
        var txt = ln === 'covered-table-cell' ? '' : odtCellText(ch);
        var rep = parseInt(attrLocal(ch, 'number-columns-repeated'), 10);
        if (!(rep >= 1)) rep = 1;
        if (rep > 50) rep = 50;
        for (var c = 0; c < rep; c++) cells.push(c >= 1 ? '' : txt);
      }
    }
    collectRows(tbl);
    return rows;
  }

  function odtWalkBlocks(el, out, warnings) {
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      if (!isEl(ch)) continue;
      var ln = localOf(ch);
      if (ln === 'h') {
        var lv = parseInt(attrLocal(ch, 'outline-level'), 10);
        if (!(lv >= 1)) lv = 1;
        if (lv > 6) lv = 6;
        var ht = odtInlineText(ch).replace(/\s+/g, ' ').trim();
        if (ht) out.push(repeatStr('#', lv) + ' ' + ht);
        continue;
      }
      if (ln === 'p') {
        var pt = odtInlineText(ch).replace(/[ \t]+$/gm, '').replace(/^\s+|\s+$/g, '');
        if (pt) out.push(pt);
        continue;
      }
      if (ln === 'list') {
        odtListBlocks(ch, 0, out, warnings, {});
        continue;
      }
      if (ln === 'table') {
        var rows = odtTableRows(ch);
        var md = mdTable(rows, warnings);
        if (md) out.push(md);
        continue;
      }
      if (ln === 'section' || ln === 'frame' || ln === 'text-box' || ln === 'index-body' ||
        ln === 'list-item' || ln === 'table-of-content' || ln === 'illustration-index' ||
        ln === 'alphabetical-index' || ln === 'bibliography') {
        odtWalkBlocks(ch, out, warnings);
        continue;
      }
      if (ln === 'tracked-changes' || ln === 'sequence-decls' || ln === 'variable-decls' ||
        ln === 'user-field-decls' || ln === 'soft-page-break' || ln === 'forms' ||
        ln === 'bookmark' || ln === 'bookmark-start' || ln === 'bookmark-end') {
        continue;
      }
      // 其他容器：继续下探，避免漏掉包裹在自定义元素里的段落
      odtWalkBlocks(ch, out, warnings);
    }
  }

  function convertOdt(bytes, ctx) {
    if (!isZip(bytes)) {
      throw fail('不是有效的 ODT 文档（文件内容不是 ZIP 格式），可能已损坏或扩展名不符');
    }
    var info = buildZipInfo(bytes, 'ODT 文档');
    if (!info.has('content.xml')) {
      throw fail('不是有效的 ODT 文档（缺少 content.xml），可能已损坏或扩展名不符');
    }
    var files = unzipSelected(bytes, info, function (nm) {
      return nm === 'content.xml' || nm === 'meta.xml' || nm === 'meta-inf/manifest.xml';
    });
    var manifest = zipText(files, 'meta-inf/manifest.xml');
    if (manifest && /encryption-data/i.test(manifest)) {
      throw fail('文档已加密（受密码保护），请先解除密码后再导入');
    }
    var doc;
    try {
      doc = parseXml(files['content.xml'], 'ODT 正文');
    } catch (e) {
      if (isKbError(e)) throw e;
      throw fail('ODT 正文解析失败（文件可能已损坏）');
    }
    var bodyEl = null;
    var bodies = descendants(doc, 'body');
    if (bodies.length) bodyEl = bodies[0];
    var textEl = bodyEl ? firstChild(bodyEl, 'text') : null;
    if (!textEl) textEl = descendants(doc, 'text')[0] || bodyEl || doc.documentElement;
    var blocks = [];
    odtWalkBlocks(textEl, blocks, ctx.warnings);
    var md = joinBlocks(blocks);
    if (!md) throw fail('ODT 文档为空或未提取到文字内容');
    var title = '';
    var meta = zipText(files, 'meta.xml');
    if (meta) {
      try {
        var mdoc = parseXml(meta, 'ODT 元数据');
        var tEl = firstChild(mdoc.documentElement, 'title');
        if (tEl) title = textOf(tEl).trim();
      } catch (e2) { /* ignore */ }
    }
    return { markdown: md, title: title || titleFromBlocks(blocks) || baseName(ctx.filename) };
  }

  // ---------- XLSX ----------

  function xlsxSharedStrings(xmlBytes) {
    var list = [];
    if (!xmlBytes) return list;
    var doc = parseXml(xmlBytes, 'Excel 共享字符串表');
    var sis = descendants(doc, 'si');
    for (var i = 0; i < sis.length; i++) {
      var si = sis[i];
      var out = '';
      var ts = descendants(si, 't');
      for (var j = 0; j < ts.length; j++) {
        // 跳过拼音注音 rPh 内的 t
        var anc = ts[j].parentNode;
        var skip = false;
        while (anc && anc !== si) {
          if (localOf(anc) === 'rPh') { skip = true; break; }
          anc = anc.parentNode;
        }
        if (!skip) out += textOf(ts[j]);
      }
      list.push(out);
    }
    return list;
  }

  function xlsxCellRef(r) {
    var m = /^([A-Za-z]+)(\d+)$/.exec(String(r || ''));
    if (!m) return null;
    var letters = m[1].toUpperCase();
    var col = 0;
    for (var i = 0; i < letters.length; i++) {
      col = col * 26 + (letters.charCodeAt(i) - 64);
    }
    return { col: col - 1, row: parseInt(m[2], 10) - 1 };
  }

  function xlsxInlineText(el) {
    var ts = descendants(el, 't');
    var out = '';
    for (var i = 0; i < ts.length; i++) {
      var anc = ts[i].parentNode;
      var skip = false;
      while (anc && anc !== el) {
        if (localOf(anc) === 'rPh') { skip = true; break; }
        anc = anc.parentNode;
      }
      if (!skip) out += textOf(ts[i]);
    }
    return out;
  }

  function convertXlsx(bytes, ctx) {
    if (isOle(bytes)) {
      throw fail('文件已加密（受密码保护）或为旧版 .xls 格式，请先解除密码或另存为 .xlsx 后导入');
    }
    if (!isZip(bytes)) {
      throw fail('不是有效的 Excel（.xlsx）文档（文件内容不是 ZIP 格式），可能已损坏或扩展名不符');
    }
    var info = buildZipInfo(bytes, 'Excel 文档');
    if (!info.has('xl/workbook.xml')) {
      throw fail('不是有效的 Excel（.xlsx）文档（缺少 xl/workbook.xml），可能已损坏或扩展名不符');
    }
    var baseFiles = unzipSelected(bytes, info, function (nm) {
      return nm === 'xl/workbook.xml' || nm === 'xl/_rels/workbook.xml.rels' || nm === 'xl/sharedstrings.xml';
    });
    var wbDoc = parseXml(baseFiles['xl/workbook.xml'], 'Excel 工作簿');
    var rels = parseRelsXml(baseFiles['xl/_rels/workbook.xml.rels']);
    var shared = xlsxSharedStrings(baseFiles['xl/sharedstrings.xml']);
    var sheetEls = descendants(wbDoc, 'sheet');
    var sheets = [];
    var i;
    var usedPaths = {};
    for (i = 0; i < sheetEls.length; i++) {
      var sh = sheetEls[i];
      var name = attrLocal(sh, 'name') || ('工作表' + (i + 1));
      var rid = attrRelId(sh) || attrLocal(sh, 'id');
      var target = rid && rels[rid] ? rels[rid] : '';
      var path = '';
      if (target) path = resolveZipPath('xl', target);
      if (!path || !info.has(path)) {
        // 回退：按序号猜测
        var guess = 'xl/worksheets/sheet' + (i + 1) + '.xml';
        if (info.has(guess)) path = guess;
      }
      if (path && !usedPaths[path.toLowerCase()]) {
        usedPaths[path.toLowerCase()] = true;
        sheets.push({ name: name, path: path });
      } else if (!path) {
        sheets.push({ name: name, path: '' });
      }
    }
    if (!sheets.length) {
      var fallbackSheets = info.find(/^xl\/worksheets\/sheet\d+\.xml$/);
      fallbackSheets.sort(function (a, b) {
        var na = parseInt((/(\d+)\.xml$/i.exec(a) || [0, 0])[1], 10);
        var nb = parseInt((/(\d+)\.xml$/.exec(b) || [0, 0])[1], 10);
        return na - nb;
      });
      for (i = 0; i < fallbackSheets.length; i++) {
        sheets.push({ name: '工作表' + (i + 1), path: fallbackSheets[i] });
      }
    }
    var wantSheet = {};
    for (i = 0; i < sheets.length; i++) {
      if (sheets[i].path) wantSheet[sheets[i].path.toLowerCase()] = true;
    }
    var sheetFiles = unzipSelected(bytes, info, function (nm) { return !!wantSheet[nm]; });
    var blocks = [];
    for (i = 0; i < sheets.length; i++) {
      var s = sheets[i];
      if (!s.path) continue;
      var sBytes = sheetFiles[s.path.toLowerCase()];
      if (!sBytes) continue;
      var sDoc;
      try {
        sDoc = parseXml(sBytes, '工作表「' + s.name + '」');
      } catch (e) {
        if (isKbError(e)) throw e;
        throw fail('工作表「' + s.name + '」解析失败（文件可能已损坏）');
      }
      var rowEls = descendants(sDoc, 'row');
      var tableRows = [];
      var truncatedRows = false;
      for (var r = 0; r < rowEls.length; r++) {
        if (tableRows.length >= MAX_TABLE_ROWS) { truncatedRows = true; break; }
        var rowEl = rowEls[r];
        var cells = childEls(rowEl, 'c');
        var map = {};
        var nextCol = 0;
        var maxCol = 0;
        for (var c = 0; c < cells.length; c++) {
          var cellEl = cells[c];
          var ref = xlsxCellRef(attrLocal(cellEl, 'r'));
          var col = ref ? ref.col : nextCol;
          nextCol = col + 1;
          if (col < 0) continue;
          var t = attrLocal(cellEl, 't');
          var vEl = firstChild(cellEl, 'v');
          var raw = vEl ? textOf(vEl) : '';
          var val = '';
          if (t === 's') {
            var idx = parseInt(raw, 10);
            val = (idx >= 0 && idx < shared.length) ? shared[idx] : '';
          } else if (t === 'inlineStr') {
            var isEl = firstChild(cellEl, 'is');
            val = isEl ? xlsxInlineText(isEl) : '';
          } else if (t === 'str') {
            val = raw;
          } else if (t === 'b') {
            val = raw === '1' ? 'TRUE' : (raw === '0' ? 'FALSE' : raw);
          } else if (t === 'e') {
            val = raw;
          } else {
            val = raw;
          }
          val = String(val == null ? '' : val).replace(/\r\n?/g, '\n');
          if (val !== '') {
            map[col] = val;
            if (col + 1 > maxCol) maxCol = col + 1;
          }
        }
        if (!maxCol) continue;
        if (maxCol > MAX_TABLE_COLS) {
          maxCol = MAX_TABLE_COLS;
          addWarn(ctx.warnings, '工作表「' + s.name + '」列数过多，仅导入前 ' + MAX_TABLE_COLS + ' 列');
        }
        var rowArr = [];
        for (var cc = 0; cc < maxCol; cc++) rowArr.push(map[cc] == null ? '' : map[cc]);
        tableRows.push(rowArr);
        if (map[0] == null && rowArr.length && !rowArr.some(function (x) { return x !== ''; })) continue;
      }
      if (truncatedRows) addWarn(ctx.warnings, '工作表「' + s.name + '」行数过多，仅导入前 ' + MAX_TABLE_ROWS + ' 行');
      var md = mdTable(tableRows, ctx.warnings);
      if (!md) {
        addWarn(ctx.warnings, '工作表「' + s.name + '」为空，已跳过');
        continue;
      }
      blocks.push('## ' + s.name);
      blocks.push(md);
    }
    var outMd = joinBlocks(blocks);
    if (!outMd) throw fail('Excel 文档为空或未提取到表格内容');
    var title = baseName(ctx.filename);
    return { markdown: outMd, title: title };
  }

  // ---------- PPTX ----------

  function pptxSlideBlocks(slideDoc, ctx, slideIdx) {
    var blocks = [];
    var title = '';
    var bodyTexts = [];
    var media = false;
    var tables = [];

    function paraText(p) {
      var out = '';
      var kids = p.childNodes;
      for (var i = 0; i < kids.length; i++) {
        var ch = kids[i];
        if (!isEl(ch)) continue;
        var ln = localOf(ch);
        if (ln === 'r') {
          var ts = childEls(ch, 't');
          for (var k = 0; k < ts.length; k++) out += textOf(ts[k]);
        } else if (ln === 'br') {
          out += '\n';
        } else if (ln === 'fld') {
          var ts2 = childEls(ch, 't');
          for (var k2 = 0; k2 < ts2.length; k2++) out += textOf(ts2[k2]);
        }
      }
      return out;
    }

    function txBodyParagraphs(txBody) {
      var out = [];
      if (!txBody) return out;
      var ps = childEls(txBody, 'p');
      for (var i = 0; i < ps.length; i++) {
        var p = ps[i];
        var t = paraText(p);
        if (!t.replace(/\s+/g, '')) continue;
        var pPr = firstChild(p, 'pPr');
        var bullet = false;
        var lvl = 0;
        if (pPr) {
          lvl = parseInt(attrLocal(pPr, 'lvl'), 10) || 0;
          if (firstChild(pPr, 'buChar') || firstChild(pPr, 'buAutoNum') || firstChild(pPr, 'buBlip')) bullet = true;
          if (firstChild(pPr, 'buNone')) bullet = false;
        }
        out.push({ text: t.replace(/[ \t]+$/gm, '').replace(/^\s+|\s+$/g, ''), bullet: bullet, lvl: lvl });
      }
      return out;
    }

    function tblToRows(tbl) {
      var rows = [];
      var trs = childEls(tbl, 'tr');
      for (var i = 0; i < trs.length; i++) {
        var tcs = childEls(trs[i], 'tc');
        var cells = [];
        for (var j = 0; j < tcs.length; j++) {
          var txBody = firstChild(tcs[j], 'txBody');
          var paras = txBodyParagraphs(txBody);
          var parts = [];
          for (var k = 0; k < paras.length; k++) parts.push(paras[k].text);
          cells.push(parts.join('<br>'));
        }
        rows.push(cells);
      }
      return rows;
    }

    function walk(el) {
      var kids = el.childNodes;
      for (var i = 0; i < kids.length; i++) {
        var ch = kids[i];
        if (!isEl(ch)) continue;
        var ln = localOf(ch);
        if (ln === 'sp') {
          var phType = '';
          var nvSpPr = firstChild(ch, 'nvSpPr');
          if (nvSpPr) {
            var nvPr = firstChild(nvSpPr, 'nvPr');
            if (nvPr) {
              var ph = firstChild(nvPr, 'ph');
              if (ph) phType = attrLocal(ph, 'type') || 'body';
            }
          }
          if (phType === 'dt' || phType === 'ftr' || phType === 'sldNum' || phType === 'hdr') continue;
          var txBody = firstChild(ch, 'txBody');
          var paras = txBodyParagraphs(txBody);
          if (!paras.length) continue;
          if (phType === 'title' || phType === 'ctrTitle') {
            var tt = '';
            for (var q = 0; q < paras.length; q++) tt += (tt ? ' ' : '') + paras[q].text.replace(/\n/g, ' ');
            if (tt.trim()) title = tt.trim();
          } else {
            for (var r = 0; r < paras.length; r++) bodyTexts.push(paras[r]);
          }
          continue;
        }
        if (ln === 'graphicFrame') {
          var tbls = descendants(ch, 'tbl');
          for (var t = 0; t < tbls.length; t++) tables.push(tblToRows(tbls[t]));
          continue;
        }
        if (ln === 'pic') { media = true; continue; }
        if (ln === 'grpSp') { walk(ch); continue; }
      }
    }

    var spTree = descendants(slideDoc, 'spTree')[0];
    if (spTree) walk(spTree);
    var heading = title || ('第 ' + slideIdx + ' 页');
    var hasContent = !!title;
    for (var i = 0; i < bodyTexts.length; i++) {
      var bt = bodyTexts[i];
      var indent = repeatStr('  ', Math.min(bt.lvl, 4));
      if (bt.bullet) {
        blocks.push(indent + '- ' + bt.text.replace(/\n/g, ' '));
      } else {
        blocks.push(bt.text);
      }
      hasContent = true;
    }
    for (var ti = 0; ti < tables.length; ti++) {
      var md = mdTable(tables[ti], ctx.warnings);
      if (md) { blocks.push(md); hasContent = true; }
    }
    if (!hasContent) return { blocks: [], title: '', media: media };
    return { blocks: ['## ' + heading].concat(blocks), title: title, media: media };
  }

  function convertPptx(bytes, ctx) {
    if (isOle(bytes)) {
      throw fail('文件已加密（受密码保护）或为旧版 .ppt 格式，请先解除密码或另存为 .pptx 后导入');
    }
    if (!isZip(bytes)) {
      throw fail('不是有效的 PowerPoint（.pptx）文档（文件内容不是 ZIP 格式），可能已损坏或扩展名不符');
    }
    var info = buildZipInfo(bytes, 'PowerPoint 文档');
    if (!info.has('ppt/presentation.xml')) {
      throw fail('不是有效的 PowerPoint（.pptx）文档（缺少 ppt/presentation.xml），可能已损坏或扩展名不符');
    }
    var baseFiles = unzipSelected(bytes, info, function (nm) {
      return nm === 'ppt/presentation.xml' || nm === 'ppt/_rels/presentation.xml.rels' || nm === 'docprops/core.xml';
    });
    var presPaths = [];
    var rels = {};
    try {
      var presDoc = parseXml(baseFiles['ppt/presentation.xml'], 'PowerPoint 演示文稿');
      rels = parseRelsXml(baseFiles['ppt/_rels/presentation.xml.rels']);
      var sldIds = descendants(presDoc, 'sldId');
      for (var i = 0; i < sldIds.length; i++) {
        var rid = attrRelId(sldIds[i]);
        var target = rid && rels[rid] ? rels[rid] : '';
        if (target) {
          var p = resolveZipPath('ppt', target);
          if (info.has(p)) presPaths.push(p);
        }
      }
    } catch (e) {
      if (isKbError(e)) throw e;
      // 回退为按文件名顺序
    }
    if (!presPaths.length) {
      var slides = info.find(/^ppt\/slides\/slide\d+\.xml$/);
      slides.sort(function (a, b) {
        var na = parseInt((/(\d+)\.xml$/i.exec(a) || [0, 0])[1], 10);
        var nb = parseInt((/(\d+)\.xml$/i.exec(b) || [0, 0])[1], 10);
        return na - nb;
      });
      presPaths = slides;
    }
    if (!presPaths.length) throw fail('PowerPoint 文档中没有可读取的幻灯片');
    var want = {};
    for (var w = 0; w < presPaths.length; w++) want[presPaths[w].toLowerCase()] = true;
    var slideFiles = unzipSelected(bytes, info, function (nm) { return !!want[nm]; });
    var allBlocks = [];
    var firstTitle = '';
    var anyMedia = false;
    var slideCount = 0;
    for (var s = 0; s < presPaths.length; s++) {
      var sb = slideFiles[presPaths[s].toLowerCase()];
      if (!sb) continue;
      slideCount++;
      var sDoc;
      try {
        sDoc = parseXml(sb, '幻灯片 ' + slideCount);
      } catch (e2) {
        if (isKbError(e2)) throw e2;
        throw fail('第 ' + slideCount + ' 张幻灯片解析失败（文件可能已损坏）');
      }
      var res = pptxSlideBlocks(sDoc, ctx, slideCount);
      if (res.media) anyMedia = true;
      if (!firstTitle && res.title) firstTitle = res.title;
      for (var b = 0; b < res.blocks.length; b++) allBlocks.push(res.blocks[b]);
    }
    if (anyMedia) addWarn(ctx.warnings, '演示文稿中的图片/图形未转换为文本，已忽略');
    if (!allBlocks.length) throw fail('未从演示文稿中提取到文字内容（文件可能为空或仅包含图片）');
    var title = '';
    var core = baseFiles['docprops/core.xml'];
    if (core) {
      try {
        var cdoc = parseXml(core, '文档属性');
        var tEl = firstChild(cdoc.documentElement, 'title');
        if (tEl) title = textOf(tEl).trim();
      } catch (e3) { /* ignore */ }
    }
    return { markdown: joinBlocks(allBlocks), title: title || firstTitle || baseName(ctx.filename) };
  }

  // ---------- OFD ----------

  function ofdTextObjects(pageDoc) {
    var lines = [];
    var objs = descendants(pageDoc, 'TextObject');
    for (var i = 0; i < objs.length; i++) {
      var codes = descendants(objs[i], 'TextCode');
      var line = '';
      for (var j = 0; j < codes.length; j++) {
        var t = textOf(codes[j]);
        if (!t) continue;
        if (line && /[A-Za-z0-9]$/.test(line) && /^[A-Za-z0-9]/.test(t)) line += ' ';
        line += t;
      }
      line = line.replace(/\u00A0/g, ' ').replace(/[ \t]+/g, ' ').trim();
      if (line) lines.push(line);
    }
    return lines;
  }

  function convertOfd(bytes, ctx) {
    if (!isZip(bytes)) {
      throw fail('不是有效的 OFD 文档（文件内容不是 ZIP 格式），可能已损坏或扩展名不符');
    }
    var info = buildZipInfo(bytes, 'OFD 文档');
    var contentNames = info.find(/content\.xml$/i);
    if (!contentNames.length) {
      throw fail('不是有效的 OFD 文档（缺少页面内容 Content.xml），可能已损坏或扩展名不符');
    }
    var docRoots = info.find(/(^|\/)document\.xml$/i);
    var want = {};
    var i;
    for (i = 0; i < contentNames.length; i++) want[contentNames[i].toLowerCase()] = true;
    for (i = 0; i < docRoots.length; i++) want[docRoots[i].toLowerCase()] = true;
    if (info.has('ofd.xml')) want['ofd.xml'] = true;
    var files = unzipSelected(bytes, info, function (nm) { return !!want[nm]; });

    var pagePaths = [];
    // 优先按 Document.xml 中 Pages/Page 的 BaseLoc 顺序取页
    if (docRoots.length) {
      var docPath = docRoots[0];
      var ofdXml = zipText(files, 'ofd.xml');
      if (ofdXml) {
        try {
          var odoc = parseXml(files['ofd.xml'], 'OFD 入口');
          var dr = descendants(odoc, 'DocRoot')[0];
          if (dr && textOf(dr).trim()) {
            var resolved = normPath(textOf(dr).trim());
            var lowerMap = {};
            for (var di = 0; di < docRoots.length; di++) lowerMap[docRoots[di].toLowerCase()] = docRoots[di];
            if (lowerMap[resolved.toLowerCase()]) docPath = lowerMap[resolved.toLowerCase()];
          }
        } catch (e) { /* ignore */ }
      }
      var docDir = docPath.indexOf('/') >= 0 ? docPath.slice(0, docPath.lastIndexOf('/')) : '';
      var docBytes = files[docPath.toLowerCase()];
      if (docBytes) {
        try {
          var ddoc = parseXml(docBytes, 'OFD 文档结构');
          var pageEls = descendants(ddoc, 'Page');
          for (var pi = 0; pi < pageEls.length; pi++) {
            var baseLoc = attrLocal(pageEls[pi], 'BaseLoc');
            if (!baseLoc) continue;
            var pp = resolveZipPath(docDir, baseLoc);
            if (info.has(pp)) pagePaths.push(info.byLower[pp.toLowerCase()]);
          }
        } catch (e2) {
          if (isKbError(e2)) throw e2;
        }
      }
    }
    if (!pagePaths.length) {
      pagePaths = contentNames.slice();
      pagePaths.sort(function (a, b) {
        var ma = /(\d+)/.exec(a.replace(/^.*\//, ''));
        var mb = /(\d+)/.exec(b.replace(/^.*\//, ''));
        var na = ma ? parseInt(ma[1], 10) : 0;
        var nb = mb ? parseInt(mb[1], 10) : 0;
        return na - nb;
      });
    }
    var pageBlocks = [];
    var pageNum = 0;
    var totalText = 0;
    for (var p = 0; p < pagePaths.length; p++) {
      var pb = files[pagePaths[p].toLowerCase()];
      if (!pb) continue;
      var pDoc;
      try {
        pDoc = parseXml(pb, 'OFD 页面');
      } catch (e3) {
        if (isKbError(e3)) throw e3;
        continue;
      }
      var lines = ofdTextObjects(pDoc);
      if (!lines.length) continue;
      pageNum++;
      var parts = [];
      if (pagePaths.length > 1) parts.push('## 第 ' + pageNum + ' 页');
      for (var l = 0; l < lines.length; l++) parts.push(lines[l]);
      pageBlocks.push(parts.join('\n\n'));
      totalText += lines.length;
    }
    if (!totalText) {
      throw fail('未从 OFD 文档中提取到文字内容（可能是扫描版/图片型 OFD）');
    }
    var md = joinBlocks(pageBlocks);
    return { markdown: md, title: baseName(ctx.filename) };
  }

  // ---------- 文本类格式入口 ----------

  function convertTxtFormat(bytes, ctx) {
    var res = decodeText(bytes);
    var text = normNewlines(res.text).replace(/^\uFEFF/, '');
    text = stripControl(text);
    if (!text.trim()) throw fail('文本文件为空，没有可导入的内容');
    if (res.encoding === 'gb18030') addWarn(ctx.warnings, '文本按 GBK/GB18030 编码识别');
    var md = cleanupMarkdown(text);
    if (!md) throw fail('文本文件为空，没有可导入的内容');
    return { markdown: md, title: baseName(ctx.filename) };
  }

  // ---------- 统一入口 ----------

  function dedupeWarnings(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && out.indexOf(list[i]) < 0) out.push(list[i]);
    }
    return out;
  }

  function toUint8(bytes) {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes && bytes.buffer) {
      return new Uint8Array(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength);
    }
    if (bytes && typeof bytes.length === 'number') return new Uint8Array(bytes);
    return new Uint8Array(0);
  }

  function dispatch(filename, bytes, info) {
    var ext = (info && info.ext) ? String(info.ext).toLowerCase() : extOf(filename);
    var ctx = {
      filename: String(filename == null ? '' : filename),
      ext: ext,
      warnings: []
    };
    var res;
    try {
      res = dispatchByExt(ext, bytes, ctx);
    } catch (e) {
      var err = isKbError(e) ? e : fail('文档转换失败：' + errMsg(e));
      if (ctx.warnings.length) {
        try { err.warnings = dedupeWarnings(ctx.warnings); } catch (e2) { /* ignore */ }
      }
      throw err;
    }
    res = res || {};
    var markdown = res.markdown == null ? '' : String(res.markdown);
    markdown = cleanupMarkdown(markdown);
    if (!markdown) {
      throw fail('未从文档中提取到文字内容（文档可能为空或仅包含图片）');
    }
    var warnings = dedupeWarnings(ctx.warnings);
    var title = res.title ? String(res.title) : baseName(filename);
    return { markdown: markdown, warnings: warnings, title: title };
  }

  function dispatchByExt(ext, bytes, ctx) {
    var res;
    switch (ext) {
      case 'txt':
      case 'text':
        res = convertTxtFormat(bytes, ctx);
        break;
      case 'csv':
        res = convertCsv(bytes, ctx);
        break;
      case 'html':
      case 'htm':
        res = convertHtml(bytes, ctx);
        break;
      case 'docx':
      case 'docm':
      case 'dotx':
        res = convertDocx(bytes, ctx);
        break;
      case 'doc':
      case 'dot':
        res = convertDoc(bytes, ctx);
        break;
      case 'wps':
      case 'wpt':
        if (isZip(bytes)) {
          res = convertDocx(bytes, ctx);
        } else if (isOle(bytes)) {
          res = convertDoc(bytes, ctx);
        } else if (isRtfText(bytes)) {
          addWarn(ctx.warnings, '该 WPS 文件内容为 RTF 文本，已按 RTF 解析');
          res = convertRtf(bytes, ctx);
        } else {
          throw fail('无法识别的 WPS 文件格式（既不是 Word 兼容的 OOXML/OLE 文档，也不是 RTF），请用 WPS 或 Word 打开后另存为 .docx 再导入');
        }
        break;
      case 'rtf':
        res = convertRtf(bytes, ctx);
        break;
      case 'odt':
        res = convertOdt(bytes, ctx);
        break;
      case 'xlsx':
        res = convertXlsx(bytes, ctx);
        break;
      case 'pptx':
        res = convertPptx(bytes, ctx);
        break;
      case 'ofd':
        res = convertOfd(bytes, ctx);
        break;
      default:
        throw fail('暂不支持 .' + (ext || '未知') + ' 格式（文档转换模块无法处理）');
    }
    return res;
  }

  function convert(filename, bytes, info) {
    return new Promise(function (resolve, reject) {
      var warnings = [];
      try {
        var data = toUint8(bytes);
        if (!data.length) throw fail('文件为空，没有可导入的内容');
        var res = dispatch(filename, data, info);
        resolve(res);
      } catch (e) {
        var err = isKbError(e) ? e : fail('文档转换失败：' + errMsg(e));
        reject(err);
      }
    });
  }

  window.__KB_CONVERT_OFFICE__ = {
    convert: convert,
    version: '1.0.0'
  };
})();

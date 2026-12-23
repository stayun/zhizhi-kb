(function () {
  'use strict';

  // 统一入口：按扩展名识别格式，读成字节后交给本地转换模块（全部在浏览器内完成，不联网）。
  var FORMATS = {
    md: { label: 'Markdown', kind: 'markdown' },
    markdown: { label: 'Markdown', kind: 'markdown' },
    txt: { label: '纯文本', kind: 'office' },
    text: { label: '纯文本', kind: 'office' },
    pdf: { label: 'PDF', kind: 'pdf' },
    docx: { label: 'Word 文档', kind: 'office' },
    docm: { label: 'Word 文档', kind: 'office' },
    dotx: { label: 'Word 模板', kind: 'office' },
    doc: { label: 'Word 文档（旧版）', kind: 'office' },
    dot: { label: 'Word 模板（旧版）', kind: 'office' },
    wps: { label: 'WPS 文字', kind: 'office' },
    wpt: { label: 'WPS 模板', kind: 'office' },
    rtf: { label: 'RTF 文档', kind: 'office' },
    odt: { label: 'OpenDocument 文档', kind: 'office' },
    html: { label: 'HTML 文档', kind: 'office' },
    htm: { label: 'HTML 文档', kind: 'office' },
    csv: { label: 'CSV 表格', kind: 'office' },
    xlsx: { label: 'Excel 表格', kind: 'office' },
    pptx: { label: 'PowerPoint 演示文稿', kind: 'office' },
    ofd: { label: 'OFD 版式文档', kind: 'office' }
  };
  var EXT_ORDER = ['md', 'markdown', 'txt', 'text', 'pdf', 'docx', 'docm', 'dotx', 'doc', 'dot',
    'wps', 'wpt', 'rtf', 'odt', 'html', 'htm', 'csv', 'xlsx', 'pptx', 'ofd'];
  var ACCEPT = EXT_ORDER.map(function (e) { return '.' + e; }).join(',');
  var UNSUPPORTED_HINTS = {
    xls: '旧版 Excel（.xls）暂不支持，请另存为 .xlsx 后导入',
    et: 'WPS 表格（.et）暂不支持，请另存为 .xlsx 后导入',
    ppt: '旧版 PowerPoint（.ppt）暂不支持，请另存为 .pptx 后导入',
    dps: 'WPS 演示（.dps）暂不支持，请另存为 .pptx 后导入',
    ods: 'ODS 表格暂不支持，请另存为 .xlsx 后导入',
    odp: 'ODP 演示文稿暂不支持，请另存为 .pptx 后导入'
  };

  function errMsg(err) {
    if (err && typeof err === 'object' && err.message) return String(err.message);
    return String(err == null ? '未知错误' : err);
  }

  function extOf(filename) {
    var base = String(filename == null ? '' : filename).replace(/\\/g, '/');
    var slash = base.lastIndexOf('/');
    if (slash >= 0) base = base.slice(slash + 1);
    var dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
  }

  function detect(filename) {
    var ext = extOf(filename);
    var fmt = FORMATS[ext] || null;
    return {
      ext: ext,
      supported: !!fmt,
      kind: fmt ? fmt.kind : '',
      label: fmt ? fmt.label : (ext ? ext.toUpperCase() : '未知格式')
    };
  }

  function supportedText() {
    return 'Markdown、TXT、PDF、Word（.docx/.doc/.wps）、RTF、ODT、HTML、CSV、XLSX、PPTX、OFD';
  }

  function readBytes(file) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader === 'undefined') {
        reject(new Error('当前浏览器不支持本地文件读取（缺少 FileReader）'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var buf = reader.result;
        if (buf == null) { resolve(new Uint8Array(0)); return; }
        try {
          resolve(new Uint8Array(buf));
        } catch (e) {
          reject(new Error('读取文件失败：' + errMsg(e)));
        }
      };
      reader.onerror = function () {
        reject(new Error('读取文件失败：' + errMsg(reader.error || '未知错误')));
      };
      reader.onabort = function () {
        reject(new Error('读取文件已取消'));
      };
      try {
        reader.readAsArrayBuffer(file);
      } catch (e) {
        reject(new Error('读取文件失败：' + errMsg(e)));
      }
    });
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      try {
        return new TextDecoder('utf-8').decode(bytes);
      } catch (e) { /* 回退手写解码 */ }
    }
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

  function convert(file) {
    var name = (file && file.name) ? String(file.name) : '';
    var info = detect(name);
    if (!info.supported) {
      var hint = UNSUPPORTED_HINTS[info.ext];
      var msg = hint || ('暂不支持 .' + (info.ext || '未知') + ' 格式。当前支持：' + supportedText());
      return Promise.resolve({ ok: false, format: info.ext, label: info.label, markdown: '', warnings: [], errors: [msg] });
    }
    if (info.kind === 'markdown') {
      return readBytes(file).then(function (bytes) {
        return { ok: true, format: info.ext, label: info.label, markdown: decodeUtf8(bytes), warnings: [] };
      }).catch(function (err) {
        return { ok: false, format: info.ext, label: info.label, markdown: '', warnings: [], errors: [errMsg(err)] };
      });
    }
    return readBytes(file).then(function (bytes) {
      if (!bytes.length) throw new Error('文件为空，没有可导入的内容');
      if (info.kind === 'pdf') {
        var pdf = window.__KB_CONVERT_PDF__;
        if (!pdf || typeof pdf.convert !== 'function') throw new Error('PDF 转换模块未加载（缺少 kb-convert-pdf.js）');
        return pdf.convert(name, bytes, info);
      }
      var office = window.__KB_CONVERT_OFFICE__;
      if (!office || typeof office.convert !== 'function') throw new Error('文档转换模块未加载（缺少 kb-convert-office.js）');
      return office.convert(name, bytes, info);
    }).then(function (res) {
      res = res || {};
      var md = res.markdown == null ? '' : String(res.markdown);
      if (!md.replace(/\s+/g, '')) throw new Error('未提取到可导入的文字内容（可能是扫描件或空文档）');
      return {
        ok: true,
        format: info.ext,
        label: res.label || info.label,
        markdown: md,
        warnings: Array.isArray(res.warnings) ? res.warnings.slice() : []
      };
    }).catch(function (err) {
      return {
        ok: false,
        format: info.ext,
        label: info.label,
        markdown: '',
        warnings: (err && Array.isArray(err.warnings)) ? err.warnings.slice() : [],
        errors: [errMsg(err)]
      };
    });
  }

  window.__KB_CONVERT__ = {
    accept: ACCEPT,
    formats: FORMATS,
    supportedText: supportedText,
    extOf: extOf,
    detect: detect,
    convert: convert
  };
})();

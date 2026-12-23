(function () {
  'use strict';

  var BASE_CATEGORIES = ['法律', '司法解释', '行政法规', '部门法规'];
  var DEFAULT_EXTRA_FOLDERS = ['部门法规', '市局执法指引', '分局执法指引', '未分类'];
  var FALLBACK_CATEGORY = '未分类';
  var ALLOWED_STATUS = { valid: 1, repealed: 1, revised: 1, pending: 1 };
  var STATUS_ALIAS = { '有效': 'valid', '已废止': 'repealed', '已修改': 'revised', '尚未生效': 'pending' };
  var FM_ALIASES = {
    id: 'id',
    title: 'title',
    category: 'category',
    issuer: 'issuer',
    doc_no: 'docNo',
    docNo: 'docNo',
    publish_date: 'publishDate',
    publishDate: 'publishDate',
    effective_date: 'effectiveDate',
    effectiveDate: 'effectiveDate',
    expiry_date: 'expiryDate',
    expiryDate: 'expiryDate',
    status: 'status',
    status_reason: 'statusReason',
    statusReason: 'statusReason',
    repealed_by: 'repealedBy',
    repealedBy: 'repealedBy',
    repeal_date: 'repealDate',
    repealDate: 'repealDate',
    tags: 'tags',
    source: 'source'
  };
  var CN_DIGITS = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  var CN_UNITS = { '十': 10, '百': 100, '千': 1000 };
  var HEADING_RE = /^#{1,6}[ \t]+/;
  var IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)/g;
  var LINK_RE = /\[([^\]]+)\]\([^)]*\)/g;
  var ARTICLE_RE_SRC = '^第([零〇一二两三四五六七八九十百千0-9]+)条(?:之([一二三四五六七八九十]+))?';
  var FIELD_WEIGHTS = { title: 4, head: 0.5, tail: 0.15, issuer: 2.5, docNo: 2.5, filename: 1.2, category: 2 };
  var FIELD_CAPS = { title: 3, head: 3, tail: 4, issuer: 2, docNo: 2, filename: 2, category: 2 };
  var CATEGORY_RULES = [
    {
      category: '法律',
      terms: [
        { term: '全国人民代表大会常务委员会', weight: 16 },
        { term: '全国人民代表大会', weight: 14 },
        { term: '主席令', weight: 14 },
        { term: '根据宪法', weight: 8 },
        { term: '中华人民共和国', weight: 6 },
        { term: '本法', weight: 5 }
      ]
    },
    {
      category: '行政法规',
      terms: [
        { term: '国务院令', weight: 15 },
        { term: '行政法规', weight: 10 },
        { term: '国务院', weight: 9 },
        { term: '本条例', weight: 6 }
      ]
    },
    {
      category: '司法解释',
      terms: [
        { term: '法释', weight: 15 },
        { term: '最高人民法院', weight: 14 },
        { term: '最高人民检察院', weight: 14 },
        { term: '司法解释', weight: 10 },
        { term: '批复', weight: 7 },
        { term: '审判', weight: 5 }
      ]
    },
    {
      category: '部门法规',
      terms: [
        { term: '公安部令', weight: 15 },
        { term: '部门规章', weight: 10 },
        { term: '公安部', weight: 9 },
        { term: '部令', weight: 8 },
        { term: '部门法规', weight: 8 },
        { term: '本办法', weight: 6 },
        { term: '本规定', weight: 6 }
      ]
    },
    {
      category: '市局执法指引',
      terms: [
        { term: '市公安局', weight: 15 },
        { term: '市局', weight: 11 },
        { term: '执法指引', weight: 12 },
        { term: '工作指引', weight: 8 }
      ]
    },
    {
      category: '分局执法指引',
      terms: [
        { term: '分局执法指引', weight: 22 },
        { term: '公安分局', weight: 20 },
        { term: '分局', weight: 18 },
        { term: '执法指引', weight: 12 }
      ]
    }
  ];

  var dbPromise = null;

  function str(v) {
    return v == null ? '' : String(v);
  }

  function trimStr(v) {
    return str(v).replace(/^\s+|\s+$/g, '');
  }

  function utf8Length(s) {
    s = str(s);
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  function nfkc(s) {
    try {
      return str(s).normalize('NFKC');
    } catch (e) {
      return str(s);
    }
  }

  function getConfig() {
    try {
      if (typeof window !== 'undefined' && window && window.__KB_MANAGE__ && typeof window.__KB_MANAGE__ === 'object') {
        return window.__KB_MANAGE__;
      }
    } catch (e) { /* 忽略 */ }
    return {};
  }

  function getDbName() {
    return trimStr(getConfig().dbName) || 'zhizhi-kb';
  }

  function getExtraFolders() {
    var extra = getConfig().extraFolders;
    return Array.isArray(extra) ? extra : DEFAULT_EXTRA_FOLDERS;
  }

  function allFolderNames() {
    var out = [];
    function add(v) {
      v = trimStr(v);
      if (v && out.indexOf(v) === -1) out.push(v);
    }
    var i;
    for (i = 0; i < BASE_CATEGORIES.length; i++) add(BASE_CATEGORIES[i]);
    var extra = getExtraFolders();
    for (i = 0; i < extra.length; i++) add(extra[i]);
    return out;
  }

  /* ---------- IndexedDB ---------- */

  function isAvailable() {
    try {
      return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
    } catch (e) {
      return false;
    }
  }

  function readableError(prefix, err) {
    var msg = '';
    try {
      msg = (err && err.message) ? String(err.message) : (err ? String(err) : '');
    } catch (e) {
      msg = '';
    }
    return new Error(prefix + (msg ? '：' + msg : ''));
  }

  function ensureStores(db) {
    if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('deleted')) db.createObjectStore('deleted', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
  }

  function openDB() {
    if (!isAvailable()) {
      return Promise.reject(new Error('当前浏览器不支持本地数据库（IndexedDB），无法导入或删除文档'));
    }
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req;
      try {
        req = indexedDB.open(getDbName(), 1);
      } catch (e) {
        dbPromise = null;
        reject(readableError('无法打开本地数据库', e));
        return;
      }
      req.onupgradeneeded = function () {
        ensureStores(req.result);
      };
      req.onsuccess = function () {
        var db = req.result;
        try {
          db.onversionchange = function () {
            try { db.close(); } catch (e) { /* 忽略 */ }
            dbPromise = null;
          };
        } catch (e) { /* 忽略 */ }
        resolve(db);
      };
      req.onerror = function () {
        dbPromise = null;
        reject(readableError('无法打开本地数据库', req.error));
      };
      req.onblocked = function () {
        dbPromise = null;
        reject(new Error('本地数据库被其他页面占用，请关闭其他标签页后重试'));
      };
    });
    return dbPromise;
  }

  function getAllFrom(db, storeName, label) {
    return new Promise(function (resolve, reject) {
      var tx;
      try {
        tx = db.transaction(storeName, 'readonly');
      } catch (e) {
        reject(readableError(label || '读取本地数据库失败', e));
        return;
      }
      var items = [];
      var req;
      try {
        req = tx.objectStore(storeName).getAll();
      } catch (e) {
        reject(readableError(label || '读取本地数据库失败', e));
        return;
      }
      req.onsuccess = function () {
        items = req.result || [];
      };
      tx.oncomplete = function () {
        resolve(items);
      };
      tx.onerror = function () {
        reject(readableError(label || '读取本地数据库失败', tx.error));
      };
      tx.onabort = function () {
        reject(readableError(label || '读取本地数据库失败', tx.error));
      };
    });
  }

  function toDeletedMap(list) {
    var out = {};
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var id = (item && item.id != null) ? String(item.id) : '';
      if (!id) continue;
      if (id === '__proto__') {
        try {
          Object.defineProperty(out, id, { value: true, enumerable: true, configurable: true, writable: true });
        } catch (e) { /* 忽略 */ }
      } else {
        out[id] = true;
      }
    }
    return out;
  }

  function sanitizeFolders(value) {
    var out = [];
    if (!Array.isArray(value)) return out;
    for (var i = 0; i < value.length; i++) {
      if (typeof value[i] !== 'string') continue;
      var name = trimStr(value[i]);
      if (name && out.indexOf(name) === -1) out.push(name);
    }
    return out;
  }

  function foldersFromMeta(list) {
    if (!Array.isArray(list)) return [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (item && item.key === 'customFolders') return sanitizeFolders(item.value);
    }
    return [];
  }

  function loadOverlay() {
    if (!isAvailable()) return Promise.resolve({ docs: [], deleted: {} });
    return openDB().then(function (db) {
      return Promise.all([
        getAllFrom(db, 'docs', '读取本地导入文档失败'),
        getAllFrom(db, 'deleted', '读取本地删除记录失败')
      ]);
    }).then(function (res) {
      return {
        docs: Array.isArray(res[0]) ? res[0] : [],
        deleted: toDeletedMap(res[1])
      };
    }).catch(function () {
      return { docs: [], deleted: {} };
    });
  }

  function getUserState() {
    return openDB().then(function (db) {
      return Promise.all([
        getAllFrom(db, 'docs', '读取本地导入文档失败'),
        getAllFrom(db, 'deleted', '读取本地删除记录失败'),
        getAllFrom(db, 'meta', '读取本地分类设置失败')
      ]);
    }).then(function (res) {
      return {
        docs: Array.isArray(res[0]) ? res[0] : [],
        deleted: toDeletedMap(res[1]),
        customFolders: foldersFromMeta(res[2])
      };
    });
  }

  function addCustomFolder(name) {
    var input = typeof name === 'string' ? trimStr(name) : '';
    var inputValid = input.length >= 1 && input.length <= 20;
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction('meta', 'readwrite');
        } catch (e) {
          reject(readableError('保存自定义分类失败', e));
          return;
        }
        var store = tx.objectStore('meta');
        var current = [];
        var result = [];
        var failed = false;
        function fail(err) {
          if (failed) return;
          failed = true;
          try { tx.abort(); } catch (e) { /* 忽略 */ }
          reject(err);
        }
        var req;
        try {
          req = store.get('customFolders');
        } catch (e) {
          fail(readableError('保存自定义分类失败', e));
          return;
        }
        req.onsuccess = function () {
          try {
            current = sanitizeFolders(req.result && req.result.value);
            result = current;
            var valid = input.length >= 1 && input.length <= 20;
            if (!valid) return;
            if (allFolderNames().indexOf(input) !== -1 || current.indexOf(input) !== -1) return;
            result = current.concat([input]);
            store.put({ key: 'customFolders', value: result });
          } catch (e) {
            fail(readableError('保存自定义分类失败', e));
          }
        };
        tx.oncomplete = function () {
          if (!failed) resolve(result);
        };
        tx.onerror = function () {
          fail(readableError('保存自定义分类失败', tx.error));
        };
        tx.onabort = function () {
          fail(readableError('保存自定义分类失败', tx.error));
        };
      });
    }).catch(function (err) {
      if (!inputValid) return [];
      throw err;
    });
  }

  /* ---------- 导入 ---------- */

  function random36(len) {
    var s = '';
    while (s.length < len) s += Math.random().toString(36).slice(2);
    return s.slice(0, len);
  }

  function makeDocId(ms, used) {
    for (var i = 0; i < 10; i++) {
      var id = 'IMP-' + ms.toString(36) + '-' + random36(6);
      if (!used[id]) return id;
    }
    var base = 'IMP-' + ms.toString(36) + '-' + random36(6) + '-';
    var n = 0;
    while (used[base + n]) n++;
    return base + n;
  }

  function normalizeTags(v) {
    var out = [];
    function add(t) {
      t = trimStr(t);
      if (t) out.push(t);
    }
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) add(v[i]);
    } else if (typeof v === 'string') {
      var parts = v.split(/[,，]/);
      for (var j = 0; j < parts.length; j++) add(parts[j]);
    }
    return out;
  }

  function pad2(x) {
    var n = parseInt(x, 10);
    if (!isFinite(n)) return str(x);
    return n < 10 ? '0' + n : String(n);
  }

  function normalizeDate(value, field, filename, warnings) {
    var v = trimStr(value);
    if (!v) return '';
    var n = trimStr(nfkc(v));
    var m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(n);
    if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
    var m2 = /^(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(n);
    if (m2) return m2[1] + '-' + pad2(m2[2]) + '-' + pad2(m2[3]);
    if (warnings) {
      warnings.push((filename ? filename + '：' : '') + field + ' 不是可识别的日期“' + v + '”，已原样保留');
    }
    return v;
  }

  function normalizeStatusValue(raw, warnings) {
    var s = trimStr(raw);
    if (!s) return 'valid';
    var low = s.toLowerCase();
    if (low === 'auto') return 'valid';
    if (ALLOWED_STATUS[low]) return low;
    if (STATUS_ALIAS[s]) return STATUS_ALIAS[s];
    if (warnings) warnings.push('未知的效力状态“' + s + '”，已按“有效”处理');
    return 'valid';
  }

  function normalizeArticles(input, text) {
    var out = [];
    if (Array.isArray(input)) {
      for (var i = 0; i < input.length; i++) {
        var a = input[i];
        if (!a || typeof a !== 'object') continue;
        var n = a.n;
        if (typeof n !== 'number' && typeof n !== 'string') continue;
        out.push({
          n: n,
          label: str(a.label),
          text: str(a.text),
          start: (typeof a.start === 'number' && isFinite(a.start)) ? a.start : 0
        });
      }
    }
    if (out.length) return out;
    return splitArticles(text);
  }

  function buildImportedDoc(src, id, filename, iso) {
    var text = typeof src.text === 'string' ? src.text : str(src.text);
    var source = trimStr(src.source) || filename || '网页导入';
    return {
      id: id,
      sourceId: trimStr(src.id),
      title: trimStr(src.title),
      category: trimStr(src.category),
      issuer: trimStr(src.issuer),
      docNo: trimStr(src.docNo),
      publishDate: normalizeDate(src.publishDate, 'publishDate', null, null),
      effectiveDate: normalizeDate(src.effectiveDate, 'effectiveDate', null, null),
      expiryDate: normalizeDate(src.expiryDate, 'expiryDate', null, null),
      status: normalizeStatusValue(src.status, null),
      statusReason: trimStr(src.statusReason),
      repealedBy: trimStr(src.repealedBy),
      repealDate: normalizeDate(src.repealDate, 'repealDate', null, null),
      tags: normalizeTags(src.tags),
      text: text,
      articles: normalizeArticles(src.articles, text),
      source: source,
      importedAt: iso,
      importFilename: filename,
      filename: filename
    };
  }

  function getBuiltinMetaDocs() {
    try {
      if (typeof window !== 'undefined' && window && window.__KB_META__ && Array.isArray(window.__KB_META__.docs)) {
        return window.__KB_META__.docs;
      }
    } catch (e) { /* 忽略 */ }
    return [];
  }

  function indexBuiltinDocs(list) {
    var map = { id: Object.create(null), title: Object.create(null) };
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      if (!d || typeof d !== 'object' || d.id == null) continue;
      var id = trimStr(d.id);
      if (id && !map.id[id]) map.id[id] = d;
      var title = trimStr(d.title);
      if (title && !map.title[title]) map.title[title] = d;
    }
    return map;
  }

  function buildOpenedDoc(p, docId, iso) {
    return buildImportedDoc(p.src, docId, p.filename, iso);
  }

  function putDocAndRecord(docsStore, recStore, p, docId, iso) {
    var doc = buildOpenedDoc(p, docId, iso);
    docsStore.put(doc);
    recStore.put({
      id: 'REC-' + docId,
      time: iso,
      filename: p.filename,
      title: doc.title,
      category: doc.category,
      docId: docId,
      status: 'ok',
      size: utf8Length(p.text)
    });
    return doc;
  }

  function mergePreparedDocs(db, prepared, existingDocs) {
    return new Promise(function (resolve, reject) {
      var tx;
      try {
        tx = db.transaction(['docs', 'records', 'deleted'], 'readwrite');
      } catch (e) {
        reject(readableError('写入本地数据库失败', e));
        return;
      }
      var docsStore = tx.objectStore('docs');
      var recStore = tx.objectStore('records');
      var delStore = tx.objectStore('deleted');
      var builtins = indexBuiltinDocs(getBuiltinMetaDocs());
      var bySourceId = Object.create(null);
      var byFilename = Object.create(null);
      var byTitle = Object.create(null);
      var used = Object.create(null);
      for (var i = 0; i < existingDocs.length; i++) {
        var ex = existingDocs[i];
        if (!ex || typeof ex !== 'object' || ex.id == null) continue;
        used[String(ex.id)] = true;
        var exSid = trimStr(ex.sourceId);
        if (exSid && !bySourceId[exSid]) bySourceId[exSid] = ex;
        var exFn = trimStr(ex.importFilename || ex.filename);
        if (exFn && !byFilename[exFn]) byFilename[exFn] = ex;
        var exTitle = trimStr(ex.title);
        if (exTitle && !byTitle[exTitle]) byTitle[exTitle] = ex;
      }
      var result = [];
      var failed = false;
      function fail(err) {
        if (failed) return;
        failed = true;
        try { tx.abort(); } catch (e) { /* 忽略 */ }
        reject(err);
      }
      try {
        var baseMs = Date.now();
        for (var j = 0; j < prepared.length; j++) {
          var p = prepared[j];
          var nowMs = baseMs + j;
          var iso = new Date(nowMs).toISOString();
          var srcId = trimStr(p.src.id);
          var title = trimStr(p.src.title);
          var fn = p.filename;
          var match = (srcId && bySourceId[srcId]) || (fn && byFilename[fn]) || (title && byTitle[title]) || null;
          var docId;
          var updated = false;
          if (match) {
            docId = String(match.id);
            updated = true;
          } else {
            var builtin = (srcId && builtins.id[srcId]) || (title && builtins.title[title]) || null;
            if (builtin && builtin.id != null) delStore.put({ id: String(builtin.id), deletedAt: iso });
            docId = makeDocId(nowMs, used);
          }
          used[docId] = true;
          var doc = putDocAndRecord(docsStore, recStore, p, docId, iso);
          if (srcId) bySourceId[srcId] = doc;
          if (fn) byFilename[fn] = doc;
          if (doc.title) byTitle[doc.title] = doc;
          result.push({ docId: docId, title: doc.title, category: doc.category, time: iso, updated: updated });
        }
      } catch (e) {
        fail(readableError('写入本地数据库失败', e));
        return;
      }
      tx.oncomplete = function () {
        if (!failed) resolve(result);
      };
      tx.onerror = function () {
        fail(readableError('写入本地数据库失败', tx.error));
      };
      tx.onabort = function () {
        fail(readableError('写入本地数据库失败', tx.error || new Error('事务已中止')));
      };
    });
  }

  function overwritePreparedDocs(db, prepared) {
    return new Promise(function (resolve, reject) {
      var tx;
      try {
        tx = db.transaction(['docs', 'records', 'deleted'], 'readwrite');
      } catch (e) {
        reject(readableError('写入本地数据库失败', e));
        return;
      }
      var docsStore = tx.objectStore('docs');
      var recStore = tx.objectStore('records');
      var delStore = tx.objectStore('deleted');
      var result = [];
      var failed = false;
      function fail(err) {
        if (failed) return;
        failed = true;
        try { tx.abort(); } catch (e) { /* 忽略 */ }
        reject(err);
      }
      try {
        docsStore.clear();
        recStore.clear();
        delStore.clear();
        var baseMs = Date.now();
        var clearIso = new Date(baseMs).toISOString();
        var builtins = getBuiltinMetaDocs();
        for (var i = 0; i < builtins.length; i++) {
          var b = builtins[i];
          if (b && b.id != null && trimStr(b.id)) delStore.put({ id: String(b.id), deletedAt: clearIso });
        }
        var used = Object.create(null);
        for (var j = 0; j < prepared.length; j++) {
          var p = prepared[j];
          var nowMs = baseMs + j;
          var iso = new Date(nowMs).toISOString();
          var docId = makeDocId(nowMs, used);
          used[docId] = true;
          var doc = putDocAndRecord(docsStore, recStore, p, docId, iso);
          result.push({ docId: docId, title: doc.title, category: doc.category, time: iso, updated: false });
        }
      } catch (e) {
        fail(readableError('写入本地数据库失败', e));
        return;
      }
      tx.oncomplete = function () {
        if (!failed) resolve(result);
      };
      tx.onerror = function () {
        fail(readableError('写入本地数据库失败', tx.error));
      };
      tx.onabort = function () {
        fail(readableError('写入本地数据库失败', tx.error || new Error('事务已中止')));
      };
    });
  }

  function importPreparedDocs(items, options) {
    if (!Array.isArray(items)) {
      return Promise.reject(new Error('导入数据格式错误：应为数组'));
    }
    var prepared = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item || typeof item !== 'object') {
        return Promise.reject(new Error('第 ' + (i + 1) + ' 项导入数据格式错误'));
      }
      var src = item.doc;
      if (!src || typeof src !== 'object') {
        return Promise.reject(new Error('第 ' + (i + 1) + ' 项缺少文档数据'));
      }
      var filename = trimStr(item.filename);
      var title = trimStr(src.title);
      var category = trimStr(src.category);
      var text = typeof src.text === 'string' ? src.text : str(src.text);
      var who = filename ? '“' + filename + '”' : ('第 ' + (i + 1) + ' 篇');
      if (!title) return Promise.reject(new Error(who + '缺少标题'));
      if (!category) return Promise.reject(new Error(who + '缺少分类'));
      if (!text.replace(/\s+/g, '')) return Promise.reject(new Error(who + '正文为空'));
      prepared.push({ filename: filename, src: src, text: text });
    }
    if (!prepared.length) return Promise.resolve([]);
    var overwrite = !!(options && options.overwrite);

    return openDB().then(function (db) {
      if (overwrite) return overwritePreparedDocs(db, prepared);
      return getAllFrom(db, 'docs', '读取本地导入文档失败').then(function (existing) {
        return mergePreparedDocs(db, prepared, Array.isArray(existing) ? existing : []);
      });
    });
  }

  function deleteDocs(ids) {
    if (!Array.isArray(ids)) return Promise.reject(new Error('文档 ID 列表无效'));
    var list = [];
    var seen = {};
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i] == null ? '' : trimStr(ids[i]);
      if (!id || seen[id]) continue;
      seen[id] = true;
      list.push(id);
    }
    if (!list.length) return Promise.resolve();
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction(['deleted', 'docs'], 'readwrite');
        } catch (e) {
          reject(readableError('删除文档失败', e));
          return;
        }
        try {
          var delStore = tx.objectStore('deleted');
          var docStore = tx.objectStore('docs');
          var now = new Date().toISOString();
          for (var j = 0; j < list.length; j++) {
            delStore.put({ id: list[j], deletedAt: now });
            docStore.delete(list[j]);
          }
        } catch (e) {
          try { tx.abort(); } catch (e2) { /* 忽略 */ }
          reject(readableError('删除文档失败', e));
          return;
        }
        tx.oncomplete = function () {
          resolve();
        };
        tx.onerror = function () {
          reject(readableError('删除文档失败', tx.error));
        };
        tx.onabort = function () {
          reject(readableError('删除文档失败', tx.error || new Error('事务已中止')));
        };
      });
    });
  }

  function deleteDoc(id) {
    var idStr = (id == null) ? '' : trimStr(id);
    if (!idStr) return Promise.reject(new Error('文档 ID 无效'));
    return deleteDocs([idStr]);
  }

  function getRecords() {
    return openDB().then(function (db) {
      return getAllFrom(db, 'records', '读取导入记录失败');
    }).then(function (list) {
      var out = Array.isArray(list) ? list.slice() : [];
      out.sort(function (a, b) {
        var ta = (a && a.time != null) ? String(a.time) : '';
        var tb = (b && b.time != null) ? String(b.time) : '';
        if (ta === tb) return 0;
        return ta < tb ? 1 : -1;
      });
      return out;
    });
  }

  /* ---------- Markdown 解析 ---------- */

  function stripComment(s) {
    var quote = null;
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (quote) {
        if (c === '\\' && quote === '"') {
          i++;
          continue;
        }
        if (c === quote) quote = null;
      } else {
        if (c === '"' || c === "'") {
          quote = c;
        } else if (c === '#' && (i === 0 || s.charAt(i - 1) === ' ' || s.charAt(i - 1) === '\t')) {
          return s.slice(0, i).replace(/\s+$/, '');
        }
      }
    }
    return s.replace(/\s+$/, '');
  }

  function unquote(v) {
    v = trimStr(v);
    if (v.length >= 2 && v.charAt(0) === '"' && v.charAt(v.length - 1) === '"') {
      try {
        var val = JSON.parse(v);
        if (typeof val === 'string') return val;
      } catch (e) { /* 回退去引号 */ }
      return v.slice(1, -1);
    }
    if (v.length >= 2 && v.charAt(0) === "'" && v.charAt(v.length - 1) === "'") {
      return v.slice(1, -1).replace(/''/g, "'");
    }
    return v;
  }

  function parseListValue(v) {
    v = trimStr(v);
    if (!v) return [];
    if (v.charAt(0) === '[') {
      try {
        var val = JSON.parse(v);
        if (Array.isArray(val)) {
          var jsonOut = [];
          for (var j = 0; j < val.length; j++) {
            var jt = trimStr(val[j]);
            if (jt) jsonOut.push(jt);
          }
          return jsonOut;
        }
      } catch (e) { /* 回退逗号切分 */ }
      var inner = v.charAt(v.length - 1) === ']' ? v.slice(1, -1) : v.slice(1);
      var parts = inner.split(/[,，]/);
      var listOut = [];
      for (var i = 0; i < parts.length; i++) {
        var item = unquote(trimStr(parts[i]));
        if (item) listOut.push(item);
      }
      return listOut;
    }
    var rawParts = unquote(v).split(/[,，]/);
    var out = [];
    for (var k = 0; k < rawParts.length; k++) {
      var t = trimStr(rawParts[k]);
      if (t) out.push(t);
    }
    return out;
  }

  function parseFrontMatter(fmText, warnings) {
    var meta = {};
    var lines = fmText.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var lineno = i + 2;
      if (!trimStr(line)) continue;
      if (line.replace(/^\s+/, '').charAt(0) === '#') continue;
      if (line.charAt(0) === ' ' || line.charAt(0) === '\t') continue;
      var colon = line.indexOf(':');
      if (colon < 0) {
        warnings.push('front matter 第 ' + lineno + ' 行无法解析，已忽略');
        continue;
      }
      var key = trimStr(line.slice(0, colon));
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        warnings.push('front matter 第 ' + lineno + ' 行键名非法（' + key + '），已忽略');
        continue;
      }
      var val = stripComment(line.slice(colon + 1));
      if (key === 'tags' || trimStr(val).charAt(0) === '[') {
        meta[key] = parseListValue(val);
      } else {
        meta[key] = unquote(val);
      }
    }
    return meta;
  }

  function cleanInline(s) {
    return trimStr(str(s)
      .replace(IMAGE_RE, '$1')
      .replace(LINK_RE, '$1')
      .replace(/[`*_]/g, ''));
  }

  function firstHeading(body) {
    var lines = str(body).split('\n');
    for (var i = 0; i < lines.length; i++) {
      var m = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(lines[i]);
      if (m) {
        var t = cleanInline(m[1]);
        if (t) return t;
      }
    }
    return '';
  }

  function filenameStem(fname) {
    var base = trimStr(fname).replace(/\\/g, '/');
    var idx = base.lastIndexOf('/');
    if (idx !== -1) base = base.slice(idx + 1);
    base = base.replace(/\.[^.]+$/, '');
    return trimStr(base);
  }

  function markdownToText(body, title) {
    var lines = str(body).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    var cleaned = [];
    var i;
    for (i = 0; i < lines.length; i++) {
      var line = lines[i];
      line = line.replace(HEADING_RE, '');
      line = line.replace(IMAGE_RE, '$1');
      line = line.replace(LINK_RE, '$1');
      line = line.replace(/`/g, '').replace(/\*\*/g, '').replace(/__/g, '');
      cleaned.push(line.replace(/\s+$/, ''));
    }
    for (i = 0; i < cleaned.length; i++) {
      if (trimStr(cleaned[i])) {
        if (trimStr(cleaned[i]) === trimStr(title)) cleaned.splice(i, 1);
        break;
      }
    }
    while (cleaned.length && !trimStr(cleaned[0])) cleaned.shift();
    while (cleaned.length && !trimStr(cleaned[cleaned.length - 1])) cleaned.pop();
    return cleaned.join('\n');
  }

  function cnToInt(raw) {
    var s = str(raw);
    if (/^[0-9]+$/.test(s)) return parseInt(s, 10);
    var total = 0;
    var number = 0;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
        number = CN_DIGITS[ch];
      } else if (Object.prototype.hasOwnProperty.call(CN_UNITS, ch)) {
        var unit = CN_UNITS[ch];
        if (number === 0) number = 1;
        total += number * unit;
        number = 0;
      } else {
        return NaN;
      }
    }
    return total + number;
  }

  function splitArticles(text) {
    var s = str(text);
    var re = new RegExp(ARTICLE_RE_SRC, 'gm');
    var matches = [];
    var m;
    while ((m = re.exec(s)) !== null) {
      matches.push({ index: m.index, raw: m[0], base: m[1], suffix: m[2] || '' });
      if (m[0].length === 0) re.lastIndex++;
    }
    var arts = [];
    for (var i = 0; i < matches.length; i++) {
      var cur = matches[i];
      var start = cur.index;
      var end = (i + 1 < matches.length) ? matches[i + 1].index : s.length;
      var baseNum = cnToInt(cur.base);
      if (!isFinite(baseNum)) continue;
      var n = baseNum;
      if (cur.suffix) {
        var suffixNum = cnToInt(cur.suffix);
        if (isFinite(suffixNum)) n = baseNum + '-' + suffixNum;
      }
      arts.push({
        n: n,
        label: cur.raw,
        text: s.slice(start, end).replace(/\s+$/, ''),
        start: start
      });
    }
    return arts;
  }

  function parseMarkdownFile(filename, rawText) {
    var fname = trimStr(filename);
    var errors = [];
    var warnings = [];
    var src = rawText == null ? '' : String(rawText);
    if (src.charAt(0) === '\uFEFF') src = src.slice(1);
    src = src.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    var meta = {};
    var body = src;
    if (src.slice(0, 3) === '---') {
      var lines = src.split('\n');
      var end = -1;
      for (var i = 1; i < lines.length; i++) {
        var t = trimStr(lines[i]);
        if (t === '---' || t === '...') {
          end = i;
          break;
        }
      }
      if (end === -1) {
        warnings.push('front matter 未闭合（缺少结束的 ---），已按纯 Markdown 处理');
      } else {
        meta = parseFrontMatter(lines.slice(1, end).join('\n'), warnings);
        body = lines.slice(end + 1).join('\n');
      }
    }

    var data = {};
    for (var key in meta) {
      if (!Object.prototype.hasOwnProperty.call(meta, key)) continue;
      var field = FM_ALIASES[key];
      if (field) data[field] = meta[key];
    }

    var title = trimStr(data.title);
    if (!title) title = firstHeading(body);
    if (!title) title = filenameStem(fname);
    if (!title) errors.push('缺少标题');

    var category = trimStr(data.category);
    var text = markdownToText(body, title);
    var articles = splitArticles(text);
    if (!text.replace(/\s+/g, '')) errors.push('正文为空');

    var doc = {
      id: trimStr(data.id),
      title: title,
      category: category,
      issuer: trimStr(data.issuer),
      docNo: trimStr(data.docNo),
      publishDate: normalizeDate(data.publishDate, 'publishDate', fname, warnings),
      effectiveDate: normalizeDate(data.effectiveDate, 'effectiveDate', fname, warnings),
      expiryDate: normalizeDate(data.expiryDate, 'expiryDate', fname, warnings),
      status: normalizeStatusValue(data.status, warnings),
      statusReason: trimStr(data.statusReason),
      repealedBy: trimStr(data.repealedBy),
      repealDate: normalizeDate(data.repealDate, 'repealDate', fname, warnings),
      tags: normalizeTags(data.tags),
      source: trimStr(data.source),
      text: text,
      articles: articles
    };
    return { ok: errors.length === 0, errors: errors, warnings: warnings, doc: doc };
  }

  /* ---------- 分类推荐 ---------- */

  function countOccurrences(hay, term) {
    if (!hay || !term) return 0;
    var n = 0;
    var idx = 0;
    while (true) {
      idx = hay.indexOf(term, idx);
      if (idx === -1) break;
      n++;
      idx += term.length;
    }
    return n;
  }

  function recommendCategory(doc, filename) {
    var d = (doc && typeof doc === 'object') ? doc : {};
    var title = str(d.title);
    var text = typeof d.text === 'string' ? d.text : str(d.text);
    var headText = text.slice(0, 2000);
    var tailText = text.slice(2000);
    var issuer = str(d.issuer);
    var docNo = str(d.docNo);
    var category = trimStr(d.category);
    var fname = trimStr(filename) || trimStr(d.importFilename);
    var fields = ['title', 'head', 'tail', 'issuer', 'docNo', 'filename', 'category'];
    var candidates = [];
    var r, t, f;

    for (r = 0; r < CATEGORY_RULES.length; r++) {
      var rule = CATEGORY_RULES[r];
      var score = 0;
      var matched = [];
      for (t = 0; t < rule.terms.length; t++) {
        var kw = rule.terms[t];
        var counts = {
          title: countOccurrences(title, kw.term),
          head: countOccurrences(headText, kw.term),
          tail: countOccurrences(tailText, kw.term),
          issuer: countOccurrences(issuer, kw.term),
          docNo: countOccurrences(docNo, kw.term),
          filename: countOccurrences(fname, kw.term),
          category: countOccurrences(category, kw.term)
        };
        var contrib = 0;
        for (f = 0; f < fields.length; f++) {
          var fk = fields[f];
          var c = counts[fk];
          if (c > FIELD_CAPS[fk]) c = FIELD_CAPS[fk];
          if (c > 0) contrib += kw.weight * FIELD_WEIGHTS[fk] * c;
        }
        if (contrib > 0) {
          score += contrib;
          if (matched.indexOf(kw.term) === -1) matched.push(kw.term);
        }
      }
      if (category && category === rule.category) {
        score += 50;
        if (matched.indexOf(category) === -1) matched.push(category);
      }
      candidates.push({
        category: rule.category,
        score: Math.round(score * 100) / 100,
        matched: matched,
        order: r
      });
    }

    candidates.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.order - b.order;
    });

    var outCandidates = [];
    for (var i = 0; i < candidates.length; i++) {
      outCandidates.push({
        category: candidates[i].category,
        score: candidates[i].score,
        matched: candidates[i].matched
      });
    }
    var top = candidates.length ? candidates[0] : null;
    if (!top || top.score <= 0) {
      return { category: FALLBACK_CATEGORY, score: 0, matched: [], candidates: outCandidates };
    }
    return {
      category: top.category,
      score: top.score,
      matched: top.matched.slice(),
      candidates: outCandidates
    };
  }

  /* ---------- 管理员密码 ---------- */

  function checkAdminPassword(password) {
    return new Promise(function (resolve) {
      try {
        var cfg = getConfig();
        var salt = str(cfg.adminSalt);
        var expected = str(cfg.adminHash).toLowerCase();
        if (!salt || !expected) {
          resolve(false);
          return;
        }
        var c = (typeof crypto !== 'undefined') ? crypto : null;
        if (!c || !c.subtle || typeof c.subtle.digest !== 'function' || typeof TextEncoder === 'undefined') {
          resolve(false);
          return;
        }
        var data = new TextEncoder().encode(salt + ':' + str(password));
        Promise.resolve(c.subtle.digest('SHA-256', data)).then(function (buf) {
          try {
            var bytes = new Uint8Array(buf);
            var hex = '';
            for (var i = 0; i < bytes.length; i++) {
              var h = bytes[i].toString(16);
              hex += h.length < 2 ? '0' + h : h;
            }
            resolve(hex === expected);
          } catch (e) {
            resolve(false);
          }
        }, function () {
          resolve(false);
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  window.__KB_STORE__ = {
    isAvailable: isAvailable,
    loadOverlay: loadOverlay,
    getUserState: getUserState,
    addCustomFolder: addCustomFolder,
    importPreparedDocs: importPreparedDocs,
    deleteDocs: deleteDocs,
    deleteDoc: deleteDoc,
    getRecords: getRecords,
    parseMarkdownFile: parseMarkdownFile,
    recommendCategory: recommendCategory,
    checkAdminPassword: checkAdminPassword
  };
})();

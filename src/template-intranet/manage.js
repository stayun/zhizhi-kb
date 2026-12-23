(function () {
  'use strict';

  var PAGE_SIZE = 200;
  var MAX_CONVERT = 2;
  var ZIP_MAX_ENTRIES = 1000;
  var ZIP_MAX_ENTRY_BYTES = 100 * 1024 * 1024;
  var ZIP_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
  var STATUS_LABEL = { valid: '有效', repealed: '已废止', revised: '已修改', pending: '尚未生效' };
  var STATUS_CLASS = { valid: 'badge-valid', repealed: 'badge-repealed', revised: 'badge-revised', pending: 'badge-pending' };

  var state = {
    store: null,
    storeReady: false,
    builtinDocs: [],
    importedDocs: [],
    deleted: {},
    customFolders: [],
    extraFolders: [],
    folders: [],
    folderCounts: {},
    files: [],
    folder: '',
    query: '',
    limit: PAGE_SIZE,
    pending: [],
    convertQueue: [],
    activeConverts: 0,
    reading: 0,
    unzipping: 0,
    importBusy: false,
    records: [],
    selected: {},
    admin: false,
    dbName: ''
  };

  var els = {};

  function $(id) { return document.getElementById(id); }

  function errMsg(err) {
    if (err && typeof err === 'object' && err.message) return String(err.message);
    return String(err == null ? '未知错误' : err);
  }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function formatDateTime(value, withSeconds) {
    if (value == null || value === '') return '';
    var d;
    if (typeof value === 'number') d = new Date(value);
    else if (value instanceof Date) d = value;
    else d = new Date(String(value));
    if (isNaN(d.getTime())) {
      var s = String(value);
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
        var norm = s.replace('T', ' ');
        return withSeconds ? norm.slice(0, 19) : norm.slice(0, 16);
      }
      return s;
    }
    var out = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (withSeconds) out += ':' + pad2(d.getSeconds());
    return out;
  }

  function importedCategory(doc) {
    return (doc && doc.category) ? String(doc.category) : '未分类';
  }

  function importedTime(doc) {
    if (!doc) return '';
    var v = doc.importedAt || doc.importTime || doc.time || doc.createdAt || '';
    return v || '';
  }

  function importedId(doc) {
    return (doc && (doc.id || doc.docId)) ? String(doc.id || doc.docId) : '';
  }

  function rebuildDerived() {
    var cats = [];
    var seen = {};
    function addCat(name) {
      if (name && !Object.prototype.hasOwnProperty.call(seen, name)) {
        seen[name] = true;
        cats.push(name);
      }
    }
    state.builtinDocs.forEach(function (d) { addCat(d.category); });
    state.extraFolders.forEach(addCat);
    state.customFolders.forEach(addCat);
    state.importedDocs.forEach(function (d) { addCat(importedCategory(d)); });
    state.folders = cats;

    var deleted = state.deleted || {};
    var files = [];
    state.builtinDocs.forEach(function (d) {
      if (d.id && deleted[d.id]) return;
      files.push({
        id: d.id || '',
        title: d.title || '（无标题）',
        category: d.category || '未分类',
        status: d.status || 'valid',
        source: 'builtin',
        filename: '',
        time: ''
      });
    });
    state.importedDocs.forEach(function (d) {
      var id = importedId(d);
      if (id && deleted[id]) return;
      files.push({
        id: id,
        title: d.title || d.filename || d.fileName || '（无标题）',
        category: importedCategory(d),
        status: d.status || 'valid',
        source: 'imported',
        filename: d.filename || d.fileName || '',
        time: importedTime(d)
      });
    });
    state.files = files;

    var counts = { '': files.length };
    files.forEach(function (f) {
      counts[f.category] = (counts[f.category] || 0) + 1;
    });
    state.folderCounts = counts;
  }

  function categoryNames() {
    return state.folders.filter(function (name) { return name !== ''; });
  }

  function defaultCategoryName() {
    var names = categoryNames();
    if (names.indexOf('未分类') >= 0) return '未分类';
    return names.length ? names[0] : '';
  }

  /* ---------- 渲染：统计 / 文件夹 / 文件列表 ---------- */

  function renderSummary() {
    var total = state.files.length;
    var imported = 0;
    state.files.forEach(function (f) { if (f.source === 'imported') imported++; });
    var text = (state.dbName ? '当前数据库：' + state.dbName + ' · ' : '') + '共 ' + total + ' 篇文档（内置 ' + (total - imported) + ' 篇，网页导入 ' + imported + ' 篇）';
    els.dataSummary.textContent = text;
  }

  function buildFolderItem(name, label, count) {
    var btn = make('button', 'folder-item' + (state.folder === name ? ' is-active' : ''));
    btn.type = 'button';
    btn.setAttribute('data-folder', name);
    btn.setAttribute('aria-pressed', state.folder === name ? 'true' : 'false');
    btn.appendChild(make('span', 'folder-name', label));
    btn.appendChild(make('span', 'folder-count', String(count)));
    return btn;
  }

  function renderFolders() {
    var box = els.folderList;
    box.textContent = '';
    var frag = document.createDocumentFragment();
    frag.appendChild(buildFolderItem('', '全部', state.folderCounts[''] || 0));
    state.folders.forEach(function (name) {
      frag.appendChild(buildFolderItem(name, name, state.folderCounts[name] || 0));
    });
    box.appendChild(frag);
  }

  function renderFolderTitle() {
    els.folderTitle.textContent = state.folder ? state.folder : '全部';
  }

  function filteredFiles() {
    var q = state.query.trim().toLowerCase();
    return state.files.filter(function (f) {
      if (state.folder && f.category !== state.folder) return false;
      if (!q) return true;
      var hay = (f.title || '') + '\n' + (f.filename || '');
      return hay.toLowerCase().indexOf(q) >= 0;
    });
  }

  function selectableIds() {
    var out = [];
    filteredFiles().forEach(function (f) { if (f.id) out.push(f.id); });
    return out;
  }

  function pruneSelection() {
    var exists = {};
    state.files.forEach(function (f) { if (f.id) exists[f.id] = true; });
    Object.keys(state.selected).forEach(function (id) {
      if (!exists[id]) delete state.selected[id];
    });
  }

  function selectedIds() {
    var exists = {};
    state.files.forEach(function (f) { if (f.id) exists[f.id] = true; });
    return Object.keys(state.selected).filter(function (id) {
      return state.selected[id] && exists[id];
    });
  }

  function updateBulkBar() {
    if (!els.fileBulkBar) return;
    els.fileBulkBar.hidden = !state.admin;
    if (!state.admin) return;
    var ids = selectableIds();
    var chosen = {};
    selectedIds().forEach(function (id) { chosen[id] = true; });
    var count = 0;
    ids.forEach(function (id) { if (chosen[id]) count++; });
    var all = ids.length > 0 && count === ids.length;
    if (els.selectAllFiles) {
      els.selectAllFiles.disabled = !ids.length;
      els.selectAllFiles.checked = all;
      els.selectAllFiles.indeterminate = count > 0 && !all;
    }
    if (els.selectedFileCount) els.selectedFileCount.textContent = '已选 ' + count + ' 篇';
    if (els.batchDeleteBtn) {
      els.batchDeleteBtn.disabled = count === 0;
      els.batchDeleteBtn.textContent = count ? '批量删除（' + count + '）' : '批量删除';
    }
  }

  function buildFileRow(f) {
    var row = make('div', 'file-row');
    row.setAttribute('data-doc-id', f.id || '');
    row.setAttribute('data-category', f.category || '');

    if (state.admin && f.id) {
      var pick = make('label', 'file-select-wrap');
      pick.title = '选择《' + f.title + '》';
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'file-select';
      box.setAttribute('data-doc-id', f.id);
      box.checked = !!state.selected[f.id];
      box.setAttribute('aria-label', '选择《' + f.title + '》');
      pick.appendChild(box);
      row.appendChild(pick);
    }

    var main = make('div', 'file-main');
    main.appendChild(make('div', 'file-title', f.title));
    var meta = make('div', 'file-meta');
    meta.appendChild(make('span', 'file-category', '分类：' + (f.category || '未分类')));
    var st = String(f.status || '');
    var badge = make('span', 'badge ' + (STATUS_CLASS[st] || 'badge-plain'), STATUS_LABEL[st] || st || '有效');
    meta.appendChild(badge);
    meta.appendChild(make('span', 'file-source', '来源：' + (f.source === 'imported' ? '网页导入' : '内置')));
    if (f.source === 'imported' && f.time) {
      meta.appendChild(make('span', 'file-time', '导入时间：' + formatDateTime(f.time, false)));
    }
    main.appendChild(meta);
    row.appendChild(main);

    var actions = make('div', 'file-actions');
    if (f.id) {
      var link = make('a', 'file-view-link', '查看');
      link.href = 'index.html#doc=' + encodeURIComponent(f.id);
      actions.appendChild(link);
    }
    if (state.admin) {
      var del = make('button', 'btn-delete', '删除');
      del.type = 'button';
      del.setAttribute('data-doc-id', f.id || '');
      actions.appendChild(del);
    }
    row.appendChild(actions);
    return row;
  }

  function renderFiles() {
    var list = filteredFiles();
    var total = list.length;
    if (state.limit < PAGE_SIZE) state.limit = PAGE_SIZE;
    var shown = list.slice(0, state.limit);

    els.fileList.textContent = '';
    if (!total) {
      var empty = make('div', 'empty-state');
      empty.appendChild(make('div', 'empty-title', '暂无文件'));
      empty.appendChild(make('div', 'empty-tip', state.query ? '没有匹配当前搜索的文件，试试清空搜索框。' : '该分类下暂无文件，可在下方导入新文件。'));
      els.fileList.appendChild(empty);
    } else {
      var frag = document.createDocumentFragment();
      shown.forEach(function (f) { frag.appendChild(buildFileRow(f)); });
      els.fileList.appendChild(frag);
    }

    var info;
    if (state.query.trim()) {
      info = '匹配 ' + total + ' 篇';
    } else {
      info = '共 ' + total + ' 篇';
    }
    if (shown.length < total) info += '，已显示 ' + shown.length + ' 篇';
    els.fileListInfo.textContent = info;
    els.fileListMore.hidden = shown.length >= total;
    updateBulkBar();
  }

  function renderAll() {
    pruneSelection();
    renderSummary();
    renderFolders();
    renderFolderTitle();
    renderFiles();
  }

  /* ---------- 新建分类 ---------- */

  function setNewFolderStatus(text, isError) {
    var box = els.newFolderStatus;
    box.textContent = text || '';
    box.className = 'new-folder-status' + (isError ? ' is-error' : '');
  }

  function handleNewFolder() {
    var name = els.newFolderName.value.trim();
    if (!name) {
      setNewFolderStatus('请输入分类名称', true);
      return;
    }
    if (name === '全部') {
      setNewFolderStatus('「全部」是保留名称，请换一个分类名', true);
      return;
    }
    if (state.folders.indexOf(name) >= 0) {
      setNewFolderStatus('分类「' + name + '」已存在', true);
      return;
    }
    if (!state.storeReady || !state.store || typeof state.store.addCustomFolder !== 'function') {
      setNewFolderStatus('本机浏览器存储不可用，无法新建分类', true);
      return;
    }
    els.newFolderBtn.disabled = true;
    Promise.resolve()
      .then(function () { return state.store.addCustomFolder(name); })
      .then(function (list) {
        state.customFolders = Array.isArray(list) ? list.filter(function (s) { return typeof s === 'string' && s; }) : state.customFolders.concat([name]);
        els.newFolderName.value = '';
        rebuildDerived();
        renderAll();
        renderPending();
        setNewFolderStatus('已新建分类：' + name, false);
      })
      .catch(function (err) {
        setNewFolderStatus('新建分类失败：' + errMsg(err), true);
      })
      .then(function () {
        els.newFolderBtn.disabled = false;
      });
  }

  /* ---------- 导入 ---------- */

  function docWordCount(doc) {
    if (!doc) return 0;
    var n = doc.wordCount;
    if (n == null) n = doc.charCount;
    if (n == null) n = doc.chars;
    if (typeof n === 'number' && isFinite(n)) return n;
    var text = doc.body;
    if (text == null) text = doc.content;
    if (text == null) text = doc.text;
    if (text == null) text = doc.markdown;
    if (Array.isArray(text)) text = text.join('\n');
    if (typeof text !== 'string') return 0;
    return text.replace(/\s+/g, '').length;
  }

  function normalizeParsed(parsed) {
    var p = parsed || {};
    var errors = Array.isArray(p.errors) ? p.errors.slice() : [];
    var warnings = Array.isArray(p.warnings) ? p.warnings.slice() : [];
    var doc = p.doc || null;
    var ok = !!p.ok && !!doc;
    if (!ok && !errors.length) errors.push('解析未通过，请检查文件格式');
    return { ok: ok, errors: errors, warnings: warnings, doc: ok ? doc : (doc || null) };
  }

  function normalizeRecommend(rec) {
    if (!rec || typeof rec !== 'object') return null;
    return {
      category: rec.category ? String(rec.category) : '',
      score: rec.score,
      matched: Array.isArray(rec.matched) ? rec.matched.slice() : [],
      candidates: Array.isArray(rec.candidates) ? rec.candidates.slice() : []
    };
  }

  function readFileText(file) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader === 'undefined') {
        reject(new Error('浏览器不支持 FileReader'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result == null ? '' : String(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('文件读取失败')); };
      reader.readAsText(file, 'utf-8');
    });
  }

  function buildPendingCard(entry, idx) {
    var parsed = entry.parsed;
    var parseOk = !!(parsed && parsed.ok && parsed.doc);
    var card = make('div', 'import-item' + (parsed && !parsed.ok ? ' is-error' : ''));
    card.setAttribute('data-file-idx', String(idx));

    var head = make('div', 'import-item-head');
    head.appendChild(make('span', 'import-filename', entry.filename));
    var info = entry.formatInfo || {};
    var fmtLabel = entry.formatLabel || info.label || '';
    if (entry.reading) {
      if (fmtLabel) head.appendChild(make('span', 'import-format', '源格式：' + fmtLabel));
      head.appendChild(make('span', 'import-state', entry.convertState === 'converting' ? '正在本机转换…' : '等待转换…'));
    } else if (parseOk) {
      if (fmtLabel) head.appendChild(make('span', 'import-format', '源格式：' + fmtLabel + ' · 已在本机转换为 Markdown'));
      head.appendChild(make('span', 'import-title', '标题：' + (parsed.doc.title || parsed.doc.name || '（无标题）')));
      head.appendChild(make('span', 'import-size', '字数：' + docWordCount(parsed.doc)));
    } else {
      if (fmtLabel) head.appendChild(make('span', 'import-format', '源格式：' + fmtLabel + (entry.convertFailed ? ' · 本机转换失败' : ' · 解析失败')));
      if (parsed && parsed.doc && parsed.doc.title) {
        head.appendChild(make('span', 'import-title', '标题：' + parsed.doc.title));
      }
    }
    card.appendChild(head);

    if (parsed && !parsed.ok) {
      var errBox = make('div', 'import-error');
      var errs = parsed.errors && parsed.errors.length ? parsed.errors : ['解析失败'];
      errs.forEach(function (m) { errBox.appendChild(make('div', 'import-error-line', '错误：' + m)); });
      card.appendChild(errBox);
    }
    if (parsed && parsed.warnings && parsed.warnings.length) {
      var warnBox = make('div', 'import-warnings');
      parsed.warnings.forEach(function (m) { warnBox.appendChild(make('div', 'import-warning-line', '警告：' + m)); });
      card.appendChild(warnBox);
    }

    var rec = entry.recommend;
    var recCat = rec && rec.category ? rec.category : '';
    var recEl = make('div', 'import-recommend');
    recEl.setAttribute('data-recommended', recCat);
    if (entry.reading) {
      recEl.textContent = '推荐分类：解析中…';
    } else if (!parseOk) {
      recEl.textContent = entry.convertFailed ? '转换失败，无法推荐分类' : '解析失败，无法推荐分类';
    } else if (recCat) {
      var matched = rec.matched || [];
      recEl.textContent = '系统推荐：' + recCat + (matched.length ? '（命中关键词：' + matched.join('、') + '）' : '');
    } else {
      recEl.textContent = '暂无推荐分类，请手动选择';
    }
    card.appendChild(recEl);

    var row = make('div', 'import-category-row');
    var selectId = 'importCategory' + idx;
    var label = make('label', 'import-category-label', '分类');
    label.setAttribute('for', selectId);
    row.appendChild(label);

    var sel = make('select', 'import-category');
    sel.id = selectId;
    sel.setAttribute('data-file-idx', String(idx));
    var options = categoryNames();
    if (recCat && options.indexOf(recCat) < 0) options.push(recCat);
    if (entry.category && options.indexOf(entry.category) < 0) options.push(entry.category);
    options.forEach(function (name) {
      var opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      sel.appendChild(opt);
    });
    var target = entry.category || recCat || defaultCategoryName();
    if (parseOk) {
      if (!entry.category && target) entry.category = target;
      sel.disabled = false;
      sel.value = entry.category || target;
    } else {
      sel.disabled = true;
      sel.value = defaultCategoryName();
    }
    row.appendChild(sel);
    card.appendChild(row);

    return card;
  }

  function renderPending() {
    var box = els.importPending;
    box.textContent = '';
    if (!state.pending.length) {
      box.appendChild(make('p', 'import-empty', '尚未选择文件。选择 Markdown、TXT、PDF、Word 等文件后，这里会显示本机转换与解析结果、分类选择；文件全部在本机浏览器内转换，不上传网络。'));
      return;
    }
    var frag = document.createDocumentFragment();
    state.pending.forEach(function (entry, idx) {
      frag.appendChild(buildPendingCard(entry, idx));
    });
    box.appendChild(frag);
  }

  function validPendingEntries() {
    return state.pending.filter(function (entry) {
      return !!(entry.parsed && entry.parsed.ok && entry.parsed.doc && entry.category);
    });
  }

  function updateImportButton() {
    var disabled = state.importBusy || state.reading > 0 || state.unzipping > 0 || validPendingEntries().length === 0;
    els.importBtn.disabled = disabled;
  }

  function setImportStatus(text, isError) {
    var box = els.importStatus;
    box.textContent = text || '';
    box.className = 'import-status' + (isError ? ' is-error' : '') + (!isError && text ? ' is-success' : '');
  }

  function showImportSuccess(count, titles, overwrite) {
    var box = els.importStatus;
    box.textContent = '';
    box.className = 'import-status is-success';
    box.appendChild(make('div', 'import-status-title', (overwrite ? '已覆盖更新 ' : '已导入 ') + count + ' 篇，返回搜索页刷新即可搜到新文件。'));
    if (titles.length) {
      var ul = make('ul', 'import-status-list');
      titles.forEach(function (t) { ul.appendChild(make('li', '', t)); });
      box.appendChild(ul);
    }
  }

  function detectFormat(filename) {
    var conv = window.__KB_CONVERT__;
    if (conv && typeof conv.detect === 'function') {
      try {
        var info = conv.detect(filename);
        if (info && typeof info === 'object') return info;
      } catch (e) { /* 忽略，按无格式信息处理 */ }
    }
    return { ext: '', supported: false, kind: '', label: '' };
  }

  function readFileBytes(file) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader === 'undefined') {
        reject(new Error('浏览器不支持本地文件读取（缺少 FileReader）'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var buf = reader.result;
        resolve(buf ? new Uint8Array(buf) : new Uint8Array(0));
      };
      reader.onerror = function () { reject(reader.error || new Error('读取压缩包失败')); };
      reader.onabort = function () { reject(new Error('读取压缩包已取消')); };
      try { reader.readAsArrayBuffer(file); } catch (e) { reject(e); }
    });
  }

  function normZipPath(name) {
    var s = String(name == null ? '' : name).replace(/\\/g, '/');
    while (s.indexOf('./') === 0) s = s.slice(2);
    while (s.indexOf('/') === 0) s = s.slice(1);
    return s;
  }

  function isJunkZipPath(path) {
    var parts = path.split('/');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      if (part === '__MACOSX' || part === '.DS_Store' || part === 'Thumbs.db' || part.charAt(0) === '.') return true;
    }
    return false;
  }

  function unpackZipFile(file) {
    var f = window.fflate;
    if (!f || typeof f.unzipSync !== 'function') {
      return Promise.reject(new Error('压缩包解压模块未加载（缺少 vendor/fflate.min.js）'));
    }
    if (file.size > ZIP_MAX_TOTAL_BYTES) {
      return Promise.reject(new Error('压缩包过大（上限 ' + Math.round(ZIP_MAX_TOTAL_BYTES / 1024 / 1024) + ' MB）'));
    }
    return readFileBytes(file).then(function (bytes) {
      var count = 0;
      var total = 0;
      var unpacked;
      try {
        unpacked = f.unzipSync(bytes, {
          filter: function (entry) {
            var path = normZipPath(entry.name);
            if (!path || path.charAt(path.length - 1) === '/') return false;
            if (isJunkZipPath(path)) return false;
            count += 1;
            if (count > ZIP_MAX_ENTRIES) throw new Error('压缩包内文件过多（上限 ' + ZIP_MAX_ENTRIES + ' 个）');
            var size = (typeof entry.originalSize === 'number') ? entry.originalSize : 0;
            if (size > ZIP_MAX_ENTRY_BYTES) throw new Error('压缩包内单个文件过大：' + path);
            total += size;
            if (total > ZIP_MAX_TOTAL_BYTES) throw new Error('压缩包解压后内容过大（上限 ' + Math.round(ZIP_MAX_TOTAL_BYTES / 1024 / 1024) + ' MB）');
            return true;
          }
        });
      } catch (e) {
        throw new Error('压缩包解压失败：' + errMsg(e));
      }
      var entries = [];
      var skipped = 0;
      var names = Object.keys(unpacked || {});
      for (var i = 0; i < names.length; i++) {
        var rel = normZipPath(names[i]);
        var data = unpacked[names[i]];
        if (!rel || isJunkZipPath(rel) || !data || !data.length) { skipped += 1; continue; }
        if (!detectFormat(rel).supported) { skipped += 1; continue; }
        var docFile;
        try {
          docFile = new File([data], rel, { type: '' });
        } catch (e) {
          var blob = new Blob([data]);
          try { blob.name = rel; } catch (e2) { /* 忽略 */ }
          docFile = blob;
        }
        entries.push({ name: rel, file: docFile });
      }
      entries.sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
      return { entries: entries, skipped: skipped };
    });
  }

  function legacyConvertEntry(entry) {
    var info = entry.formatInfo || {};
    var ext = info.ext || '';
    if ((info.supported && info.kind === 'markdown') || ext === 'txt' || ext === 'text') {
      return readFileText(entry.file).then(function (text) {
        return { ok: true, format: ext, label: info.label || '', markdown: text, warnings: [] };
      }, function (err) {
        return { ok: false, format: ext, label: info.label || '', errors: [errMsg(err)], warnings: [] };
      });
    }
    return Promise.resolve({
      ok: false,
      format: ext,
      label: info.label || '',
      errors: ['转换模块未加载（缺少 kb-convert.js）'],
      warnings: []
    });
  }

  function convertEntry(entry) {
    var conv = window.__KB_CONVERT__;
    if (conv && typeof conv.convert === 'function') {
      try {
        return Promise.resolve(conv.convert(entry.file)).then(function (res) {
          return res && typeof res === 'object' ? res : { ok: false, errors: ['转换失败'], warnings: [] };
        }, function (err) {
          return { ok: false, errors: [errMsg(err)], warnings: [] };
        });
      } catch (e) {
        return Promise.resolve({ ok: false, errors: [errMsg(e)], warnings: [] });
      }
    }
    return legacyConvertEntry(entry);
  }

  function finishConversion(entry, res) {
    res = res || {};
    var convWarnings = Array.isArray(res.warnings) ? res.warnings.slice() : [];
    var info = entry.formatInfo || {};
    if (res.label) entry.formatLabel = String(res.label);
    else if (!entry.formatLabel) entry.formatLabel = info.label || '';
    try {
      if (!res.ok) {
        var errs = Array.isArray(res.errors) && res.errors.length ? res.errors.slice() : ['转换失败，请检查文件格式'];
        entry.parsed = { ok: false, errors: errs, warnings: convWarnings, doc: null };
        entry.converted = false;
        entry.convertFailed = true;
      } else {
        var markdown = res.markdown == null ? '' : String(res.markdown);
        var parseFn = state.store && state.store.parseMarkdownFile;
        if (typeof parseFn !== 'function') throw new Error('解析模块不可用（kb-store.js 未加载）');
        var parsed = normalizeParsed(parseFn(entry.filename, markdown));
        parsed.warnings = convWarnings.concat(parsed.warnings || []);
        entry.parsed = parsed;
        entry.converted = true;
        entry.convertFailed = false;
        if (parsed.ok && parsed.doc) {
          try {
            var recFn = state.store.recommendCategory;
            entry.recommend = typeof recFn === 'function' ? normalizeRecommend(recFn(parsed.doc, entry.filename)) : null;
          } catch (e) {
            entry.recommend = null;
          }
          entry.category = (entry.recommend && entry.recommend.category) ? entry.recommend.category : defaultCategoryName();
        }
      }
    } catch (e) {
      entry.parsed = { ok: false, errors: [errMsg(e)], warnings: convWarnings, doc: null };
      entry.converted = false;
      entry.convertFailed = true;
    }
    entry.convertState = 'done';
    entry.reading = false;
    state.reading = Math.max(0, state.reading - 1);
  }

  function pumpConvertQueue() {
    while (state.activeConverts < MAX_CONVERT && state.convertQueue.length) {
      var entry = state.convertQueue.shift();
      state.activeConverts += 1;
      entry.convertState = 'converting';
      (function (item) {
        convertEntry(item)
          .then(function (res) { finishConversion(item, res); })
          .catch(function (err) { finishConversion(item, { ok: false, errors: [errMsg(err)], warnings: [] }); })
          .then(function () {
            state.activeConverts = Math.max(0, state.activeConverts - 1);
            pumpConvertQueue();
            renderPending();
            updateImportButton();
          });
      })(entry);
    }
  }

  function addFileEntry(file, filename) {
    var info = detectFormat(filename);
    var entry = {
      file: file,
      filename: filename,
      formatInfo: info,
      formatLabel: info.label || '',
      convertState: 'queued',
      converted: false,
      convertFailed: false,
      parsed: null,
      recommend: null,
      category: '',
      reading: true
    };
    state.pending.push(entry);
    state.convertQueue.push(entry);
    state.reading += 1;
    pumpConvertQueue();
    return entry;
  }

  function addFailedEntry(filename, message, label) {
    state.pending.push({
      file: null,
      filename: filename,
      formatInfo: { ext: '', supported: false, kind: '', label: label || '' },
      formatLabel: label || '',
      convertState: 'done',
      converted: false,
      convertFailed: false,
      parsed: { ok: false, errors: [message], warnings: [], doc: null },
      recommend: null,
      category: '',
      reading: false
    });
  }

  function handleFiles(fileList) {
    var files = [];
    for (var i = 0; i < fileList.length; i++) files.push(fileList[i]);
    if (!files.length) return;

    files.forEach(function (file) {
      var filename = file.name || '未命名文件';
      if (!/\.zip$/i.test(filename)) {
        addFileEntry(file, filename);
        return;
      }
      state.unzipping += 1;
      updateImportButton();
      setImportStatus('正在解压 ' + filename + '…');
      unpackZipFile(file).then(function (packed) {
        if (!packed.entries.length) {
          addFailedEntry(filename, '压缩包内没有可导入的文档（支持 Markdown、TXT、PDF、Word、Excel、PPT、OFD 等格式，可放在压缩包内任意子目录）', 'ZIP 压缩包');
          setImportStatus('压缩包内没有可导入的文档：' + filename, true);
          return;
        }
        packed.entries.forEach(function (item) { addFileEntry(item.file, item.name); });
        setImportStatus('已从 ' + filename + ' 解出 ' + packed.entries.length + ' 篇文档' + (packed.skipped ? '（跳过 ' + packed.skipped + ' 个不支持的文件）' : '') + '，请选择分类后点「导入数据库」。');
      }).catch(function (err) {
        addFailedEntry(filename, errMsg(err), 'ZIP 压缩包');
        setImportStatus('解压失败：' + errMsg(err), true);
      }).then(function () {
        state.unzipping = Math.max(0, state.unzipping - 1);
        renderPending();
        updateImportButton();
      });
    });
    renderPending();
    updateImportButton();
  }

  function handleImport() {
    if (state.importBusy) return;
    if (!state.storeReady || !state.store || typeof state.store.importPreparedDocs !== 'function') {
      setImportStatus('导入失败：本机浏览器存储不可用', true);
      return;
    }
    if (state.reading > 0) {
      setImportStatus('文件仍在转换或解析中，请稍候再导入', true);
      return;
    }
    if (state.unzipping > 0) {
      setImportStatus('压缩包正在解压，请稍候再导入', true);
      return;
    }
    var valid = [];
    var missing = [];
    state.pending.forEach(function (entry) {
      if (entry.parsed && entry.parsed.ok && entry.parsed.doc) {
        if (!entry.category) missing.push(entry.filename);
        else valid.push(entry);
      }
    });
    if (missing.length) {
      setImportStatus('请先为以下文件选择分类：' + missing.join('、'), true);
      return;
    }
    if (!valid.length) {
      setImportStatus('没有可导入的文件（请检查解析错误或分类）', true);
      return;
    }
    var overwrite = !!(els.importOverwrite && els.importOverwrite.checked);
    if (overwrite) {
      var ok = true;
      try {
        ok = window.confirm('覆盖更新会先删除当前资料库中的全部文档（含内置文档），再导入本次选中的 ' + valid.length + ' 篇。确定继续吗？');
      } catch (e) { ok = true; }
      if (!ok) return;
    }

    state.importBusy = true;
    updateImportButton();
    setImportStatus((overwrite ? '正在覆盖更新 ' : '正在导入 ') + valid.length + ' 篇…');

    var items = valid.map(function (entry) {
      entry.parsed.doc.category = entry.category;
      return { filename: entry.filename, doc: entry.parsed.doc };
    });

    Promise.resolve()
      .then(function () { return state.store.importPreparedDocs(items, { overwrite: overwrite }); })
      .then(function (result) {
        var list = Array.isArray(result) ? result : [];
        var titles = list.map(function (r) {
          return (r && (r.title || r.filename)) ? String(r.title || r.filename) : '（无标题）';
        });
        var count = list.length || items.length;
        state.pending = [];
        els.importInput.value = '';
        if (els.importOverwrite) els.importOverwrite.checked = false;
        renderPending();
        return reloadUserState()
          .catch(function () { /* 已导入成功，列表刷新失败不掩盖成功提示 */ })
          .then(function () {
            renderAll();
            showImportSuccess(count, titles, overwrite);
          });
      })
      .catch(function (err) {
        setImportStatus('导入失败：' + errMsg(err), true);
      })
      .then(function () {
        state.importBusy = false;
        updateImportButton();
      });
  }

  /* ---------- 管理员 ---------- */

  function openLogin() {
    if (state.admin) return;
    els.adminLoginModal.hidden = false;
    els.adminLoginError.textContent = '';
    els.adminPasswordInput.value = '';
    try { els.adminPasswordInput.focus(); } catch (e) { /* ignore */ }
  }

  function closeLogin() {
    els.adminLoginModal.hidden = true;
    els.adminLoginError.textContent = '';
    els.adminPasswordInput.value = '';
  }

  function doLogin() {
    var pwd = els.adminPasswordInput.value;
    if (!pwd) {
      els.adminLoginError.textContent = '密码错误';
      return;
    }
    if (!state.store || typeof state.store.checkAdminPassword !== 'function') {
      els.adminLoginError.textContent = '校验失败：本机存储不可用';
      return;
    }
    els.adminLoginBtn.disabled = true;
    Promise.resolve()
      .then(function () { return state.store.checkAdminPassword(pwd); })
      .then(function (ok) {
        els.adminLoginBtn.disabled = false;
        if (ok) {
          closeLogin();
          setAdmin(true);
        } else {
          els.adminLoginError.textContent = '密码错误';
          els.adminPasswordInput.value = '';
          try { els.adminPasswordInput.focus(); } catch (e) { /* ignore */ }
        }
      })
      .catch(function (err) {
        els.adminLoginBtn.disabled = false;
        els.adminLoginError.textContent = '校验失败：' + errMsg(err);
      });
  }

  function clearRecords() {
    state.records = [];
    els.importRecords.textContent = '';
    if (els.recordCount) els.recordCount.textContent = '0';
  }

  function recordStatusLabel(s) {
    if (s == null || s === '') return '成功';
    var k = String(s).toLowerCase();
    if (k === 'ok' || k === 'success' || k === 'succeeded' || k === 'done' || k === 'imported') return '成功';
    if (k === 'fail' || k === 'failed' || k === 'error') return '失败';
    return String(s);
  }

  function formatSize(size) {
    if (size == null || size === '') return '—';
    var n = typeof size === 'number' ? size : Number(size);
    if (!isFinite(n)) return String(size);
    return (n / 1024).toFixed(1) + ' KB';
  }

  function recordTimeValue(r) {
    var t = r && r.time != null ? r.time : '';
    var d = new Date(t);
    return isNaN(d.getTime()) ? -Infinity : d.getTime();
  }

  function buildRecordRow(r) {
    var row = make('div', 'import-record');
    function cell(label, text, cls) {
      var c = make('div', 'record-cell' + (cls ? ' ' + cls : ''), text);
      c.setAttribute('data-label', label);
      return c;
    }
    row.appendChild(cell('时间', formatDateTime(r.time, true), 'record-time'));
    row.appendChild(cell('文件名', r.filename || '—', 'record-filename'));
    row.appendChild(cell('标题', r.title || '（无标题）', 'record-title'));
    row.appendChild(cell('分类', r.category || '未分类', 'record-category'));
    row.appendChild(cell('大小', formatSize(r.size), 'record-size'));
    row.appendChild(cell('状态', recordStatusLabel(r.status), 'record-status'));
    return row;
  }

  function renderImportRecords() {
    if (!state.admin) return;
    clearRecords();
    if (!state.store || typeof state.store.getRecords !== 'function') {
      els.importRecords.appendChild(make('div', 'records-empty', '读取导入记录失败：本机存储不可用'));
      return;
    }
    Promise.resolve()
      .then(function () { return state.store.getRecords(); })
      .then(function (recs) {
        if (!state.admin) return;
        var list = Array.isArray(recs) ? recs.slice() : [];
        list.sort(function (a, b) {
          var ta = recordTimeValue(a);
          var tb = recordTimeValue(b);
          if (ta === tb) return 0;
          return tb > ta ? 1 : -1;
        });
        state.records = list;
        els.importRecords.textContent = '';
        if (els.recordCount) els.recordCount.textContent = String(list.length);
        if (!list.length) {
          els.importRecords.appendChild(make('div', 'records-empty', '暂无导入记录'));
          return;
        }
        var headRow = make('div', 'import-records-head');
        ['时间', '文件名', '标题', '分类', '大小', '状态'].forEach(function (label) {
          headRow.appendChild(make('div', 'record-head-cell', label));
        });
        els.importRecords.appendChild(headRow);
        var frag = document.createDocumentFragment();
        list.forEach(function (r) { frag.appendChild(buildRecordRow(r || {})); });
        els.importRecords.appendChild(frag);
      })
      .catch(function (err) {
        if (!state.admin) return;
        els.importRecords.textContent = '';
        els.importRecords.appendChild(make('div', 'records-empty', '读取导入记录失败：' + errMsg(err)));
      });
  }

  function setAdmin(on) {
    if (on === state.admin) return;
    state.admin = on;
    state.selected = {};
    if (on) {
      document.body.classList.add('is-admin');
      els.adminPanel.classList.add('is-admin');
      els.adminPanel.hidden = false;
      els.adminEntryBtn.hidden = true;
      els.adminStatus.textContent = '管理员模式已开启：可删除文件并查看导入记录（刷新页面即退出）';
      renderFiles();
      renderImportRecords();
    } else {
      document.body.classList.remove('is-admin');
      els.adminPanel.classList.remove('is-admin');
      els.adminPanel.hidden = true;
      els.adminEntryBtn.hidden = false;
      els.adminStatus.textContent = '';
      clearRecords();
      renderFiles();
    }
  }

  function handleDelete(id) {
    if (!state.admin || !id) return;
    if (!state.storeReady || !state.store || typeof state.store.deleteDoc !== 'function') {
      els.adminStatus.textContent = '删除失败：本机存储不可用';
      return;
    }
    var file = null;
    state.files.forEach(function (f) { if (f.id === id) file = f; });
    var title = file ? file.title : id;
    if (!window.confirm('确定删除《' + title + '》吗？删除后将不再在列表中显示。')) return;

    els.adminStatus.textContent = '正在删除《' + title + '》…';
    Promise.resolve()
      .then(function () { return state.store.deleteDoc(id); })
      .then(function () {
        delete state.selected[id];
        return reloadUserState();
      })
      .then(function () {
        renderAll();
        if (state.admin) {
          els.adminStatus.textContent = '已删除《' + title + '》';
          renderImportRecords();
        }
      })
      .catch(function (err) {
        if (state.admin) els.adminStatus.textContent = '删除失败：' + errMsg(err);
      });
  }

  function handleBatchDelete() {
    if (!state.admin) return;
    if (!state.storeReady || !state.store || (typeof state.store.deleteDocs !== 'function' && typeof state.store.deleteDoc !== 'function')) {
      els.adminStatus.textContent = '删除失败：本机存储不可用';
      return;
    }
    var ids = selectedIds();
    if (!ids.length) return;
    if (!window.confirm('确定删除选中的 ' + ids.length + ' 篇文档吗？删除后将不再在列表中显示。')) return;

    els.adminStatus.textContent = '正在删除选中的 ' + ids.length + ' 篇文档…';
    Promise.resolve()
      .then(function () {
        if (typeof state.store.deleteDocs === 'function') return state.store.deleteDocs(ids);
        return ids.reduce(function (p, id) {
          return p.then(function () { return state.store.deleteDoc(id); });
        }, Promise.resolve());
      })
      .then(function () {
        ids.forEach(function (id) { delete state.selected[id]; });
        return reloadUserState();
      })
      .then(function () {
        renderAll();
        if (state.admin) {
          els.adminStatus.textContent = '已删除选中的 ' + ids.length + ' 篇文档';
          renderImportRecords();
        }
      })
      .catch(function (err) {
        if (state.admin) els.adminStatus.textContent = '删除失败：' + errMsg(err);
      });
  }

  /* ---------- 数据加载 ---------- */

  function showError(text) {
    els.manageError.textContent = text;
    els.manageError.hidden = false;
  }

  function reloadUserState() {
    if (!state.store || typeof state.store.getUserState !== 'function') {
      return Promise.resolve(false);
    }
    return Promise.resolve()
      .then(function () { return state.store.getUserState(); })
      .then(function (us) {
        us = us || {};
        state.importedDocs = Array.isArray(us.docs) ? us.docs : [];
        state.deleted = (us.deleted && typeof us.deleted === 'object') ? us.deleted : {};
        state.customFolders = Array.isArray(us.customFolders)
          ? us.customFolders.filter(function (s) { return typeof s === 'string' && s; })
          : [];
        rebuildDerived();
        return true;
      });
  }

  function bindEvents() {
    els.folderList.addEventListener('click', function (e) {
      var t = e.target;
      var item = t && t.closest ? t.closest('.folder-item') : null;
      if (!item || !els.folderList.contains(item)) return;
      var name = item.getAttribute('data-folder') || '';
      state.folder = name;
      state.limit = PAGE_SIZE;
      state.selected = {};
      renderFolders();
      renderFolderTitle();
      renderFiles();
    });

    els.fileSearchInput.addEventListener('input', function () {
      state.query = els.fileSearchInput.value;
      state.limit = PAGE_SIZE;
      state.selected = {};
      renderFiles();
    });

    els.fileListMore.addEventListener('click', function () {
      state.limit += PAGE_SIZE;
      renderFiles();
    });

    els.fileList.addEventListener('click', function (e) {
      if (!state.admin) return;
      var t = e.target;
      var btn = t && t.closest ? t.closest('.btn-delete') : null;
      if (!btn || !els.fileList.contains(btn)) return;
      e.preventDefault();
      handleDelete(btn.getAttribute('data-doc-id'));
    });

    els.fileList.addEventListener('change', function (e) {
      if (!state.admin) return;
      var t = e.target;
      if (!t || !t.classList || !t.classList.contains('file-select')) return;
      var id = t.getAttribute('data-doc-id') || '';
      if (!id) return;
      if (t.checked) state.selected[id] = true;
      else delete state.selected[id];
      updateBulkBar();
    });

    els.selectAllFiles.addEventListener('change', function () {
      if (!state.admin) return;
      var ids = selectableIds();
      var on = !!els.selectAllFiles.checked;
      ids.forEach(function (id) {
        if (on) state.selected[id] = true;
        else delete state.selected[id];
      });
      renderFiles();
    });

    els.batchDeleteBtn.addEventListener('click', handleBatchDelete);

    els.newFolderBtn.addEventListener('click', handleNewFolder);
    els.newFolderName.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleNewFolder();
      }
    });

    els.importInput.addEventListener('change', function () {
      var files = els.importInput.files;
      if (!files || !files.length) return;
      var copy = [];
      for (var i = 0; i < files.length; i++) copy.push(files[i]);
      els.importInput.value = '';
      handleFiles(copy);
    });

    els.importPending.addEventListener('change', function (e) {
      var t = e.target;
      if (!t || !t.classList || !t.classList.contains('import-category')) return;
      var idx = parseInt(t.getAttribute('data-file-idx'), 10);
      var entry = state.pending[idx];
      if (entry) entry.category = t.value;
      updateImportButton();
    });

    els.importBtn.addEventListener('click', handleImport);

    els.adminEntryBtn.addEventListener('click', openLogin);
    els.adminLoginBtn.addEventListener('click', doLogin);
    els.adminLoginCancel.addEventListener('click', closeLogin);
    els.adminPasswordInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        doLogin();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeLogin();
      }
    });
    els.adminLoginModal.addEventListener('click', function (e) {
      if (e.target === els.adminLoginModal) closeLogin();
    });
    els.adminLogoutBtn.addEventListener('click', function () {
      setAdmin(false);
    });

    window.addEventListener('hashchange', function () {
      if (location.hash === '#admin' && !state.admin) openLogin();
    });
  }

  function init() {
    ['manageError', 'dataSummary', 'adminPanel', 'adminStatus', 'adminLogoutBtn', 'recordCount',
      'importRecords', 'folderList', 'newFolderName', 'newFolderBtn', 'newFolderStatus',
      'folderTitle', 'fileSearchInput', 'fileListInfo', 'fileList', 'fileListMore',
      'fileBulkBar', 'selectAllFiles', 'selectedFileCount', 'batchDeleteBtn', 'manageVersion',
      'importInput', 'importPending', 'importBtn', 'importStatus',
      'importOverwrite',
      'adminEntryBtn', 'adminLoginModal', 'adminPasswordInput', 'adminLoginBtn', 'adminLoginCancel',
      'adminLoginError'].forEach(function (id) {
      els[id] = $(id);
    });
    var versionMeta = document.querySelector('meta[name="kb-version"]');
    if (els.manageVersion && versionMeta) els.manageVersion.textContent = versionMeta.getAttribute('content') || '';
    if (els.adminLoginModal) els.adminLoginModal.hidden = true;
    if (els.adminPanel) els.adminPanel.hidden = true;
    var convApi = window.__KB_CONVERT__;
    if (els.importInput && convApi && typeof convApi.accept === 'string' && convApi.accept) {
      els.importInput.setAttribute('accept', convApi.accept + ',.zip');
    }

    var cfg = window.__KB_MANAGE__;
    var meta = window.__KB_META__;

    if (!cfg || typeof cfg !== 'object') {
      showError('页面初始化失败：缺少管理配置（data/kb-manage.js 未加载或格式不正确）。');
      document.documentElement.dataset.manageState = 'error';
      return;
    }
    if (!meta || !Array.isArray(meta.docs)) {
      showError('页面初始化失败：缺少内置元数据（data/kb-meta.js 未加载或格式不正确）。');
      document.documentElement.dataset.manageState = 'error';
      return;
    }

    state.dbName = cfg.dbName ? String(cfg.dbName) : '';
    state.extraFolders = Array.isArray(cfg.extraFolders)
      ? cfg.extraFolders.filter(function (s) { return typeof s === 'string' && s; })
      : [];
    state.builtinDocs = meta.docs.map(function (d) {
      d = d || {};
      return {
        id: d.id ? String(d.id) : '',
        title: d.title || '',
        category: d.category || '未分类',
        status: d.status || 'valid'
      };
    });
    rebuildDerived();
    bindEvents();
    renderFolders();
    renderFolderTitle();
    renderFiles();
    renderSummary();

    var store = window.__KB_STORE__;
    var available = false;
    if (store && typeof store.isAvailable === 'function') {
      try { available = !!store.isAvailable(); } catch (e) { available = false; }
    }
    state.store = store || null;
    state.storeReady = available && !!(store && typeof store.getUserState === 'function');

    var ready;
    if (state.storeReady) {
      ready = reloadUserState().then(function () {
        renderAll();
        renderPending();
        updateImportButton();
      });
    } else {
      showError('本机浏览器存储不可用（可能处于隐私模式或浏览器禁用了本地存储）：内置文件仍可查看，导入、删除与新建分类功能不可用。');
      ready = Promise.resolve();
    }

    ready
      .then(function () {
        if (location.hash === '#admin') openLogin();
        if (state.storeReady) document.documentElement.dataset.manageState = 'ready';
        else document.documentElement.dataset.manageState = 'error';
      })
      .catch(function (err) {
        showError('加载本机数据失败：' + errMsg(err) + '。内置文件仍可查看，导入与删除功能可能不可用。');
        state.storeReady = false;
        renderAll();
        document.documentElement.dataset.manageState = 'error';
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

/* 外网版 AI 搜索回答：设置管理 + 上下文构建 + OpenAI 兼容 chat/completions 调用（SSE/JSON）。
   依赖 app.js 暴露的 window.__KB_APP__ 与 kb:ready / kb:search / kb:submit 事件；不改动原检索逻辑。 */
(function () {
  'use strict';

  var STORAGE_KEY = 'kb_ai_settings_v1';
  var TEST_TIMEOUT_MS = 15000;
  var SYSTEM_PROMPT = '你是执法指引知识库的检索回答助手。只能依据用户消息中给出的【检索资料】回答，不得使用资料以外的知识，不得编造法律名称、条号或案例。回答要直接、简明（一般不超过 300 字），先给结论/要点；每个结论后用 [编号] 标注来源（如 [1]），可以并列多个 [1][2]。如果资料不足以回答问题，直接说明“检索到的资料未涵盖……”，不要猜测。回答中不要出现“根据我的知识”“作为AI”等话术，不要寒暄。';

  var ERR = {
    auth: 'API Key 无效或无权限',
    notfound: 'Base URL 或模型名不正确',
    limit: '额度不足或被限流，请稍后重试',
    network: '无法连接该接口（可能是服务商不允许浏览器直连跨域，请换用支持跨域的地址或代理）',
    timeout: '请求超时，请稍后重试',
    stopped: '已停止',
    format: 'AI 返回格式异常，无法显示回答',
    interrupted: '回答生成中断，请重试',
    noSources: '未检索到现行有效法律资料，无法生成回答',
    tooLarge: 'AI 返回内容过大，已停止'
  };

  var MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

  var FALLBACK_PROVIDERS = [
    { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' }
  ];

  var cfg = null;
  var els = {};
  var api = null;
  var settings = { providerId: '', baseUrl: '', model: '', apiKey: '', persist: true };
  var currentReq = null;
  var reqSeq = 0;
  var cardQuery = '';
  var cardSources = [];
  var testState = null;

  /* ---------- 基础工具 ---------- */

  function trim(s) {
    return String(s == null ? '' : s).replace(/^\s+|\s+$/g, '');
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

  function safe(fn) {
    return function (e) {
      try { fn(e); } catch (err) { /* 任何异常都不影响原检索 */ }
    };
  }

  function makeErr(kind, message) {
    var e = new Error(message);
    e.aiKind = kind;
    return e;
  }

  function intOr(v, def, min, max) {
    var n = parseInt(v, 10);
    if (!isFinite(n)) n = def;
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  }

  function sanitizeText(text, key) {
    var t = String(text == null ? '' : text);
    var keys = [];
    var k1 = (key === undefined) ? settings.apiKey : key;
    if (k1) keys.push(String(k1));
    if (settings.apiKey) keys.push(String(settings.apiKey));
    var forms = [];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (!k || k.length < 3) continue;
      forms.push(k);
      var enc = '';
      try { enc = encodeURIComponent(k); } catch (e) { enc = ''; }
      if (enc && enc !== k && enc.length >= 3) forms.push(enc);
    }
    for (var j = 0; j < forms.length; j++) {
      if (t.indexOf(forms[j]) >= 0) t = t.split(forms[j]).join('***');
    }
    return t;
  }

  function keyTail(k) {
    k = String(k || '');
    if (k.length >= 8) return '…' + k.slice(-4);
    if (k.length >= 4) return '…' + k.slice(-2);
    return '';
  }

  /* ---------- 配置 ---------- */

  function loadConfig() {
    var c = (window.__KB_AI__ && typeof window.__KB_AI__ === 'object') ? window.__KB_AI__ : {};
    var providers = [];
    if (Object.prototype.toString.call(c.providers) === '[object Array]' && c.providers.length) {
      for (var i = 0; i < c.providers.length; i++) {
        var p = c.providers[i];
        if (p && typeof p === 'object' && p.id) providers.push(p);
      }
    }
    if (!providers.length) providers = FALLBACK_PROVIDERS;
    var def = typeof c.defaultProvider === 'string' ? c.defaultProvider : '';
    var hasDef = false;
    for (var j = 0; j < providers.length; j++) if (providers[j].id === def) hasDef = true;
    if (!hasDef) def = providers[0].id;
    return {
      enabled: c.enabled !== false,
      providers: providers,
      defaultProvider: def,
      autoAnswerOnSubmit: c.autoAnswerOnSubmit !== false,
      maxSources: intOr(c.maxSources, 6, 1, 12),
      contextChars: intOr(c.contextChars, 6000, 500, 60000),
      entryChars: intOr(c.entryChars, 180, 20, 2000),
      stream: c.stream !== false,
      timeoutMs: intOr(c.timeoutMs, 60000, 1000, 300000),
      maxAnswerChars: intOr(c.maxAnswerChars, 1500, 100, 20000)
    };
  }

  function presetFor(id) {
    for (var i = 0; i < cfg.providers.length; i++) {
      if (cfg.providers[i].id === id) return cfg.providers[i];
    }
    return null;
  }

  /* ---------- Base URL 校验与规范化 ---------- */

  function normalizeBaseUrl(raw) {
    var s = trim(raw == null ? '' : String(raw));
    if (!s) return { ok: false, msg: '请输入 Base URL' };
    if (/[\s\\]/.test(s)) return { ok: false, msg: 'Base URL 不能包含空白或反斜杠' };
    var m = /^([A-Za-z][A-Za-z0-9+.\-]*):\/\/([^\/?#]+)([^?#]*)$/.exec(s);
    if (!m) return { ok: false, msg: 'Base URL 格式不正确，应以 https 开头（http 仅限 127.0.0.1 或 localhost）' };
    var scheme = m[1].toLowerCase();
    var hostport = m[2];
    var path = m[3] || '';
    if (scheme !== 'https' && scheme !== 'http') {
      return { ok: false, msg: 'Base URL 只允许 https（http 仅限 127.0.0.1 或 localhost）' };
    }
    if (hostport.indexOf('@') >= 0) return { ok: false, msg: 'Base URL 不能包含用户名或密码' };
    var hm = /^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9.\-]*)(?::(\d{1,5}))?$/.exec(hostport);
    if (!hm) return { ok: false, msg: 'Base URL 的主机名或端口格式不正确' };
    var host = hm[1];
    var port = hm[2];
    if (port !== undefined) {
      var pn = parseInt(port, 10);
      if (!(pn >= 1 && pn <= 65535)) return { ok: false, msg: 'Base URL 的端口号不正确' };
    }
    if (scheme === 'http') {
      var hlow = host.toLowerCase();
      if (hlow !== '127.0.0.1' && hlow !== 'localhost') {
        return { ok: false, msg: 'Base URL 的 http 仅允许 127.0.0.1 或 localhost（本地测试用），其他地址请使用 https' };
      }
    }
    path = path.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(path)) path = path.replace(/\/chat\/completions$/i, '');
    path = path.replace(/\/+$/, '');
    var base = scheme + '://' + hostport + path;
    return { ok: true, value: base, url: base + '/chat/completions' };
  }

  function statusMessage(status, withStatus) {
    var s = parseInt(status, 10);
    if (!isFinite(s)) s = 0;
    var msg;
    if (s === 401 || s === 403) msg = ERR.auth;
    else if (s === 404) msg = ERR.notfound;
    else if (s === 429) msg = ERR.limit;
    else msg = 'AI 服务暂时不可用（HTTP ' + s + '），请稍后重试';
    if (withStatus && (s === 401 || s === 403 || s === 404 || s === 429)) {
      msg += '（HTTP ' + s + '）';
    }
    return msg;
  }

  /* ---------- 存储与设置 ---------- */

  // 只从 localStorage 恢复；「仅本次会话」为纯内存保存，刷新即失效，不读写 sessionStorage。
  function readStored() {
    var raw = null;
    var src = '';
    try {
      raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) src = 'local';
    } catch (e) { raw = null; }
    if (!raw) return null;
    try {
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return null;
      return {
        providerId: typeof obj.providerId === 'string' ? obj.providerId : '',
        baseUrl: typeof obj.baseUrl === 'string' ? obj.baseUrl : '',
        model: typeof obj.model === 'string' ? obj.model : '',
        apiKey: typeof obj.apiKey === 'string' ? obj.apiKey : '',
        persist: obj.persist !== false,
        src: src
      };
    } catch (e3) {
      return null;
    }
  }

  function isConfigured() {
    if (!settings || !settings.apiKey || !settings.model) return false;
    var nb = normalizeBaseUrl(settings.baseUrl);
    return !!(nb && nb.ok);
  }

  function savedText(key, session) {
    var tail = keyTail(key);
    if (session) return '已保存（仅本次会话' + (tail ? '，' + tail : '') + '）';
    return '已保存（' + (tail || '已配置') + '）';
  }

  function setKeyPlaceholder(key) {
    if (!els.aiKey) return;
    if (key) {
      var tail = keyTail(key);
      els.aiKey.placeholder = '已保存' + (tail ? '（' + tail + '）' : '') + '，输入新 Key 可替换';
    } else {
      els.aiKey.placeholder = '请输入 API Key（只保存在本机浏览器）';
    }
  }

  function resetKeyType() {
    if (!els.aiKey) return;
    els.aiKey.type = 'password';
    if (els.aiKeyToggle) {
      els.aiKeyToggle.textContent = '显示';
      els.aiKeyToggle.setAttribute('aria-pressed', 'false');
    }
  }

  function populateProviders() {
    if (!els.aiProvider) return;
    var html = '';
    for (var i = 0; i < cfg.providers.length; i++) {
      var p = cfg.providers[i];
      html += '<option value="' + escapeHtml(String(p.id)) + '">' + escapeHtml(String(p.label || p.id)) + '</option>';
    }
    els.aiProvider.innerHTML = html;
  }

  function setProviderValue(id) {
    if (!els.aiProvider) return '';
    var sel = els.aiProvider;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === id) { sel.value = id; return id; }
    }
    for (var j = 0; j < sel.options.length; j++) {
      if (sel.options[j].value === 'custom') { sel.value = 'custom'; return 'custom'; }
    }
    if (sel.options.length) { sel.selectedIndex = 0; return sel.value; }
    return '';
  }

  function loadSettingsIntoForm() {
    var saved = readStored();
    if (saved) {
      var pid = setProviderValue(saved.providerId || cfg.defaultProvider);
      settings = { providerId: pid, baseUrl: saved.baseUrl, model: saved.model, apiKey: saved.apiKey, persist: saved.persist };
      if (els.aiBaseUrl) els.aiBaseUrl.value = settings.baseUrl;
      if (els.aiModel) els.aiModel.value = settings.model;
      if (els.aiSessionOnly) els.aiSessionOnly.checked = !settings.persist;
      if (els.aiKey) els.aiKey.value = '';
      setKeyPlaceholder(settings.apiKey);
      if (settings.apiKey) setSettingsStatus(savedText(settings.apiKey, !settings.persist), false, settings.apiKey);
      else setSettingsStatus('已载入本机保存的设置（未包含 Key，请重新输入）', false, '');
    } else {
      var preset = presetFor(cfg.defaultProvider) || cfg.providers[0];
      var pid2 = setProviderValue(preset.id);
      settings = { providerId: pid2, baseUrl: preset.baseUrl || '', model: preset.model || '', apiKey: '', persist: true };
      if (els.aiBaseUrl) els.aiBaseUrl.value = settings.baseUrl;
      if (els.aiModel) els.aiModel.value = settings.model;
      if (els.aiSessionOnly) els.aiSessionOnly.checked = false;
      if (els.aiKey) els.aiKey.value = '';
      setKeyPlaceholder('');
      setSettingsStatus('', false, '');
    }
  }

  function saveSettings() {
    var baseRaw = trim(els.aiBaseUrl ? els.aiBaseUrl.value : '');
    var model = trim(els.aiModel ? els.aiModel.value : '');
    var keyIn = trim(els.aiKey ? els.aiKey.value : '');
    var providerId = trim(els.aiProvider ? els.aiProvider.value : '');
    var sessionOnly = !!(els.aiSessionOnly && els.aiSessionOnly.checked);
    var nb = normalizeBaseUrl(baseRaw);
    if (!nb.ok) { setSettingsStatus(nb.msg, true, keyIn); return; }
    if (!model) { setSettingsStatus('请输入模型名', true, keyIn); return; }
    var key = keyIn || settings.apiKey || '';
    if (!key) { setSettingsStatus('请输入 API Key', true, ''); return; }
    if (/[\r\n]/.test(key)) { setSettingsStatus('API Key 格式不正确', true, ''); return; }

    var obj = {
      providerId: providerId || cfg.defaultProvider,
      baseUrl: baseRaw,
      model: model,
      apiKey: key,
      persist: !sessionOnly
    };
    var payload = JSON.stringify(obj);
    var stored = false;
    if (sessionOnly) {
      // 仅本次会话：只放内存，不写 sessionStorage；同时清掉可能存在的 localStorage 持久配置。
      try { window.localStorage.removeItem(STORAGE_KEY); } catch (e) { /* 忽略 */ }
      stored = true;
    } else {
      try {
        var st = window.localStorage;
        if (!st) throw new Error('storage unavailable');
        st.setItem(STORAGE_KEY, payload);
        stored = true;
      } catch (e2) { stored = false; }
      if (stored) {
        try { window.sessionStorage.removeItem(STORAGE_KEY); } catch (e3) { /* 忽略 */ }
      }
    }

    settings = obj;
    if (els.aiProvider) els.aiProvider.value = obj.providerId;
    if (els.aiBaseUrl) els.aiBaseUrl.value = obj.baseUrl;
    if (els.aiModel) els.aiModel.value = obj.model;
    if (els.aiKey) els.aiKey.value = '';
    resetKeyType();
    setKeyPlaceholder(key);
    refreshAskLabel();
    if (stored) {
      setSettingsStatus(savedText(key, sessionOnly), false, key);
    } else {
      setSettingsStatus('已保存到本页内存（浏览器存储不可用，刷新后需重新填写）', false, key);
    }
  }

  function clearSettings() {
    try { window.localStorage.removeItem(STORAGE_KEY); } catch (e) { /* 忽略 */ }
    var preset = presetFor(cfg.defaultProvider) || cfg.providers[0];
    var pid = setProviderValue(preset.id);
    settings = { providerId: pid, baseUrl: '', model: '', apiKey: '', persist: true };
    if (els.aiBaseUrl) els.aiBaseUrl.value = '';
    if (els.aiModel) els.aiModel.value = '';
    if (els.aiSessionOnly) els.aiSessionOnly.checked = false;
    if (els.aiKey) els.aiKey.value = '';
    resetKeyType();
    setKeyPlaceholder('');
    refreshAskLabel();
    setSettingsStatus('已清除本机保存的 AI 设置与 Key', false, '');
    abortCurrent('cleared');
    hideCard();
  }

  function refreshAskLabel() {
    if (!els.aiAsk) return;
    var on = isConfigured();
    els.aiAsk.textContent = on ? 'AI 回答' : '配置 AI 回答';
    els.aiAsk.className = 'btn btn-ai' + (on ? ' is-configured' : '');
  }

  function openPanel() {
    if (!els.aiSettingsPanel) return;
    els.aiSettingsPanel.hidden = false;
    if (els.aiSettingsBtn) els.aiSettingsBtn.setAttribute('aria-expanded', 'true');
  }

  function closePanel() {
    if (!els.aiSettingsPanel) return;
    els.aiSettingsPanel.hidden = true;
    if (els.aiSettingsBtn) els.aiSettingsBtn.setAttribute('aria-expanded', 'false');
  }

  /* ---------- 卡片与渲染 ---------- */

  function setStatus(text, isError) {
    if (!els.aiStatus) return;
    els.aiStatus.textContent = sanitizeText(text == null ? '' : text);
    els.aiStatus.className = 'ai-status' + (isError ? ' is-error' : '');
  }

  function setSettingsStatus(text, isError, key) {
    if (!els.aiSettingsStatus) return;
    var msg = text == null ? '' : String(text);
    msg = sanitizeText(msg, key === undefined ? settings.apiKey : key);
    els.aiSettingsStatus.textContent = msg;
    els.aiSettingsStatus.className = 'ai-panel-status' + (isError ? ' is-error' : '');
  }

  function setStop(text, visible) {
    if (!els.aiStop) return;
    els.aiStop.textContent = text;
    els.aiStop.hidden = visible === false;
    els.aiStop.disabled = false;
  }

  function hideCard() {
    cardQuery = '';
    cardSources = [];
    if (els.aiAnswerCard) els.aiAnswerCard.hidden = true;
    if (els.aiAnswerMeta) els.aiAnswerMeta.textContent = '';
    if (els.aiAnswerText) els.aiAnswerText.innerHTML = '';
    if (els.aiSources) { els.aiSources.innerHTML = ''; els.aiSources.hidden = true; }
    if (els.aiSourcesHead) els.aiSourcesHead.hidden = true;
    if (els.aiStatus) {
      els.aiStatus.textContent = '';
      els.aiStatus.className = 'ai-status';
    }
    if (els.aiStop) {
      els.aiStop.textContent = '停止生成';
      els.aiStop.hidden = true;
      els.aiStop.disabled = false;
    }
    notifyOverview();
  }

  // 回答卡片有内容时由 app.js 隐藏「内容概述」，卡片清空/隐藏后恢复
  function notifyOverview() {
    var a = api || window.__KB_APP__;
    if (a && typeof a.refreshOverview === 'function') {
      try { a.refreshOverview(); } catch (e) { /* 忽略 */ }
    }
  }

  function buildMeta(sources, res) {
    var meta = '由 ' + String(settings.model || '') + ' 生成 · 基于 ' + sources.length + ' 篇现行有效法律 · AI 生成，仅供参考，以原文为准';
    if (res && res.partial && res.missingTerms && res.missingTerms.length) {
      meta += ' · 部分关键词未命中：' + res.missingTerms.join('、') + '（已按实际命中生成）';
    }
    return meta;
  }

  function renderSources(sources) {
    if (!els.aiSources) return;
    if (!sources || !sources.length) {
      els.aiSources.innerHTML = '';
      els.aiSources.hidden = true;
      if (els.aiSourcesHead) els.aiSourcesHead.hidden = true;
      return;
    }
    var html = '';
    for (var i = 0; i < sources.length; i++) {
      var s = sources[i] || {};
      var href = '#doc=' + encodeURIComponent(s.docId == null ? '' : String(s.docId)) +
        (s.artKey ? '&art=' + encodeURIComponent(String(s.artKey)) : '');
      html += '<a class="ai-source" href="' + escapeHtml(href) + '" data-ai-src="' + (i + 1) + '" title="点击查看原文">' +
        '[' + (i + 1) + ']《' + escapeHtml(s.title == null ? '' : String(s.title)) + '》' +
        (s.label ? '<span class="ai-source-label">' + escapeHtml(String(s.label)) + '</span>' : '') +
        '</a>';
    }
    els.aiSources.innerHTML = html;
    els.aiSources.hidden = false;
    if (els.aiSourcesHead) els.aiSourcesHead.hidden = false;
  }

  // 模型输出先整体转义，再把 1..sources.length 范围内的 [n]/【n】 换成白名单链接；未知编号保持纯文本。
  function linkifyAnswer(text, sources) {
    var esc = escapeHtml(text);
    var n = sources ? sources.length : 0;
    var out = '';
    var last = 0;
    var re = /\[(\d{1,3})\]|【(\d{1,3})】/g;
    var m;
    while ((m = re.exec(esc)) !== null) {
      out += esc.slice(last, m.index);
      var num = m[1] ? parseInt(m[1], 10) : parseInt(m[2], 10);
      var src = (num >= 1 && num <= n) ? sources[num - 1] : null;
      if (src) {
        var href = '#doc=' + encodeURIComponent(src.docId == null ? '' : String(src.docId)) +
          (src.artKey ? '&art=' + encodeURIComponent(String(src.artKey)) : '');
        out += '<a class="ai-ref" href="' + escapeHtml(href) + '" data-ai-ref="' + num + '">' + escapeHtml(m[0]) + '</a>';
      } else {
        out += m[0];
      }
      last = m.index + m[0].length;
    }
    out += esc.slice(last);
    var parts = out.split('\n');
    var html = '';
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].replace(/\s+/g, '') === '') continue;
      html += '<p class="ai-p">' + parts[i] + '</p>';
    }
    return html;
  }

  function renderAnswerFor(req) {
    if (!els.aiAnswerText) return false;
    var max = cfg ? cfg.maxAnswerChars : 1500;
    var text = sanitizeText(req.answer, req.apiKey);
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var truncated = false;
    if (text.length > max) {
      text = text.slice(0, max);
      truncated = true;
    }
    var html = linkifyAnswer(text, req.sources);
    if (truncated) html += '<p class="ai-note">……（回答较长，已截断，仅显示前 ' + max + ' 字）</p>';
    els.aiAnswerText.innerHTML = html;
    notifyOverview();
    return truncated;
  }

  function navigate(docId, artKey) {
    var app = api || window.__KB_APP__;
    if (app && typeof app.navigateDoc === 'function') {
      app.navigateDoc(docId || '', artKey || '');
      return;
    }
    var h = '#doc=' + encodeURIComponent(docId || '') + (artKey ? '&art=' + encodeURIComponent(artKey) : '');
    try { location.hash = h; } catch (e) { /* 忽略 */ }
  }

  /* ---------- 请求生命周期 ---------- */

  function clearReqTimer(req) {
    if (req && req.timer) {
      try { clearTimeout(req.timer); } catch (e) { /* 忽略 */ }
      req.timer = null;
    }
  }

  function abortCurrent(reason) {
    var req = currentReq;
    if (!req) return;
    currentReq = null;
    if (!req.stopReason) req.stopReason = reason || 'replaced';
    clearReqTimer(req);
    try { if (req.controller) req.controller.abort(); } catch (e) { /* 忽略 */ }
  }

  function stopCurrent() {
    var req = currentReq;
    if (!req) return;
    currentReq = null;
    req.stopReason = 'user';
    clearReqTimer(req);
    try { if (req.controller) req.controller.abort(); } catch (e) { /* 忽略 */ }
    renderAnswerFor(req);
    setStatus(ERR.stopped, false);
    setStop('重新生成', true);
    if (els.aiAnswerCard) els.aiAnswerCard.hidden = false;
  }

  function appendContent(req, content) {
    if (typeof content !== 'string' || !content) return;
    if (req.answer.length > cfg.maxAnswerChars + 20000) return;
    req.answer += content;
    if (currentReq === req) renderAnswerFor(req);
  }

  function finalizeError(req, message) {
    clearReqTimer(req);
    renderAnswerFor(req);
    setStatus(message, message !== ERR.stopped);
    setStop('重新生成', true);
    if (els.aiAnswerCard) els.aiAnswerCard.hidden = false;
  }

  function handleError(req, err) {
    clearReqTimer(req);
    if (currentReq === req) currentReq = null;
    var msg;
    var isErr = true;
    if (req.stopReason === 'user') { msg = ERR.stopped; isErr = false; }
    else if (req.stopReason === 'timeout') msg = ERR.timeout;
    else if (req.stopReason === 'search' || req.stopReason === 'replaced' || req.stopReason === 'cleared') { msg = ERR.stopped; isErr = false; }
    else if (err && err.aiKind === 'tooLarge') msg = err.message;
    else if (req.answer && trim(req.answer)) msg = ERR.interrupted;
    else if (err && err.aiKind === 'http') msg = err.message;
    else if (err && err.aiKind === 'api') msg = err.message;
    else if (err && err.aiKind === 'format') msg = ERR.format;
    else if (err && (err.name === 'AbortError')) { msg = ERR.stopped; isErr = false; }
    else if (err && (err.name === 'TypeError' || err.name === 'NetworkError')) msg = ERR.network;
    else msg = ERR.format;
    renderAnswerFor(req);
    setStatus(sanitizeText(msg, req.apiKey), isErr);
    setStop('重新生成', true);
    if (els.aiAnswerCard) els.aiAnswerCard.hidden = false;
  }

  function finishSuccess(req) {
    if (currentReq !== req) return;
    currentReq = null;
    clearReqTimer(req);
    if (!req.answer || !trim(req.answer)) {
      finalizeError(req, ERR.format);
      return;
    }
    var truncated = renderAnswerFor(req);
    if (truncated) setStatus('回答较长，已截断显示（仅保留前 ' + cfg.maxAnswerChars + ' 字）。', false);
    else setStatus('', false);
    setStop('重新生成', true);
    if (els.aiAnswerCard) els.aiAnswerCard.hidden = false;
  }

  function contentToText(c) {
    if (typeof c === 'string') return c;
    if (Object.prototype.toString.call(c) === '[object Array]') {
      var out = '';
      for (var i = 0; i < c.length; i++) {
        var p = c[i];
        if (typeof p === 'string') out += p;
        else if (p && typeof p.text === 'string') out += p.text;
        else if (p && typeof p.content === 'string') out += p.content;
      }
      return out;
    }
    if (c == null) return '';
    return String(c);
  }

  function extractContent(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var choices = obj.choices;
    if (Object.prototype.toString.call(choices) === '[object Array]' && choices.length) {
      var c0 = choices[0] || {};
      if (c0.message && c0.message.content !== undefined && c0.message.content !== null) {
        return contentToText(c0.message.content);
      }
      if (c0.delta && c0.delta.content !== undefined && c0.delta.content !== null) {
        return contentToText(c0.delta.content);
      }
      if (typeof c0.text === 'string') return c0.text;
    }
    return null;
  }

  function apiErrorText(obj) {
    var e = obj ? obj.error : null;
    var msg = '';
    if (typeof e === 'string') msg = e;
    else if (e && typeof e.message === 'string') msg = e.message;
    else if (e && typeof e.code === 'string') msg = e.code;
    msg = trim(msg);
    if (msg.length > 160) msg = msg.slice(0, 160) + '…';
    if (!msg) return 'AI 服务返回错误，请稍后重试';
    return 'AI 服务返回错误：' + msg;
  }

  function consumeJsonText(req, text) {
    var t = String(text == null ? '' : text).replace(/^[\s\uFEFF]+/, '');
    if (!t) throw makeErr('format', ERR.format);
    var obj;
    try { obj = JSON.parse(t); } catch (e) { throw makeErr('format', ERR.format); }
    var content = extractContent(obj);
    if (content === null) {
      if (obj && obj.error) throw makeErr('api', apiErrorText(obj));
      throw makeErr('format', ERR.format);
    }
    appendContent(req, content);
    finishSuccess(req);
  }

  function consumeSseObject(req, obj) {
    if (!obj || typeof obj !== 'object') return;
    if (obj.error) throw makeErr('api', apiErrorText(obj));
    var choices = obj.choices;
    if (Object.prototype.toString.call(choices) !== '[object Array]' || !choices.length) return;
    var c0 = choices[0] || {};
    var content = '';
    if (c0.delta && c0.delta.content !== undefined && c0.delta.content !== null) {
      content = contentToText(c0.delta.content);
    } else if (c0.message && c0.message.content !== undefined && c0.message.content !== null) {
      if (!req.answer) content = contentToText(c0.message.content);
    } else if (typeof c0.text === 'string') {
      content = c0.text;
    }
    if (content) appendContent(req, content);
  }

  function handleSseLine(req, line, state) {
    if (!line || state.done) return;
    var t = String(line).replace(/^[\s\uFEFF]+/, '');
    if (!t) return;
    if (t.charAt(0) === ':') return;
    if (t.indexOf('data:') !== 0) return;
    var payload = t.slice(5);
    if (payload.charAt(0) === ' ') payload = payload.slice(1);
    payload = payload.replace(/\r$/, '');
    if (!payload) return;
    if (payload === '[DONE]') { state.done = true; return; }
    var obj;
    try { obj = JSON.parse(payload); } catch (e) { return; }
    consumeSseObject(req, obj);
  }

  function bytesToText(u8) {
    try {
      if (typeof TextDecoder === 'function') {
        var d = new TextDecoder('utf-8');
        return d.decode(u8);
      }
    } catch (e) { /* 忽略 */ }
    var out = '';
    if (u8) for (var i = 0; i < u8.length; i++) out += String.fromCharCode(u8[i]);
    return out;
  }

  function readText(response) {
    try {
      if (response && typeof response.text === 'function') {
        return Promise.resolve(response.text());
      }
    } catch (e) { /* 忽略 */ }
    if (response && response.body && typeof response.body.getReader === 'function') {
      var reader = response.body.getReader();
      var dec = null;
      try { dec = new TextDecoder('utf-8'); } catch (e2) { dec = null; }
      var out = '';
      function step() {
        return reader.read().then(function (c) {
          if (c && c.done) {
            if (dec) { try { out += dec.decode(); } catch (e3) { /* 忽略 */ } }
            return out;
          }
          if (c && c.value) {
            if (dec) { try { out += dec.decode(c.value, { stream: true }); } catch (e4) { /* 忽略 */ } }
            else out += bytesToText(c.value);
          }
          return step();
        });
      }
      return step();
    }
    return Promise.resolve('');
  }

  function consumeAutoText(req, text) {
    var t = String(text == null ? '' : text).replace(/^[\s\uFEFF]+/, '');
    if (!t) throw makeErr('format', ERR.format);
    if (t.indexOf('data:') === 0) {
      var state = { done: false };
      var lines = t.split(/\r?\n/);
      for (var i = 0; i < lines.length; i++) {
        if (state.done) break;
        handleSseLine(req, lines[i], state);
      }
      finishSuccess(req);
    } else {
      consumeJsonText(req, t);
    }
  }

  function readResponse(req, response) {
    var ct = '';
    try { ct = (response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-type') : '') || ''; } catch (e) { ct = ''; }
    if (/json/i.test(ct) && !/event-stream/i.test(ct)) {
      return readText(response).then(function (text) {
        if (currentReq !== req) return;
        if (text && text.length > MAX_RESPONSE_BYTES) throw makeErr('tooLarge', ERR.tooLarge);
        consumeJsonText(req, text);
      });
    }
    var body = response.body;
    var reader = null;
    if (body && typeof body.getReader === 'function') {
      try { reader = body.getReader(); } catch (e2) { reader = null; }
    }
    if (!reader) {
      return readText(response).then(function (text) {
        if (currentReq !== req) return;
        if (text && text.length > MAX_RESPONSE_BYTES) throw makeErr('tooLarge', ERR.tooLarge);
        consumeAutoText(req, text);
      });
    }
    var decoder = null;
    try { decoder = new TextDecoder('utf-8'); } catch (e3) { decoder = null; }
    var mode = '';
    var pending = '';
    var rawJson = '';
    var sseBuf = '';
    var sseState = { done: false };
    var receivedBytes = 0;

    function drainSseLines() {
      while (true) {
        var idx = sseBuf.indexOf('\n');
        if (idx < 0) break;
        var line = sseBuf.slice(0, idx);
        sseBuf = sseBuf.slice(idx + 1);
        if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
        if (!sseState.done) handleSseLine(req, line, sseState);
      }
    }
    function feedSse(text) {
      sseBuf += text;
      drainSseLines();
    }
    function pump() {
      return reader.read().then(function (chunk) {
        if (currentReq !== req) {
          try {
            var cp = reader.cancel();
            if (cp && typeof cp.catch === 'function') cp.catch(function () {});
          } catch (e) { /* 忽略 */ }
          return null;
        }
        if (chunk && chunk.value) {
          receivedBytes += (typeof chunk.value.byteLength === 'number') ? chunk.value.byteLength : (chunk.value.length || 0);
          if (receivedBytes > MAX_RESPONSE_BYTES) {
            try {
              var cp2 = reader.cancel();
              if (cp2 && typeof cp2.catch === 'function') cp2.catch(function () {});
            } catch (e4) { /* 忽略 */ }
            throw makeErr('tooLarge', ERR.tooLarge);
          }
        }
        if (chunk && chunk.done) {
          var tail = '';
          if (decoder) {
            try { tail = decoder.decode(); } catch (e2) { tail = ''; }
          } else if (chunk.value) {
            tail = bytesToText(chunk.value);
          }
          if (tail) {
            if (mode === 'sse') feedSse(tail);
            else if (mode === 'json') rawJson += tail;
            else pending += tail;
          }
          if (!mode) {
            var t0 = pending.replace(/^[\s\uFEFF]+/, '');
            if (!t0) throw makeErr('format', ERR.format);
            if (t0.indexOf('data:') === 0) {
              mode = 'sse';
              feedSse(pending);
              pending = '';
            } else {
              mode = 'json';
              rawJson += pending;
              pending = '';
            }
          }
          if (mode === 'sse') {
            if (sseBuf.length) {
              var lastLine = sseBuf;
              sseBuf = '';
              if (lastLine.charAt(lastLine.length - 1) === '\r') lastLine = lastLine.slice(0, -1);
              if (!sseState.done) handleSseLine(req, lastLine, sseState);
            }
            finishSuccess(req);
          } else {
            consumeJsonText(req, rawJson);
          }
          return null;
        }
        var text = '';
        if (chunk && chunk.value) {
          if (decoder) {
            try { text = decoder.decode(chunk.value, { stream: true }); } catch (e3) { text = ''; }
          } else {
            text = bytesToText(chunk.value);
          }
        }
        if (text) {
          if (!mode) {
            pending += text;
            var trimmed = pending.replace(/^[\s\uFEFF]+/, '');
            if (trimmed) {
              if (trimmed.indexOf('data:') === 0) {
                mode = 'sse';
                var p0 = pending;
                pending = '';
                feedSse(p0);
              } else {
                mode = 'json';
                rawJson += pending;
                pending = '';
              }
            }
          } else if (mode === 'sse') {
            feedSse(text);
          } else {
            rawJson += text;
          }
        }
        return pump();
      });
    }
    return pump();
  }

  function startRequest(query, sources, base) {
    var key = settings.apiKey;
    var model = settings.model;
    var req = {
      id: ++reqSeq,
      query: query,
      apiKey: key,
      model: model,
      sources: sources,
      answer: '',
      controller: null,
      timer: null,
      stopReason: ''
    };
    if (typeof AbortController === 'function') {
      try { req.controller = new AbortController(); } catch (e) { req.controller = null; }
    }
    currentReq = req;

    var lines = [];
    for (var i = 0; i < sources.length; i++) {
      var s = sources[i] || {};
      lines.push('[' + (i + 1) + ']《' + String(s.title == null ? '' : s.title) + '》' +
        String(s.label == null ? '' : s.label) + '：' + String(s.text == null ? '' : s.text));
    }
    var userContent = '问题：' + query + '\n\n【检索资料】\n' + lines.join('\n');
    var body = {
      model: model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userContent }
      ],
      stream: cfg.stream !== false,
      temperature: 0.1,
      max_tokens: 700
    };
    var opts = {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    };
    if (req.controller && req.controller.signal) opts.signal = req.controller.signal;

    req.timer = setTimeout(function () {
      if (currentReq !== req) return;
      currentReq = null;
      req.stopReason = 'timeout';
      clearReqTimer(req);
      try { if (req.controller) req.controller.abort(); } catch (e2) { /* 忽略 */ }
      finalizeError(req, ERR.timeout);
    }, cfg.timeoutMs || 60000);

    var p;
    try {
      p = fetch(base.value + '/chat/completions', opts);
    } catch (e3) {
      p = Promise.reject(e3);
    }
    Promise.resolve(p).then(function (response) {
      if (currentReq !== req) return null;
      if (!response || !response.ok) {
        var st = response ? response.status : 0;
        throw makeErr('http', statusMessage(st, false));
      }
      return readResponse(req, response);
    }).catch(function (err) {
      if (currentReq !== req) return;
      handleError(req, err);
    });
  }

  /* ---------- 生成入口 ---------- */

  function currentQuery() {
    var app = api || window.__KB_APP__;
    if (app && typeof app.getQuery === 'function') {
      try { return String(app.getQuery() || ''); } catch (e) { /* 忽略 */ }
    }
    return els.searchInput ? String(els.searchInput.value || '') : '';
  }

  function generate(query) {
    abortCurrent('replaced');
    hideCard();
    if (!cfg || !cfg.enabled) return;
    var qRaw = String(query == null ? '' : query);
    if (!trim(qRaw)) return;
    if (!isConfigured()) return;
    var base = normalizeBaseUrl(settings.baseUrl);
    if (!base.ok) return;
    var app = api || window.__KB_APP__;
    if (!app || typeof app.buildAnswerSources !== 'function') return;
    if (typeof app.isReady === 'function') {
      try { if (!app.isReady()) return; } catch (e) { return; }
    }
    var res = null;
    try {
      res = app.buildAnswerSources(qRaw, {
        maxSources: cfg.maxSources,
        contextChars: cfg.contextChars,
        entryChars: cfg.entryChars
      });
    } catch (e2) {
      res = null;
    }
    if (!res) return;
    if (res.hasTerms === false && res.refOnly === true) return;
    var sources = [];
    if (Object.prototype.toString.call(res.sources) === '[object Array]' && res.sources.length) {
      sources = res.sources.slice(0);
    }
    cardQuery = qRaw;
    if (!sources.length) {
      cardSources = [];
      if (els.aiAnswerCard) els.aiAnswerCard.hidden = false;
      if (els.aiAnswerMeta) els.aiAnswerMeta.textContent = '';
      if (els.aiAnswerText) els.aiAnswerText.innerHTML = '';
      renderSources([]);
      var notice = ERR.noSources;
      if (res.partial && res.missingTerms && res.missingTerms.length) {
        notice += '（部分关键词未命中：' + res.missingTerms.join('、') + '）';
      }
      setStatus(notice, false);
      setStop('重新生成', true);
      return;
    }
    cardSources = sources;
    if (els.aiAnswerCard) els.aiAnswerCard.hidden = false;
    if (els.aiAnswerMeta) els.aiAnswerMeta.textContent = buildMeta(sources, res);
    if (els.aiAnswerText) els.aiAnswerText.innerHTML = '';
    renderSources(sources);
    setStatus('正在检索并生成回答…', false);
    setStop('停止生成', true);
    startRequest(qRaw, sources, base);
  }

  /* ---------- 测试连接 ---------- */

  function finishTest(st, msg, isError, key) {
    if (testState !== st) return;
    testState = null;
    if (st.timer) { try { clearTimeout(st.timer); } catch (e) { /* 忽略 */ } }
    if (els.aiTest) els.aiTest.disabled = false;
    setSettingsStatus(msg, isError, key);
  }

  function testConnection() {
    if (!els.aiTest) return;
    var rawBase = els.aiBaseUrl ? els.aiBaseUrl.value : '';
    var model = trim(els.aiModel ? els.aiModel.value : '');
    var key = trim(els.aiKey ? els.aiKey.value : '') || settings.apiKey || '';
    var nb = normalizeBaseUrl(rawBase);
    if (!nb.ok) { setSettingsStatus(nb.msg, true, key); return; }
    if (!model) { setSettingsStatus('请输入模型名', true, key); return; }
    if (!key) { setSettingsStatus('请输入 API Key', true, ''); return; }
    if (/[\r\n]/.test(key)) { setSettingsStatus('API Key 格式不正确', true, ''); return; }
    if (testState) {
      var old = testState;
      testState = null;
      if (old.timer) { try { clearTimeout(old.timer); } catch (e) { /* 忽略 */ } }
      try { if (old.controller) old.controller.abort(); } catch (e2) { /* 忽略 */ }
    }
    var st = { timer: null, controller: null, timedOut: false };
    if (typeof AbortController === 'function') {
      try { st.controller = new AbortController(); } catch (e3) { st.controller = null; }
    }
    testState = st;
    els.aiTest.disabled = true;
    setSettingsStatus('正在测试连接…', false, key);
    st.timer = setTimeout(function () {
      if (testState !== st) return;
      st.timedOut = true;
      try { if (st.controller) st.controller.abort(); } catch (e4) { /* 忽略 */ }
      finishTest(st, ERR.timeout, true, key);
    }, TEST_TIMEOUT_MS);

    var body = {
      model: model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false
    };
    var opts = {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    };
    if (st.controller && st.controller.signal) opts.signal = st.controller.signal;
    var p;
    try {
      p = fetch(nb.value + '/chat/completions', opts);
    } catch (e5) {
      p = Promise.reject(e5);
    }
    Promise.resolve(p).then(function (res) {
      if (testState !== st) return null;
      if (!res || !res.ok) {
        throw makeErr('http', statusMessage(res ? res.status : 0, true));
      }
      return readText(res).then(function (text) {
        if (testState !== st) return;
        var obj = null;
        try { obj = JSON.parse(String(text == null ? '' : text).replace(/^[\s\uFEFF]+/, '')); } catch (e6) { obj = null; }
        if (!obj || Object.prototype.toString.call(obj) !== '[object Object]') {
          finishTest(st, '连接测试失败：返回内容不是预期的 JSON，请检查 Base URL 是否正确', true, key);
          return;
        }
        if (obj.error) {
          finishTest(st, sanitizeText(apiErrorText(obj), key), true, key);
          return;
        }
        finishTest(st, '连接成功（模型：' + model + '，接口可用）', false, key);
      }, function () {
        if (testState !== st) return;
        finishTest(st, ERR.network, true, key);
      });
    }).catch(function (err) {
      if (testState !== st) return;
      var msg;
      if (st.timedOut) msg = ERR.timeout;
      else if (err && err.aiKind === 'http') msg = err.message;
      else if (err && err.aiKind === 'api') msg = err.message;
      else if (err && err.name === 'AbortError') msg = ERR.stopped;
      else if (err && (err.name === 'TypeError' || err.name === 'NetworkError')) msg = ERR.network;
      else msg = ERR.network;
      finishTest(st, sanitizeText(msg, key), true, key);
    });
  }

  /* ---------- DOM 事件 ---------- */

  function bindUi() {
    if (els.aiAsk) {
      els.aiAsk.addEventListener('click', safe(function () {
        if (!isConfigured()) {
          openPanel();
          return;
        }
        generate(currentQuery());
      }));
    }
    if (els.aiSettingsBtn) {
      els.aiSettingsBtn.addEventListener('click', safe(function () {
        if (els.aiSettingsPanel && !els.aiSettingsPanel.hidden) closePanel();
        else openPanel();
      }));
    }
    if (els.aiSettingsClose) {
      els.aiSettingsClose.addEventListener('click', safe(function () { closePanel(); }));
    }
    if (els.aiProvider) {
      els.aiProvider.addEventListener('change', safe(function () {
        var p = presetFor(els.aiProvider.value);
        if (!p) return;
        if (els.aiBaseUrl) els.aiBaseUrl.value = p.baseUrl || '';
        if (els.aiModel) els.aiModel.value = p.model || '';
      }));
    }
    if (els.aiKeyToggle) {
      els.aiKeyToggle.addEventListener('click', safe(function () {
        if (!els.aiKey) return;
        var show = els.aiKey.type === 'password';
        els.aiKey.type = show ? 'text' : 'password';
        els.aiKeyToggle.textContent = show ? '隐藏' : '显示';
        els.aiKeyToggle.setAttribute('aria-pressed', show ? 'true' : 'false');
      }));
    }
    if (els.aiSave) {
      els.aiSave.addEventListener('click', safe(function () { saveSettings(); }));
    }
    if (els.aiClear) {
      els.aiClear.addEventListener('click', safe(function () { clearSettings(); }));
    }
    if (els.aiTest) {
      els.aiTest.addEventListener('click', safe(function () { testConnection(); }));
    }
    if (els.aiStop) {
      els.aiStop.addEventListener('click', safe(function () {
        if (currentReq) { stopCurrent(); return; }
        if (cardQuery) generate(cardQuery);
      }));
    }
    if (els.aiAnswerCard) {
      els.aiAnswerCard.addEventListener('click', safe(function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        var ref = t.closest('a.ai-ref');
        if (ref) {
          e.preventDefault();
          var n = parseInt(ref.getAttribute('data-ai-ref'), 10);
          var s = cardSources[n - 1];
          if (s) navigate(s.docId, s.artKey);
          return;
        }
        var srcA = t.closest('a.ai-source');
        if (srcA) {
          e.preventDefault();
          var idx = parseInt(srcA.getAttribute('data-ai-src'), 10);
          var s2 = cardSources[idx - 1];
          if (s2) navigate(s2.docId, s2.artKey);
        }
      }));
    }
    document.addEventListener('keydown', safe(function (e) {
      if ((e.key === 'Escape' || e.keyCode === 27) && els.aiSettingsPanel && !els.aiSettingsPanel.hidden) {
        closePanel();
      }
    }));
  }

  function bindAppEvents() {
    document.addEventListener('kb:search', safe(function (e) {
      var d = (e && e.detail) ? e.detail : {};
      var q = String(d.query == null ? '' : d.query);
      if (q !== cardQuery) {
        abortCurrent('search');
        hideCard();
      }
    }));
    document.addEventListener('kb:submit', safe(function (e) {
      var d = (e && e.detail) ? e.detail : {};
      var q = String(d.query == null ? '' : d.query);
      if (!cfg || !cfg.enabled) return;
      if (cfg.autoAnswerOnSubmit === false) return;
      if (!isConfigured()) return;
      generate(q);
    }));
    document.addEventListener('kb:ready', safe(function () {
      refreshAskLabel();
    }));
  }

  function cacheEls() {
    var ids = ['aiAsk', 'aiSettingsBtn', 'aiSettingsPanel', 'aiProvider', 'aiBaseUrl', 'aiModel', 'aiKey',
      'aiKeyToggle', 'aiSessionOnly', 'aiSave', 'aiClear', 'aiTest', 'aiSettingsStatus', 'aiSettingsClose',
      'aiAnswerCard', 'aiAnswerMeta', 'aiAnswerText', 'aiSources', 'aiSourcesHead', 'aiStop', 'aiStatus', 'searchInput'];
    for (var i = 0; i < ids.length; i++) {
      els[ids[i]] = document.getElementById(ids[i]);
    }
  }

  function init() {
    if (/[?&]manage=1(?:&|$)/.test(location.search)) return;
    cacheEls();
    api = window.__KB_APP__ || null;
    if (!els.aiAsk || !els.aiAnswerCard || !els.aiSettingsPanel) return;
    cfg = loadConfig();
    if (!cfg.enabled) {
      els.aiAsk.hidden = true;
      if (els.aiSettingsBtn) els.aiSettingsBtn.hidden = true;
      els.aiSettingsPanel.hidden = true;
      els.aiAnswerCard.hidden = true;
      return;
    }
    populateProviders();
    bindUi();
    bindAppEvents();
    loadSettingsIntoForm();
    refreshAskLabel();
    els.aiAnswerCard.hidden = true;
    els.aiSettingsPanel.hidden = true;
    if (els.aiStop) els.aiStop.hidden = true;
    if (els.aiSourcesHead) els.aiSourcesHead.hidden = true;
  }

  try {
    init();
  } catch (e) {
    /* 初始化失败也不影响原有检索 */
  }
})();

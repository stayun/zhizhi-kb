(function () {
  'use strict';

  var API_BASE = 'http:' + '//127.0.0.1:8782';
  var MAX_ITEMS = 5;
  var MAX_TEXT = 500;
  var HEALTH_TTL_OK = 10000;
  var HEALTH_TTL_FAIL = 4000;
  var HEALTH_TIMEOUT = 3000;

  var envOk = checkEnv();
  var inited = false;
  var els = null;
  var active = false;
  var currentQuery = '';
  var currentItems = [];
  var currentSig = null;
  var stateName = 'idle';
  var generation = 0;
  var controller = null;
  var healthReady = false;
  var healthChecked = false;
  var healthCheckedAt = 0;
  var healthInFlight = null;

  function checkEnv() {
    try {
      if (/[?&]manage=1(?:&|$)/.test(location.search || '')) return false;
      if (location.protocol !== 'http:' && location.protocol !== 'https:') return false;
      var host = String(location.hostname || '').toLowerCase();
      if (host === 'appassets.androidplatform.net') return false;
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') return false;
      if (typeof fetch !== 'function' || typeof AbortController !== 'function' || typeof TextDecoder !== 'function') return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function getEls() {
    if (els) return els;
    var panel = byId('aiSummary');
    if (!panel) return null;
    els = {
      panel: panel,
      btn: byId('aiSummaryBtn'),
      stop: byId('aiSummaryStop'),
      status: byId('aiSummaryStatus'),
      text: byId('aiSummaryText')
    };
    return els;
  }

  function trimStr(s) {
    return String(s == null ? '' : s).replace(/^\s+|\s+$/g, '');
  }

  function abortCurrent() {
    if (controller) {
      try { controller.abort(); } catch (e) { /* 忽略 */ }
      controller = null;
    }
  }

  function resetUI() {
    var e = getEls();
    if (!e) return;
    if (e.text) { e.text.textContent = ''; e.text.hidden = true; }
    if (e.status) e.status.textContent = '';
    if (e.stop) e.stop.hidden = true;
    if (e.btn) { e.btn.disabled = false; e.btn.textContent = '生成 AI 总结'; }
  }

  function resetAll() {
    generation++;
    abortCurrent();
    stateName = 'idle';
    resetUI();
  }

  function canShow() {
    return !!(envOk && active && currentSig !== null && currentQuery && currentItems.length > 0 && healthReady && getEls());
  }

  function refreshVisibility() {
    var e = getEls();
    if (!e) return;
    var show = canShow();
    if (e.panel) e.panel.hidden = !show;
    if (!show && stateName !== 'idle') resetAll();
  }

  function setHealth(v) {
    healthReady = !!v;
    healthChecked = true;
    healthCheckedAt = (new Date()).getTime();
  }

  function probeHealth(force) {
    if (!envOk) return Promise.resolve(false);
    var now = (new Date()).getTime();
    var ttl = healthReady ? HEALTH_TTL_OK : HEALTH_TTL_FAIL;
    if (!force && healthChecked && now - healthCheckedAt < ttl) return Promise.resolve(healthReady);
    if (healthInFlight) return healthInFlight;
    var ctl = null;
    try { ctl = new AbortController(); } catch (e) { ctl = null; }
    var timer = null;
    if (ctl) {
      timer = setTimeout(function () {
        try { ctl.abort(); } catch (e) { /* 忽略 */ }
      }, HEALTH_TIMEOUT);
    }
    var opts = { method: 'GET', cache: 'no-store' };
    if (ctl) opts.signal = ctl.signal;
    healthInFlight = fetch(API_BASE + '/health', opts).then(function (resp) {
      if (!resp || !resp.ok) return false;
      return resp.json().then(function (data) {
        return !!(data && data.ok === true && data.ready === true);
      }, function () {
        return false;
      });
    }, function () {
      return false;
    }).then(function (ok) {
      if (timer) clearTimeout(timer);
      healthInFlight = null;
      setHealth(ok);
      refreshVisibility();
      return ok;
    });
    return healthInFlight;
  }

  function update(payload) {
    if (!envOk || !getEls()) return;
    active = true;
    var q = payload && typeof payload.query === 'string' ? trimStr(payload.query) : '';
    var items = [];
    if (q && payload && payload.items && payload.items.length) {
      for (var i = 0; i < payload.items.length && items.length < MAX_ITEMS; i++) {
        var it = payload.items[i];
        if (!it) continue;
        items.push({
          title: String(it.title == null ? '' : it.title),
          article: String(it.article == null ? '' : it.article),
          text: String(it.text == null ? '' : it.text).slice(0, MAX_TEXT),
          status: String(it.status == null ? '' : it.status)
        });
      }
    }
    var filterKey = payload && typeof payload.filterKey === 'string' ? payload.filterKey : '';
    var sig;
    try {
      sig = q + '\n' + filterKey + '\n' + JSON.stringify(items);
    } catch (e) {
      sig = q + '\n' + filterKey + '\n' + items.length;
    }
    if (sig !== currentSig) {
      currentSig = sig;
      currentQuery = q;
      currentItems = items;
      resetAll();
    }
    refreshVisibility();
    probeHealth(false);
  }

  function clear() {
    active = false;
    currentQuery = '';
    currentItems = [];
    currentSig = null;
    resetAll();
    refreshVisibility();
  }

  function setLoadingUI() {
    var e = getEls();
    if (!e) return;
    if (e.text) { e.text.textContent = ''; e.text.hidden = true; }
    if (e.status) e.status.textContent = '正在生成…';
    if (e.stop) e.stop.hidden = false;
    if (e.btn) { e.btn.disabled = true; e.btn.textContent = '正在生成…'; }
  }

  function finishOk(myGen, text) {
    if (myGen !== generation) return;
    controller = null;
    var e = getEls();
    if (!e) return;
    text = String(text == null ? '' : text);
    if (!trimStr(text)) { showError(myGen); return; }
    stateName = 'done';
    if (e.text) { e.text.textContent = text; e.text.hidden = false; }
    if (e.status) e.status.textContent = '';
    if (e.stop) e.stop.hidden = true;
    if (e.btn) { e.btn.disabled = false; e.btn.textContent = '重新生成'; }
  }

  function showError(myGen) {
    if (myGen !== generation) return;
    controller = null;
    stateName = 'error';
    var e = getEls();
    if (!e) return;
    if (e.text) { e.text.textContent = ''; e.text.hidden = true; }
    if (e.status) e.status.textContent = '本机总结模型不可用';
    if (e.stop) e.stop.hidden = true;
    if (e.btn) { e.btn.disabled = false; e.btn.textContent = '重新生成'; }
  }

  function onStop() {
    if (stateName !== 'loading') return;
    generation++;
    abortCurrent();
    stateName = 'stopped';
    var e = getEls();
    if (!e) return;
    if (e.stop) e.stop.hidden = true;
    if (e.status) e.status.textContent = '已停止生成';
    if (e.btn) {
      e.btn.disabled = false;
      e.btn.textContent = (e.text && !e.text.hidden && trimStr(e.text.textContent)) ? '重新生成' : '生成 AI 总结';
    }
  }

  function onGenerate() {
    if (!canShow()) return;
    if (stateName === 'loading') return;
    generation++;
    var myGen = generation;
    abortCurrent();
    var ctl = null;
    try { ctl = new AbortController(); } catch (e) { ctl = null; }
    if (!ctl) { showError(myGen); return; }
    controller = ctl;
    stateName = 'loading';
    setLoadingUI();
    var payload;
    try {
      payload = JSON.stringify({ query: currentQuery, items: currentItems });
    } catch (e) {
      showError(myGen);
      return;
    }
    fetch(API_BASE + '/api/summarize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: ctl.signal
    }).then(function (resp) {
      if (myGen !== generation) return;
      if (!resp || !resp.ok) { showError(myGen); return; }
      if (resp.body && typeof resp.body.getReader === 'function') {
        var reader = resp.body.getReader();
        var decoder = new TextDecoder('utf-8');
        var acc = '';
        var e = getEls();
        function pump() {
          return reader.read().then(function (step) {
            if (myGen !== generation) {
              try { reader.cancel(); } catch (e2) { /* 忽略 */ }
              return;
            }
            if (step && step.done) {
              try { acc += decoder.decode(); } catch (e3) { /* 忽略 */ }
              finishOk(myGen, acc);
              return;
            }
            if (step && step.value) {
              try { acc += decoder.decode(step.value, { stream: true }); } catch (e4) { /* 忽略 */ }
            }
            if (acc && e && e.text) { e.text.textContent = acc; e.text.hidden = false; }
            return pump();
          });
        }
        return pump();
      }
      return resp.text().then(function (t) {
        if (myGen === generation) finishOk(myGen, t);
      });
    }, function (err) {
      if (myGen !== generation) return;
      if (err && err.name === 'AbortError') return;
      showError(myGen);
    }).then(null, function () {
      if (myGen !== generation) return;
      if (ctl.signal && ctl.signal.aborted) return;
      showError(myGen);
    });
  }

  function bind() {
    var e = getEls();
    if (!e) return false;
    if (e.btn) e.btn.addEventListener('click', function () { onGenerate(); });
    if (e.stop) e.stop.addEventListener('click', function () { onStop(); });
    return true;
  }

  function init() {
    if (inited) return;
    inited = true;
    if (!envOk) return;
    if (!bind()) return;
    refreshVisibility();
    probeHealth(false);
  }

  window.KbSummarize = {
    update: update,
    clear: clear,
    probeHealth: function () { return probeHealth(true); },
    isAvailable: function () { return envOk; }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

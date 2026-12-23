(function () {
  'use strict';
  var available = (location.protocol === 'http:' || location.protocol === 'https:') &&
    typeof Worker === 'function' && typeof fetch === 'function';
  var worker = null;
  var ready = false;
  var failed = '';
  var initPromise = null;
  var seq = 0;
  var pending = {};
  var readyWaiters = [];

  function settleReady(err) {
    var list = readyWaiters;
    readyWaiters = [];
    for (var i = 0; i < list.length; i++) {
      if (err) list[i].reject(err);
      else list[i].resolve();
    }
  }

  function failAll(message) {
    failed = message || '语义补充不可用';
    ready = false;
    try { if (worker) worker.terminate(); } catch (e) { /* 忽略 */ }
    worker = null;
    var keys = Object.keys(pending);
    for (var i = 0; i < keys.length; i++) {
      var p = pending[keys[i]];
      delete pending[keys[i]];
      p.reject(new Error(failed));
    }
    settleReady(new Error(failed));
  }

  function ensureReady() {
    if (!available) return Promise.reject(new Error('当前打开方式不支持语义补充'));
    if (ready) return Promise.resolve();
    if (failed) return Promise.reject(new Error(failed));
    if (initPromise) return initPromise;
    initPromise = new Promise(function (resolve, reject) {
      readyWaiters.push({ resolve: resolve, reject: reject });
      try {
        worker = new Worker('kb-sem-worker.js');
      } catch (e) {
        failAll('工作线程创建失败');
        return;
      }
      worker.onmessage = function (ev) {
        var msg = ev.data || {};
        if (msg.type === 'ready') {
          ready = true;
          settleReady(null);
        } else if (msg.type === 'init-error') {
          failAll(msg.message || '语义模型初始化失败');
        } else if (msg.type === 'result') {
          var p = pending[msg.id];
          if (!p) return;
          delete pending[msg.id];
          p.resolve(msg);
        } else if (msg.type === 'error') {
          var pe = pending[msg.id];
          if (!pe) return;
          delete pending[msg.id];
          pe.reject(new Error(msg.message || '语义检索失败'));
        }
      };
      worker.onerror = function (ev) {
        failAll((ev && ev.message) || '语义工作线程异常');
      };
      worker.postMessage({ type: 'init', base: 'data/kb-sem/', ortBase: 'vendor/ort/' });
    });
    return initPromise;
  }

  function search(query) {
    return ensureReady().then(function () {
      return new Promise(function (resolve, reject) {
        var id = ++seq;
        pending[id] = { resolve: resolve, reject: reject };
        worker.postMessage({ type: 'search', id: id, query: String(query || '') });
      });
    });
  }

  function getEnabled() {
    try { return window.localStorage.getItem('kb_sem_enabled') !== '0'; } catch (e) { return true; }
  }

  function setEnabled(v) {
    try { window.localStorage.setItem('kb_sem_enabled', v ? '1' : '0'); } catch (e) { /* 忽略 */ }
  }

  window.KbSemantic = {
    available: function () { return available; },
    init: ensureReady,
    search: search,
    getEnabled: getEnabled,
    setEnabled: setEnabled
  };
})();

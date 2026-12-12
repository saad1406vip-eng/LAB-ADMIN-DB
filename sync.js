/*!
 * sync.js — مزامنة تلقائية لتطبيقات المختبر مع مستودع خاص (lab-data) على GitHub
 * يستخدم مفتاح الحقيبة (haqiba) المشفّر ونفس الرقم السري.
 *
 * الاستخدام داخل أي تطبيق (قبل سكربتات التطبيق):
 *   <script src="/LAB-ADMIN-DB/sync.js?v=1" data-app="اسم-التطبيق" data-keys="مفتاح1,مفتاح2"></script>
 *   - data-keys: مفاتيح localStorage التي تُزامن. أول مفتاح هو الأساسي (لا تُرفع نسخة فارغة منه أبداً).
 *   - بدون data-app: يعرض زر القفل فقط (للوحة المدير) لإدخال الرقم السري مرة واحدة.
 * اختياري: window.LabSyncSeed = () => {...}  يُستدعى إذا لم توجد نسخة سحابية ولا بيانات محلية.
 */
(function () {
  'use strict';
  if (window.LabSync) return;

  var me = document.currentScript || {};
  var ds = me.dataset || {};
  var APP = (ds.app || '').replace(/[^A-Za-z0-9._-]/g, '');
  var KEYS = (ds.keys || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  var REPO = ds.repo || 'lab-data';
  var CFG_KEY = 'haqiba_cfg';
  var TOK_KEY = 'labsync.tok';
  var META_KEY = 'labsync.meta.' + APP;
  var PATH = 'apps/' + APP + '.json';

  var LS = window.localStorage, SS = window.sessionStorage;
  var origSet = Storage.prototype.setItem;
  var origRemove = Storage.prototype.removeItem;
  var applying = false, pushTimer = null, busy = false, again = false, lastCheck = 0, fails = 0;

  // ---------- أدوات ----------
  function lsGet(k) { try { return LS.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { origSet.call(LS, k, v); } catch (e) {} }
  function lsDel(k) { try { origRemove.call(LS, k); } catch (e) {} }
  function getCfg() { try { return JSON.parse(lsGet(CFG_KEY) || 'null'); } catch (e) { return null; } }
  function getTok() { try { return SS.getItem(TOK_KEY); } catch (e) { return null; } }
  function setTok(t) { try { origSet.call(SS, TOK_KEY, t); } catch (e) {} }
  function meta() { try { return JSON.parse(lsGet(META_KEY) || '{}'); } catch (e) { return {}; } }
  function saveMeta(m) { lsSet(META_KEY, JSON.stringify(m)); }
  var b64 = function (buf) { var b = new Uint8Array(buf), s = ''; for (var i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
  var unb64 = function (s) { return Uint8Array.from(atob(s.replace(/\s/g, '')), function (c) { return c.charCodeAt(0); }); };
  var enc = function (str) { return b64(new TextEncoder().encode(str)); };
  var dec = function (s) { return new TextDecoder().decode(unb64(s)); };
  function isEmpty(v) { return v == null || v === '' || v === '[]' || v === '{}' || v === 'null'; }

  // ---------- فك تشفير مفتاح الحقيبة (نفس إعدادات haqiba) ----------
  async function decryptToken(c, pin) {
    var base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
    var key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unb64(c.salt), iterations: 250000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(c.iv) }, key, unb64(c.ct));
    return new TextDecoder().decode(pt);
  }

  // ---------- GitHub ----------
  async function gh(path, opts) {
    opts = opts || {};
    var res = await fetch('https://api.github.com' + path, {
      method: opts.method || 'GET',
      body: opts.body,
      cache: 'no-store',
      headers: Object.assign({
        'Authorization': 'Bearer ' + getTok(),
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      }, opts.body ? { 'Content-Type': 'application/json' } : {})
    });
    if (!res.ok) { var e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
    return res.json();
  }
  function filePath() { var c = getCfg(); return '/repos/' + encodeURIComponent(c.owner) + '/' + encodeURIComponent(REPO) + '/contents/' + PATH; }

  async function fetchRemote() {
    try {
      var r = await gh(filePath() + '?t=' + Date.now());
      return { sha: r.sha, doc: JSON.parse(dec(r.content)) };
    } catch (e) { if (e.status === 404) return null; throw e; }
  }

  // ---------- الرفع ----------
  function snapshot() { var d = {}; KEYS.forEach(function (k) { d[k] = lsGet(k); }); return d; }

  async function push() {
    if (!APP || !KEYS.length) return;
    if (busy) { again = true; return; }
    if (!getTok()) { status('locked'); return; }
    var data = snapshot();
    if (isEmpty(data[KEYS[0]])) { status('ok'); return; } // حماية: لا نرفع نسخة فارغة فوق السحابة
    busy = true; status('busy');
    try {
      var m = meta();
      var body = { app: APP, t: m.t || Date.now(), device: navigator.userAgent.slice(0, 80), data: data };
      var put = async function (sha) {
        return gh(filePath(), { method: 'PUT', body: JSON.stringify({
          message: APP + ' ' + new Date(body.t).toISOString(),
          content: enc(JSON.stringify(body)),
          sha: sha || undefined
        }) });
      };
      var r;
      try { r = await put(m.sha); }
      catch (e) {
        if (e.status !== 409 && e.status !== 422) throw e;
        var cur = await fetchRemote();               // الـ sha قديم: نجيب الحالي
        if (cur && cur.doc && cur.doc.t > body.t) { // السحابة أحدث من تعديلنا: نأخذها
          busy = false; return applyRemote(cur);
        }
        r = await put(cur && cur.sha);
      }
      m = meta(); m.sha = r.content.sha; m.synced = body.t; saveMeta(m);
      status(m.t > m.synced ? 'busy' : 'ok');
    } catch (e) { status('error', e); }
    busy = false;
    if (again) { again = false; push(); }
  }

  function markDirty() {
    var m = meta(); m.t = Date.now(); saveMeta(m);
    clearTimeout(pushTimer);
    status(getTok() ? 'busy' : 'locked');
    pushTimer = setTimeout(push, 1500);
  }

  // ---------- السحب ----------
  function applyRemote(cur) {
    applying = true;
    var d = (cur.doc && cur.doc.data) || {};
    KEYS.forEach(function (k) { if (d[k] == null) lsDel(k); else lsSet(k, d[k]); });
    saveMeta({ t: cur.doc.t, synced: cur.doc.t, sha: cur.sha });
    applying = false;
    status('ok');
    location.reload();
  }

  async function pull(force) {
    if (!APP || !KEYS.length || !getCfg() || !getTok()) return;
    if (!force && Date.now() - lastCheck < 20000) return;
    lastCheck = Date.now();
    status('busy');
    try {
      var cur = await fetchRemote();
      var m = meta();
      if (!cur) {                                   // لا توجد نسخة سحابية بعد
        if (isEmpty(lsGet(KEYS[0])) && typeof window.LabSyncSeed === 'function') {
          try { window.LabSyncSeed(); } catch (e) {}
        }
        if (!isEmpty(lsGet(KEYS[0]))) { if (!m.t) { m.t = Date.now(); saveMeta(m); } return push(); }
        return status('ok');
      }
      if ((cur.doc.t || 0) > (m.t || 0)) return applyRemote(cur);       // السحابة أحدث
      m.sha = cur.sha; saveMeta(m);
      if ((m.t || 0) > (cur.doc.t || 0)) return push();                 // الجهاز أحدث
      status('ok');
    } catch (e) { status('error', e); }
  }

  // ---------- مراقبة الحفظ في localStorage ----------
  if (APP && KEYS.length) {
    Storage.prototype.setItem = function (k, v) {
      var old = this === LS ? lsGet(k) : null;
      origSet.call(this, k, v);
      if (this === LS && !applying && KEYS.indexOf(k) >= 0 && old !== String(v)) markDirty();
    };
    Storage.prototype.removeItem = function (k) {
      origRemove.call(this, k);
      if (this === LS && !applying && KEYS.indexOf(k) >= 0) {
        if (k === KEYS[0]) { saveMeta({}); setTimeout(function () { pull(true); }, 300); } // حذف/استعادة = إرجاع آخر نسخة من السحابة
        else markDirty();
      }
    };
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') pull(false); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) pull(true); });
  }

  // ---------- الواجهة: شارة صغيرة + نافذة الرقم السري ----------
  var badge, modal, lastErr = '';
  var css = '' +
    '#lsync-badge{position:fixed;left:10px;bottom:10px;z-index:2147483000;font:600 12px/1 Tahoma,Arial,sans-serif;direction:rtl;' +
    'background:#fff;color:#334;border:1px solid #d5dde8;border-radius:20px;padding:7px 11px;box-shadow:0 2px 8px rgba(0,0,0,.12);cursor:pointer;user-select:none;-webkit-user-select:none}' +
    '#lsync-badge.err{border-color:#e5a3a3;color:#a33}#lsync-badge.lock{border-color:#e8c46a;color:#8a6200}' +
    '#lsync-modal{position:fixed;inset:0;z-index:2147483001;background:rgba(15,25,40,.55);display:flex;align-items:center;justify-content:center;direction:rtl;font-family:Tahoma,Arial,sans-serif}' +
    '#lsync-modal .box{background:#fff;border-radius:14px;padding:22px;width:min(320px,88vw);text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.25)}' +
    '#lsync-modal h3{margin:0 0 6px;font-size:17px;color:#1d3557}#lsync-modal p{margin:0 0 14px;font-size:13px;color:#667}' +
    '#lsync-modal input{width:100%;box-sizing:border-box;font-size:26px;letter-spacing:10px;text-align:center;direction:ltr;padding:10px;border:2px solid #d5dde8;border-radius:10px;-webkit-text-security:disc}' +
    '#lsync-modal .row{display:flex;gap:8px;margin-top:14px}#lsync-modal button{flex:1;padding:11px;border:0;border-radius:10px;font-size:15px;font-weight:700;cursor:pointer}' +
    '#lsync-modal .ok{background:#2a7d4f;color:#fff}#lsync-modal .no{background:#eef1f5;color:#334}#lsync-modal .msg{color:#b33;font-size:13px;min-height:18px;margin-top:8px}' +
    'body.frame-open>#lsync-badge{display:none!important}' +
    '@media print{#lsync-badge,#lsync-modal{display:none!important}}';

  function ui() {
    if (badge) return;
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    badge = document.createElement('div'); badge.id = 'lsync-badge';
    badge.onclick = function () {
      if (!getCfg()) return alert('افتح تطبيق الحقيبة وأعدّ مفتاح GitHub أولاً، ثم ارجع هنا.');
      if (!getTok()) return askPin();
      if (lastErr) alert('آخر خطأ في المزامنة:\n' + lastErr);
      pull(true);
    };
    document.body.appendChild(badge);
  }

  function status(s, e) {
    if (!document.body) return document.addEventListener('DOMContentLoaded', function () { status(s, e); }, { once: true });
    ui();
    badge.className = '';
    if (s === 'busy') badge.textContent = '⏳ مزامنة…';
    else if (s === 'ok') { lastErr = ''; badge.textContent = APP ? '☁️ متزامن' : '🔓 مفتوح'; }
    else if (s === 'locked') { badge.className = 'lock'; badge.textContent = '🔒 اضغط للفتح'; }
    else if (s === 'nocfg') { badge.className = 'lock'; badge.textContent = '⚙️ أعدّ الحقيبة أولاً'; }
    else if (s === 'error') {
      badge.className = 'err';
      lastErr = e && e.status === 401 ? 'المفتاح غير صالح أو منتهي' :
                e && e.status === 403 ? 'المفتاح لا يملك صلاحية على مستودع ' + REPO :
                e && e.status === 404 ? 'المستودع ' + REPO + ' غير موجود أو غير مضاف للمفتاح' :
                'تعذّر الاتصال — ستُحفظ التعديلات وتُرفع لاحقاً';
      badge.textContent = '⚠️ غير متزامن';
    }
  }

  function askPin() {
    if (modal) return;
    var c = getCfg(); if (!c || !c.ct) return status('nocfg');
    modal = document.createElement('div'); modal.id = 'lsync-modal';
    modal.innerHTML = '<div class="box"><h3>🔐 فتح المزامنة</h3><p>أدخل الرقم السري للحقيبة</p>' +
      '<input id="lsync-pin" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="off">' +
      '<div class="msg" id="lsync-msg"></div><div class="row"><button class="ok" id="lsync-ok">فتح</button><button class="no" id="lsync-no">لاحقاً</button></div></div>';
    document.body.appendChild(modal);
    var inp = modal.querySelector('#lsync-pin'), msg = modal.querySelector('#lsync-msg'), okb = modal.querySelector('#lsync-ok');
    var close = function () { modal.remove(); modal = null; };
    var go = async function () {
      var pin = inp.value.trim(); if (!pin) return;
      okb.disabled = true; msg.textContent = '...';
      try {
        setTok(await decryptToken(c, pin));
        fails = 0; close();
        if (APP) { await pull(true); if (meta().t > (meta().synced || 0)) push(); } else status('ok');
        try { // أخبر الإطارات المفتوحة (تطبيقات داخل اللوحة) أن المفتاح صار متاحاً
          for (var i = 0; i < window.frames.length; i++) window.frames[i].postMessage({ labsync: 'unlocked' }, location.origin);
        } catch (e) {}
      } catch (e) {
        fails++; inp.value = ''; okb.disabled = false;
        if (fails >= 5) { msg.textContent = 'محاولات كثيرة — انتظر دقيقة'; inp.disabled = okb.disabled = true; setTimeout(function () { fails = 0; inp.disabled = okb.disabled = false; msg.textContent = ''; }, 60000); }
        else msg.textContent = 'الرقم السري غير صحيح';
      }
    };
    okb.onclick = go;
    inp.onkeydown = function (ev) { if (ev.key === 'Enter') go(); };
    modal.querySelector('#lsync-no').onclick = function () { close(); status(getTok() ? 'ok' : 'locked'); };
    setTimeout(function () { inp.focus(); }, 80);
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin === location.origin && ev.data && ev.data.labsync === 'unlocked' && APP) pull(true);
  });

  // ---------- البدء ----------
  function start() {
    if (!getCfg()) return status('nocfg');
    if (!getTok()) { status('locked'); if (window.top === window) askPin(); return; }
    if (APP) { pull(true); var m = meta(); if (m.t > (m.synced || 0)) setTimeout(push, 2000); }
    else status('ok');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.LabSync = { pull: function () { return pull(true); }, push: push, unlock: askPin, app: APP, keys: KEYS };
})();

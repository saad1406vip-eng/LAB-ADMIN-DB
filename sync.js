/*!
 * sync.js v2 — مزامنة تلقائية + قفل المدير لتطبيقات المختبر
 * البيانات تُحفظ في مستودع خاص (lab-data) باستخدام مفتاح الحقيبة (haqiba) ونفس الرقم السري.
 *
 * داخل أي تطبيق (في <head> قبل سكربتات التطبيق):
 *   <script src="/LAB-ADMIN-DB/sync.js?v=2" data-app="اسم" data-keys="مفتاح1,مفتاح2" data-lock="1"></script>
 *   - data-keys : مفاتيح localStorage التي تُزامن. أول مفتاح هو الأساسي (لا تُرفع نسخة فارغة منه أبداً).
 *   - data-lock : "1" = تطبيق إداري؛ يُغطّى بالكامل حتى يُدخل الرقم السري.
 *   - بدون data-app : وضع اللوحة (لا شارة)، وتستخدم اللوحة LabSync.unlock / LabSync.logout.
 * اختياري: window.LabSyncSeed = () => {...} يُستدعى إذا لم توجد نسخة سحابية ولا بيانات محلية.
 * أحداث: window 'labsync:unlocked' و 'labsync:locked'.
 */
(function () {
  'use strict';
  if (window.LabSync) return;

  var me = document.currentScript || {};
  var ds = me.dataset || {};
  var APP = (ds.app || '').replace(/[^A-Za-z0-9._-]/g, '');
  var KEYS = (ds.keys || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  var LOCK = ds.lock === '1';
  var REPO = ds.repo || 'lab-data';
  var CFG_KEY = 'haqiba_cfg', OWN_CFG_KEY = 'labsync_cfg', TOK_KEY = 'labsync.tok', REG_KEY = 'labsync.registry';
  var DEFAULT_OWNER = ds.owner || 'saad1406vip-eng';
  var META_KEY = 'labsync.meta.' + APP;
  var PATH = 'apps/' + APP + '.json';
  var IN_FRAME = window.top !== window;

  var LS = window.localStorage, SS = window.sessionStorage;
  var origSet = Storage.prototype.setItem, origRemove = Storage.prototype.removeItem;
  var applying = false, pushTimer = null, busy = false, again = false, lastCheck = 0, fails = 0;

  // ---------- أدوات ----------
  function lsGet(k) { try { return LS.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { origSet.call(LS, k, v); } catch (e) {} }
  function lsDel(k) { try { origRemove.call(LS, k); } catch (e) {} }
  // المفتاح: إما من الحقيبة (haqiba_cfg) أو مفتاح مستقل لهذا الجهاز (labsync_cfg) — للمشرف أو لجهاز بدون الحقيبة
  function readCfg(k) { try { var c = JSON.parse(lsGet(k) || 'null'); return c && c.ct ? c : null; } catch (e) { return null; } }
  function getCfg() { return readCfg(OWN_CFG_KEY) || readCfg(CFG_KEY); }
  function getTok() { try { return SS.getItem(TOK_KEY); } catch (e) { return null; } }
  function setTok(t) { try { origSet.call(SS, TOK_KEY, t); } catch (e) {} }
  function delTok() { try { origRemove.call(SS, TOK_KEY); } catch (e) {} }
  function metaOf(app) { try { return JSON.parse(lsGet('labsync.meta.' + app) || '{}'); } catch (e) { return {}; } }
  function meta() { return metaOf(APP); }
  function saveMeta(m) { lsSet(META_KEY, JSON.stringify(m)); }
  function registry() { try { return JSON.parse(lsGet(REG_KEY) || '{}'); } catch (e) { return {}; } }
  var b64 = function (buf) { var b = new Uint8Array(buf), s = ''; for (var i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
  var unb64 = function (s) { return Uint8Array.from(atob(s.replace(/\s/g, '')), function (c) { return c.charCodeAt(0); }); };
  var enc = function (str) { return b64(new TextEncoder().encode(str)); };
  var dec = function (s) { return new TextDecoder().decode(unb64(s)); };
  function isEmpty(v) { return v == null || v === '' || v === '[]' || v === '{}' || v === 'null'; }
  function emit(name) { try { window.dispatchEvent(new Event(name)); } catch (e) {} }

  // أي تعديل قبل أول سحب ناجح على جهاز لم يتزامن بعد لا يُعتبر أحدث من السحابة
  var ready = !!meta().t;

  // تسجيل التطبيقات الإدارية ومفاتيحها (لمسحها عند خروج المدير)
  if (APP && LOCK && KEYS.length) {
    var reg = registry();
    if (JSON.stringify(reg[APP]) !== JSON.stringify(KEYS)) { reg[APP] = KEYS; lsSet(REG_KEY, JSON.stringify(reg)); }
  }

  // ---------- غطاء القفل (يُطبّق فوراً قبل ظهور المحتوى) ----------
  var css = '' +
    'html.lsync-locked body>*:not(#lsync-modal):not(#lsync-badge){visibility:hidden!important}' +
    'html.lsync-locked body{background:#eef2f7!important}' +
    '#lsync-badge{position:fixed;left:10px;bottom:10px;z-index:2147483000;font:600 12px/1 Tahoma,Arial,sans-serif;direction:rtl;' +
    'background:#fff;color:#334;border:1px solid #d5dde8;border-radius:20px;padding:7px 11px;box-shadow:0 2px 8px rgba(0,0,0,.12);cursor:pointer;user-select:none;-webkit-user-select:none}' +
    '#lsync-badge.err{border-color:#e5a3a3;color:#a33}#lsync-badge.lock{border-color:#e8c46a;color:#8a6200}' +
    '#lsync-modal{position:fixed;inset:0;z-index:2147483001;background:rgba(15,25,40,.55);display:flex;align-items:center;justify-content:center;direction:rtl;font-family:Tahoma,Arial,sans-serif}' +
    'html.lsync-locked #lsync-modal{background:#eef2f7}' +
    '#lsync-modal .box{background:#fff;border-radius:14px;padding:22px;width:min(320px,88vw);text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.18)}' +
    '#lsync-modal h3{margin:0 0 6px;font-size:17px;color:#1d3557}#lsync-modal p{margin:0 0 14px;font-size:13px;color:#667}' +
    '#lsync-modal input{width:100%;box-sizing:border-box;font-size:26px;letter-spacing:10px;text-align:center;direction:ltr;padding:10px;border:2px solid #d5dde8;border-radius:10px;-webkit-text-security:disc}' +
    '#lsync-modal .row{display:flex;gap:8px;margin-top:14px}#lsync-modal button{flex:1;padding:11px;border:0;border-radius:10px;font-size:15px;font-weight:700;cursor:pointer;font-family:inherit}' +
    '#lsync-modal .ok{background:#2a7d4f;color:#fff}#lsync-modal .no{background:#eef1f5;color:#334}#lsync-modal .msg{color:#b33;font-size:13px;min-height:18px;margin-top:8px}' +
    'body.frame-open>#lsync-badge{display:none!important}' +
    '@media print{#lsync-badge,#lsync-modal{display:none!important}}';
  (function () { var st = document.createElement('style'); st.textContent = css; (document.head || document.documentElement).appendChild(st); })();
  function setLocked(on) { document.documentElement.classList.toggle('lsync-locked', !!on); }
  if (LOCK && !getTok()) setLocked(true);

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
      method: opts.method || 'GET', body: opts.body, cache: 'no-store',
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
    try { var r = await gh(filePath() + '?t=' + Date.now()); return { sha: r.sha, doc: JSON.parse(dec(r.content)) }; }
    catch (e) { if (e.status === 404) return null; throw e; }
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
      var put = function (sha) {
        return gh(filePath(), { method: 'PUT', body: JSON.stringify({
          message: APP + ' ' + new Date(body.t).toISOString(),
          content: enc(JSON.stringify(body)), sha: sha || undefined }) });
      };
      var r;
      try { r = await put(m.sha); }
      catch (e) {
        if (e.status !== 409 && e.status !== 422) throw e;
        var cur = await fetchRemote();
        if (cur && cur.doc && cur.doc.t > body.t) { busy = false; return applyRemote(cur); }
        r = await put(cur && cur.sha);
      }
      m = meta(); m.sha = r.content.sha; m.synced = body.t; saveMeta(m);
      status(m.t > m.synced ? 'busy' : 'ok');
    } catch (e) { status('error', e); }
    busy = false;
    if (again) { again = false; push(); }
  }

  function markDirty() {
    if (!ready) return;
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
        if (isEmpty(lsGet(KEYS[0])) && typeof window.LabSyncSeed === 'function') { try { window.LabSyncSeed(); } catch (e) {} }
        ready = true;
        if (!isEmpty(lsGet(KEYS[0]))) { m = meta(); if (!m.t) { m.t = Date.now(); saveMeta(m); } return push(); }
        return status('ok');
      }
      if ((cur.doc.t || 0) > (m.t || 0)) return applyRemote(cur);       // السحابة أحدث
      ready = true;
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
        if (k === KEYS[0]) { saveMeta({}); ready = false; setTimeout(function () { pull(true); }, 300); } // استعادة = آخر نسخة من السحابة
        else markDirty();
      }
    };
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') pull(false); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) pull(true); });
  }

  // ---------- الواجهة ----------
  var badge, modal, lastErr = '';
  function ui() {
    if (badge || !APP) return;
    badge = document.createElement('div'); badge.id = 'lsync-badge';
    badge.onclick = function () {
      if (!getCfg()) return askPin();
      if (!getTok()) return askPin();
      if (lastErr && /غير صالح|صلاحية|غير مضاف/.test(lastErr)) {
        if (confirm('آخر خطأ في المزامنة:\n' + lastErr + '\n\nإعادة ربط هذا الجهاز بمفتاح جديد؟')) { lsDel(OWN_CFG_KEY); delTok(); return setupForm(); }
        return;
      }
      if (lastErr) alert('آخر خطأ في المزامنة:\n' + lastErr);
      pull(true);
    };
    document.body.appendChild(badge);
  }
  function status(s, e) {
    if (!APP) return;
    if (!document.body) return document.addEventListener('DOMContentLoaded', function () { status(s, e); }, { once: true });
    ui();
    badge.className = '';
    if (s === 'busy') badge.textContent = '⏳ مزامنة…';
    else if (s === 'ok') { lastErr = ''; badge.textContent = '☁️ متزامن'; }
    else if (s === 'locked') { badge.className = 'lock'; badge.textContent = '🔒 اضغط للفتح'; }
    else if (s === 'nocfg') { badge.className = 'lock'; badge.textContent = '🔑 اربط الجهاز'; }
    else if (s === 'error') {
      badge.className = 'err';
      lastErr = e && e.status === 401 ? 'المفتاح غير صالح أو منتهي' :
                e && e.status === 403 ? 'المفتاح لا يملك صلاحية على مستودع ' + REPO :
                e && e.status === 404 ? 'المستودع ' + REPO + ' غير موجود أو غير مضاف للمفتاح' :
                'تعذّر الاتصال — ستُحفظ التعديلات وتُرفع لاحقاً';
      badge.textContent = '⚠️ غير متزامن';
    }
  }

  function notifyAll(msg) {
    try { for (var i = 0; i < window.frames.length; i++) window.frames[i].postMessage({ labsync: msg }, location.origin); } catch (e) {}
    try { if (IN_FRAME) window.parent.postMessage({ labsync: msg }, location.origin); } catch (e) {}
  }

  async function afterUnlock() {
    setLocked(false);
    emit('labsync:unlocked');
    notifyAll('unlocked');
    if (APP) { await pull(true); var m = meta(); if (ready && m.t > (m.synced || 0)) push(); }
  }

  function askPin(opts) {
    opts = opts || {};
    if (modal) return;
    var c = getCfg();
    if (!c) return setupForm();
    var hard = LOCK && !getTok();          // تطبيق إداري مقفل: لا يمكن تجاوز النافذة
    modal = document.createElement('div'); modal.id = 'lsync-modal';
    modal.innerHTML = '<div class="box"><h3>' + (hard ? '🔐 تطبيق خاص بالمدير' : '🔐 دخول المدير') + '</h3>' +
      '<p>أدخل الرقم السري للحقيبة</p>' +
      '<input id="lsync-pin" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="off">' +
      '<div class="msg" id="lsync-msg"></div><div class="row"><button class="ok" id="lsync-ok">دخول</button>' +
      (hard ? (IN_FRAME ? '<button class="no" id="lsync-no">رجوع للوحة</button>' : '') : '<button class="no" id="lsync-no">إلغاء</button>') +
      '</div></div>';
    document.body.appendChild(modal);
    var inp = modal.querySelector('#lsync-pin'), msg = modal.querySelector('#lsync-msg'), okb = modal.querySelector('#lsync-ok');
    var close = function () { if (modal) { modal.remove(); modal = null; } };
    var go = async function () {
      var pin = inp.value.trim(); if (!pin) return;
      okb.disabled = true; msg.textContent = '...';
      try {
        setTok(await decryptToken(c, pin));
        fails = 0; close(); afterUnlock();
      } catch (e) {
        fails++; inp.value = ''; okb.disabled = false;
        if (fails >= 5) { msg.textContent = 'محاولات كثيرة — انتظر دقيقة'; inp.disabled = okb.disabled = true; setTimeout(function () { fails = 0; inp.disabled = okb.disabled = false; msg.textContent = ''; }, 60000); }
        else msg.textContent = 'الرقم السري غير صحيح';
      }
    };
    okb.onclick = go;
    inp.onkeydown = function (ev) { if (ev.key === 'Enter') go(); };
    var no = modal.querySelector('#lsync-no');
    if (no) no.onclick = function () {
      if (hard) { notifyAll('close'); return; }
      close(); status(getTok() ? 'ok' : 'locked');
    };
    setTimeout(function () { inp.focus(); }, 80);
  }

  // ---------- ربط جهاز جديد بمفتاح مستقل (بدون الحقيبة) ----------
  async function encryptToken(tok, pin) {
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    var base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
    var key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: 250000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    var ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(tok));
    return { salt: b64(salt), iv: b64(iv), ct: b64(ct) };
  }
  function setupForm() {
    if (modal) return;
    var hard = LOCK && !getTok();
    modal = document.createElement('div'); modal.id = 'lsync-modal';
    modal.innerHTML = '<div class="box" style="text-align:right"><h3 style="text-align:center">🔑 ربط هذا الجهاز</h3>' +
      '<p style="text-align:center">مرة واحدة فقط لكل جهاز</p>' +
      '<label style="font-size:12px;font-weight:700">اسم حساب GitHub</label>' +
      '<input id="lsync-owner" type="text" dir="ltr" autocapitalize="off" autocorrect="off" style="font-size:15px;letter-spacing:0;text-align:left;-webkit-text-security:none;margin:4px 0 10px">' +
      '<label style="font-size:12px;font-weight:700">مفتاح الوصول (Token)</label>' +
      '<input id="lsync-tok" type="password" dir="ltr" autocomplete="off" autocapitalize="off" style="font-size:14px;letter-spacing:0;text-align:left;margin:4px 0 10px">' +
      '<label style="font-size:12px;font-weight:700">رقم سري لهذا الجهاز (4–8 أرقام)</label>' +
      '<input id="lsync-p1" type="text" inputmode="numeric" maxlength="8" autocomplete="off" style="margin:4px 0 10px">' +
      '<label style="font-size:12px;font-weight:700">تأكيد الرقم السري</label>' +
      '<input id="lsync-p2" type="text" inputmode="numeric" maxlength="8" autocomplete="off" style="margin-top:4px">' +
      '<div class="msg" id="lsync-msg" style="text-align:center"></div>' +
      '<div class="row"><button class="ok" id="lsync-ok">ربط</button>' +
      (hard ? (IN_FRAME ? '<button class="no" id="lsync-no">رجوع للوحة</button>' : '') : '<button class="no" id="lsync-no">إلغاء</button>') +
      '</div></div>';
    document.body.appendChild(modal);
    var $ = function (id) { return modal.querySelector('#' + id); };
    $('lsync-owner').value = DEFAULT_OWNER;
    var msg = $('lsync-msg'), okb = $('lsync-ok');
    okb.onclick = async function () {
      var owner = $('lsync-owner').value.trim(), tok = $('lsync-tok').value.replace(/\s+/g, ''), p1 = $('lsync-p1').value.trim(), p2 = $('lsync-p2').value.trim();
      if (!owner || !tok) { msg.textContent = 'أدخل اسم الحساب والمفتاح'; return; }
      if (!/^\d{4,8}$/.test(p1)) { msg.textContent = 'الرقم السري من 4 إلى 8 أرقام'; return; }
      if (p1 !== p2) { msg.textContent = 'الرقمان غير متطابقين'; return; }
      okb.disabled = true; msg.textContent = 'جارٍ التحقق...';
      try {
        var res = await fetch('https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(REPO), {
          cache: 'no-store', headers: { 'Authorization': 'Bearer ' + tok, 'Accept': 'application/vnd.github+json' } });
        if (res.status === 401) throw new Error('المفتاح غير صالح — انسخه كاملاً بدون مسافات');
        if (res.status === 404) throw new Error('المفتاح لا يشمل مستودع ' + REPO + ' أو اسم الحساب خطأ');
        if (!res.ok) throw new Error('تعذّر التحقق (' + res.status + ')');
        var enc2 = await encryptToken(tok, p1);
        lsSet(OWN_CFG_KEY, JSON.stringify({ owner: owner, repo: REPO, salt: enc2.salt, iv: enc2.iv, ct: enc2.ct }));
        setTok(tok);
        modal.remove(); modal = null; afterUnlock();
      } catch (e) { okb.disabled = false; msg.textContent = e.message || 'تعذّر الاتصال'; }
    };
    var no = $('lsync-no');
    if (no) no.onclick = function () { if (hard) { notifyAll('close'); return; } modal.remove(); modal = null; status('nocfg'); };
    setTimeout(function () { $('lsync-tok').focus(); }, 80);
  }
  // فك ربط المفتاح المستقل من هذا الجهاز
  function unlink() { lsDel(OWN_CFG_KEY); delTok(); emit('labsync:locked'); notifyAll('locked'); }

  // خروج المدير: يحذف المفتاح من الجلسة ويمسح بيانات التطبيقات الإدارية من هذا الجهاز (تعود من السحابة عند الدخول)
  function logout() {
    var reg = registry(), apps = Object.keys(reg);
    var unsynced = apps.filter(function (a) { var m = metaOf(a); return m.t && m.t > (m.synced || 0); });
    if (unsynced.length && !confirm('توجد تعديلات لم تُرفع بعد في: ' + unsynced.join('، ') + '\nإذا خرجت الآن ستضيع. متابعة الخروج؟')) return false;
    apps.forEach(function (a) { (reg[a] || []).forEach(lsDel); lsDel('labsync.meta.' + a); });
    delTok();
    emit('labsync:locked');
    notifyAll('locked');
    return true;
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin !== location.origin || !ev.data || !ev.data.labsync) return;
    var t = ev.data.labsync;
    if (t === 'unlocked') {
      if (!APP) emit('labsync:unlocked');
      else if (getTok()) { if (modal && LOCK) { modal.remove(); modal = null; } setLocked(false); pull(true); }
    } else if (t === 'locked' && APP && LOCK) { location.reload(); }
    else if (t === 'close' && !APP) { emit('labsync:close'); }
  });

  // ---------- البدء ----------
  function start() {
    if (!APP) return;                                   // اللوحة تتحكم بالدخول بنفسها
    if (!getCfg()) { status('nocfg'); if (LOCK) setupForm(); return; }
    if (!getTok()) { status('locked'); if (LOCK || !IN_FRAME) askPin(); return; }
    setLocked(false);
    pull(true); var m = meta(); if (ready && m.t > (m.synced || 0)) setTimeout(push, 2000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.LabSync = {
    pull: function () { return pull(true); }, push: push,
    unlock: askPin, logout: logout, setup: setupForm, unlink: unlink,
    isUnlocked: function () { return !!getTok(); },
    hasConfig: function () { return !!getCfg(); },
    app: APP, keys: KEYS
  };
})();

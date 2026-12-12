/* Crop Memo Pro — 오프라인 우선 현장 수집 PWA
   저장: IndexedDB(로컬) · 동기화: Google Apps Script(doPost) · 내보내기: CSV */
(function () {
  'use strict';

  // ===== 버전 =====
  // 앱을 업데이트할 때 이 날짜만 바꾸면 홈 화면의 버전정보가 갱신됩니다. (형식: 연.월.일 — 26.8.8 = 2026년 8월 8일)
  var APP_VERSION = '26.12.12 10:18';

  /* ===== 화면 색 — 자동(휴대폰 설정) · 밝게 · 어둡게 ===== */
  var THEME_KEY = 'cmTheme';
  function themeMode() { try { return localStorage.getItem(THEME_KEY) || 'auto'; } catch (e) { return 'auto'; } }
  function themeIsDark() {
    var m = themeMode();
    if (m === 'dark') return true;
    if (m === 'light') return false;
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { return false; }
  }
  function applyTheme(mode) {
    if (mode) { try { localStorage.setItem(THEME_KEY, mode); } catch (e) {} }
    document.documentElement.setAttribute('data-theme', themeMode());
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', themeIsDark() ? '#0C0F0B' : '#639922');
  }
  try {
    var _mq = window.matchMedia('(prefers-color-scheme: dark)');
    var _onMq = function () { if (themeMode() === 'auto') applyTheme(); };
    if (_mq.addEventListener) _mq.addEventListener('change', _onMq);
    else if (_mq.addListener) _mq.addListener(_onMq);
  } catch (e) {}
  applyTheme();


  // ---------- IndexedDB ----------
  var DB = null, DB_NAME = 'cropmemo', DB_VER = 3;
  /* 색인(index) — 버전 3에서 넣었다.
       obs.dirty      미전송 건수를 전체를 훑지 않고 센다 (28만 건에서 10초 → 0.09초)
       obs.updatedAt  마지막 백업 이후 저장한 건수도 같은 방법으로
       photos.genId   과제를 지울 때·용량을 볼 때 사진 자료를 읽지 않고 찾는다
     조사값은 저장 키가 'genId:...' 로 시작하므로 **색인 없이** 범위로 읽을 수 있다.
     그래서 obs.genId 는 일부러 만들지 않는다 — 만드는 데만 14초가 더 든다. */
  function idb(onSlow) {
    return new Promise(function (res, rej) {
      var r = indexedDB.open(DB_NAME, DB_VER), slow = null, upgrading = false;
      slow = setTimeout(function () { if (onSlow) onSlow(upgrading); }, 700);
      r.onupgradeneeded = function (e) {
        upgrading = true;
        if (onSlow) { clearTimeout(slow); onSlow(true); }
        var db = e.target.result, tx = e.target.transaction;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        var obs = db.objectStoreNames.contains('obs') ? tx.objectStore('obs') : db.createObjectStore('obs', { keyPath: 'k' });
        if (!obs.indexNames.contains('dirty')) obs.createIndex('dirty', 'dirty');
        if (!obs.indexNames.contains('updatedAt')) obs.createIndex('updatedAt', 'updatedAt');
        var ph = db.objectStoreNames.contains('photos') ? tx.objectStore('photos') : db.createObjectStore('photos', { keyPath: 'id' });
        if (!ph.indexNames.contains('genId')) ph.createIndex('genId', 'genId');
      };
      r.onsuccess = function (e) { clearTimeout(slow); res(e.target.result); };
      r.onerror = function () { clearTimeout(slow); rej(r.error); };
      r.onblocked = function () { clearTimeout(slow); if (onSlow) onSlow('blocked'); };
    });
  }
  function idxCount(store, index, range) {
    return readSafe(function () {
      return new Promise(function (res) {
        var r = os(store, 'readonly').index(index).count(range);
        r.onsuccess = function () { res(r.result || 0); };
        r.onerror = function () { res(0); };
      });
    }, 0);
  }
  // 색인으로 키만 뽑아 온다 (자료 본문은 읽지 않는다)
  function idxKeys(store, index, range) {
    return readSafe(function () {
      return new Promise(function (res) {
        var r = os(store, 'readonly').index(index).getAllKeys(range);
        r.onsuccess = function () { res(r.result || []); };
        r.onerror = function () { res([]); };
      });
    }, []);
  }
  // 저장 키가 'genId:' 로 시작하는 것만 읽는다 (색인 없이 되는 범위 읽기)
  function obsOfGen(genId) {
    return readSafe(function () {
      return new Promise(function (res) {
        var r = os('obs', 'readonly').getAll(IDBKeyRange.bound(genId + ':', genId + ':\uffff'));
        r.onsuccess = function () { res(r.result || []); };
        r.onerror = function () { res([]); };
      });
    }, []);
  }
  function os(store, mode) {
    if (!DB) throw new Error('저장소 연결이 끊겼습니다');
    return DB.transaction(store, mode).objectStore(store);
  }
  /* 쓰기는 '요청 성공(onsuccess)' 이 아니라 '거래 완료(oncomplete)' 를 기다린다.
     IndexedDB 는 요청이 성공해도 거래를 매듭지을 때 실패할 수 있고(저장공간 부족이 주로 이때다),
     예전에는 그 실패를 아무도 알아채지 못해 화면에만 저장된 것처럼 보였다. */
  function txWrite(store, fn) {
    return new Promise(function (res) {
      var tx, thrown = null;
      try { tx = DB.transaction(store, 'readwrite'); }
      catch (e) { res({ ok: false, err: e }); return; }
      try { fn(tx.objectStore(store)); } catch (e) { thrown = e; }
      tx.oncomplete = function () { res(thrown ? { ok: false, err: thrown } : { ok: true }); };
      tx.onabort = function () { res({ ok: false, err: tx.error || thrown }); };
      tx.onerror = function () { res({ ok: false, err: tx.error || thrown }); };
    });
  }
  function readSafe(fn, fallback) {
    try { return fn(); } catch (e) { noteSaveFail(e, '읽기'); return Promise.resolve(fallback); }
  }
  function kvGet(k) { return readSafe(function () { return new Promise(function (res) { var r = os('kv', 'readonly').get(k); r.onsuccess = function () { res(r.result); }; r.onerror = function () { res(undefined); }; }); }, undefined); }
  function kvSet(k, v) { return txWrite('kv', function (st) { st.put(v, k); }).then(function (r) { if (!r.ok) noteSaveFail(r.err, '설정·과제 정보'); return r.ok; }); }
  function obsPut(rec) { return txWrite('obs', function (st) { st.put(rec); }).then(function (r) { if (!r.ok) noteSaveFail(r.err, '조사값'); return r.ok; }); }
  function recSeries(r) { return (r && r.ser != null) ? !!r.ser : (String(r && r.k || '').indexOf('@') > -1); }
  function obsAll() { return readSafe(function () { return new Promise(function (res) { var out = [], r = os('obs', 'readonly').openCursor(); r.onsuccess = function (e) { var c = e.target.result; if (c) { out.push(c.value); c.continue(); } else res(out); }; r.onerror = function () { res(out); }; }); }, []); }
  function photoPut(rec) { return txWrite('photos', function (st) { st.put(rec); }).then(function (r) { if (!r.ok) noteSaveFail(r.err, '사진'); return r.ok; }); }
  function photoGet(id) { return readSafe(function () { return new Promise(function (res) { var r = os('photos', 'readonly').get(id); r.onsuccess = function () { res(r.result); }; r.onerror = function () { res(null); }; }); }, null); }
  function photoDelete(id) { return txWrite('photos', function (st) { st.delete(id); }).then(function (r) { return r.ok; }); }
  // 한 세대의 사진 id 들 — 사진 자료(본문)는 읽지 않는다
  function photoIdsOfGen(genId) {
    return readSafe(function () {
      return new Promise(function (res) {
        var out = [], r = os('photos', 'readonly').index('genId').openKeyCursor(IDBKeyRange.only(genId));
        r.onsuccess = function (e) { var c = e.target.result; if (c) { out.push(c.primaryKey); c.continue(); } else res(out); };
        r.onerror = function () { res(out); };
      });
    }, []);
  }
  // 세대 여러 개의 사진을 한꺼번에 지운다
  async function deletePhotosOfGens(ids) {
    var all = [];
    for (var i = 0; i < ids.length; i++) all = all.concat(await photoIdsOfGen(ids[i]));
    if (!all.length) return 0;
    var r = await txWrite('photos', function (st) { all.forEach(function (id) { st.delete(id); }); });
    return r.ok ? all.length : 0;
  }
  function photosForLine(genId, lineId) { return readSafe(function () { return new Promise(function (res) { var out = [], r = os('photos', 'readonly').openCursor(); r.onsuccess = function (e) { var c = e.target.result; if (c) { if (c.value.genId === genId && c.value.lineId === lineId) out.push(c.value); c.continue(); } else { out.sort(function (a, b) { return a.createdAt - b.createdAt; }); res(out); } }; r.onerror = function () { res(out); }; }); }, []); }
  // 사진 화질 단계 — 설정에서 고를 수 있다 (기본: 원본)
  //   orig 는 카메라가 준 JPEG를 다시 압축하지 않고 그대로 보관한다(무손실)
  var PHOTO_Q = { low:  { dim: 2600, q: 0.92, name: '저화질', kb: 520,  sub: '2600×1950 · 약 520KB' },
                  orig: { dim: 3600, q: 0.95, name: '원본',   kb: 3000, sub: '원본 그대로 · 2~5MB', orig: true } };
  var PHOTO_ORIG_MAX = 14 * 1048576;      // 이보다 큰 원본은 3600px로 줄여 담는다(메모리 보호)
  function photoQ() { return PHOTO_Q[(S.settings && S.settings.photoQ) || 'orig'] || PHOTO_Q.orig; }
  function fileToDataURL(file) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result || '')); };
      fr.onerror = function () { rej(fr.error || new Error('사진을 읽지 못했습니다')); };
      fr.readAsDataURL(file);
    });
  }
  // 설정한 화질로 사진을 준비한다 — '원본'이면 JPEG 원본을 그대로 쓴다
  function preparePhoto(file) {
    var pq = photoQ();
    if (pq.orig && /^image\/jpe?g$/i.test(file.type || '') && file.size <= PHOTO_ORIG_MAX) return fileToDataURL(file);
    return fileToScaledDataURL(file, pq.dim, pq.q);
  }
  function fileToScaledDataURL(file, maxDim, quality) {
    return new Promise(function (res, rej) {
      var img = new Image();
      img.onload = function () { var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height; var sc = Math.min(1, maxDim / Math.max(w, h || 1)); var cw = Math.max(1, Math.round(w * sc)), ch = Math.max(1, Math.round(h * sc)); var c = document.createElement('canvas'); c.width = cw; c.height = ch; var cx = c.getContext('2d'); cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high'; cx.drawImage(img, 0, 0, cw, ch); try { res(c.toDataURL('image/jpeg', quality || 0.82)); } catch (e) { rej(e); } };
      img.onerror = rej; img.src = URL.createObjectURL(file);
    });
  }

  /* ===== 기기에 저장하지 못했을 때 =====
     예전에는 실패해도 아무 표시가 없어, 저장공간이 가득 찬 줄 모르고 계속 조사하다
     앱을 다시 열었을 때 그날 적은 값이 통째로 비어 있는 일이 생길 수 있었다.
     이제 화면 위에 사라지지 않는 띠를 띄우고, 못 쓴 값은 대기열에 담아 다시 시도한다. */
  var SAVE_BAR_ID = 'saveBar';
  function saveFailMsg(name) {
    if (name === 'QuotaExceededError') return '기기 저장 공간이 가득 찼습니다';
    if (name === 'InvalidStateError' || name === 'TransactionInactiveError' || name === 'NotFoundError') return '저장소 연결이 끊겼습니다';
    return '기기에 저장하지 못했습니다';
  }
  function noteSaveFail(err, what) {
    var name = (err && err.name) || '';
    S.saveErr = { at: Date.now(), name: name, what: what || '', msg: (err && err.message) || '' };
    if (name === 'InvalidStateError' || name === 'NotFoundError') reopenDB();
    showSaveBar();
  }
  function showSaveBar() {
    var e = S.saveErr; if (!e) return;
    var n = (S.retryQ || []).length;
    var el = document.getElementById(SAVE_BAR_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = SAVE_BAR_ID;
      el.className = 'savebar';
      document.body.appendChild(el);
    }
    el.innerHTML =
      '<div class="savebar-ic">' + ico('alert-triangle', '#fff', 19) + '</div>' +
      '<div class="savebar-tx"><b>' + esc(saveFailMsg(e.name)) + '</b><span>' +
        (n ? '아직 기기에 못 쓴 값 ' + n + '건 · 그대로 두면 앱을 닫을 때 사라집니다' : '방금 ' + esc(e.what || '자료') + '을(를) 저장하지 못했습니다') +
      '</span></div>' +
      '<button class="savebar-b" id="sbRetry">다시 저장</button>' +
      '<button class="savebar-x" id="sbHow">?</button>';
    var r = document.getElementById('sbRetry'); if (r) r.onclick = function () { flushRetry(true); };
    var h = document.getElementById('sbHow'); if (h) h.onclick = saveHelpPopup;
  }
  function hideSaveBar() {
    S.saveErr = null;
    var el = document.getElementById(SAVE_BAR_ID); if (el) el.remove();
  }
  function saveHelpPopup() {
    var e = S.saveErr || {}, n = (S.retryQ || []).length;
    var tips = (e.name === 'QuotaExceededError')
      ? '<b>1.</b> 먼저 <b>기기 백업</b>으로 지금까지의 자료를 내려받으세요.<br>' +
        '<b>2.</b> 다 쓴 과제를 지우거나, 설정에서 <b>사진 화질</b>을 저화질로 바꿉니다.<br>' +
        '<b>3.</b> 기기의 다른 사진·동영상을 정리하면 공간이 돌아옵니다.'
      : '<b>1.</b> <b>다시 저장</b>을 눌러 보세요.<br>' +
        '<b>2.</b> 그래도 안 되면 앱을 닫았다 다시 엽니다.<br>' +
        '<b>3.</b> 열기 전에 다른 탭에서 이 앱을 열어 두었다면 닫아 주세요.';
    openOverlay(
      '<div class="ovl-title">' + ico('alert-triangle', 'var(--danger)', 18) + ' ' + esc(saveFailMsg(e.name)) + '</div>' +
      '<div class="ovl-msg" style="line-height:1.75">' +
        (n ? '아직 기기에 쓰지 못한 값이 <b style="color:var(--danger)">' + n + '건</b> 있습니다. 화면에는 보이지만 <b>앱을 닫으면 사라집니다.</b><br><br>' : '') +
        tips + '</div>' +
      '<div class="ovl-btns"><button class="btn" id="shClose">닫기</button>' +
        '<button class="btn primary" id="shRetry">다시 저장</button></div>'
    );
    $('shClose').onclick = closeOverlay;
    $('shRetry').onclick = function () { closeOverlay(); flushRetry(true); };
  }
  // 못 쓴 기록을 다시 써 본다
  function flushRetry(loud) {
    var q = S.retryQ || [];
    if (!q.length) { hideSaveBar(); if (loud) toast('다시 저장할 것이 없습니다'); return Promise.resolve(true); }
    if (S._retrying) return Promise.resolve(false);
    S._retrying = 1;
    if (loud) toast('다시 저장하는 중…');
    return txWrite('obs', function (st) { q.forEach(function (r) { st.put(r); }); }).then(function (r) {
      S._retrying = 0;
      if (r.ok) {
        q.forEach(function (rec) { bumpPending(rec); });
        S.retryQ = [];
        hideSaveBar();
        if (loud) toast('저장했습니다 · ' + q.length + '건');
        return true;
      }
      S.saveErr = { at: Date.now(), name: (r.err && r.err.name) || '', what: '조사값' };
      showSaveBar();
      if (loud) toast('아직 저장하지 못했습니다 · ' + saveFailMsg(S.saveErr.name));
      return false;
    });
  }
  // 저장소 연결이 끊겼으면 다시 연다
  function reopenDB() {
    if (S._reopening) return;
    S._reopening = 1;
    idb().then(function (db) {
      DB = db; wireDB();
      S._reopening = 0;
      flushRetry(false);
    }).catch(function () { S._reopening = 0; });
  }
  function wireDB() {
    if (!DB) return;
    DB.onversionchange = function () { try { DB.close(); } catch (e) {} DB = null; noteSaveFail({ name: 'InvalidStateError' }, '저장소 연결'); };
    DB.onclose = function () { DB = null; noteSaveFail({ name: 'InvalidStateError' }, '저장소 연결'); };
  }
  /* 브라우저가 저장공간이 모자랄 때 이 앱의 자료를 통째로 비우지 않도록 '중요' 표시를 요청한다.
     홈 화면에 설치해 쓰는 경우 대개 묻지 않고 바로 허용된다. */
  function ensurePersist() {
    try {
      if (!navigator.storage || !navigator.storage.persisted) return;
      navigator.storage.persisted().then(function (ok) {
        if (ok) { S.persisted = true; return; }
        if (!navigator.storage.persist) return;
        return navigator.storage.persist().then(function (g) {
          S.persisted = !!g;
          if (S.view === 'settings') renderSettings();
        });
      }).catch(function () {});
    } catch (e) {}
  }

  // ---------- helpers ----------
  function todayStr() { var t = new Date(); return (t.getMonth() + 1) + '/' + t.getDate(); }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function $(id) { return document.getElementById(id); }
  function toast(msg) { var t = $('toast'); t.textContent = msg; t.className = 'toast show'; clearTimeout(t._t); t._t = setTimeout(function () { t.classList.remove('show'); }, 1600); }
  // 토스트에 누를 수 있는 단추를 하나 단다 (되돌리기용)
  // 단추가 달린 토스트 — 지금은 쓰는 곳이 없다(되돌리기가 머리줄 단추로 옮겨감, 26.12.10). 쓸 일이 생기면 그대로 쓴다.
  function toastAct(msg, label, fn, ms) {
    var t = $('toast');
    t.innerHTML = '<span>' + esc(msg) + '</span><button class="tbtn" id="tAct">' + esc(label) + '</button>';
    t.className = 'toast show act';
    clearTimeout(t._t);
    t._t = setTimeout(function () { t.className = 'toast'; }, ms || 2600);
    var b = $('tAct');
    if (b) b.onclick = function (e) { e.stopPropagation(); clearTimeout(t._t); t.className = 'toast'; fn(); };
  }
  function haptic(ms) { try { if (S.settings && S.settings.haptic === false) return; if (navigator.vibrate) navigator.vibrate(ms || 12); } catch (e) {} }

  // ---------- image/file naming + ZIP ----------
  function safeName(s) { return String(s == null ? '' : s).replace(/[\\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || '무제'; }
  function ymd(ts) { var d = new Date(ts || Date.now()); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  // 사진 파일명 — 날짜는 '찍을 때의 조사일'(없으면 촬영 시각). 백업한 날이 아니라서 다시 백업해도 이름이 그대로다.
  function photoFileName(g, p) {
    var lab = '알수없음'; (g.lines || []).forEach(function (l) { if (l.id === p.lineId) lab = l.label; });
    var tn = p.traitName || '사진';
    return safeName(saveNameOf(g.projName)) + '_' + safeName(lab) + '_' + (p.indiv || 1) + '_' + safeName(tn) + '_' + fullDateOf(p.date, p.createdAt) + '.jpg';
  }
  function dataURLtoBytes(u) { var i = u.indexOf(','), b = atob(u.slice(i + 1)), a = new Uint8Array(b.length); for (var j = 0; j < b.length; j++) a[j] = b.charCodeAt(j); return a; }
  // 데이터URL 을 **풀지 않고** '풀면 몇 바이트인지' 만 센다.
  // 백업을 시작하기 전에 '할 일이 모두 얼마인지' 어림할 때 쓴다 (사진 본문을 읽지 않아도 된다).
  function dataURLBytes(u) {
    if (!u) return 0;
    var i = u.indexOf(','); if (i < 0) return 0;
    var n = u.length - i - 1, pad = 0;
    if (u.charCodeAt(u.length - 1) === 61) pad++;
    if (u.charCodeAt(u.length - 2) === 61) pad++;
    return Math.max(0, ((n / 4) | 0) * 3 - pad);
  }
  function downloadBlob(blob, filename) {
    // 안드로이드 앱(WebView)에서는 blob: 다운로드가 동작하지 않으므로 네이티브 저장으로 넘긴다
    if (window.CMSaveBlob && window.CMSaveBlob(blob, filename)) return;
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 2000); }
  var _crcT = null;
  function crc32(buf) { if (!_crcT) { _crcT = []; for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; _crcT[n] = c >>> 0; } } var crc = 0 ^ (-1); for (var i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ _crcT[(crc ^ buf[i]) & 0xFF]; return (crc ^ (-1)) >>> 0; }
  function bytesToB64(u8) {
    var out = '', chunk = 0x8000;
    for (var i = 0; i < u8.length; i += chunk) out += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    return btoa(out);
  }
  function zipStrBytes(s) { var e = unescape(encodeURIComponent(s)), a = new Uint8Array(e.length); for (var i = 0; i < e.length; i++) a[i] = e.charCodeAt(i) & 0xff; return a; }
  function zipNum(n, b) { var a = new Uint8Array(b); for (var i = 0; i < b; i++) { a[i] = n & 0xff; n >>>= 8; } return a; }
  // ZIP 안의 파일 수정날짜 — MS-DOS 형식(2바이트 시간 + 2바이트 날짜).
  // 예전에는 0으로 두어 압축을 풀면 1980-00-00 으로 보였다.
  function dosDT(ts) {
    var d = new Date(ts || Date.now());
    var y = d.getFullYear();
    if (y < 1980) { d = new Date(1980, 0, 1); y = 1980; }
    return {
      t: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff,
      d: (((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff
    };
  }
  function zipParts(files) {
    var chunks = [], central = [], offset = 0;
    files.forEach(function (f) {
      var name = zipStrBytes(f.name), crc = crc32(f.data), size = f.data.length;
      var dt = dosDT(f.mtime), T = Array.prototype.slice.call(zipNum(dt.t, 2)), D = Array.prototype.slice.call(zipNum(dt.d, 2));
      var lh = [].concat([0x50, 0x4b, 0x03, 0x04], [20, 0], [0, 8], [0, 0], T, D, Array.prototype.slice.call(zipNum(crc, 4)), Array.prototype.slice.call(zipNum(size, 4)), Array.prototype.slice.call(zipNum(size, 4)), Array.prototype.slice.call(zipNum(name.length, 2)), [0, 0]);
      var lhu = new Uint8Array(lh); chunks.push(lhu, name, f.data);
      var ch = [].concat([0x50, 0x4b, 0x01, 0x02], [20, 0], [20, 0], [0, 8], [0, 0], T, D, Array.prototype.slice.call(zipNum(crc, 4)), Array.prototype.slice.call(zipNum(size, 4)), Array.prototype.slice.call(zipNum(size, 4)), Array.prototype.slice.call(zipNum(name.length, 2)), [0, 0], [0, 0], [0, 0], [0, 0], Array.prototype.slice.call(zipNum(0, 4)), Array.prototype.slice.call(zipNum(offset, 4)));
      central.push(new Uint8Array(ch), name);
      offset += lhu.length + name.length + f.data.length;
    });
    var cstart = offset, clen = 0; central.forEach(function (c) { clen += c.length; });
    var end = new Uint8Array([].concat([0x50, 0x4b, 0x05, 0x06], [0, 0], [0, 0], Array.prototype.slice.call(zipNum(files.length, 2)), Array.prototype.slice.call(zipNum(files.length, 2)), Array.prototype.slice.call(zipNum(clen, 4)), Array.prototype.slice.call(zipNum(cstart, 4)), [0, 0]));
    return chunks.concat(central, [end]);
  }
  function makeZip(files) {
    var all = zipParts(files), total = 0; all.forEach(function (a) { total += a.length; });
    var out = new Uint8Array(total), p = 0; all.forEach(function (a) { out.set(a, p); p += a.length; });
    return out;
  }
  // 큰 백업용 — 하나의 큰 배열로 합치지 않고 Blob으로 바로 묶어 메모리 사용을 줄인다
  function makeZipBlob(files) { return new Blob(zipParts(files), { type: 'application/zip' }); }
  function photosForGen(genId) { return readSafe(function () { return new Promise(function (res) { var out = [], r = os('photos', 'readonly').openCursor(); r.onsuccess = function (e) { var c = e.target.result; if (c) { if (c.value.genId === genId) out.push(c.value); c.continue(); } else { out.sort(function (a, b) { return a.createdAt - b.createdAt; }); res(out); } }; r.onerror = function () { res(out); }; }); }, []); }
  function savePhotoFile(p) { var g = curGen(); var url = p.anno || p.orig; downloadBlob(new Blob([dataURLtoBytes(url)], { type: 'image/jpeg' }), photoFileName(g, p)); }
  function round(x, d) { if (x == null || !isFinite(x)) return '—'; var p = Math.pow(10, d || 0); return Math.round(x * p) / p; }

  // ---------- statistics ----------
  function gammln(x) { var c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5]; var y = x, tmp = x + 5.5; tmp -= (x + 0.5) * Math.log(tmp); var ser = 1.000000000190015; for (var j = 0; j < 6; j++) { y++; ser += c[j] / y; } return -tmp + Math.log(2.5066282746310005 * ser / x); }
  function betacf(a, b, x) { var MAXIT = 300, EPS = 3e-12, FPMIN = 1e-300; var qab = a + b, qap = a + 1, qam = a - 1, c = 1, d = 1 - qab * x / qap; if (Math.abs(d) < FPMIN) d = FPMIN; d = 1 / d; var h = d; for (var m = 1; m <= MAXIT; m++) { var m2 = 2 * m; var aa = m * (b - m) * x / ((qam + m2) * (a + m2)); d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d; h *= d * c; aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2)); d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d; var del = d * c; h *= del; if (Math.abs(del - 1) < EPS) break; } return h; }
  function betai(a, b, x) { if (x <= 0) return 0; if (x >= 1) return 1; var bt = Math.exp(gammln(a + b) - gammln(a) - gammln(b) + a * Math.log(x) + b * Math.log(1 - x)); if (x < (a + 1) / (a + b + 2)) return bt * betacf(a, b, x) / a; else return 1 - bt * betacf(b, a, 1 - x) / b; }
  function fpval(F, df1, df2) { if (F <= 0) return 1; return betai(df2 / 2, df1 / 2, df2 / (df2 + df1 * F)); }
  function tpval(t, df) { if (!isFinite(t) || df <= 0) return 1; return betai(df / 2, 0.5, df / (df + t * t)); }
  function pearson(xs, ys) {
    var n = xs.length; if (n < 3) return null;
    var mx = 0, my = 0, i;
    for (i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; } mx /= n; my /= n;
    var sxy = 0, sxx = 0, syy = 0;
    for (i = 0; i < n; i++) { var dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
    if (sxx <= 0 || syy <= 0) return null;
    var r = sxy / Math.sqrt(sxx * syy), df = n - 2;
    var t = r * Math.sqrt(df / Math.max(1e-12, 1 - r * r));
    return { r: r, p: tpval(t, df), n: n, slope: sxy / sxx, intercept: my - (sxy / sxx) * mx, mx: mx, sxx: sxx, df: df,
             sse: (function () { var s = 0; for (var k = 0; k < n; k++) { var pred = (my - (sxy / sxx) * mx) + (sxy / sxx) * xs[k]; s += Math.pow(ys[k] - pred, 2); } return s; })() };
  }
  function erf(x) { var t = 1 / (1 + 0.3275911 * Math.abs(x)); var y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; }
  function ncdf(z) { return 0.5 * (1 + erf(z / Math.SQRT2)); }
  function prange(q, k) { if (q <= 0) return 0; var lo = -8, hi = 8, n = 240, h = (hi - lo) / n, s = 0; for (var i = 0; i <= n; i++) { var u = lo + i * h; var phi = Math.exp(-u * u / 2) / Math.sqrt(2 * Math.PI); var d = ncdf(u) - ncdf(u - q); if (d < 0) d = 0; var f = k * phi * Math.pow(d, k - 1); var w = (i === 0 || i === n) ? 1 : (i % 2 ? 4 : 2); s += w * f; } return s * h / 3; }
  function ptukey(q, k, df) { if (df > 2000) return prange(q, k); var lo = 0.0001, hi = 3.5, n = 160, h = (hi - lo) / n, sum = 0; for (var i = 0; i <= n; i++) { var s = lo + i * h; var x = df * s * s; var logpdf = (df / 2 - 1) * Math.log(x) - x / 2 - (df / 2) * Math.log(2) - gammln(df / 2); var g = Math.exp(logpdf) * 2 * df * s; var f = prange(q * s, k) * g; var w = (i === 0 || i === n) ? 1 : (i % 2 ? 4 : 2); sum += w * f; } return sum * h / 3; }
  function qtukey(p, k, df) { var lo = 0.1, hi = 20, mid; for (var it = 0; it < 50; it++) { mid = (lo + hi) / 2; if (ptukey(mid, k, df) < p) lo = mid; else hi = mid; } return (lo + hi) / 2; }
  function anova1(groups) {
    var k = groups.length, N = 0, grand = 0;
    var means = groups.map(function (a) { N += a.length; var s = a.reduce(function (x, y) { return x + y; }, 0); grand += s; return s / a.length; });
    grand /= N; var ssg = 0, sse = 0;
    groups.forEach(function (a, i) { ssg += a.length * Math.pow(means[i] - grand, 2); a.forEach(function (v) { sse += Math.pow(v - means[i], 2); }); });
    var dfg = k - 1, dfe = N - k, msg = ssg / dfg, mse = sse / dfe, F = msg / mse;
    return { k: k, N: N, grand: grand, means: means, dfg: dfg, dfe: dfe, msg: msg, mse: mse, F: F, p: fpval(F, dfg, dfe), cv: Math.sqrt(mse) / grand * 100, h2: (msg - mse) / msg };
  }
  function cldRuns(means, ns, mse, dfe) {
    var k = means.length, res = means.map(function () { return ''; });
    if (k < 2 || dfe < 1 || !(mse > 0)) return res;
    var q = qtukey(0.95, k, dfe);
    function nd(i, j) { return Math.abs(means[i] - means[j]) <= q * Math.sqrt(mse / 2 * (1 / ns[i] + 1 / ns[j])); }
    var letters = 'abcdefghijklmnop', col = 0, lastEnd = -1;
    for (var i = 0; i < k; i++) { var j = i; while (j + 1 < k && nd(i, j + 1)) j++; if (j > lastEnd) { for (var t = i; t <= j; t++) res[t] += letters[col] || '*'; col++; lastEnd = j; } }
    return res;
  }

  // 모든 형질은 조사일별로 따로 저장한다.
  // (예전에는 과장·과중처럼 한 번만 재는 형질을 조사일과 무관한 값 하나로 두었는데,
  //  새 조사일을 만들면 앞 조사일 값이 그대로 보이고 고치면 앞 값까지 바뀌어 혼란스러웠다)
  function inferSeries(t) { return true; }

  function seedGens() {
    var traits = [
      { id: 't_len', name: '과장', type: 'numeric', unit: 'mm' },
      { id: 't_dia', name: '과경', type: 'numeric', unit: 'mm' },
      { id: 't_wt', name: '과중', type: 'numeric', unit: 'g' },
      { id: 't_downy', name: '노균병', type: 'rating', scale: [1, 3, 5, 7, 9] },
      { id: 't_darea', name: '발병면적률', type: 'ratio', unit: '%' },
      { id: 't_pm', name: '흰가루병 저항성', type: 'rating', scale: ['R', 'IR', 'S'] },
      { id: 't_node', name: '마디수', type: 'counter' },
      { id: 't_shape', name: '과형', type: 'categorical', options: ['직과형', '곡과형', '단과형'] },
      { id: 't_harv', name: '수확일', type: 'date' },
      { id: 't_note', name: '비고', type: 'text' }
    ];
    traits.forEach(function (t) { t.series = inferSeries(t); });
    var lines = [];
    for (var i = 0; i < 24; i++) {
      var n = String(i + 1).padStart(3, '0');
      lines.push({ id: 'L' + n, label: 'CU24-' + n, rep: (i % 3) + 1, block: 'B-' + ((i % 3) + 1), zone: 'A동', row: Math.floor(i / 10) + 1, col: (i % 10) + 1, indivTotal: 10, selected: false });
    }
    return [{ id: 'G1', projId: 'P_demo', projName: '오이 내병성 육종', crop: '오이', color: '#4E9A51', label: 'F3', prefix: 'CU', surveyDates: ['6/20', todayStr()], traits: traits, lines: lines }];
  }

  // ---------- state ----------
  var S = { gens: [], genIdx: 0, lineIdx: 0, indiv: 1, date: null, trait: null, showSelOnly: false,
            folderOpen: {},   // 과제 모음 펼침 상태 — 저장하지 않음(앱을 새로 열면 모두 접힌 상태)
            indivSel: {}, settings: { syncUrl: '', token: '', deviceId: '' }, vals: {}, lastSaved: null,
            lastSync: null, lastBackup: null, pending: 0, syncing: false, view: 'home', showMap: false, traitEdit: false, editIdx: 0, anTrait: null, bulkIdx: 0, bulkStage: 'idle', bulkRows: null, bulkFileName: '', ocr: null, photos: [], photoSel: {}, drawId: null, voice: null, write: null, traitEditFrom: null };

  function curGen() { return S.gens[S.genIdx]; }
  // ----- 과제(프로젝트) 그룹: 한 과제 안에 여러 세대 -----
  function projKeyOf(g) { return g && (g.projId || ('P_' + g.projName)); }
  function projects() {
    var map = {}, order = [];
    S.gens.forEach(function (g, i) {
      var k = projKeyOf(g);
      if (!map[k]) { map[k] = { id: k, name: g.projName, crop: g.crop, color: g.color, items: [] }; order.push(k); }
      map[k].items.push({ g: g, idx: i });
    });
    return order.map(function (k) {
      var p = map[k];
      p.items.sort(function (a, b) { return byGen(a.g.label, b.g.label); });
      p.lines = p.items.reduce(function (n, it) { return n + it.g.lines.length; }, 0);
      return p;
    });
  }
  function projCounts(p) {
    var comb = 0, line = 0, sel = 0;
    (p ? p.items : []).forEach(function (it) {
      var isComb = genRole(it.g.label) === '조합';
      it.g.lines.forEach(function (l) { if (isComb) comb++; else line++; if (l.selected) sel++; });
    });
    return { comb: comb, line: line, sel: sel };
  }
  function projectOf(key) { var all = projects(); for (var i = 0; i < all.length; i++) if (all[i].id === key) return all[i]; return null; }
  // ----- 과제 폴더 -----
  function folders() { return S.folders || (S.folders = []); }
  function saveFolders() { return kvSet('folders', folders()); }
  function folderOf(projKey) { var fs = folders(); for (var i = 0; i < fs.length; i++) if (fs[i].ids.indexOf(projKey) >= 0) return fs[i]; return null; }
  function folderById(id) { var fs = folders(); for (var i = 0; i < fs.length; i++) if (fs[i].id === id) return fs[i]; return null; }
  function cleanFolders() {
    var keys = projects().map(function (p) { return p.id; });
    // 직접 만든 빈 폴더(manual)는 과제를 넣기 전이라도 남겨 둔다.
    // 과제를 끌어서 묶어 만든 폴더는 예전처럼 비면 저절로 없어진다.
    S.folders = folders().filter(function (f) { f.ids = f.ids.filter(function (k) { return keys.indexOf(k) >= 0; }); return f.ids.length > 0 || f.manual; });
  }
  function makeFolder(aKey, bKey) {
    var f = { id: 'F' + Date.now(), name: '새 폴더', ids: [aKey, bKey].filter(Boolean) };
    folders().forEach(function (x) { x.ids = x.ids.filter(function (k) { return f.ids.indexOf(k) < 0; }); });
    folders().push(f); cleanFolders();
    (S.folderOpen = S.folderOpen || {})[f.id] = true;      // 방금 만든 폴더는 펼쳐서 보여준다
    saveFolders().then(function () { renderHome(); renameFolderPopup(f.id, true); });
  }
  // 홈 '새 폴더' — 비어 있는 폴더를 먼저 만들고, 과제를 끌어다 넣는다
  function newFolderPopup() {
    var n = folders().length + 1, name = '새 폴더 ' + n;
    openOverlay(
      '<div class="ovl-title">새 폴더 만들기</div>' +
      '<div class="ovl-msg">과제를 묶어 둘 폴더 이름을 입력하세요.<br>만든 뒤 과제를 <b>꾹 눌러 폴더 위로 끌어다 놓으면</b> 폴더에 들어갑니다.<br><span style="color:var(--text-muted)">폴더 이름은 백업·내보내기 파일의 맨 앞에도 붙습니다.</span></div>' +
      '<input class="ein" id="fdNewName" style="margin-top:12px;font-size:15px" value="' + esc(name) + '">' +
      '<div class="ovl-btns"><button class="btn" id="fdNewCancel">취소</button><button class="btn primary" id="fdNewOk">만들기</button></div>'
    );
    var inp = $('fdNewName'); try { inp.focus(); inp.select(); } catch (e) {}
    $('fdNewCancel').onclick = closeOverlay;
    $('fdNewOk').onclick = function () {
      var nm = (inp.value || '').trim() || name;
      var f = { id: 'F' + Date.now(), name: nm, ids: [], manual: 1 };
      folders().push(f);
      (S.folderOpen = S.folderOpen || {})[f.id] = true;
      closeOverlay();
      saveFolders().then(function () { renderHome(); toast('폴더 만듦 · 과제를 꾹 눌러 끌어다 넣으세요'); });
    };
  }
  function addToFolder(fid, projKey) {
    var f = folderById(fid); if (!f) return;
    folders().forEach(function (x) { x.ids = x.ids.filter(function (k) { return k !== projKey; }); });
    if (f.ids.indexOf(projKey) < 0) f.ids.push(projKey);
    (S.folderOpen = S.folderOpen || {})[fid] = true;       // 넣은 결과가 바로 보이도록 펼침
    cleanFolders(); saveFolders().then(function () { renderHome(); toast('폴더에 넣음'); });
  }
  function removeFromFolder(projKey) {
    folders().forEach(function (x) { x.ids = x.ids.filter(function (k) { return k !== projKey; }); });
    cleanFolders(); saveFolders().then(function () { renderHome(); toast('폴더에서 뺐습니다'); });
  }
  function renameFolderPopup(fid, isNew) {
    var f = folderById(fid); if (!f) return;
    openOverlay(
      '<div class="ovl-title">' + (isNew ? '폴더 만들기' : '폴더 이름 수정') + '</div>' +
      '<div class="ovl-msg">폴더 이름을 입력하세요.</div>' +
      '<input class="ein" id="fdName" style="margin-top:12px;font-size:15px" value="' + esc(f.name) + '">' +
      '<div class="ovl-btns">' + (isNew ? '' : '<button class="btn" id="fdDel" style="color:var(--danger);border-color:var(--danger-br)">폴더 해제</button>') +
      '<button class="btn" id="fdCancel">취소</button><button class="btn primary" id="fdOk">저장</button></div>'
    );
    var inp = $('fdName'); try { inp.focus(); inp.select(); } catch (e) {}
    $('fdCancel').onclick = closeOverlay;
    if ($('fdDel')) $('fdDel').onclick = function () { S.folders = folders().filter(function (x) { return x.id !== fid; }); closeOverlay(); saveFolders().then(function () { renderHome(); toast('폴더 해제됨'); }); };
    $('fdOk').onclick = function () { f.name = (inp.value || '').trim() || f.name; closeOverlay(); saveFolders().then(function () { renderHome(); toast(isNew ? '폴더 생성됨' : '이름 변경됨'); }); };
  }
  // ----- 저장 경로(과제 모음 폴더 구조) — 기기 백업·ZIP 내보내기·드라이브 동기화가 모두 같은 경로를 쓴다 -----
  //   모음에 묶인 과제:  CropMemo / 모음폴더명 / 과제명 /
  //   묶이지 않은 과제:  CropMemo / 과제명 /
  function projGroupName(p) { var f = folderOf(p && p.id); return f ? safeName(f.name) : ''; }
  // 과제명 끝의 '(불러옴)' · '(불러옴 2)' 를 떼어낸다
  function stripImported(n) { return String(n == null ? '' : n).replace(/\s*\(불러옴(\s+\d+)?\)\s*$/, '').trim(); }
  // 백업·내보내기·동기화 파일에 쓰는 과제 이름.
  //   화면에는 '(불러옴)' 을 남겨 두되, 저장되는 폴더·파일 이름에는 넣지 않는다.
  //   떼어낸 이름이 다른 과제와 겹치면 뒤에 번호를 붙여 서로 덮어쓰지 않게 한다.
  function saveNameOf(projName) {
    var base = stripImported(projName);
    if (!base || base === projName) return projName;
    var seen = 0, mine = 0;
    projects().forEach(function (x) {
      if (stripImported(x.name) !== base) return;
      seen++; if (x.name === projName) mine = seen;
    });
    return (seen > 1 && mine > 1) ? base + ' (' + mine + ')' : base;
  }
  function projSaveName(p) { return saveNameOf(p ? p.name : ''); }
  function projDirPath(p) { var gn = projGroupName(p); return (gn ? gn + '/' : '') + safeName(projSaveName(p)); }
  function curProjKey() { return projKeyOf(curGen()); }
  function genRole(label) { return label === 'F1' ? '조합' : (label === 'F#' ? '범용' : '계통'); }
  function curLine() { return curGen().lines[S.lineIdx]; }
  function traitById(id) { var ts = curGen().traits; for (var i = 0; i < ts.length; i++) if (ts[i].id === id) return ts[i]; return null; }
  function total() { return curLine().indivTotal; }
  // 값은 언제나 조사일별로 따로 저장한다 (조사일을 새로 만들면 그 날짜 값은 비어 있는 상태로 시작)
  function valKey(lineId, indiv, tid) { return curGen().id + ':' + lineId + ':' + indiv + ':' + tid + '@' + S.date; }
  function getVal(tid) { return S.vals[valKey(curLine().id, S.indiv, tid)]; }
  function lineHasIndivSel(lineId) { for (var k in S.indivSel) { if (S.indivSel[k] && k.indexOf(lineId + ':') === 0) return true; } return false; }

  /* 되돌리기 — 마지막 10번까지 기억한다.
     밭에서 장갑 낀 손으로 옆 칸을 누르는 일이 잦은데, 예전에는 되돌릴 방법이 없었다. */
  var UNDO_MAX = 10;
  function pushUndo(k, prev, info) {
    S.undo = S.undo || [];
    S.undo.push({ k: k, prev: prev, info: info, at: Date.now() });
    if (S.undo.length > UNDO_MAX) S.undo.shift();
  }
  function obsDelete(k) { return txWrite('obs', function (st) { st.delete(k); }).then(function (r) { return r.ok; }); }
  /* 되돌리기 단추 — 조사 화면 머리줄, 필드맵 왼쪽.
     예전에는 값을 덮어쓸 때만 토스트에 같이 떴는데, 1.6초면 사라져 손을 뻗기도 전에 없어졌다.
     이제 **늘 그 자리에** 있고 남은 횟수를 같이 보여 준다. 칸을 누를 때마다 도는 자리이므로
     화면을 다시 그리지 않고 글자 두 개만 고친다(규칙 5). */
  function paintUndo() {
    var b = $('cUndo'); if (!b) return;
    var n = (S.undo || []).length;
    b.style.opacity = n ? '' : '.42';
    var e = $('cUndoN'); if (e) e.textContent = n ? ' ' + n : '';
  }
  async function undoLast() {
    var u = (S.undo || []).pop();
    if (!u) { toast('되돌릴 것이 없습니다'); return; }
    var ok;
    if (u.prev == null || u.prev === '') {
      delete S.vals[u.k];
      ok = await obsDelete(u.k);
    } else {
      S.vals[u.k] = u.prev;
      var p = String(u.k).split('@'), head = p[0].split(':');
      ok = await obsPut({ k: u.k, genId: head[0], lineId: head[1], indiv: +head[2], traitId: head[3], date: p[1] || '', ser: true, value: u.prev, updatedAt: Date.now(), dirty: 1 });
    }
    if (!ok) { toast('되돌리지 못했습니다'); return; }
    await updatePending(true);
    if (S.view === 'collect') renderCollect(); else if (S.view === 'analysis') renderAnalysis();
    paintUndo();
    toast('되돌림 · ' + u.info);
  }
  async function setVal(tid, value) {
    var g = curGen(), l = curLine(), t = traitById(tid);
    var k = valKey(l.id, S.indiv, tid);
    var prev = S.vals[k];
    S.vals[k] = value;
    var rec = { k: k, genId: g.id, lineId: l.id, indiv: S.indiv, traitId: tid, date: S.date, ser: true, value: value, updatedAt: Date.now(), dirty: 1 };
    var ok = await obsPut(rec);
    if (!ok) {
      // 기기에 쓰지 못했다 — 적은 값은 화면에 그대로 두되(지우면 더 나쁘다) 대기열에 담고 알린다
      S.retryQ = (S.retryQ || []).filter(function (r) { return r.k !== k; });
      S.retryQ.push(rec);
      showSaveBar();
      haptic(60);
      return false;
    }
    S.lastSaved = Date.now();
    bumpPending(rec);            // 조사기록 전체를 다시 읽지 않고 숫자만 올린다 (느려짐·발열 방지)
    if ((S.retryQ || []).length) flushRetry(false);   // 공간이 생겼으면 밀린 것도 같이 쓴다
    if (String(prev == null ? '' : prev) !== String(value == null ? '' : value)) {
      var nm = (t && t.name) || '값';
      pushUndo(k, prev, l.label + ' 개체 ' + S.indiv + ' · ' + nm);
      paintUndo();
      // 값을 덮어쓴 경우에만 알린다 — 빈 칸을 처음 채울 때는 잃을 것이 없어 조용히 넘어간다
      // (되돌리기는 머리줄 단추로 옮겼다 — 토스트는 무엇이 바뀌었는지만 알린다)
      if (prev != null && prev !== '') toast(nm + ' ' + prev + ' → ' + value);
    }
    return true;
  }

  // 예전 버전은 과장·과중처럼 '한 번만 재는' 형질을 조사일과 무관한 값 하나로 저장했다.
  // 그대로 두면 조사일을 새로 만들었을 때 앞 조사일 값이 그대로 보이고, 고치면 앞 값까지 바뀐다.
  // 그래서 조사일이 빠진 옛 기록에 그 기록의 조사일을 붙여 조사일별 기록으로 옮긴다. (한 번만 실행)
  async function migrateSeriesKeys(gens) {
    if (await kvGet('serMig')) return;
    var all = await obsAll();
    var byGen = {}; (gens || []).forEach(function (g) { byGen[g.id] = g; });
    var olds = all.filter(function (r) { return String(r.k || '').indexOf('@') < 0; });
    if (olds.length) {
      await new Promise(function (res) {
        var tx = DB.transaction('obs', 'readwrite'), st = tx.objectStore('obs');
        olds.forEach(function (r) {
          var g = byGen[r.genId];
          var d = r.date || (g && g.surveyDates && g.surveyDates[g.surveyDates.length - 1]) || todayStr();
          st.delete(r.k);
          r.k = r.genId + ':' + r.lineId + ':' + r.indiv + ':' + r.traitId + '@' + d;
          r.date = d; r.ser = true;
          st.put(r);
        });
        tx.oncomplete = function () { res(); }; tx.onerror = function () { res(); };
      });
    }
    await kvSet('serMig', 1);
  }

  /* 값은 **지금 보는 과제** 것만 올려 둔다.
     예전에는 기기에 있는 조사값을 통째로 올렸다. 세대를 넘을 때 다시 읽지 않아 좋았지만,
     한 철치가 쌓이면 앱을 켜는 데만 10초가 넘게 걸렸다(28만 건 측정).
     한 과제 안에서는 세대를 넘나들어도 이미 올라와 있으므로 예전과 똑같이 즉시 넘어간다. */
  async function loadValsNow(key) {
    var ids = [];
    S.gens.forEach(function (g) { if (projKeyOf(g) === key) ids.push(g.id); });
    var m = {};
    for (var i = 0; i < ids.length; i++) {
      var rows = await obsOfGen(ids[i]);
      for (var j = 0; j < rows.length; j++) m[rows[j].k] = rows[j].value;
    }
    S.vals = m; S.valsFor = key; S.valsBusy = 0;
  }
  function loadVals(projKey) {
    var key = projKey || curProjKey();
    S.valsFor = null; S.valsBusy = key;
    S.valsP = loadValsNow(key);
    return S.valsP;
  }
  /* 값이 올라오기를 기다린다.
     홈 화면은 값이 필요 없어서, 앱을 켤 때 기다리지 않고 뒤에서 올린다.
     조사·분석·내보내기로 들어갈 때만 여기서 기다린다 — 보통은 이미 끝나 있다. */
  function ensureVals() {
    var key = curProjKey();
    if (S.valsFor === key) return Promise.resolve(false);
    if (S.valsBusy === key && S.valsP) return S.valsP.then(function () { return true; });
    return loadVals(key).then(function () { return true; });
  }
  function valsReady() { return S.valsFor === curProjKey(); }
  /* 미동기화·백업대기 건수
   *   예전에는 값을 하나 저장할 때마다 obsAll() 로 조사기록 '전체'(다른 과제·지난 조사일 포함)를
   *   커서로 훑어 세었다. 기록이 쌓이면 칸 하나 누를 때마다 수십만 건을 읽어 휴대폰이 느려지고
   *   발열이 생겼다. 그래서 전체 집계는 앱을 켤 때·동기화·백업·불러오기처럼 드문 일에만 하고,
   *   조사 중에는 방금 저장한 기록 하나만 숫자에 더한다.
   */
  function pendBadge() {
    var b = document.querySelector('[data-pending]'); if (b) b.textContent = S.pending;
    // 홈의 동기화 띠는 뺐다(26.12.12). 설정 화면이 열려 있으면 거기 숫자만 고쳐 준다.
    var pn = $('sPendN'); if (pn) pn.textContent = (S.pending > 0 ? '미전송 ' + S.pending + '건' : '모두 전송됨');
  }
  /* 미전송·백업대기 건수 — 색인으로 **키만** 뽑는다.
     예전에는 조사기록 전체를 읽어 세었다(28만 건에서 10초). 이제 미전송 키 목록만 받아
     그대로 중복 거르는 표로 쓴다. 측정: 0.09초. */
  async function updatePending(skipDates) {
    var lb = S.lastBackup || 0;
    var dk = await idxKeys('obs', 'dirty', IDBKeyRange.only(1));
    // 백업을 한 번도 안 했으면 모든 기록이 '백업 대기' 라 목록이 너무 길어진다 — 그때는 숫자만 센다
    var bRange = IDBKeyRange.lowerBound(lb, true);
    var bn = await idxCount('obs', 'updatedAt', bRange);
    var bs = null;
    if (bn <= 20000) {
      bs = {};
      (await idxKeys('obs', 'updatedAt', bRange)).forEach(function (k) { bs[k] = 1; });
    }
    var ds = {};
    dk.forEach(function (k) { ds[k] = 1; });
    S.dirtySet = ds; S.bkSet = bs; S.pending = dk.length; S.bkPending = bn;
    if (!skipDates) await loadProjDates();
    pendBadge();
  }
  /* 과제별 마지막 조사일 — kv 에 담아 두고 쓴다.
     예전에는 앱을 켤 때마다 조사기록 전체를 훑어 구했다. 값을 저장할 때마다
     touchProjDate() 가 그 과제 칸만 고치므로, 저장해 두었다가 그대로 쓰면 된다.
     정확한 값이 필요한 백업·내보내기 직전에는 지금처럼 syncProjDates() 가 다시 맞춘다. */
  async function loadProjDates() {
    var saved = await kvGet('projDates');
    if (saved && typeof saved === 'object') { S.projDates = saved; ensureProjDates(); return; }
    await syncProjDates();                                   // 처음 한 번만 (옛 버전에서 올라온 경우)
  }
  var _pdSaveT = null;
  function saveProjDates() {
    clearTimeout(_pdSaveT);
    _pdSaveT = setTimeout(function () { kvSet('projDates', S.projDates || {}); }, 1200);
  }
  // 값 하나를 저장했을 때 — 전체를 다시 읽지 않고 숫자만 올린다
  function bumpPending(rec) {
    if (!S.dirtySet) { updatePending(); return; }              // 아직 집계 전이면 한 번만 색인으로
    if (!S.dirtySet[rec.k]) { S.dirtySet[rec.k] = 1; S.pending++; }
    if (!S.bkSet) S.bkPending++;                               // 목록이 너무 길어 숫자만 세는 중
    else if (!S.bkSet[rec.k]) { S.bkSet[rec.k] = 1; S.bkPending++; }
    touchProjDate(rec);
    pendBadge();
  }
  // 방금 저장한 기록으로 '그 과제의 마지막 조사일' 만 갱신한다 (홈 카드·파일 이름용)
  function touchProjDate(rec) {
    var g = curGen(); if (!g || g.id !== rec.genId) return;
    var k = projKeyOf(g); if (!k) return;
    if (!S.projDates) S.projDates = {};
    S.projDates[k] = { has: true, label: rec.date || mdOf(rec.updatedAt), ymd: fullDateOf(rec.date, rec.updatedAt) };
    saveProjDates();
  }

  // ---------- sync (Google Apps Script) ----------
  // ---------- OneDrive (Microsoft Graph · PKCE) ----------
  var OD_SCOPE = 'Files.ReadWrite offline_access';
  function odRedirect() { return location.origin + location.pathname; }
  function b64url(buf) { var s = btoa(String.fromCharCode.apply(null, new Uint8Array(buf))); return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function randStr(n) { var a = new Uint8Array(n || 32); (crypto.getRandomValues ? crypto : window.msCrypto).getRandomValues(a); return b64url(a.buffer); }
  async function sha256b64(txt) { var enc = new TextEncoder().encode(txt); var h = await crypto.subtle.digest('SHA-256', enc); return b64url(h); }
  async function odLogin() {
    var cid = (S.settings.odClientId || '').trim();
    if (!cid) { toast('클라이언트 ID를 먼저 입력하세요'); return; }
    if (!(window.crypto && crypto.subtle)) { toast('보안 연결(https)에서만 로그인할 수 있습니다'); return; }
    var verifier = randStr(48), challenge = await sha256b64(verifier), state = randStr(12);
    await kvSet('odPkce', { v: verifier, s: state, cid: cid });
    var u = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=' + encodeURIComponent(cid) +
      '&response_type=code&redirect_uri=' + encodeURIComponent(odRedirect()) +
      '&response_mode=query&scope=' + encodeURIComponent(OD_SCOPE) +
      '&state=' + encodeURIComponent(state) + '&code_challenge=' + challenge + '&code_challenge_method=S256';
    location.href = u;
  }
  async function odHandleRedirect() {
    var q = location.search || '';
    if (q.indexOf('code=') < 0 && q.indexOf('error=') < 0) return false;
    var pr = new URLSearchParams(q), code = pr.get('code'), st = pr.get('state'), err = pr.get('error_description') || pr.get('error');
    var pk = await kvGet('odPkce');
    try { history.replaceState({}, '', odRedirect()); } catch (e) {}
    if (err) { toast('OneDrive 로그인 실패 · ' + String(err).slice(0, 60)); return true; }
    if (!code || !pk || pk.s !== st) return true;
    try {
      var body = new URLSearchParams({ client_id: pk.cid, grant_type: 'authorization_code', code: code, redirect_uri: odRedirect(), code_verifier: pk.v, scope: OD_SCOPE });
      var r = await fetchT('https://login.microsoftonline.com/common/oauth2/v2.0/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
      var j = await r.json();
      if (!j.access_token) { toast('토큰 발급 실패 · ' + String(j.error_description || j.error || '').slice(0, 60)); return true; }
      await kvSet('odTok', { access: j.access_token, refresh: j.refresh_token || '', exp: Date.now() + (j.expires_in || 3600) * 1000 - 60000 });
      toast('OneDrive 연결됨');
    } catch (e) { toast('OneDrive 연결 실패 · 네트워크 확인'); }
    return true;
  }
  async function odEnsureToken(silent) {
    var t = await kvGet('odTok');
    if (!t) { if (!silent) toast('OneDrive 연결이 필요합니다'); return null; }
    if (t.access && Date.now() < t.exp) return t.access;
    if (!t.refresh) { if (!silent) toast('OneDrive 재로그인이 필요합니다'); return null; }
    try {
      var body = new URLSearchParams({ client_id: (S.settings.odClientId || '').trim(), grant_type: 'refresh_token', refresh_token: t.refresh, redirect_uri: odRedirect(), scope: OD_SCOPE });
      var r = await fetchT('https://login.microsoftonline.com/common/oauth2/v2.0/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
      var j = await r.json();
      if (!j.access_token) { if (!silent) toast('OneDrive 재로그인이 필요합니다'); return null; }
      await kvSet('odTok', { access: j.access_token, refresh: j.refresh_token || t.refresh, exp: Date.now() + (j.expires_in || 3600) * 1000 - 60000 });
      return j.access_token;
    } catch (e) { return null; }
  }
  async function odLogout() { await kvSet('odTok', null); toast('OneDrive 연결 해제됨'); renderSettings(); }
  // dir = projDirPath(proj) — 모음에 묶였으면 '모음폴더명/과제명', 아니면 '과제명'
  function odPath(dir, name) { return 'CropMemo/' + dir + '/' + safeName(name); }
  async function odUpload(token, dir, name, data, mime) {
    var url = 'https://graph.microsoft.com/v1.0/me/drive/root:/' + encodeURI(odPath(dir, name)) + ':/content';
    var r = await fetchT(url, { method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': mime || 'application/octet-stream' }, body: data }, NET_T_BIG);
    return r.ok;
  }
  async function odWhoAmI(token) {
    try { var r = await fetchT('https://graph.microsoft.com/v1.0/me', { headers: { Authorization: 'Bearer ' + token } }); var j = await r.json(); return j.userPrincipalName || j.mail || j.displayName || ''; } catch (e) { return ''; }
  }
  async function syncOneDrive(proj, silent, allObs, phIdx) {
    await syncProjDates();
    var token = await odEnsureToken(silent);
    if (!token) return { ok: false };
    var dir = projDirPath(proj);
    // 라벨목록은 조사값이 없어도 항상 올려 과제 폴더가 만들어지게 한다
    var lab = buildLabelCSV(proj);
    if (lab) await odUpload(token, dir, labelCsvName(proj), new Blob(['\uFEFF' + lab], { type: 'text/csv;charset=utf-8' }), 'text/csv');
    var built = await buildCSV(proj, allObs), csvOk = true;
    if (built) csvOk = await odUpload(token, dir, built.name, new Blob(['\uFEFF' + built.csv], { type: 'text/csv;charset=utf-8' }), 'text/csv');
    try {
      var xlod = await buildXLSX(proj, allObs);
      if (xlod) await odUpload(token, dir, xlod.name, new Blob([xlod.data], { type: XLSX_MIME }), XLSX_MIME);
    } catch (e) {}
    var sent = await kvGet('imgSyncedOD') || {};
    var files = await collectProjImages(proj, allObs, phIdx);
    // 같은 칸의 사진을 다시 찍으면 파일 이름이 같다 — 이름만 보면 옛 사진이 드라이브에 남는다.
    // 그래서 '이름 + 찍은 시각' 으로 기억한다.
    var pending = files.filter(function (f) { return sent[f.name] !== imgStamp(f); }), done = 0;
    for (var i = 0; i < pending.length; i++) {
      if (!silent) toast('사진 전송 ' + (i + 1) + '/' + pending.length);
      try {
        var bytes = dataURLtoBytes(await syncPhotoURL(pending[i].url));
        var ok = await odUpload(token, dir, pending[i].name, new Blob([bytes], { type: 'image/jpeg' }), 'image/jpeg');
        if (ok) { sent[pending[i].name] = imgStamp(pending[i]); done++; }
      } catch (e) { break; }
    }
    if (done) await kvSet('imgSyncedOD', sent);          // 사진마다 쓰지 않고 과제가 끝날 때 한 번
    return { ok: csvOk, csv: built ? built.name : null, images: done };
  }

  /* 보낸 기록의 '미전송' 표시만 지운다.
     예전에는 보내기 전에 복사해 둔 기록을 통째로 다시 썼다(obsPut(dirty[i])).
     사진이 많은 날은 전송이 몇 분씩 걸리고 그동안에도 조사를 이어 가므로,
     그 사이 고친 값이 옛 값으로 되돌아가고 '전송 완료' 로 표시돼 다시 보내지도 않았다.
     이제 그 자리에서 다시 읽어, 보낼 때와 updatedAt 이 같을 때만 표시를 지운다. */
  function clearDirty(sent) {
    return new Promise(function (res) {
      if (!sent || !sent.length) { res(0); return; }
      var tx, n = 0, skipped = 0;
      try { tx = DB.transaction('obs', 'readwrite'); } catch (e) { res(0); return; }
      var st = tx.objectStore('obs');
      sent.forEach(function (s) {
        var rq = st.get(s.k);
        rq.onsuccess = function () {
          var cur = rq.result;
          if (!cur || !cur.dirty) return;
          if ((cur.updatedAt || 0) !== (s.updatedAt || 0)) { skipped++; return; }  // 보내는 사이에 고쳤다 — 그대로 둔다
          cur.dirty = 0; st.put(cur); n++;
        };
      });
      tx.oncomplete = function () { S._syncKept = skipped; res(n); };
      tx.onabort = function () { res(n); };
      tx.onerror = function () { res(n); };
    });
  }
  /* 제한시간이 있는 fetch.
     예전에는 어디에도 제한시간이 없어, 신호가 약한 밭에서 요청 하나가 물리면
     브라우저가 포기할 때까지(수십 초~수 분) '동기화 중…' 인 채로 걸려 있었다. */
  var NET_T = 20000, NET_T_BIG = 60000;
  function fetchT(url, opts, ms) {
    opts = Object.assign({}, opts || {});
    var ac = null;
    try { if (typeof AbortController === 'function') { ac = new AbortController(); opts.signal = ac.signal; } } catch (e) {}
    var done = false;
    var t = setTimeout(function () { if (!done && ac) { try { ac.abort(); } catch (e) {} } }, ms || NET_T);
    return fetch(url, opts).then(
      function (r) { done = true; clearTimeout(t); return r; },
      function (e) { done = true; clearTimeout(t); throw e; });
  }
  // 같은 이름이라도 다시 찍었으면 다른 값이 되도록
  function imgStamp(f) { return String((f && (f.ts || 0)) || 1); }
  function postSync(url, payload) {
    return fetchT(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload) }, NET_T_BIG).then(function (r) { return r.json(); });
  }
  async function syncDrive(url, silent, allObs, phIdx) {
    await syncProjDates();
    // 백업과 마찬가지로 조사기록·사진 목록은 맨 앞에서 한 번만 읽는다.
    // 예전에는 과제마다 세 번씩(CSV·엑셀·사진) 전체를 다시 읽었다 — 과제 5개면 그것만 몇 분.
    if (!allObs) allObs = await obsAll();
    if (!phIdx) phIdx = await photoIndexByGen();
    var auth = { deviceId: S.settings.deviceId, token: S.settings.token || '' };
    var allProj = projects(), csvCount = 0, imgCount = 0, failed = [];
    var sentMap = await kvGet('imgSynced') || {}, stamp = ymd();
    // 모든 과제의 CSV·사진을 드라이브에 저장 (현재 과제만이 아니라 전체)
    for (var pi = 0; pi < allProj.length; pi++) {
      var proj = allProj[pi], gname = projGroupName(proj), ok = false;
      // 1) 라벨목록 CSV — 조사값이 아직 없는 과제도 드라이브에 폴더가 만들어지도록 항상 올린다
      try {
        var lab = buildLabelCSV(proj);
        if (lab) {
          var lr = await postSync(url, Object.assign({ action: 'driveCsv', proj: projSaveName(proj), group: gname, fileName: labelCsvName(proj, stamp), csv: lab }, auth));
          if (lr && lr.ok) { csvCount++; ok = true; }
        }
      } catch (e) {}
      // 2) 야장 CSV — 조사값이 있을 때만
      try {
        var built = await buildCSV(proj, allObs);
        if (built) {
          var cr = await postSync(url, Object.assign({ action: 'driveCsv', proj: projSaveName(proj), group: gname, fileName: built.name, csv: built.csv }, auth));
          if (cr && cr.ok) { csvCount++; ok = true; }
        }
      } catch (e) {}
      // 3) 엑셀 야장 — 조사 자료를 가로 표로 편 파일
      try {
        var xlg = await buildXLSX(proj, allObs);
        if (xlg) {
          var xr = await postSync(url, Object.assign({ action: 'driveFile', proj: projSaveName(proj), group: gname, fileName: xlg.name, mime: XLSX_MIME, dataB64: bytesToB64(xlg.data) }, auth));
          if (xr && xr.ok) { csvCount++; ok = true; }
        }
      } catch (e) {}
      if (!ok) failed.push(proj.name);
      // upload images that haven't been sent yet
      var files = await collectProjImages(proj, allObs, phIdx);
      var pending = files.filter(function (f) { return sentMap[f.name] !== imgStamp(f); });
      for (var i = 0; i < pending.length; i++) {
        var f = pending[i];
        if (!silent) toast(proj.name + ' 사진 전송 ' + (i + 1) + '/' + pending.length);
        try {
          var sendUrl = await syncPhotoURL(f.url);
          var r = await postSync(url, Object.assign({ action: 'driveFile', proj: projSaveName(proj), group: gname, fileName: f.name, mime: 'image/jpeg', dataB64: String(sendUrl).split(',')[1] || '' }, auth));
          if (r && r.ok) { sentMap[f.name] = imgStamp(f); imgCount++; }
        } catch (e) { break; }
      }
    }
    if (imgCount) await kvSet('imgSynced', sentMap);     // 사진마다 쓰지 않고 끝에 한 번
    return { csv: csvCount, images: imgCount, projects: allProj.length, failed: failed };
  }
  async function trySync(silent) {
    if (S.settings.syncOn === false) { if (!silent) toast('동기화가 꺼져 있습니다 · 홈에서 켜주세요'); return; }
    if (!navigator.onLine) { if (!silent) toast('오프라인 상태입니다'); return; }
    if ((S.settings.provider || 'gas') === 'od') return trySyncOD(silent);
    var url = S.settings.syncUrl;
    if (!url) { if (!silent) toast('설정에서 동기화 URL을 입력하세요'); return; }
    var all = await obsAll(), dirty = all.filter(function (r) { return r.dirty; });
    var batch = [], now = Date.now();
    // 모든 과제·세대의 계통 정보를 함께 올린다 (현재 세대만이 아니라 전체)
    S.gens.forEach(function (gg) {
      gg.lines.forEach(function (l) {
        batch.push({ table: 'line', key: gg.id + '|' + l.id, data: { projId: gg.id, genId: gg.id, label: l.label, pedigree: l.pedigree || '', zone: l.zone, row: l.row, col: l.col, rep: l.rep, block: l.block, indivTotal: l.indivTotal, selected: !!l.selected }, updatedAt: now });
      });
    });
    dirty.forEach(function (r) {
      batch.push({ table: 'observation', key: r.genId + '|' + r.lineId + '|' + r.indiv + '|' + r.traitId + (r.date ? ('@' + r.date) : ''), data: { projId: r.genId, genId: r.genId, lineId: r.lineId, indiv: r.indiv, traitId: r.traitId, value: (typeof r.value === 'string' && r.value.indexOf('data:image') === 0) ? '(그림)' : r.value, date: r.date || '' }, updatedAt: r.updatedAt });
    });
    S.syncing = true; renderCurrent();
    try {
      var applied = 0;
      if (batch.length) {
        var j = await postSync(url, { deviceId: S.settings.deviceId, token: S.settings.token || '', batch: batch });
        if (!j || !j.ok) { if (!silent) toast('동기화 실패 · 서버 응답 오류'); return; }
        applied = j.applied || 0;
        await clearDirty(dirty);
      }
      var dr = await syncDrive(url, silent, all, await photoIndexByGen());
      S.lastSync = Date.now(); await kvSet('lastSync', S.lastSync);
      if (!silent) {
        if (dr.failed && dr.failed.length) toast('일부 과제 전송 실패 · ' + dr.failed.slice(0, 2).join(', ') + (dr.failed.length > 2 ? ' 외 ' + (dr.failed.length - 2) + '개' : ''));
        else toast('동기화 완료 · 시트 ' + applied + '건' + (dr.csv ? ' · 드라이브 파일 ' + dr.csv + '개' : '') + (dr.images ? ' · 사진 ' + dr.images + '장' : ''));
      }
    } catch (e) {
      if (!silent) toast('동기화 실패 · 연결/URL 확인');
    } finally { S.syncing = false; updatePending(); renderCurrent(); }
  }

  async function trySyncOD(silent) {
    var allProj = projects();
    if (!allProj.length) return;
    S.syncing = true; renderCurrent();
    try {
      var all = await obsAll(), dirty = all.filter(function (r) { return r.dirty; });
      // 모든 과제를 OneDrive에 저장 (현재 과제만이 아니라 전체)
      var okAny = false, csvCount = 0, imgCount = 0;
      var phIdx = await photoIndexByGen();
      for (var pi = 0; pi < allProj.length; pi++) {
        var res = await syncOneDrive(allProj[pi], silent, all, phIdx);
        if (res.ok) { okAny = true; if (res.csv) csvCount++; imgCount += res.images || 0; }
      }
      if (!okAny) { if (!silent) toast('OneDrive 전송 실패 · 연결 상태를 확인하세요'); return; }
      await clearDirty(dirty);
      S.lastSync = Date.now(); await kvSet('lastSync', S.lastSync);
      if (!silent) toast('OneDrive 저장 완료' + (csvCount ? ' · CSV ' + csvCount + '개 과제' : '') + (imgCount ? ' · 사진 ' + imgCount + '장' : ''));
    } catch (e) {
      if (!silent) toast('OneDrive 전송 실패');
    } finally { S.syncing = false; updatePending(); renderCurrent(); }
  }
  async function pingSync() {
    var url = S.settings.syncUrl; if (!url) { toast('URL을 입력하세요'); return; }
    try { var res = await fetchT(url + (url.indexOf('?') < 0 ? '?' : '&') + 'action=ping', null, 12000); var j = await res.json(); toast(j && j.ok ? '연결 성공 ✓' : '응답 오류'); }
    catch (e) { toast('연결 실패 · URL 확인'); }
  }

  // ---------- CSV export ----------
  function traitUnit(t) {
    if (!t) return '';
    if (t.type === 'ratio') return '%';
    if (t.type === 'rating') return 'index';
    if (t.type === 'counter') return '개';
    if (t.type === 'categorical') return '항목';
    if (t.type === 'date') return '날짜';
    if (t.type === 'text') return '사용자 기입';
    return t.unit || '';
  }
  // 야장 수집 화면에 표기할 단위 — 타입 기준으로 결정(수치형만 사용자 단위 사용)
  // 비율=% · 카운터=개 · 등급·항목형·날짜형·문자형은 단위 표시 없음(이전에 저장된 수치형 단위가 남아있어도 무시)
  function headUnit(t) {
    if (!t) return '';
    if (t.type === 'numeric') return t.unit || '';
    if (t.type === 'ratio') return '%';
    if (t.type === 'counter') return '개';
    return '';
  }
  // 타입 변경 시 측정단위 정리 — 수치형 외의 타입에는 이전 수치형 단위가 남지 않도록 함
  // 비율은 % 로 저장, 그 외 비수치형(등급·카운터·항목형·날짜형·문자형)은 단위 제거
  // (반환값 유무로 데이터가 바뀌었는지 알려줘 마이그레이션에서 재사용)
  function normalizeUnit(t) {
    if (!t) return false;
    if (t.type === 'ratio') { if (t.unit !== '%') { t.unit = '%'; return true; } return false; }
    if (t.type === 'numeric') { if (t.unit === '%' || t.unit === '개') { t.unit = ''; return true; } return false; }
    // rating · counter · categorical · date · text → 단위 없음
    if (t.unit != null) { delete t.unit; return true; }
    return false;
  }
  // 형질 수집형태 이름표 — 형질 편집 화면과 같은 말을 쓴다 (CSV 저장·불러오기에 함께 사용)
  var TRAIT_TYPE_LABELS = [['numeric', '수치형'], ['ratio', '비율(%)'], ['rating', '등급'], ['counter', '카운터'], ['categorical', '항목형'], ['date', '날짜형'], ['text', '문자형']];
  function traitTypeLabel(type) { for (var i = 0; i < TRAIT_TYPE_LABELS.length; i++) if (TRAIT_TYPE_LABELS[i][0] === type) return TRAIT_TYPE_LABELS[i][1]; return '수치형'; }
  function traitTypeFromLabel(label) {
    var v = String(label == null ? '' : label).trim(); if (!v) return '';
    for (var i = 0; i < TRAIT_TYPE_LABELS.length; i++) if (TRAIT_TYPE_LABELS[i][1] === v || TRAIT_TYPE_LABELS[i][0] === v) return TRAIT_TYPE_LABELS[i][0];
    if (v.indexOf('비율') === 0) return 'ratio';
    if (v.indexOf('수치') === 0) return 'numeric';
    if (v.indexOf('등급') === 0) return 'rating';
    if (v.indexOf('카운터') === 0) return 'counter';
    if (v.indexOf('항목') === 0) return 'categorical';
    if (v.indexOf('날짜') === 0) return 'date';
    if (v.indexOf('문자') === 0) return 'text';
    return '';
  }
  function traitOfGen(g, id) { var ts = (g && g.traits) || []; for (var i = 0; i < ts.length; i++) if (ts[i].id === id) return ts[i]; return null; }
  // 과제(프로젝트) 전체 = 모든 세대를 한 파일로
  async function buildCSV(p, allObs) {
    if (p && p.lines != null && p.items) { /* project */ } else if (p && p.traits) { p = projectOf(projKeyOf(p)); }
    if (!p) return null;
    var all = allObs || await obsAll();          // 백업·내보내기는 한 번 읽은 걸 돌려 쓴다
    var genOf = {}, lineById = {}, lineOrder = {}, seq = 0;
    p.items.forEach(function (it) {
      genOf[it.g.id] = it.g;
      it.g.lines.forEach(function (l) { lineById[it.g.id + '|' + l.id] = l; lineOrder[it.g.id + '|' + l.id] = seq++; });
    });
    var recs = all.filter(function (r) { return !!genOf[r.genId]; });
    if (!recs.length) return null;
    function ord(r) { var k = lineOrder[r.genId + '|' + r.lineId]; return k == null ? 9e9 : k; }
    recs.sort(function (a, b) {
      var la = ord(a), lb = ord(b);
      if (la !== lb) return la - lb;
      if (a.indiv !== b.indiv) return a.indiv - b.indiv;
      if ((a.date || '') !== (b.date || '')) return (a.date || '') < (b.date || '') ? -1 : 1;
      return String(a.traitId) < String(b.traitId) ? -1 : 1;
    });
    var rows = [['No.', '라벨번호', '품종명/Pedigree', '세대', '반복', '개체', '조사일', '형질', '값', '단위', '형질 수집형태', '조합, 계통 선발', '개체 선발']];
    recs.forEach(function (r, i) {
      var g = genOf[r.genId], l = lineById[r.genId + '|' + r.lineId] || {}, t = traitOfGen(g, r.traitId);
      var val = (typeof r.value === 'string' && r.value.indexOf('data:image') === 0) ? '(그림)' : r.value;
      rows.push([i + 1, l.label || r.lineId, l.pedigree || '', l.gen || g.label, l.rep || '', r.indiv, r.date || '', (t ? t.name : r.traitId), val, traitUnit(t), traitTypeLabel(t ? t.type : 'numeric'), (l.selected ? 'Y' : ''), (S.indivSel[r.lineId + ':' + r.indiv] ? 'Y' : '')]);
    });
    var csv = rows.map(function (row) { return row.map(function (c) { c = (c == null ? '' : String(c)); return /[",\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c; }).join(','); }).join('\r\n');
    var used = [];
    recs.forEach(function (r) { var l = lineById[r.genId + '|' + r.lineId]; if (l && used.indexOf(l.label) < 0) used.push(l.label); });
    var first = used[0] || '', last = used[used.length - 1] || '';
    return { name: csvFileName(p), csv: csv, rows: recs.length, gens: p.items.length };
  }
  async function exportCSV() {
    var built = await buildCSV(projectOf(curProjKey()));
    if (!built) { toast('내보낼 데이터가 없습니다'); return; }
    downloadBlob(new Blob(['\uFEFF' + built.csv], { type: 'text/csv;charset=utf-8' }), built.name);
    toast('CSV ' + built.rows + '행 · 세대 ' + built.gens + '개 내보냄');
  }

  /* ==========================================================
   * 기기 백업 — 다운로드 폴더 / Crop Memo Pro / …
   *   · 과제가 폴더(과제 모음)에 묶여 있으면  Crop Memo Pro/모음폴더명/과제명/
   *   · 묶이지 않은 과제는                    Crop Memo Pro/과제명/
   *   담기는 것: 야장 CSV · 라벨목록 CSV · 사진/그림 jpg
   *   폰 브라우저는 앱이 폴더를 직접 만들 수 없어(보안 정책) 같은 폴더 구조의 ZIP 한 개로 저장한다.
   *   폴더 선택을 지원하는 브라우저(데스크톱 크롬·엣지)에서는 실제 폴더로 바로 쓴다.
   * ========================================================== */
  var BK_ROOT = 'CropMemo';
  /* ===== 백업 '일 양' 가중치 (26.11.29) =====
     퍼센트를 **파일 개수**로 세면 3MB 사진 한 장과 2KB 야장 한 개가 똑같이 한 개다.
     그래서 야장을 만드는 짧은 동안 막대가 훌쩍 뛰고, 사진을 쓰는 긴 동안 멈춘 듯 보였다.
     이제 '쓸 바이트 + 고정 몫' 으로 센다. 아래 세 값은 바이트와 같은 단위로 맞춘 어림이다. */
  var W_PROJ = 3 * 1048576;   // 과제 하나의 야장·엑셀을 만드는 몫
  var W_FILE = 256 * 1024;    // 파일 하나를 만들고 닫는 몫
  var W_SKIP = 16 * 1024;     // 이미 있는 것으로 **미리 확인된** 사진 — 읽지도 쓰지도 않는다
  /* 파일 하나의 일은 '담기(읽고 푸는 것)' 와 '폴더에 쓰기' 로 나뉜다.
     담는 동안에도 막대가 움직여야 한다 — 사진이 많은 과제는 담는 시간이 길다. */
  /* 사진 한 장의 일은 세 토막이다 — 읽기 → 풀기 → 쓰기.
     토막마다 막대가 조금씩 움직여야 '멈춘 것처럼' 보이지 않는다. */
  var W_LOAD = 0.30;          // 데이터베이스에서 읽는 몫
  var W_DEC  = 0.30;          // 데이터URL 을 푸는 몫
  //                             나머지 0.40 은 폴더에 쓰는 몫 (ZIP 이면 푸는 데 합친다)
  var W_READ = 0.25;          // 맨 앞에서 사진 목록을 읽는 몫 (사진 용량에 비례한다)
  /* 저장 폴더에 이미 무엇이 있는지 **시작할 때 한 번만** 읽는다.
     이걸 알면 (1) 퍼센트의 분모가 '정말로 할 일' 이 되고
             (2) 건너뛸 사진은 아예 읽지도 풀지도 않아 다시 백업이 훨씬 빨라진다. */
  async function scanDirFiles(dir, flat) {
    var map = {}, cnt = 0, CAP = 50000;
    async function entries(h) {
      var out = [];
      try { for await (var e of h.values()) { out.push(e); if (out.length > 8000) break; } } catch (x) {}
      return out;
    }
    async function walk(h, path, depth) {
      if (depth > 5 || cnt >= CAP) return;
      var es = await entries(h);
      for (var i = 0; i < es.length; i++) {
        if (cnt >= CAP) return;
        var e = es[i];
        if (e.kind === 'file') {
          if (flat && e.name.indexOf(BK_ROOT + '_') !== 0) continue;
          try { var f = await e.getFile(); map[path + e.name] = f.size; cnt++; } catch (x) {}
        } else if (!flat) await walk(e, path + e.name + '/', depth + 1);
      }
    }
    try {
      if (flat) await walk(dir, '', 0);
      else { var r = await dir.getDirectoryHandle(BK_ROOT); await walk(r, BK_ROOT + '/', 0); }
    } catch (e) {}
    return map;
  }
  function backupPathOf(p) { return BK_ROOT + '/' + projDirPath(p) + '/'; }
  function csvLine(row) { return row.map(function (c) { c = (c == null ? '' : String(c)); return /[",\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c; }).join(','); }
  function buildLabelCSV(p) {
    var rows = [['No.', '과제명', '세대', '라벨번호', '품종명/Pedigree', '반복', '블록', '구역', '개체수', '조합, 계통 선발']], n = 0;
    p.items.forEach(function (it) {
      var g = it.g;
      (g.lines || []).forEach(function (l) {
        rows.push([++n, projSaveName(p), l.gen || g.label, l.label, l.pedigree || '', l.rep || '', l.block || '', l.zone || '', l.indivTotal || '', l.selected ? 'Y' : '']);
      });
    });
    return n ? rows.map(csvLine).join('\r\n') : null;
  }
  function txtBytes(s) { return zipStrBytes('﻿' + s); }
  function bkSize(n) { return n > 1048576 ? (Math.round(n / 104857.6) / 10) + 'MB' : (Math.round(n / 102.4) / 10) + 'KB'; }


  /* ==========================================================
   * Excel(.xlsx) 야장 — 조사용 시트 한 장짜리 파일을 직접 만든다
   *   라이브러리 없이 ZIP + XML(SpreadsheetML)로 구성한다.
   *   A1 과제 목표(회색) / B1 과제명 · A2 경종 개요(회색) / B2 파종일·정식일
   *   5행 제목행(회색) · A~F 기본항목 · G부터 형질(단위, 조사일) · 6행부터 값
   * ========================================================== */
  function xmlEsc(s) {
    return String(s == null ? '' : s)
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }
  function colLetter(n) { var s = ''; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - m - 1) / 26; } return s; }
  // 엑셀 열 너비 계산용 — 한글·한자는 두 칸 폭으로 센다
  function xlsxTextW(v) {
    var t = String(v == null ? '' : v), n = 0;
    for (var i = 0; i < t.length; i++) n += t.charCodeAt(i) > 0x1100 ? 2 : 1;
    return n;
  }
  function xlsxSheetName(s) { return (String(s == null ? '' : s).replace(/[\[\]\*\?\/\\:]/g, ' ').replace(/\s+/g, ' ').trim() || '야장').slice(0, 31); }
  // 값이 숫자면 숫자 칸으로, 아니면 문자 칸으로 넣는다
  function xcell(ref, v, st, asText) {
    var s = st ? ' s="' + st + '"' : '';
    if (v == null || v === '') return '<c r="' + ref + '"' + s + '/>';
    var str = String(v).trim();
    if (!asText && /^-?\d+(\.\d+)?$/.test(str) && str.length < 15)
      return '<c r="' + ref + '"' + s + '><v>' + str + '</v></c>';
    return '<c r="' + ref + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>';
  }
  // 형질 머리글의 단위 자리 — 등급은 척도를, 비율·카운터는 고정 단위를 쓴다
  function xlsxTraitUnit(t) {
    if (!t) return '';
    if (t.type === 'numeric') return t.unit || '';
    if (t.type === 'ratio') return '%';
    if (t.type === 'counter') return '개';
    if (t.type === 'rating') {
      // '판독불가' 같은 보조 항목은 머리글에서 뺀다
      var sc = (t.scale || []).filter(function (x) { return String(x) !== UNREADABLE; });
      if (!sc.length) return '';
      var num = true; sc.forEach(function (x) { if (!/^\d+$/.test(String(x))) num = false; });
      return num ? (sc[0] + '~' + sc[sc.length - 1]) : sc.join('/');
    }
    return '';                        // 항목형·날짜형·문자형은 단위 없음
  }
  // 조사일 정렬용 — '6/20' · '2026-06-20' 모두 월*100+일 로 본다
  function dOrd(d) {
    var m = String(d == null ? '' : d).match(/(\d{1,4})\D+(\d{1,2})(?:\D+(\d{1,2}))?/);
    if (!m) return 99999;
    return m[3] ? (+m[2]) * 100 + (+m[3]) : (+m[1]) * 100 + (+m[2]);
  }
  // 경종 개요 — 파종일 / 정식일
  function croppingText(p) {
    var sow = '', pl = '';
    ((p && p.items) || []).forEach(function (it) { if (!sow && it.g.sowDate) sow = it.g.sowDate; if (!pl && it.g.plantDate) pl = it.g.plantDate; });
    var out = [];
    if (sow) out.push('파종일(' + sow + ')');
    if (pl) out.push('정식일(' + pl + ')');
    return out.join(' / ');
  }
  /* 과제별 마지막 조사일
   *   · 홈 화면 과제 카드에 보여 주고,
   *   · 백업·내보내기·동기화 파일 이름의 날짜로도 쓴다.
   *     (파일 이름에 '백업한 날' 을 넣으면 내용이 그대로여도 백업할 때마다 새 파일이 쌓인다)
   *   updatePending() 에서 한 번에 계산해 S.projDates 에 담아 둔다.
   */
  function mdOf(ts) { var d = new Date(ts || Date.now()); return (d.getMonth() + 1) + '/' + d.getDate(); }
  // 'M/D' 또는 'YYYY-MM-DD' 조사일 + 기록 시각 → 'YYYY-MM-DD'
  function fullDateOf(label, ts) {
    var t = new Date(ts || Date.now());
    var m = String(label == null ? '' : label).match(/^(\d{4})\D(\d{1,2})\D(\d{1,2})$/);
    if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
    var m2 = String(label == null ? '' : label).match(/^(\d{1,2})\D(\d{1,2})$/);
    if (!m2) return ymd(ts);
    var d = new Date(t.getFullYear(), +m2[1] - 1, +m2[2]);
    if (d.getTime() - t.getTime() > 60 * 86400000) d = new Date(t.getFullYear() - 1, +m2[1] - 1, +m2[2]);  // 해를 넘긴 조사일
    return ymd(d.getTime());
  }
  function refreshProjDates(all) {
    var byGen = {};
    S.gens.forEach(function (g) { byGen[g.id] = projKeyOf(g); });
    var best = {};
    (all || []).forEach(function (r) {
      var k = byGen[r.genId]; if (!k) return;
      var at = r.updatedAt || 0, b = best[k];
      if (!b || at > b.at) best[k] = { at: at, date: r.date || '' };
    });
    var out = {};
    Object.keys(best).forEach(function (k) {
      var b = best[k];
      out[k] = { has: true, label: b.date || mdOf(b.at), ymd: fullDateOf(b.date, b.at) };
    });
    // 조사 기록이 없는 과제는 마지막으로 만든 조사일(= 과제를 만들거나 고친 날)을 쓴다
    projects().forEach(function (p) {
      if (out[p.id]) return;
      var lab = '', at = 0;
      p.items.forEach(function (it) {
        var ds = it.g.surveyDates || [];
        ds.forEach(function (d) { if (!lab || dOrd(d) > dOrd(lab)) lab = d; });
      });
      out[p.id] = { has: false, label: lab || mdOf(0), ymd: fullDateOf(lab, at || Date.now()) };
    });
    S.projDates = out;
    saveProjDates();
  }
  function projDate(p) { return (S.projDates || {})[p && p.id] || null; }
  async function syncProjDates() { refreshProjDates(await obsAll()); }
  // 아직 계산되지 않은 과제가 있으면 한 번 채우고 홈을 다시 그린다
  /* 과제별 마지막 조사일 중 **빠진 것만** 채운다.
     예전에는 기록 전체를 훑었다. 이제 updatedAt 색인을 **최신부터 거꾸로** 훑어,
     빠진 과제를 모두 찾으면 바로 멈춘다. 최근에 쓴 과제는 몇 건만 보면 나온다.
     오래 걸리지 않도록 2만 건까지만 보고, 그래도 못 찾은 과제는 조사일 목록에서 가져온다. */
  var PD_SCAN_MAX = 20000;
  function ensureProjDates() {
    if (S._pdBusy) return;
    var miss = projects().filter(function (p) { return !(S.projDates || {})[p.id]; });
    if (!miss.length) return;
    S._pdBusy = 1;
    var wantGen = {}, left = {};
    miss.forEach(function (p) {
      left[p.id] = 1;
      p.items.forEach(function (it) { wantGen[it.g.id] = p.id; });
    });
    var found = {}, seen = 0;
    var done = function () {
      if (!S.projDates) S.projDates = {};
      miss.forEach(function (p) {
        if (S.projDates[p.id]) return;
        var f = found[p.id];
        if (f) { S.projDates[p.id] = { has: true, label: f.date || mdOf(f.at), ymd: fullDateOf(f.date, f.at) }; return; }
        var d2 = '';
        p.items.forEach(function (it) { (it.g.surveyDates || []).forEach(function (d) { if (!d2 || dOrd(d) > dOrd(d2)) d2 = d; }); });
        S.projDates[p.id] = { has: false, label: d2 || mdOf(0), ymd: fullDateOf(d2, Date.now()) };
      });
      saveProjDates();
      S._pdBusy = 0;
      if (S.view === 'home') renderHome();
    };
    try {
      var rq = os('obs', 'readonly').index('updatedAt').openCursor(null, 'prev');
      rq.onsuccess = function (e) {
        var cu = e.target.result;
        if (!cu) { done(); return; }
        var v = cu.value, pk = wantGen[v.genId];
        if (pk && left[pk] && !found[pk]) {
          found[pk] = { at: v.updatedAt || 0, date: v.date || '' };
          delete left[pk];
          if (!Object.keys(left).length) { done(); return; }
        }
        if (++seen >= PD_SCAN_MAX) { done(); return; }
        cu.continue();
      };
      rq.onerror = function () { done(); };
    } catch (e) { done(); }
  }
  // 파일 이름에 넣을 날짜 — 그 과제의 마지막 조사일
  function projStamp(p) { var d = projDate(p); return (d && d.ymd) || ymd(); }

  // 야장 CSV — 롱포맷(통계 분석용). 엑셀 야장과 같은 이름 규칙을 쓴다.
  function csvFileName(p, stamp) {
    var gn = projGroupName(p);
    return (gn ? gn + '_' : '') + safeName(projSaveName(p)) + '_야장(통계 분석용)_' + projStamp(p) + '.csv';
  }
  function labelCsvName(p, stamp) {
    var gn = projGroupName(p);
    return (gn ? gn + '_' : '') + safeName(projSaveName(p)) + '_라벨목록_' + projStamp(p) + '.csv';
  }
  function xlsxFileName(p, stamp) {
    var gn = projGroupName(p);
    return (gn ? gn + '_' : '') + safeName(projSaveName(p)) + '_야장(사용자 조사용)_' + projStamp(p) + '.xlsx';
  }

  var XLSX_STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
      '<font><sz val="9.5"/><name val="맑은 고딕"/><family val="2"/></font>' +
      '<font><b/><sz val="9.5"/><name val="맑은 고딕"/><family val="2"/></font>' +
    '</fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFBFBFBF"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left style="thin"><color rgb="FFB0B0B0"/></left><right style="thin"><color rgb="FFB0B0B0"/></right>' +
      '<top style="thin"><color rgb="FFB0B0B0"/></top><bottom style="thin"><color rgb="FFB0B0B0"/></bottom><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="6">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  // 시트 한 장짜리 xlsx 를 바이트로 만든다
  function makeXlsxBytes(o) {
    var now = o.mtime || Date.now();
    function f(name, str) { return { name: name, data: zipStrBytes(str), mtime: now }; }
    var nm = xlsxSheetName(o.sheetName);
    var sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
      '<dimension ref="' + o.dim + '"/>' +
      '<sheetViews><sheetView tabSelected="1" workbookViewId="0">' +
        '<pane xSplit="6" ySplit="5" topLeftCell="G6" activePane="bottomRight" state="frozen"/>' +
        '<selection pane="bottomRight" activeCell="G6" sqref="G6"/>' +
      '</sheetView></sheetViews>' +
      '<sheetFormatPr defaultRowHeight="15"/>' + (o.cols || '') +
      '<sheetData>' + o.rows + '</sheetData>' + (o.merges || '') +
      '<pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>' +
      '<pageSetup orientation="landscape" paperSize="9" fitToWidth="1" fitToHeight="0"/>' +
      '</worksheet>';
    var wb = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="' + xmlEsc(nm) + '" sheetId="1" r:id="rId1"/></sheets>' +
      '<definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">' + xmlEsc("'" + nm.replace(/'/g, "''") + "'!$5:$5") + '</definedName></definedNames>' +
      '</workbook>';
    return makeZip([
      f('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>'),
      f('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>'),
      f('xl/workbook.xml', wb),
      f('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>'),
      f('xl/styles.xml', XLSX_STYLES),
      f('xl/worksheets/sheet1.xml', sheet)
    ]);
  }

  var XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  var XLSX_MAX_ROWS = 30000;
  // 과제 하나를 조사용 엑셀 야장으로 만든다 → { name, data, rows, cols }
  async function buildXLSX(p, allObs) {
    if (p && p.lines != null && p.items) { /* project */ } else if (p && p.traits) { p = projectOf(projKeyOf(p)); }
    if (!p || !p.items || !p.items.length) return null;
    var all = allObs || await obsAll();          // 백업·내보내기는 한 번 읽은 걸 돌려 쓴다
    var genOf = {}; p.items.forEach(function (it) { genOf[it.g.id] = it.g; });
    var recs = all.filter(function (r) { return !!genOf[r.genId]; });

    // 형질 열 — 세대 순서대로 모으고, 이름이 같으면 한 열로 합친다
    var tOrder = [], tMap = {}, idName = {};
    p.items.forEach(function (it) {
      (it.g.traits || []).forEach(function (t) {
        idName[it.g.id + '|' + t.id] = t.name;
        if (!tMap[t.name]) { tMap[t.name] = { name: t.name, unit: xlsxTraitUnit(t), type: t.type, dates: [] }; tOrder.push(tMap[t.name]); }
        else if (!tMap[t.name].unit) tMap[t.name].unit = xlsxTraitUnit(t);
      });
    });
    // 값 색인 + 형질별 실제 조사일
    var vmap = {};
    recs.forEach(function (r) {
      var nm = idName[r.genId + '|' + r.traitId]; if (!nm || !tMap[nm]) return;
      var d = r.date || '';
      if (tMap[nm].dates.indexOf(d) < 0) tMap[nm].dates.push(d);
      var v = r.value;
      if (typeof v === 'string' && v.indexOf('data:image') === 0) v = '(그림)';
      vmap[r.genId + '|' + r.lineId + '|' + r.indiv + '|' + nm + '|' + d] = v;
    });
    var planned = [];
    p.items.forEach(function (it) { (it.g.surveyDates || []).forEach(function (d) { if (planned.indexOf(d) < 0) planned.push(d); }); });
    planned.sort(function (a, b) { return dOrd(a) - dOrd(b); });
    tOrder.forEach(function (t) {
      if (!t.dates.length) t.dates = planned.length ? planned.slice(-1) : [''];   // 아직 값이 없으면 조사일 한 칸만
      t.dates.sort(function (a, b) { return dOrd(a) - dOrd(b); });
    });
    // 열 목록 (형질 → 조사일 순)
    var cols = [];
    tOrder.forEach(function (t) {
      t.dates.forEach(function (d) {
        cols.push({ name: t.name, date: d, text: t.type === 'text', wide: 0, head: t.name + (t.unit ? '(' + t.unit + (d ? ', ' + d : '') + ')' : (d ? '(' + d + ')' : '')) });
      });
    });
    var nCol = 6 + cols.length;

    // ---- 시트 만들기 ----
    var head = ['No.', '라벨번호', '품종명/Pedigree', '세대', '반복', '개체'];
    var out = [];
    // 1행 · 2행 — 과제 목표 / 경종 개요
    out.push('<row r="1" ht="20" customHeight="1">' + xcell('A1', '과제 목표', 1, true) + xcell('B1', projSaveName(p), 2, true) + '</row>');
    out.push('<row r="2" ht="34" customHeight="1">' + xcell('A2', '경종 개요', 1, true) + xcell('B2', croppingText(p), 2, true) + '</row>');
    // 5행 — 제목행
    var h5 = '';
    head.concat(cols.map(function (c) { return c.head; })).forEach(function (t, i) { h5 += xcell(colLetter(i + 1) + '5', t, 3, true); });
    out.push('<row r="5" ht="34" customHeight="1">' + h5 + '</row>');
    // 6행부터 — 라벨 × 개체
    var r = 6, no = 0, capped = false;
    for (var gi = 0; gi < p.items.length && !capped; gi++) {
      var g = p.items[gi].g;
      for (var li = 0; li < g.lines.length && !capped; li++) {
        var l = g.lines[li], nInd = Math.max(1, l.indivTotal || 1);
        for (var k = 1; k <= nInd; k++) {
          if (r - 6 >= XLSX_MAX_ROWS) { capped = true; break; }
          no++;
          var cells =
            xcell('A' + r, no, 4) + xcell('B' + r, l.label, 4, true) + xcell('C' + r, l.pedigree || '', 5, true) +
            xcell('D' + r, l.gen || g.label, 4, true) + xcell('E' + r, l.rep || '', 4) + xcell('F' + r, k, 4);
          for (var ci = 0; ci < cols.length; ci++) {
            var c = cols[ci];
            var v = vmap[g.id + '|' + l.id + '|' + k + '|' + c.name + '|' + c.date];
            if (v === undefined && c.date) v = vmap[g.id + '|' + l.id + '|' + k + '|' + c.name + '|'];   // 조사일 없이 저장된 값
            if (c.text) { if (v != null && v !== '') c.wide = Math.max(c.wide, xlsxTextW(v)); cells += xcell(colLetter(7 + ci) + r, v == null ? '' : v, 5, true); }
            else cells += xcell(colLetter(7 + ci) + r, v == null ? '' : v, 4);
          }
          out.push('<row r="' + r + '">' + cells + '</row>');
          r++;
        }
      }
      if (gi % 3 === 2) await bkYield();
    }

    // 열 너비 · 병합
    var pedW = 12;
    p.items.forEach(function (it) { it.g.lines.forEach(function (l) { if (l.pedigree) pedW = Math.max(pedW, xlsxTextW(l.pedigree)); }); });
    var cw = '<cols><col min="1" max="1" width="10.5" customWidth="1"/><col min="2" max="2" width="12" customWidth="1"/>' +
      '<col min="3" max="3" width="' + Math.min(40, Math.max(18, pedW + 2)) + '" customWidth="1"/><col min="4" max="4" width="7" customWidth="1"/>' +
      '<col min="5" max="5" width="6" customWidth="1"/><col min="6" max="6" width="6" customWidth="1"/>' +
      cols.map(function (c, ci) {
        // 문자형(비고 등)은 적어 넣은 글이 잘리지 않게 칸 폭을 내용에 맞춘다
        var w = c.text ? Math.min(60, Math.max(18, c.wide + 2)) : 13.5;
        return '<col min="' + (7 + ci) + '" max="' + (7 + ci) + '" width="' + w + '" customWidth="1"/>';
      }).join('') + '</cols>';
    var mergeEnd = colLetter(Math.min(10, nCol));
    var merges = '<mergeCells count="2"><mergeCell ref="B1:F1"/><mergeCell ref="B2:' + mergeEnd + '2"/></mergeCells>';

    var data = makeXlsxBytes({
      sheetName: projSaveName(p), rows: out.join(''), cols: cw, merges: merges,
      dim: 'A1:' + colLetter(nCol) + Math.max(6, r - 1)
    });
    return { name: xlsxFileName(p), data: data, rows: r - 6, cols: cols.length, capped: capped };
  }

  async function buildBackupFiles(onStep, sink, pre, flat) {
    cleanFolders();
    // 조사기록과 사진 목록은 **딱 한 번만** 읽어 과제마다 돌려 쓴다.
    // 예전에는 과제마다 buildCSV·buildXLSX·collectProjImages 가 각각 전체를 다시 읽어
    // 과제 수 × 3 번 훑었다(사진은 세대 수만큼 또 훑었다). 과제가 10개면 30번이다.
    if (onStep) onStep('자료를 읽는 중…', 0.02);
    var allObs = await obsAll();
    refreshProjDates(allObs);              // 파일 이름에 넣을 '마지막 조사일' 을 최신으로
    var ps = projects();
    if (!ps.length) return null;
    /* 사진 목록 읽기는 사진이 많으면 몇 초가 걸린다. 그동안 막대가 0% 에 멈춰 있지 않도록
       **읽으면서 어림한 전체 일 양**으로 막대를 움직인다. 다 읽고 나면 정확한 값으로 바꾼다. */
    var hasObs0 = {};
    allObs.forEach(function (r) { hasObs0[r.genId] = 1; });
    var sheetOf = {}, baseCost = 0, baseSheet = 0;
    ps.forEach(function (p) {
      var any = false;
      p.items.forEach(function (it) { if (hasObs0[it.g.id]) any = true; });
      var ns = 1 + (any ? 2 : 0);
      sheetOf[p.id] = ns; baseSheet += ns; baseCost += W_PROJ + ns * W_FILE;
    });
    var nPh = await photoCount();
    /* 저장 폴더를 미리 훑어 두었으면, 그 안에 든 용량으로 '얼마나 건너뛰게 될지' 를 미리 가늠한다.
       그래야 다시 백업할 때 사진 목록을 읽는 동안에도 막대가 제대로 올라간다. */
    var preBytes = 0;
    if (pre) Object.keys(pre).forEach(function (k) { preBytes += pre[k]; });
    if (BKP) { bkTotals(nPh, baseSheet, ps.length, baseCost + nPh * W_FILE, 0); bkSetWhat('', '조사값·사진 목록 읽는 중'); }
    var phIdx = await photoIndexByGen(function (seen, sum) {
      if (S.bkAbort) return false;                     // 중단 — 읽기를 그 자리에서 끊는다
      if (!BKP || !nPh) return;
      var est = sum / seen * nPh;                                   // 아직 다 못 읽었으니 어림한다
      var skipR = est > 0 ? Math.min(1, preBytes / est) : 0;
      BKP.totCost = baseCost + W_READ * est + (1 - skipR) * (est + nPh * W_FILE) + skipR * nPh * W_SKIP;
      BKP.cost = W_READ * sum;
      bkSetWhat(seen + ' / ' + nPh + '장');
    });
    bkAbortCheck();                                    // 읽다가 끊겼으면 여기서 멈춘다
    /* 막대가 고르게 움직이도록 **만들기 전에 전체 개수를 센다.**
       사진 수는 phIdx 로 바로 알 수 있고, 야장은 과제마다 라벨목록 1개 +
       조사값이 있으면 CSV·엑셀 2개가 더 생긴다. */
    var totPhoto = 0, totSheet = 0, totCost = 0, readCost = 0, skipOf = {};
    ps.forEach(function (p) {
      var pdir = backupPathOf(p), nSheet = sheetOf[p.id];
      totSheet += nSheet;
      totCost += W_PROJ + nSheet * W_FILE;
      /* 사진은 **본문을 읽기 전에** 이름·크기만으로 목록을 세우고,
         미리 훑어 둔 폴더 목록에 같은 이름·같은 크기가 있으면 '건너뜀' 으로 정해 둔다. */
      var plan = planProjImages(p, allObs, phIdx), sk = {};
      plan.forEach(function (e) {
        totPhoto++;
        readCost += W_READ * e.bytes;                // 목록을 읽느라 이미 한 일
        var path = pdir + '사진/' + e.name;
        var key = flat ? flatBackupName(path) : path;
        if (pre && e.bytes > 0 && pre[key] === e.bytes) { sk[e.name] = 1; totCost += W_SKIP; }
        else totCost += W_FILE + e.bytes;
      });
      skipOf[p.id] = sk;
    });
    var tailCost = sink ? 0 : Math.round((totCost + readCost) * 0.10);   // ZIP 으로 묶는 몫
    if (BKP) { BKP.cost = readCost; bkTotals(totPhoto, totSheet, ps.length, totCost + readCost + tailCost, tailCost); }
    var stamp = ymd(), files = [], summary = [], nCsv = 0, nImg = 0, bytes = 0, nFiles = 0;
    for (var i = 0; i < ps.length; i++) {
      bkAbortCheck();
      var p = ps[i], dir = backupPathOf(p), skipSet = skipOf[p.id] || {};
      bkSetWhat('야장·라벨목록 만드는 중', p.name, i + 1);
      if (onStep && !BKP) onStep('자료 모으는 중 · 과제 ' + (i + 1) + '/' + ps.length + '\n' + p.name, (i / ps.length) * 0.85);
      await bkYield();
      var now = Date.now();
      bkWork(W_PROJ);                                // 야장·엑셀 만드는 몫
      // 파일 하나를 담을 때마다 '담는 몫' 을 더하고, 쓰는 몫은 파일에 적어 두었다가 폴더에 쓸 때 더한다
      // 야장·라벨은 한 번에 만들어지므로 '읽기+풀기' 몫을 한꺼번에 더한다
      var pick = function (f, cost) { bkCount(false); f.wCost = sink ? cost * (1 - W_LOAD - W_DEC) : 0; bkWork(sink ? cost * (W_LOAD + W_DEC) : cost); return f; };
      var built = await buildCSV(p, allObs);
      if (built) { files.push(pick({ name: dir + csvFileName(p, stamp), data: txtBytes(built.csv), mtime: now }, W_FILE + built.csv.length)); nCsv++; }
      var xl = await buildXLSX(p, allObs);
      if (xl) { files.push(pick({ name: dir + xlsxFileName(p, stamp), data: xl.data, mtime: now }, W_FILE + xl.data.length)); nCsv++; }
      var lab = buildLabelCSV(p);
      if (lab) { files.push(pick({ name: dir + labelCsvName(p, stamp), data: txtBytes(lab), mtime: now }, W_FILE + lab.length)); nCsv++; }
      bkPaint();
      // 사진은 **읽을 때마다** 세어 준다 — 한 과제의 사진을 다 읽을 때까지 막대가 멈춰 있지 않도록
      var nRead = 0;
      var imgs = await collectProjImages(p, allObs, phIdx, skipSet, function (e0) {
        bkAbortCheck();                                // 읽는 동안에도 중단이 바로 먹는다
        if (e0.skip) { bkCount(true, 1, true); bkWork(W_SKIP); }
        else bkWork(W_LOAD * (W_FILE + e0.bytes));
        if ((++nRead % 10) === 0) { bkSetWhat('사진 읽는 중 · ' + nRead + '장'); }
      }), nHeavy = 0;
      for (var j = 0; j < imgs.length; j++) {
        if (imgs[j].skip) {                            // 이미 폴더에 있는 사진 — 읽지도 쓰지도 않는다 (셈은 읽을 때 끝났다)
          files.push({ name: dir + '사진/' + imgs[j].name, data: null, mtime: imgs[j].ts, photo: true, skip: true, wCost: 0 });
          nImg++;
          continue;
        }
        try {
          var bb = dataURLtoBytes(imgs[j].url), cost = W_FILE + bb.length;
          var f2 = { name: dir + '사진/' + imgs[j].name, data: bb, mtime: imgs[j].ts, photo: true };
          f2.wCost = sink ? cost * (1 - W_LOAD - W_DEC) : 0;
          bkCount(true); bkWork(sink ? cost * W_DEC : cost * (1 - W_LOAD));
          files.push(f2); nImg++;
        } catch (e) {}
        imgs[j].url = null;   // 데이터URL 원본은 바로 놓아준다(메모리 절약)
        // 사진이 많은 과제에서 화면이 멈춘 것처럼 보이지 않게 가끔 숨을 돌린다
        nHeavy++;
        bkAbortCheck();                                // 사진 한 장마다 본다
        if ((nHeavy % 10) === 0) bkSetWhat('사진 담는 중 · ' + (j + 1) + ' / ' + imgs.length + '장');
        await bkBreathe();
      }
      if (sink) {                                   // 폴더 저장 — 과제 하나를 다 쓰고 메모리를 비운다
        files.forEach(function (f) { bytes += (f.data ? f.data.length : 0); });
        await sink(files, i, ps.length);
        nFiles += files.length; files = [];
      }
      summary.push('· ' + dir + '\r\n    야장 ' + (built ? built.rows : 0) + '행 · 라벨 ' + p.lines + '개 · 사진 ' + imgs.length + '장');
    }
    if (!sink) files.forEach(function (f) { bytes += (f.data ? f.data.length : 0); });
    var total = sink ? nFiles + 1 : files.length + 1;
    var info = 'Crop Memo Pro 기기 백업\r\n백업 일시: ' + new Date().toLocaleString('ko-KR') +
      '\r\n과제 ' + ps.length + '개 · 파일 ' + total + '개 · ' + bkSize(bytes) +
      '\r\n\r\n[폴더 구조]\r\n' + summary.join('\r\n') +
      '\r\n\r\n야장(통계 분석용).csv 는 UTF-8(BOM) 롱포맷이라 엑셀·통계 프로그램에서 바로 읽힙니다.\r\n야장(사용자 조사용).xlsx 는 형질을 조사일 순서로 가로로 편 조사용 표입니다.\r\n';
    var infoFile = { name: BK_ROOT + '/백업정보.txt', data: txtBytes(info), mtime: Date.now() };
    if (sink) { await sink([infoFile], ps.length, ps.length); nFiles++; }
    else files.unshift(infoFile);
    return { files: files, projects: ps.length, csv: nCsv, img: nImg, bytes: bytes, stamp: stamp, count: sink ? nFiles : files.length };
  }

  // ----- (선택) 실제 폴더로 쓰기 — File System Access API 지원 브라우저 -----
  // 폴더를 골라 저장할 수 있는 환경인지 (데스크톱 크롬·엣지 + 안드로이드 크롬 132 이상)
  function fsaSupported() {
    return typeof window.showDirectoryPicker === 'function' && window.isSecureContext && !window.CM_NATIVE;
  }
  // 고른 폴더 안에 하위 폴더를 만들 수 있는지 미리 확인.
  // 안드로이드는 폴더 만들기가 막혀 있는 경우가 많아(NotAllowedError) 그때는 '평면 저장'으로 넘어간다.
  var BK_SUBDIR_ERR = '';
  async function backupSubdirOK(dir) {
    BK_SUBDIR_ERR = '';
    try { await dir.getDirectoryHandle(BK_ROOT, { create: true }); return true; }
    catch (e) { BK_SUBDIR_ERR = (e && e.name) || '오류'; return false; }
  }
  // 폴더를 못 만드는 기기용 — 폴더 경로를 파일명 앞에 붙여 한 폴더에 나란히 저장한다
  //   CropMemo/26 고추 시험/26년 고추 시교/26 고추 시험_26년 고추 시교_야장(통계 분석용)_2026-08-08.csv
  //   → CropMemo_26 고추 시험_26년 고추 시교_야장(통계 분석용)_2026-08-08.csv  (겹치는 폴더명은 한 번만)
  function flatBackupName(path) {
    var segs = path.split('/'), file = segs.pop(), dirs = segs.slice(1);   // 맨 앞 CropMemo 는 접두어로 다시 붙인다
    dirs.forEach(function (d) { if (file.indexOf(d + '_') === 0) file = file.slice(d.length + 1); });
    return BK_ROOT + '_' + (dirs.length ? dirs.join('_') + '_' : '') + file;
  }
  // 폴더 핸들의 쓰기 권한 상태 — 'granted' / 'prompt' / 'denied'
  async function dirPerm(h, ask) {
    try {
      var q = await h.queryPermission({ mode: 'readwrite' });
      if (q !== 'granted' && ask) q = await h.requestPermission({ mode: 'readwrite' });
      return q;
    } catch (e) { return 'denied'; }
  }
  // 기억해 둔 폴더가 아직 기기에 남아 있는지 확인한다.
  // 폴더를 지웠으면 핸들은 남아 있어도 InvalidStateError/NotFoundError 가 난다.
  async function dirAlive(h) {
    try {
      var it = (typeof h.values === 'function') ? h.values() : h.entries();
      await it.next();          // 한 항목만 읽어 본다 (비어 있어도 예외는 나지 않는다)
      return true;
    } catch (e) { return false; }
  }
  /* pick 을 주면 **이미 띄워 둔 폴더 선택창**의 결과를 쓴다.
     브라우저는 폴더 선택창을 '사용자가 방금 누른 결과' 로만 열어 준다. 여기서 kvGet 같은 것을
     먼저 기다리면 그 자격이 풀려 NotAllowedError 로 거절당했다 — 눌러도 아무 일이 없어 보인 까닭이다.
     그래서 누른 자리(startBackup)에서 먼저 열고, 그 약속만 여기로 넘긴다. */
  async function getBackupDir(forcePick, pick) {
    var h = null;
    if (pick) { h = await pick; try { await kvSet('backupDir', h); } catch (e) {} S._bkDirReady = true; return h; }
    if (!forcePick) { try { h = await kvGet('backupDir'); } catch (e) { h = null; } }
    if (h && (await dirPerm(h, true)) !== 'granted') h = null;
    if (h && !(await dirAlive(h))) { h = null; try { await kvSet('backupDir', null); } catch (e) {} }   // 지워진 폴더 → 다시 고르게 한다
    if (!h) {
      h = await window.showDirectoryPicker({ id: 'cmpro-backup', mode: 'readwrite', startIn: 'downloads' });
      try { await kvSet('backupDir', h); } catch (e) {}
    }
    return h;
  }
  // 이미 같은 이름·같은 크기로 저장돼 있는 사진인지 확인 (같으면 다시 쓰지 않는다)
  async function sameFileExists(dir, name, size) {
    try {
      var fh = await dir.getFileHandle(name);        // create 안 함 — 없으면 예외
      var f = await fh.getFile();
      return f && f.size === size;
    } catch (e) { return false; }
  }
  function makeDirWriter(root, flat) {
    var cache = {}, skipped = 0, written = 0;
    async function dirFor(path) {
      if (cache[path]) return cache[path];
      var h = root, segs = path.split('/').filter(Boolean);
      for (var i = 0; i < segs.length; i++) h = await h.getDirectoryHandle(segs[i], { create: true });
      cache[path] = h; return h;
    }
    return {
      skipped: function () { return skipped; },
      written: function () { return written; },
      write: async function (files, onStep) {
        for (var i = 0; i < files.length; i++) {
          bkAbortCheck();                              // 파일마다 본다 — 중단을 누르면 바로 멈춘다
          var f = files[i], d, nm;
          // 건너뛰는 파일은 할 일이 없으니 폴더를 찾거나 숨 돌릴 것도 없다
          if (f.skip) { skipped++; await bkBreathe(); continue; }
          await bkBreathe();                           // 화면이 숨 쉴 틈 (개수가 아니라 시간으로 센다)
          if (flat) { d = root; nm = flatBackupName(f.name); }
          else {
            var k = f.name.lastIndexOf('/');
            d = await dirFor(k < 0 ? '' : f.name.slice(0, k)); nm = k < 0 ? f.name : f.name.slice(k + 1);
          }
          // (미리 훑지 못한 경우를 위한 대비) 같은 이름·같은 크기면 다시 쓰지 않는다
          // (분모는 이 파일을 '쓴다' 고 치고 잡았으므로, 건너뛰어도 그만큼 채워 준다)
          if (f.photo && await sameFileExists(d, nm, f.data.length)) { skipped++; bkWork(f.wCost || 0); f.data = null; continue; }
          var fh = await d.getFileHandle(nm, { create: true });
          var w = await fh.createWritable();
          await w.write(f.data); await w.close();
          written++;
          bkAbortCheck();                              // 한 파일을 쓰고 난 직후에도 본다
          bkWork(f.wCost || 0);
          f.data = null;                               // 쓴 자료는 바로 놓아준다
          if ((written % 3) === 0) bkSetWhat((flat ? '폴더에 파일 저장 중 · ' : '폴더에 저장 중 · ') + written + '개');
          if (onStep && !BKP && (written % 3 === 0)) onStep((flat ? '폴더에 파일 저장 중 ' : '폴더에 저장 중 ') + written + '개', 0.9);
        }
      }
    };
  }

  // ----- 진행 표시 -----
  /* ===== 기기 백업 진행 화면 (26.11.27) =====
     예전에는 막대가 **과제 번호**로만 움직였다. 과제가 5개면 다섯 번만 뛰고,
     사진이 많은 과제에서는 한 칸에 오래 멈춰 있었다. 폴더 저장 단계는 90%에 붙박이였다.
     이제 **파일 한 개를 쓸 때마다** 차오르고, 사진·야장·과제 수를 함께 보여 준다. */
  /* ===== 기다리는 동안 보여 주는 기능 소개 (26.11.28) =====
     백업·내보내기·불러오기처럼 오래 걸리는 화면의 빈 자리에 띄운다.
     · 3초를 넘길 때부터 (금방 끝나는 일에서 한 장 깜빡이면 어수선하다)
     · 5초마다 저절로 넘어가고, 손가락으로 좌우로 밀어도 넘어간다
     · 순서는 열 때마다 섞는다 — 늘 같은 것만 보지 않도록 */
  var TIP_CAT = { '조사': 'var(--green)', '분석': '#2f6fb0', '설정': 'var(--amber)', '백업': '#2E7D5B', '불러오기': '#8E7CC3' };
  var TIPS = [
    ['조사', '개체는 좌우로, 라벨번호는 위아래로', '야장 수집 화면에서 손가락으로 밀면 단추를 찾지 않아도 다음 개체·다음 라벨번호로 넘어갑니다.'],
    ['조사', '빠진 칸 찾기', '세대막대의 <b>168/180</b> 을 누르면 이번 조사일에 값이 없는 개체만 모아 보여 줍니다. 줄을 누르면 그 개체로 바로 갑니다.'],
    ['조사', '잘못 눌렀을 때', '이미 값이 있는 칸을 덮어쓰면 아래에 <b>되돌리기</b> 가 함께 뜹니다. 마지막 10번까지 되돌릴 수 있습니다.'],
    ['조사', '라벨을 찍어서 읽기', '라벨번호 옆 <b>스캔</b> 으로 인쇄된 라벨을 촬영하면 글자를 읽어 채워 줍니다. 인터넷이 없어도 됩니다.'],
    ['조사', '세대를 이어서', '한 과제에 F1·F3 이 같이 있어도 <b>한 목록</b> 으로 이어집니다. 세대가 바뀌는 자리에서는 같은 이름의 형질을 알아서 이어 줍니다.'],
    ['조사', '선발 표시', '필드맵에서 <b>큰별</b> 은 계통 선발, <b>작은별</b> 은 개체 선발입니다. <b>선발만 보기</b> 로 고른 것만 추려 봅니다.'],
    ['조사', '형질 순서 바꾸기', '형질 수정에서 왼쪽 <b>점 여섯 개</b> 손잡이를 잡고 끌면 순서가 바뀝니다. 자주 쓰는 형질을 위로 올려 두세요.'],
    ['분석', '분산분석·유전력까지', '분석 → 요약·통계에서 평균·CV% 와 함께 <b>F·p 값, 유전력 H², Tukey 평균분리</b> 까지 바로 나옵니다.'],
    ['분석', 'AUDPC', '같은 형질을 여러 날 조사했다면 <b>병 진전 곡선 아래 면적</b> 을 구해 줍니다. 개체별·라벨번호 평균 중에 고를 수 있습니다.'],
    ['분석', '보고 싶은 계통만', '<b>분석 대상 → 일부 선택</b> 에서 라벨번호를 탭하거나 쓸어서 고르면, 그 계통만으로 통계와 그래프를 다시 냅니다.'],
    ['분석', '그래프는 논문용으로', '히스토그램·박스플롯·산점도를 <b>흰 배경·검은 축</b> 으로 저장합니다. 화면을 어둡게 쓰셔도 저장본은 흰 배경입니다.'],
    ['분석', '여러 장을 한 페이지에', '그래프를 <b>담아 두었다가</b> A·B·C 라벨을 붙여 한 페이지로 배치해 내보낼 수 있습니다.'],
    ['설정', '눈이 덜 부시게', '설정 → 기기 설정 → <b>화면 색</b> 에서 <b>자동</b> 을 고르면 휴대폰 설정을 따라 저절로 어두워집니다.'],
    ['설정', '사진이 공간을 많이 먹을 때', '설정 → <b>사진 용량 관리</b> 에서 과제별 용량을 보고, <b>이미 백업했거나 보낸 사진만</b> 골라 지울 수 있습니다.'],
    ['설정', '사진 화질', '기본은 <b>원본</b>(한 장 2~5MB) 입니다. 공간이 빠듯하면 <b>저화질</b>(약 520KB) 로 바꿔도 조사에는 충분합니다.'],
    ['설정', '구글 드라이브·OneDrive', '설정에서 동기화를 켜면 야장 CSV·엑셀·사진이 과제 폴더 그대로 올라갑니다. 오프라인이면 모아 두었다가 연결될 때 보냅니다.'],
    ['백업', '파일 이름의 날짜', '백업 파일 이름의 날짜는 백업한 날이 아니라 <b>그 과제의 마지막 조사일</b> 입니다. 같은 내용이면 덮어써서 중복이 쌓이지 않습니다.'],
    ['백업', '두 가지 야장', '<b>야장(통계 분석용).csv</b> 는 R·SPSS 에서 바로 읽히는 롱포맷, <b>야장(사용자 조사용).xlsx</b> 는 종이 야장처럼 생긴 가로 표입니다.'],
    ['백업', '폴더를 한 번만 고르면', '저장할 폴더를 한 번 고르면 다음부터는 바로 그 폴더에 저장합니다. 이미 있는 사진은 건너뛰어 더 빨라집니다.'],
    ['백업', '하루 한 번 저절로', '저장 폴더를 정해 두면 그날 처음 앱을 열 때 <b>조용히 백업</b> 하고 홈에 \'오늘 백업됨\' 만 보여 줍니다.'],
    ['불러오기', '엑셀로 라벨 한 번에', '과제 수정 → <b>일괄등록</b> 에서 엑셀·CSV·PDF·<b>종이 표 사진</b> 으로 라벨번호와 개체수를 한 번에 채울 수 있습니다.'],
    ['불러오기', '백업에서 되살리기', '홈 → <b>불러오기</b> 로 백업 ZIP·폴더·CSV 에서 과제를 그대로 되살립니다. 기기를 바꿔도 이어서 쓸 수 있습니다.']
  ];
  var TIP = null;
  function tipStart() {
    tipStop();
    var order = [], i;
    for (i = 0; i < TIPS.length; i++) order.push(i);
    for (i = order.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = order[i]; order[i] = order[j]; order[j] = t; }
    TIP = { order: order, at: 0, shown: false };
    TIP.timer = setInterval(function () {
      if (!$('tipSlot')) { tipStop(); return; }
      if (!TIP.shown) { TIP.shown = true; tipPaint(true); return; }   // 3초 뒤 첫 장
      tipPaint(false, 1);
    }, 3000);
    // 첫 장 뒤로는 5초마다
    TIP.timer2 = null;
  }
  function tipStop() {
    if (!TIP) return;
    clearInterval(TIP.timer); clearInterval(TIP.timer2);
    TIP = null;
  }
  function tipPaint(first, step) {
    var slot = $('tipSlot'); if (!slot || !TIP) return;
    if (step) TIP.at = (TIP.at + step + TIP.order.length) % TIP.order.length;
    var t = TIPS[TIP.order[TIP.at]];
    slot.innerHTML =
      '<div class="tiphd"><span>앱 기능 안내</span><i class="ln"></i><span class="rt">좌우로 밀어 보세요</span></div>' +
      '<div class="tipc">' +
        '<span class="cat" style="background:' + (TIP_CAT[t[0]] || 'var(--green)') + '">' + esc(t[0]) + '</span>' +
        '<div class="ti">' + esc(t[1]) + '</div>' +
        '<div class="bd">' + t[2] + '</div>' +
      '</div>' +
      '<div class="tipdots">' + [0,1,2,3,4].map(function (_, k) { return '<i class="' + (k === (TIP.at % 5) ? 'on' : '') + '"></i>'; }).join('') + '</div>';
    if (first) {
      attachTipSwipe(slot);
      clearInterval(TIP.timer);
      TIP.timer2 = setInterval(function () {
        if (!$('tipSlot')) { tipStop(); return; }
        tipPaint(false, 1);
      }, 5000);
    }
  }
  // 손가락으로 좌우로 밀어 넘기기 (가이드와 같은 방식 — pointerup 만 보면 폰에서 안 먹는다)
  function attachTipSwipe(el) {
    if (el._sw) return; el._sw = 1;
    el.style.touchAction = 'pan-y';
    var x0 = null, y0 = null, dir = null, t0 = 0;
    function start(x, y) { x0 = x; y0 = y; dir = null; t0 = Date.now(); }
    function move(x, y, e) {
      if (x0 == null) return;
      var dx = x - x0, dy = y - y0;
      if (!dir && (Math.abs(dx) > 9 || Math.abs(dy) > 9)) dir = (Math.abs(dx) > Math.abs(dy)) ? 'h' : 'v';
      if (dir === 'h' && e && e.cancelable) e.preventDefault();
    }
    function end(x, y) {
      if (x0 == null) return;
      var dx = x - x0, dy = y - y0, dt = Date.now() - t0;
      x0 = null;
      if (dir !== 'h' || dt > 900) return;
      if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      if (!TIP) return;
      tipPaint(false, dx < 0 ? 1 : -1);
      clearInterval(TIP.timer2);                       // 민 뒤에는 5초를 다시 센다
      TIP.timer2 = setInterval(function () { if (!$('tipSlot')) { tipStop(); return; } tipPaint(false, 1); }, 5000);
    }
    el.addEventListener('touchstart', function (e) { var t = e.touches[0]; if (t) start(t.clientX, t.clientY); }, { passive: true });
    el.addEventListener('touchmove', function (e) { var t = e.touches[0]; if (t) move(t.clientX, t.clientY, e); }, { passive: false });
    el.addEventListener('touchend', function (e) { var t = e.changedTouches[0]; if (t) end(t.clientX, t.clientY); });
    el.addEventListener('touchcancel', function () { x0 = null; });
    el.addEventListener('pointerdown', function (e) { if (e.pointerType === 'mouse') start(e.clientX, e.clientY); });
    el.addEventListener('pointermove', function (e) { if (e.pointerType === 'mouse') move(e.clientX, e.clientY, e); });
    el.addEventListener('pointerup', function (e) { if (e.pointerType === 'mouse') end(e.clientX, e.clientY); });
  }

  var BKP = null;
  function bkReset(totPhoto, totSheet, totProj) {
    BKP = { photo: 0, sheet: 0, skip: 0, totPhoto: totPhoto || 0, totSheet: totSheet || 0,
            pi: 0, totProj: totProj || 0, proj: '', what: '', t0: Date.now(), tail: 0,
            cost: 0, totCost: 0, tailCost: 0, hist: [] };
  }
  function bkFrac() {
    if (!BKP) return 0;
    if (BKP.mode === 'frac') return Math.max(0, Math.min(1, BKP.frac || 0));
    // 일 양을 알고 있으면 그걸로 센다 — 파일 개수보다 실제 걸리는 시간에 훨씬 가깝다
    var f;
    if (BKP.totCost > 0) f = (BKP.cost + (BKP.tail ? BKP.tailCost : 0)) / BKP.totCost;
    else {
      var tot = BKP.totPhoto + BKP.totSheet + 1;
      f = tot < 1 ? 0 : (BKP.photo + BKP.sheet + BKP.tail) / tot;
    }
    f = Math.max(0, Math.min(1, f));
    // 어림이 바뀌어도 막대가 **뒤로 가지는 않게** 한다
    BKP.seen = Math.max(BKP.seen || 0, f);
    return BKP.seen;
  }
  function bkCount(isPhoto, n, isSkip) {
    if (!BKP) return;
    if (isPhoto) BKP.photo += (n || 1); else BKP.sheet += (n || 1);
    if (isSkip) BKP.skip += (n || 1);
  }
  // 해낸 '일 양' 을 더한다 (바이트와 같은 단위)
  function bkWork(c) { if (BKP) BKP.cost += (c || 0); }
  /* 남은 시간 — 처음부터의 **평균 속도**가 아니라 **최근 6초의 속도**로 본다.
     건너뛰기(빠름)와 사진 쓰기(느림)가 섞여 있어 평균을 쓰면 크게 빗나간다.
     어차피 어림이므로 10초 단위로 반올림한다 — 1초씩 깜빡이면 더 못 미더워 보인다. */
  function bkEta(fr) {
    var now = Date.now(), h = BKP.hist;
    if (!h.length || now - h[h.length - 1][0] > 250) h.push([now, fr]);
    while (h.length > 2 && now - h[0][0] > 6000) h.shift();
    var a = h[0], b = h[h.length - 1], dt = (b[0] - a[0]) / 1000, df = b[1] - a[1];
    if (dt < 1.5 || df <= 0.0005) return -1;
    var left = (1 - fr) * dt / df;
    if (!isFinite(left) || left < 0 || left > 86400) return -1;
    return Math.round(left / 10) * 10;
  }
  function bkPaint() {
    if (!BKP || !$('bkPct')) return;
    var fr = bkFrac(), pct = Math.round(fr * 100);
    $('bkPct').firstChild.nodeValue = String(pct);
    $('bkBar').style.width = pct + '%';
    if ($('bkPhoto')) {
      $('bkPhoto').textContent = BKP.photo;
      $('bkSheet').textContent = BKP.sheet;
      $('bkProjN').textContent = BKP.pi;
      // 막대가 빨리 차는 이유를 바로 알 수 있게 '건너뜀' 을 함께 적는다
      if ($('bkPhotoL')) $('bkPhotoL').textContent = BKP.skip ? ('사진 · 건너뜀 ' + BKP.skip) : '사진';
    }
    var c = $('bkCur'); if (c) c.textContent = BKP.proj || '…';
    var w = $('bkWhat'); if (w) w.textContent = BKP.what || '';
    var el = (Date.now() - BKP.t0) / 1000;
    $('bkEl').textContent = '지난 시간 ' + mmss(el);
    // 남은 시간은 어느 정도 진행된 뒤에만 — 초반 어림은 많이 틀린다
    var eta = (fr > 0.03 && el > 3) ? bkEta(fr) : -1;
    $('bkLeft').textContent = (eta >= 10) ? ('남은 시간 약 ' + mmss(eta)) : (eta >= 0 ? '거의 다 됐습니다' : '');
  }
  function mmss(sec) {
    sec = Math.max(0, Math.round(sec));
    return ('0' + Math.floor(sec / 60)).slice(-2) + ':' + ('0' + (sec % 60)).slice(-2);
  }
  function backupProgress(msg, opt) {
    opt = opt || {};
    bkReset(0, 0, 0);
    BKP.mode = opt.frac ? 'frac' : 'count';
    BKP.frac = 0;
    BKP.noCells = !!opt.noCells;
    BKP.noStop = !!opt.noStop;
    // S.bkAbort 는 여기서 건드리지 않는다 — 중단을 누른 뒤 화면을 다시 그릴 때 표시가 지워진다
    var o = openOverlay(
      '<div class="bkfull">' +
        '<div class="bkhead"><span class="bkico">' + ico(opt.icon || 'device-floppy', 'var(--green)', 17) + '</span> ' + esc(opt.title || '기기 백업') + '</div>' +
        '<div class="bkmid">' +
          '<div class="bkpct" id="bkPct">0<small>%</small></div>' +
          '<div class="bkbar"><i id="bkBar"></i></div>' +
          (opt.noCells ? '' :
          '<div class="bkcnt">' +
            '<div class="bkcell"><b><span id="bkPhoto">0</span> <em id="bkPhotoT">/ 0</em></b><span id="bkPhotoL">사진</span></div>' +
            '<div class="bkcell"><b><span id="bkSheet">0</span> <em id="bkSheetT">/ 0</em></b><span>야장·라벨</span></div>' +
            '<div class="bkcell"><b><span id="bkProjN">0</span> <em id="bkProjT">/ 0</em></b><span>과제</span></div>' +
          '</div>') +
          '<div class="bkcur"><div class="k">' + esc(opt.curLabel || '지금 저장 중') + '</div><div class="v" id="bkCur">' + esc(msg || '…') + '</div><div class="s" id="bkWhat"></div></div>' +
          '<div class="bktime"><span id="bkEl">지난 시간 00:00</span><span id="bkLeft"></span></div>' +
          '<div id="tipSlot" class="tipslot"></div>' +
        '</div>' +
        '<div class="bkfoot" id="bkFoot">' + (opt.foot || ('앱을 닫지 마세요 · 다운로드 폴더의 <b>' + BK_ROOT + '</b> 에 저장됩니다')) + '</div>' +
        (opt.noStop ? '' : '<button class="bkstop" id="bkStop">중단</button>') +
      '</div>'
    );
    tipStart();
    o.classList.add('bkfull-ovl');
    /* 중단은 **묻지 않고 바로** 멈춘다. 예전에는 확인 팝업을 한 번 더 거쳐야 했고,
       그동안에도 저장이 계속돼 '눌러도 안 멈춘다' 고 느껴졌다. 지금까지 저장된 파일은 그대로 남으므로
       되돌릴 수 없는 일이 아니다. */
    if ($('bkStop')) $('bkStop').onclick = function () {
      S.bkAbort = true;
      this.disabled = true; this.textContent = '중단하는 중…';
      bkSetWhat('중단하는 중…');
    };
    bkTick();
    return o;
  }
  // 확인 팝업이 진행 화면을 덮어썼다 — 다시 그린다
  function backupReopen() {
    if (!BKP) return;
    var keep = { photo: BKP.photo, sheet: BKP.sheet, skip: BKP.skip, totPhoto: BKP.totPhoto, totSheet: BKP.totSheet,
                 pi: BKP.pi, totProj: BKP.totProj, proj: BKP.proj, what: BKP.what, t0: BKP.t0, tail: BKP.tail,
                 cost: BKP.cost, totCost: BKP.totCost, tailCost: BKP.tailCost, hist: BKP.hist };
    backupProgress(keep.proj);
    BKP = keep;
    bkTotals(keep.totPhoto, keep.totSheet, keep.totProj, keep.totCost, keep.tailCost);
    bkPaint();
  }
  function bkTotals(p, sh, pr, totCost, tailCost) {
    if (!BKP) return;
    BKP.totPhoto = p; BKP.totSheet = sh; BKP.totProj = pr;
    if (totCost != null) { BKP.totCost = totCost; BKP.tailCost = tailCost || 0; }
    if ($('bkPhotoT')) { $('bkPhotoT').textContent = '/ ' + p; $('bkSheetT').textContent = '/ ' + sh; $('bkProjT').textContent = '/ ' + pr; }
    bkPaint();
  }
  function bkSetWhat(w, proj, pi) {
    if (!BKP) return;
    if (w != null) BKP.what = w;
    if (proj != null) BKP.proj = proj;
    if (pi != null) BKP.pi = pi;
    bkPaint();
  }
  function bkTick() {
    clearInterval(S._bkTick);
    S._bkTick = setInterval(function () { if ($('bkPct')) bkPaint(); else clearInterval(S._bkTick); }, 500);
  }
  function bkAbortCheck() { if (S.bkAbort) { var e = new Error('중단'); e.name = 'CMAbort'; throw e; } }
  // 끝났을 때 — 잠깐 보여 주고 닫는다
  function bkDone(title, sub) {
    clearInterval(S._bkTick); tipStop();
    var box = document.querySelector('.bkfull');
    if (!box) return Promise.resolve();
    box.innerHTML = '<div class="bkdone">' +
      '<div class="ic">' + ico('checks', 'var(--on-green)', 32) + '</div>' +
      '<div class="t">' + esc(title) + '</div>' +
      '<div class="s">' + sub + '</div></div>';
    return new Promise(function (r) { setTimeout(function () { closeOverlay(); r(); }, 1700); });
  }
  function backupProgressOld(msg) {
    var o = openOverlay(
      '<div class="ovl-title">' + ico('device-floppy', 'var(--green-d)', 18) + ' 기기 백업</div>' +
      '<div class="ovl-msg" id="bkMsg" style="white-space:pre-line;min-height:38px">' + esc(msg) + '</div>' +
      '<div style="height:8px;border-radius:6px;background:var(--surface-1);overflow:hidden;margin-top:12px"><div id="bkBar" style="height:100%;width:4%;background:var(--green);transition:width .25s"></div></div>' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:10px">사진이 많으면 시간이 걸립니다. 끝날 때까지 기다려 주세요.</div>'
    );
    o.classList.add('lock');   // 진행 중에는 바깥을 눌러도 닫히지 않도록
  }
  /* 옛 방식(불러오기 등 다른 화면)과 새 전체 화면을 함께 받는다.
     새 화면에서는 frac 을 쓰지 않는다 — 퍼센트는 BKP 가 센 '쓴 파일 수' 로 나온다. */
  function bkStep(msg, frac) {
    if ($('bkPct')) {
      var txt = String(msg || '').split('\n');
      if (BKP && BKP.mode === 'frac') {
        // 불러오기처럼 과제 이름이 없는 화면 — 하던 일을 큰 줄에 쓴다
        if (frac != null) BKP.frac = frac;
        bkSetWhat(txt[1] || '', txt[0] || '…');
      } else bkSetWhat(txt.join(' · '));
      return;
    }
    var m = $('bkMsg'); if (m) m.textContent = msg;
    var b = $('bkBar'); if (b) b.style.width = Math.round(Math.max(0.04, Math.min(1, frac || 0)) * 100) + '%';
  }
  function bkYield(ms) { return new Promise(function (r) { setTimeout(r, ms == null ? 16 : ms); }); }
  /* 바쁜 고리 안에서 숨 돌리기 — **개수가 아니라 시간**으로 센다.
     파일 3개마다 16ms 씩 쉬면 사진 300장 백업에서 1.6초가 그냥 날아간다(26.12.10 에 그렇게 느려졌다).
     마지막으로 쉰 지 120ms 가 넘었을 때만, 그것도 아주 짧게 쉰다 —
     중단 탭은 늦어도 120ms 안에 받으면서 백업은 느려지지 않는다.
     쉴 때가 아니면 null 을 돌려주므로 `await bkBreathe()` 는 그냥 지나간다. */
  var _bkBreath = 0;
  function bkBreathe() {
    var now = Date.now();
    if (now - _bkBreath < 120) return null;
    _bkBreath = now;
    return bkYield(0);
  }

  // 기기 백업 — 팝업 없이 바로 진행
  //   폴더 선택 저장 → (하위 폴더 못 만들면) 고른 폴더에 개별 파일 → (그것도 안 되면) ZIP
  //   이미 폴더를 골라 둔 적이 있으면 바로 그 폴더에 저장한다
  function startBackup(quiet) {
    cleanFolders();
    if (!projects().length) { if (!quiet) toast('백업할 과제가 없습니다'); return Promise.resolve(); }
    /* 아직 저장 폴더를 안 정했으면 **누른 그 자리에서 바로** 선택창을 연다.
       무엇이든 기다린 뒤에 열면 브라우저가 거절한다(위 getBackupDir 설명). */
    var pick = null;
    if (!quiet && fsaSupported() && !S._bkDirReady) {
      try { pick = window.showDirectoryPicker({ id: 'cmpro-backup', mode: 'readwrite', startIn: 'downloads' }); }
      catch (e) { pick = null; }
    }
    return runBackup(fsaSupported(), quiet, pick);
  }
  // 저장할 폴더를 이미 정해 두었는지 (정해 두었을 때만 자동 백업이 조용히 된다)
  async function checkBackupDir() {
    try {
      if (window.CM_NATIVE) { S._bkDirReady = true; return; }
      if (!fsaSupported()) { S._bkDirReady = false; return; }
      var h = await kvGet('backupDir');
      S._bkDirReady = !!(h && await dirAlive(h));
    } catch (e) { S._bkDirReady = false; }
  }
  async function runBackup(toDir, quiet, pick) {
    var dir = null, flat = false;
    if (toDir) {
      try { dir = await getBackupDir(false, pick); }
      catch (e) {
        // 사용자가 스스로 닫았을 때만 멈춘다. 그 밖의 오류(권한·기기 미지원)는 ZIP 으로 이어 간다 —
        // 예전에는 여기서 그냥 돌아가 버려 '눌러도 아무 일이 없는' 것처럼 보였다.
        if (e && e.name === 'AbortError') { if (!quiet) toast('폴더 선택을 취소했습니다'); return; }
        dir = null;
        if (!quiet) { toast('폴더에 저장할 수 없어 ZIP 파일로 저장합니다'); await bkYield(); }
      }
      // 하위 폴더를 만들 수 없는 기기(안드로이드 등)면 고른 폴더에 파일을 하나씩 나란히 저장한다
      if (dir) {
        flat = !(await backupSubdirOK(dir));
        if (flat && (BK_SUBDIR_ERR === 'InvalidStateError' || BK_SUBDIR_ERR === 'NotFoundError')) {
          // 저장해 두었던 폴더가 기기에서 사라진 경우 — 기억을 지우고 폴더를 다시 고르게 한다
          try { await kvSet('backupDir', null); } catch (e2) {}
          try { dir = await getBackupDir(true); flat = !(await backupSubdirOK(dir)); }
          catch (e3) { dir = null; flat = false; toast('저장 폴더를 찾을 수 없어 ZIP으로 저장합니다'); await bkYield(); }
        } else if (flat) { toast('이 폴더에는 하위 폴더를 만들 수 없어 파일을 나란히 저장합니다'); await bkYield(); }
      }
    }
    if (quiet && !dir && !window.CM_NATIVE) return;       // 조용히 할 수 없으면 아무것도 하지 않는다
    S.bkAbort = false; _bkBreath = 0;
    if (!quiet) { backupProgress('자료를 모으는 중…'); await bkYield(); }
    else BKP = null;                                     // 조용한 백업은 진행 화면이 없다
    var b = null;
    try {
      if (dir) {
        // ── 폴더 저장 ── 과제 하나씩 모아 바로 쓰고 비운다 (사진이 커도 메모리 부담이 적다)
        var writer = makeDirWriter(dir, flat), failed = null;
        // 시작하기 전에 폴더를 한 번만 훑는다 — 무엇을 건너뛸지 미리 알면
        // 퍼센트가 맞고, 건너뛸 사진은 읽지도 않아 훨씬 빨라진다
        if (BKP) bkSetWhat('저장된 파일 살펴보는 중…', '…');
        var pre = await scanDirFiles(dir, flat);
        try {
          b = await buildBackupFiles(bkStep, function (fs) { return writer.write(fs, bkStep); }, pre, flat);
        } catch (we) { failed = we; }
        if (!failed) {
          if (!b || !b.projects) { closeOverlay(); toast('백업할 자료가 없습니다'); return; }
          var sk0 = writer.skipped();
          if (!quiet) await bkDone('백업 완료', '과제 ' + b.projects + '개 · 파일 ' + (writer.written() + sk0) + '개' +
            (sk0 ? '<br>이미 있는 사진 ' + sk0 + '장은 건너뛰었습니다' : '') + '<br>' + mmss((Date.now() - (BKP ? BKP.t0 : Date.now())) / 1000) + ' 걸렸습니다');
          closeOverlay();
          var sk = writer.skipped();
          if (quiet) toast((flat ? '선택한 폴더에 파일 ' : '백업 완료 · 과제 ' + b.projects + '개 · 파일 ') + writer.written() + (flat ? '개 저장됨' : '개') + (sk ? ' · 같은 사진 ' + sk + '장 건너뜀' : ''));
          S.lastBackup = Date.now();
          S.bkPending = 0; S.bkSet = {}; kvSet('lastBackup', S.lastBackup).then(function () { if (S.view === 'home') renderHome(); });
          return;
        }
        // 폴더에 쓰다가 막혔다 — 기억을 지우고 ZIP으로 넘어간다
        try { await kvSet('backupDir', null); } catch (e2) {}
        var gone = failed && (failed.name === 'InvalidStateError' || failed.name === 'NotFoundError');
        bkStep((gone ? '저장 폴더가 없어졌습니다 · ' : '폴더에 저장할 수 없어 ') + 'ZIP으로 저장합니다…', 0.5);
        await bkYield();
        b = await buildBackupFiles(bkStep);
        if (!b || b.files.length <= 1) { closeOverlay(); toast('백업할 자료가 없습니다'); return; }
        downloadBlob(makeZipBlob(b.files), BK_ROOT + '_백업_' + b.stamp + '.zip');
        closeOverlay();
        if (!quiet) toast(gone ? '저장 폴더가 없어져 ZIP으로 저장했습니다 · 다시 누르면 폴더를 고를 수 있습니다'
                   : '폴더 저장이 막혀 ZIP으로 저장했습니다 · 파일 ' + b.files.length + '개');
        S.lastBackup = Date.now();
        S.bkPending = 0; S.bkSet = {}; kvSet('lastBackup', S.lastBackup).then(function () { if (S.view === 'home') renderHome(); });
        return;
      }
      // ── ZIP 저장 ──
      b = await buildBackupFiles(bkStep);
      if (!b || b.files.length <= 1) { closeOverlay(); toast('백업할 자료가 없습니다'); return; }
      if (b.bytes > 300 * 1048576) { toast('자료가 큽니다 (' + bkSize(b.bytes) + ') · 폴더에 저장하면 더 안전합니다'); await bkYield(); }
      if (BKP) { BKP.tail = 1; bkSetWhat('압축하는 중 · 파일 ' + b.files.length + '개 · ' + bkSize(b.bytes)); }
      bkStep('압축하는 중 · 파일 ' + b.files.length + '개 · ' + bkSize(b.bytes), 0.92);
      await bkYield();
      downloadBlob(makeZipBlob(b.files), BK_ROOT + '_백업_' + b.stamp + '.zip');
      if (!quiet) await bkDone('백업 완료', '과제 ' + b.projects + '개 · 파일 ' + b.files.length + '개 · ' + bkSize(b.bytes) +
        '<br>' + mmss((Date.now() - (BKP ? BKP.t0 : Date.now())) / 1000) + ' 걸렸습니다');
      closeOverlay();
      S.lastBackup = Date.now();
      S.bkPending = 0; S.bkSet = {}; kvSet('lastBackup', S.lastBackup).then(function () { if (S.view === 'home') renderHome(); });
    } catch (e) {
      closeOverlay();
      if (e && e.name === 'CMAbort') {
        S.bkAbort = false;
        if (!quiet) toast('백업을 중단했습니다 · 지금까지 저장된 파일은 그대로 있습니다');
        if (S.view === 'home') renderHome();
        return;
      }
      var m = (e && e.name === 'QuotaExceededError') ? '기기 저장 공간이 부족합니다'
            : (e && e.name === 'NotAllowedError') ? '저장 권한이 없습니다 · 다시 시도해 주세요'
            : '자료가 너무 많을 수 있습니다';
      if (!quiet) toast('백업 실패 · ' + m);
    }
  }

  /* ===== 사진 용량 관리 =====
     사진은 기본이 '원본'(한 장 2~5MB)이라 한 철이면 기가 단위가 된다.
     과제마다 몇 장·몇 MB 인지 보여 주고, **이미 백업했거나 보낸 사진만** 골라 지운다.
     어느 과제에도 속하지 않는 사진(주인 없는 사진)도 따로 모아 보여 준다. */
  function photoBytes(ph) {
    var n = 0;
    if (ph.orig) n += ph.orig.length;
    if (ph.anno) n += ph.anno.length;
    return Math.round(n * 0.75);            // base64 는 실제 크기의 약 4/3
  }
  async function photoAudit(onStep) {
    var genOf = {}, projOf = {};
    S.gens.forEach(function (g) { genOf[g.id] = g; projOf[g.id] = projKeyOf(g); });
    var sentA = (await kvGet('imgSynced')) || {}, sentB = (await kvGet('imgSyncedOD')) || {};
    var lb = S.lastBackup || 0;
    var byProj = {}, orphan = { n: 0, bytes: 0, ids: [] }, total = { n: 0, bytes: 0 }, seen = 0;
    await readSafe(function () {
      return new Promise(function (res) {
        var r = os('photos', 'readonly').openCursor();
        r.onsuccess = function (e) {
          var c = e.target.result;
          if (!c) { res(); return; }
          var ph = c.value, b = photoBytes(ph), g = genOf[ph.genId];
          total.n++; total.bytes += b;
          if (++seen % 40 === 0 && onStep) onStep(seen);
          if (!g) { orphan.n++; orphan.bytes += b; orphan.ids.push(ph.id); c.continue(); return; }
          var pk = projOf[ph.genId];
          var e2 = byProj[pk] || (byProj[pk] = { n: 0, bytes: 0, safe: 0, safeBytes: 0, ids: [] });
          e2.n++; e2.bytes += b;
          var ts = String(ph.updatedAt || ph.createdAt || 0);
          var nm = photoFileName(g, ph);
          var backedUp = lb && (ph.createdAt || 0) <= lb && (ph.updatedAt || 0) <= lb;
          var synced = (sentA[nm] === ts) || (sentB[nm] === ts);
          if (backedUp || synced) { e2.safe++; e2.safeBytes += b; e2.ids.push(ph.id); }
          c.continue();
        };
        r.onerror = function () { res(); };
      });
    }, null);
    return { byProj: byProj, orphan: orphan, total: total };
  }
  function photoManagePopup() {
    openOverlay('<div class="ovl-title">' + ico('photo', 'var(--green-d)', 18) + ' 사진 용량 관리</div>' +
      '<div class="ovl-msg" id="pmBody">사진을 살펴보는 중…</div>' +
      '<div class="ovl-btns"><button class="btn" id="pmClose">닫기</button></div>');
    $('pmClose').onclick = closeOverlay;
    var body = $('pmBody');
    photoAudit(function (n) { if (body) body.textContent = '사진을 살펴보는 중… ' + n + '장'; }).then(function (a) {
      if (!$('pmBody')) return;
      render(a);
    });
    function render(a) {
      var rows = projects().map(function (p) {
        var e = a.byProj[p.id]; if (!e || !e.n) return '';
        return '<div style="display:flex;align-items:center;gap:9px;padding:9px 0;border-top:1px solid var(--border)">' +
          '<div style="flex:1;min-width:0"><div style="font-size:13px;font-weight:600;color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(p.name) + '</div>' +
          '<div style="font-size:11px;color:var(--text-muted);margin-top:1px">' + e.n + '장 · ' + bkSize(e.bytes) +
            (e.safe ? ' · <span style="color:var(--green-d)">' + e.safe + '장은 이미 보관됨</span>' : ' · 아직 백업·전송 안 됨') + '</div></div>' +
          (e.safe ? '<button class="btn pmDel" data-p="' + esc(p.id) + '" style="flex:0 0 auto;padding:7px 11px;font-size:12px">정리</button>' : '') +
        '</div>';
      }).join('');
      var orp = a.orphan.n ? '<div style="display:flex;align-items:center;gap:9px;padding:9px 0;border-top:1px solid var(--border)">' +
          '<div style="flex:1"><div style="font-size:13px;font-weight:600;color:var(--amber-ink)">주인 없는 사진</div>' +
          '<div style="font-size:11px;color:var(--text-muted);margin-top:1px">' + a.orphan.n + '장 · ' + bkSize(a.orphan.bytes) + ' · 지운 과제에 딸렸던 사진입니다</div></div>' +
          '<button class="btn" id="pmOrp" style="flex:0 0 auto;padding:7px 11px;font-size:12px;color:var(--danger);border-color:var(--danger-br)">지우기</button></div>' : '';
      $('pmBody').innerHTML =
        '<div style="font-size:13px;color:var(--text-primary)">모두 <b>' + a.total.n + '장</b> · <b>' + bkSize(a.total.bytes) + '</b></div>' +
        '<div style="max-height:46vh;overflow:auto;margin-top:6px">' + (rows || '<div style="padding:10px 0;font-size:12px">과제에 딸린 사진이 없습니다.</div>') + orp + '</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:10px;line-height:1.65">' +
          ico('alert-triangle', 'var(--text-muted)', 12) + ' <b>정리</b>는 <b>기기 백업을 마쳤거나 드라이브로 보낸 사진만</b> 지웁니다. 아직 어디에도 보관되지 않은 사진은 건드리지 않습니다.</div>';
      document.querySelectorAll('.pmDel').forEach(function (b) {
        b.onclick = async function () {
          var p = projectOf(b.getAttribute('data-p')), e = a.byProj[b.getAttribute('data-p')];
          if (!e || !e.ids.length) return;
          if (!(await askConfirm('"' + p.name + '" 에서 이미 보관된 사진 ' + e.safe + '장(' + bkSize(e.safeBytes) + ')을 지울까요?\n기기에서만 지워지고 백업·드라이브의 사진은 그대로입니다.', { title: '사진 정리', ok: '지우기', danger: true }))) { photoManagePopup(); return; }
          var r = await txWrite('photos', function (st) { e.ids.forEach(function (id) { st.delete(id); }); });
          toast(r.ok ? '사진 ' + e.safe + '장 정리됨 · ' + bkSize(e.safeBytes) + ' 확보' : '지우지 못했습니다');
          photoManagePopup();
        };
      });
      if ($('pmOrp')) $('pmOrp').onclick = async function () {
        if (!(await askConfirm('주인 없는 사진 ' + a.orphan.n + '장(' + bkSize(a.orphan.bytes) + ')을 지울까요?\n이미 지운 과제에 딸렸던 사진이라 되돌릴 수 없습니다.', { title: '주인 없는 사진', ok: '지우기', danger: true }))) { photoManagePopup(); return; }
        var r = await txWrite('photos', function (st) { a.orphan.ids.forEach(function (id) { st.delete(id); }); });
        toast(r.ok ? '사진 ' + a.orphan.n + '장 지움 · ' + bkSize(a.orphan.bytes) + ' 확보' : '지우지 못했습니다');
        photoManagePopup();
      };
    }
  }

  // ---------- routing ----------
  /* ===== 아래 탭 전환 — 좌우로 밀기 =====
     누른 탭이 오른쪽이면 오른쪽에서, 왼쪽이면 왼쪽에서 들어온다.
     아래 탭바(#tabbar)는 따로 떼어 두어 같이 밀리지 않는다(styles.css).
     브라우저가 못 하면(View Transitions 미지원) 지금처럼 바로 바뀐다. */
  var TAB_ORDER = ['home', 'collect', 'analysis', 'export', 'settings'];
  var navSeq = 0;
  function navSlide(from, to, run) {
    var i = TAB_ORDER.indexOf(from), j = TAB_ORDER.indexOf(to);
    var ok = (i >= 0 && j >= 0 && i !== j && typeof document.startViewTransition === 'function');
    try { if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) ok = false; } catch (e) {}
    if (!ok) { run(); return; }
    var root = document.documentElement, my = ++navSeq;
    root.classList.add('cm-sliding');
    root.classList.toggle('cm-back', j < i);
    function end() { if (my === navSeq) root.classList.remove('cm-sliding', 'cm-back'); }
    try {
      var t = document.startViewTransition(run);
      if (t && t.finished && t.finished.then) t.finished.then(end, end); else end();
    } catch (e) { end(); run(); }
  }
  function go(view) {
    if ((view === 'collect' || view === 'export' || view === 'analysis' || view === 'ocr' || view === 'photo' || view === 'draw' || view === 'voice') && !S.gens.length) view = 'home';
    if (view !== 'collect') { S.traitEdit = false; S.traitEditFrom = null; }
    navSlide(S.view, view, function () { goNow(view); });
  }
  var VIEW_NEEDS_VALS = { collect: 1, analysis: 1, export: 1 };
  function goNow(view) {
    S.view = view;
    ['home', 'collect', 'export', 'settings', 'new', 'genedit', 'analysis', 'bulk', 'ocr', 'photo', 'draw', 'voice', 'write', 'signup'].forEach(function (v) {
      $('view-' + v).classList.toggle('on', v === view);
    });
    document.querySelectorAll('#tabbar .tab').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-view') === view); });
    $('tabbar').classList.toggle('hidden', view === 'signup');
    if (VIEW_NEEDS_VALS[view] && !valsReady()) {
      // 값이 아직 안 올라왔다 — 빈 화면을 보여 주면 자료가 없어진 줄 안다
      var vv = $('view-' + view);
      if (vv) vv.innerHTML = '<div style="padding:70px 24px;text-align:center;color:var(--text-muted)">' +
        '<div style="font-size:14px;font-weight:600;color:var(--text-primary)">조사값을 불러오는 중…</div>' +
        '<div style="font-size:12px;margin-top:8px">기록이 많으면 몇 초 걸립니다</div></div>';
      var want = view;
      ensureVals().then(function () { if (S.view === want) renderCurrent(); });
    } else renderCurrent();
    try { window.dispatchEvent(new Event('cm-nav')); } catch (e) {}
    window.scrollTo(0, 0);
  }
  function renderCurrent() {
    if (S.view === 'home') renderHome();
    else if (S.view === 'collect') renderCollect();
    else if (S.view === 'export') renderExport();
    else if (S.view === 'settings') renderSettings();
    else if (S.view === 'new') renderNew();
    else if (S.view === 'genedit') renderGenEdit();
    else if (S.view === 'analysis') renderAnalysis();
    else if (S.view === 'bulk') renderBulk();
    else if (S.view === 'ocr') renderOCR();
    else if (S.view === 'photo') renderPhoto();
    else if (S.view === 'signup') renderSignup();
    else if (S.view === 'draw') renderDraw();
    else if (S.view === 'voice') renderVoice();
    else if (S.view === 'write') renderWrite();
  }

  // ---------- NEW PROJECT WIZARD ----------
  var WIZ_CROPS = [
    { name: '토마토', color: '#D64545', prefix: 'TM' }, { name: '고추', color: '#E67E22', prefix: 'PP' },
    { name: '무', color: '#7BA0C4', prefix: 'RD' }, { name: '배추', color: '#7FB069', prefix: 'CB' },
    { name: '수박', color: '#2E7D5B', prefix: 'WM' }, { name: '오이', color: '#4E9A51', prefix: 'CU' }
  ];
  var GEN_ORDER = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F#'];
  var TRAITSETS = {
    '토마토': [{ name: '과장', type: 'numeric', unit: 'mm' }, { name: '과중', type: 'numeric', unit: 'g' }, { name: '당도', type: 'numeric', unit: 'Bx' }, { name: '병징', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '발병면적률', type: 'ratio', unit: '%' }, { name: 'TSWV 저항성', type: 'rating', scale: ['R', 'IR', 'S'] }, { name: '착과수', type: 'counter' }, { name: '과형', type: 'categorical', options: ['원형', '편원형', '장형'] }, { name: '수확일', type: 'date' }, { name: '비고', type: 'text' }],
    '고추': [{ name: '과장', type: 'numeric', unit: 'mm' }, { name: '과폭', type: 'numeric', unit: 'mm' }, { name: '과중', type: 'numeric', unit: 'g' }, { name: '신미', type: 'categorical', options: ['약', '중', '강'] }, { name: '역병 저항성', type: 'rating', scale: ['R', 'IR', 'S'] }, { name: '탄저병', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '착과수', type: 'counter' }, { name: '수확일', type: 'date' }, { name: '비고', type: 'text' }],
    '무': [{ name: '근장', type: 'numeric', unit: 'mm' }, { name: '근경', type: 'numeric', unit: 'mm' }, { name: '근중', type: 'numeric', unit: 'g' }, { name: '바람들이', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '무름병 저항성', type: 'rating', scale: ['R', 'IR', 'S'] }, { name: '추대성', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '수확일', type: 'date' }, { name: '비고', type: 'text' }],
    '배추': [{ name: '결구중', type: 'numeric', unit: 'g' }, { name: '결구고', type: 'numeric', unit: 'mm' }, { name: '결구정도', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '뿌리혹병 저항성', type: 'rating', scale: ['R', 'IR', 'S'] }, { name: '무름병 저항성', type: 'rating', scale: ['R', 'IR', 'S'] }, { name: '추대성', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '수확일', type: 'date' }, { name: '비고', type: 'text' }],
    '수박': [{ name: '과중', type: 'numeric', unit: 'g' }, { name: '당도', type: 'numeric', unit: 'Bx' }, { name: '육색', type: 'categorical', options: ['적색', '황색', '주황'] }, { name: '공동', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '덩굴쪼김병 저항성', type: 'rating', scale: ['R', 'IR', 'S'] }, { name: '착과수', type: 'counter' }, { name: '수확일', type: 'date' }, { name: '비고', type: 'text' }],
    '오이': [{ name: '과장', type: 'numeric', unit: 'mm' }, { name: '과경', type: 'numeric', unit: 'mm' }, { name: '과중', type: 'numeric', unit: 'g' }, { name: '노균병', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '발병면적률', type: 'ratio', unit: '%' }, { name: '흰가루병 저항성', type: 'rating', scale: ['R', 'IR', 'S'] }, { name: '마디수', type: 'counter' }, { name: '과형', type: 'categorical', options: ['직과형', '곡과형', '단과형'] }, { name: '수확일', type: 'date' }, { name: '비고', type: 'text' }]
  };
  var GENERIC_TRAITS = [{ name: '생육 상태', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '초장', type: 'numeric', unit: 'cm' }, { name: '병해', type: 'rating', scale: [1, 3, 5, 7, 9] }, { name: '수확일', type: 'date' }, { name: '비고', type: 'text' }];
  function genRank(l) { var v = String(l || '').trim(); if (v === 'F#') return 999; var m = /^F(\d+)$/i.exec(v); return m ? parseInt(m[1], 10) : 1000; }
  function byGen(a, b) { var ra = genRank(a), rb = genRank(b); if (ra !== rb) return ra - rb; return String(a) < String(b) ? -1 : (String(a) > String(b) ? 1 : 0); }
  function wizGenChoices(w) { var out = GEN_ORDER.slice(); (w.customGens || []).forEach(function (x) { if (out.indexOf(x) < 0) out.push(x); }); (w.gens || []).forEach(function (x) { if (out.indexOf(x) < 0) out.push(x); }); return out.sort(byGen); }
  function askGenLabel(cb) {
    openOverlay(
      '<div class="ovl-title">세대 직접 입력</div>' +
      '<div class="ovl-msg">목록에 없는 세대를 입력하세요. 예: <b>F10</b>, <b>F12</b>, <b>BC1F2</b>, <b>고정계통</b><br>세대를 모를 때는 목록의 <b>F#</b>을 쓰면 됩니다.</div>' +
      '<input class="ein" id="gcInput" style="margin-top:12px;text-align:center;font-size:16px;font-weight:600" placeholder="예: F10">' +
      '<div class="ovl-btns"><button class="btn" id="gcCancel">취소</button><button class="btn primary" id="gcOk">추가</button></div>'
    );
    var inp = $('gcInput'); try { inp.focus(); } catch (e) {}
    $('gcCancel').onclick = closeOverlay;
    $('gcOk').onclick = function () {
      var v = (inp.value || '').trim().toUpperCase();
      if (!v) { toast('세대를 입력하세요'); return; }
      if (v.length > 12) { toast('너무 깁니다'); return; }
      closeOverlay(); cb(v);
    };
  }
  function wizCropMeta(name) { var cs = S.wiz.crops; for (var i = 0; i < cs.length; i++) if (cs[i].name === name) return cs[i]; return null; }
  function wizTraitSet(name) { return (TRAITSETS[name] || GENERIC_TRAITS); }
  function wizBase(w) { return (w && w.baseTraits && w.baseTraits.length) ? w.baseTraits : wizTraitSet(w.crop); }
  function traitSourceList() {
    var out = [];
    projects().forEach(function (p) {
      p.items.forEach(function (it) { if (it.g.traits && it.g.traits.length) out.push({ name: p.name, gen: it.g.label, crop: it.g.crop, traits: it.g.traits }); });
    });
    return out;
  }
  function loadTraitsPopup(w) {
    var list = traitSourceList();
    if (!list.length) { toast('불러올 과제가 없습니다'); return; }
    openOverlay(
      '<div class="ovl-title">형질 불러오기</div>' +
      '<div class="ovl-msg">다른 과제의 형질세트를 순서 그대로 가져옵니다. 현재 기본 형질세트는 대체됩니다.</div>' +
      '<div style="max-height:230px;overflow:auto;margin-top:12px;border:0.5px solid var(--border);border-radius:10px">' +
      list.map(function (x, i) {
        return '<div class="ltRow" data-i="' + i + '" style="display:flex;align-items:center;gap:8px;padding:10px 11px;border-top:' + (i ? '0.5px solid var(--border)' : 'none') + ';cursor:pointer">' +
          '<div style="flex:1;min-width:0"><div style="font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(x.name) + '</div><div style="font-size:11px;color:var(--text-muted)">' + esc(x.crop) + ' · ' + esc(x.gen) + ' · 형질 ' + x.traits.length + '개</div></div>' +
          ico('chevron-right', 'var(--text-muted)', 16) + '</div>';
      }).join('') + '</div>' +
      '<div class="ovl-btns"><button class="btn" id="ltCancel">취소</button></div>'
    );
    $('ltCancel').onclick = closeOverlay;
    document.querySelectorAll('.ltRow').forEach(function (row) {
      row.onclick = function () {
        var x = list[+row.getAttribute('data-i')];
        w.baseTraits = x.traits.map(function (t) { var o = { name: t.name, type: t.type }; if (t.unit) o.unit = t.unit; if (t.scale) o.scale = t.scale.slice(); if (t.options) o.options = t.options.slice(); o.series = !!t.series; return o; });
        w.traitOff = {}; w.loadedFrom = x.name + ' · ' + x.gen;
        closeOverlay(); S._wizScroll = 0; renderNew();
        toast('형질 ' + w.baseTraits.length + '개 불러옴');
      };
    });
  }
  function yy() { return String(new Date().getFullYear()).slice(-2); }
  function startNew() { S.wiz = { step: 1, name: '', crop: '오이', prefix: '', prefixEdited: false, goal: '', gens: ['F3'], lines: 24, indiv: 10, zone: 'A동', rcbd: true, reps: 3, traitOff: {}, crops: WIZ_CROPS.map(function (c) { return { name: c.name, color: c.color, prefix: c.prefix }; }), adding: false, nc: { name: '', prefix: '' }, src: 'auto', rows: null, fileName: '', extraTraits: [], baseTraits: null, loadedFrom: null }; go('new'); }

  function renderNew() {
    var w = S.wiz; if (!w) { startNew(); return; }
    var v = $('view-new'), names = ['과제 정보', '세대', '형질세트'];
    var body = w.step === 1 ? stepInfo(w) : (w.step === 2 ? stepGen(w) : stepTraits(w));
    v.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;padding:12px 12px;border-bottom:0.5px solid var(--border)">' +
        '<button class="btn" id="wClose" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('x', 'var(--text-primary)', 18) + '</button>' +
        '<div style="flex:1"><div style="font-size:15px;font-weight:600">새 과제 생성</div><div style="font-size:11px;color:var(--text-muted)">' + w.step + ' / 3 · ' + names[w.step - 1] + '</div></div></div>' +
      '<div style="display:flex;gap:6px;padding:12px 14px 4px">' + [1, 2, 3].map(function (n) { return '<div style="flex:1;text-align:center"><div style="height:5px;border-radius:3px;background:' + (n <= w.step ? 'var(--green)' : 'var(--border)') + '"></div><div style="font-size:10px;margin-top:5px;color:' + (n === w.step ? 'var(--green-ink)' : 'var(--text-muted)') + '">' + n + '. ' + names[n - 1] + '</div></div>'; }).join('') + '</div>' +
      '<div style="flex:1;padding:8px 16px 12px;overflow:auto" id="wBody">' + body + '</div>' +
      '<div style="padding:10px 14px 16px;border-top:0.5px solid var(--border);background:var(--surface-1)">' +
        '<div id="wHint" style="font-size:11px;color:var(--amber);margin-bottom:8px;display:none"></div>' +
        (w.step === 3 ? wizSummary(w) : '') +
        '<div style="display:flex;gap:10px">' + (w.step > 1 ? '<button class="btn" id="wPrev" style="flex:0 0 90px;height:48px;font-size:14px">이전</button>' : '') +
          '<button class="btn primary" id="wNext" style="flex:1;height:48px;font-size:15px">' + (w.step < 3 ? '다음' : '과제 생성') + '</button></div></div>';
    var bodyEl = $('wBody'); if (bodyEl && S._wizScroll != null) bodyEl.scrollTop = S._wizScroll;
    wireNew(w);
  }
  function stepInfo(w) {
    var chips = w.crops.map(function (c) { return '<button class="pill wcrop' + (c.name === w.crop ? ' on' : '') + '" data-c="' + esc(c.name) + '"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + c.color + ';margin-right:5px"></span>' + esc(c.name) + '</button>'; }).join('');
    chips += '<button class="pill" id="wAddCrop" style="border-style:dashed">' + ico('plus', 'var(--text-secondary)', 13) + ' 작물 추가</button>';
    var addForm = w.adding ? ('<div class="card" style="margin-top:10px"><div style="font-size:12px;font-weight:600;margin-bottom:8px">' + ico('plant-2', 'var(--green)', 14) + ' 작물 추가</div><div style="display:flex;gap:8px"><div style="flex:2"><label style="font-size:11px;color:var(--text-secondary)">작물명</label><input class="ein" id="wNcName" style="margin-top:4px" placeholder="예) 양파" value="' + esc(w.nc.name) + '"></div><div style="flex:1"><label style="font-size:11px;color:var(--text-secondary)">접두어</label><input class="ein" id="wNcPre" style="margin-top:4px;text-transform:uppercase" placeholder="예) ON" value="' + esc(w.nc.prefix) + '"></div></div><div style="display:flex;gap:8px;margin-top:10px"><button class="btn" id="wNcCancel" style="flex:0 0 80px;height:38px;font-size:13px">취소</button><button class="btn primary" id="wNcAdd" style="flex:1;height:38px;font-size:13px">추가하고 선택</button></div></div>') : '';
    return '<label style="font-size:12px;color:var(--text-secondary);font-weight:500">과제명</label>' +
      '<input class="ein" id="wName" style="margin-top:6px" placeholder="예) 오이 내병성 육종" value="' + esc(w.name) + '">' +
      '<div style="font-size:12px;color:var(--text-secondary);font-weight:500;margin:14px 0 6px">작물</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px">' + chips + '</div>' + addForm +
      '<label style="font-size:12px;color:var(--text-secondary);font-weight:500;display:block;margin:14px 0 6px">라벨 접두어 <span style="color:var(--text-muted);font-weight:400">(연도 · 모든 작물 공통 · 비워 두면 ' + yy() + ')</span></label>' +
      '<input class="ein" id="wPre" style="width:120px;text-align:center;font-size:16px;font-weight:600" placeholder="' + yy() + '" value="' + esc(w.prefix) + '">' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:6px">' + ico('info-circle', 'var(--text-muted)', 13) + ' 라벨번호 예시: <b id="wPrePrev">' + esc(w.prefix || yy()) + '</b>-#### <span style="color:var(--text-muted)">(#### = 라벨·엑셀 값 그대로, 자릿수 고정 아님)</span></div>' +
      '<label style="font-size:12px;color:var(--text-secondary);font-weight:500;display:block;margin:14px 0 6px">목표 · 설명 (선택)</label>' +
      '<textarea class="ein" id="wGoal" style="height:64px;padding:9px 12px;resize:none" placeholder="예) 노균병·흰가루병 복합저항 계통 육성">' + esc(w.goal) + '</textarea>';
  }
  function stepGen(w) {
    var reps = w.rcbd ? ('<div style="display:flex;align-items:center;gap:8px;margin-top:12px"><span style="font-size:12px;color:var(--text-secondary)">반복 수</span>' + [2, 3, 4].map(function (n) { return '<button class="btn wrep" data-n="' + n + '" style="width:44px;height:34px;font-size:14px' + (n === w.reps ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink)' : '') + '">' + n + '</button>'; }).join('') + '</div>') : '';
    var tabs = '<div style="display:flex;gap:8px;margin-bottom:12px">' +
      '<button class="btn wsrc" data-s="auto" style="flex:1;height:46px;font-size:13px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px' + (w.src === 'auto' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">' + ico('layout-grid', w.src === 'auto' ? 'var(--green-d)' : 'var(--text-secondary)', 16) + ' 시험구 임의 생성</button>' +
      '<button class="btn wsrc" data-s="file" style="flex:1;height:46px;font-size:13px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px' + (w.src === 'file' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">' + ico('table', w.src === 'file' ? 'var(--green-d)' : 'var(--text-secondary)', 16) + ' 엑셀·CSV 등록</button></div>';
    var bodyHtml;
    if (w.src === 'auto') {
      var gc = wizGenChoices(w).map(function (g) { var on = w.gens.indexOf(g) >= 0; return '<button class="pill wgen' + (on ? ' on' : '') + '" data-g="' + esc(g) + '">' + (on ? ico('check', 'var(--green-ink)', 13) + ' ' : '') + esc(g) + '</button>'; }).join('') +
        '<button class="pill" id="wGenAdd" style="border-style:dashed">' + ico('plus', 'var(--text-secondary)', 13) + ' 직접 입력</button>';
      bodyHtml = '<div style="font-size:12px;color:var(--text-secondary);font-weight:500;margin-bottom:6px">세대 <span style="color:var(--text-muted);font-weight:400">(중복 선택 · <b>F#</b>은 세대를 모를 때 쓰는 범용 표기)</span></div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:8px">' + gc + '</div>' +
        '<div style="display:flex;gap:10px;margin-top:14px"><div style="flex:1"><label style="font-size:12px;color:var(--text-secondary)">조합·계통 수</label><input class="ein" id="wLines" type="number" style="margin-top:6px" value="' + w.lines + '"></div><div style="flex:1"><label style="font-size:12px;color:var(--text-secondary)">계통당 개체 수</label><input class="ein" id="wIndiv" type="number" style="margin-top:6px" value="' + w.indiv + '"></div></div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:8px">라벨은 <b>' + esc(w.prefix || yy()) + '-0001</b> 형식으로 자동 생성됩니다.' + (w.rcbd ? ' 반복 배치가 켜져 있어 <b>같은 라벨번호가 반복 ' + w.reps + '개</b>(1~' + w.reps + ')로 각각 만들어집니다.' : '') + '</div>';
    } else {
      if (w.rows && w.rows.length) {
        var prev = w.rows.slice(0, 8);
        bodyHtml = '<div style="font-size:13px;color:var(--text-secondary);margin-bottom:8px">' + esc(w.fileName) + ' · <b style="color:var(--text-primary)">' + w.rows.length + '개</b> 라벨 인식' + (w.rows.length > 8 ? ' (앞 8개)' : '') + '</div>' +
          (w.fromOCR ? '<div style="font-size:11px;color:var(--amber-ink);background:var(--amber-bg);border-radius:8px;padding:8px 10px;margin-bottom:8px;line-height:1.5">' + ico('info-circle', 'var(--amber)', 12) + ' 사진·스캔에서 인식한 결과입니다. 라벨이 맞는지 확인하세요(0↔O, 1↔I 혼동 주의). 등록 후 과제 수정 화면에서 고칠 수 있습니다.</div>' : '') +
          '<div style="overflow:auto;border:0.5px solid var(--border);border-radius:10px"><table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:var(--surface-1)"><th style="text-align:left;padding:6px 9px">#</th><th style="text-align:left;padding:6px 9px">라벨번호</th><th style="text-align:left;padding:6px 9px">품종명/Pedigree</th><th style="text-align:center;padding:6px 9px">세대</th><th style="text-align:center;padding:6px 9px">반복</th><th style="text-align:center;padding:6px 9px">개체</th></tr></thead><tbody>' +
          prev.map(function (r, i) { return '<tr style="border-top:0.5px solid var(--border)"><td style="padding:5px 9px;color:var(--text-muted)">' + (i + 1) + '</td><td style="padding:5px 9px;font-weight:500">' + esc(r.label) + '</td><td style="padding:5px 9px;color:var(--text-secondary)">' + esc(r.pedigree || '-') + '</td><td style="padding:5px 9px;text-align:center">' + esc(r.gen || '-') + '</td><td style="padding:5px 9px;text-align:center">' + (r.rep || '-') + '</td><td style="padding:5px 9px;text-align:center">' + (r.indiv || '-') + '</td></tr>'; }).join('') + '</tbody></table></div>' +
          '<div style="display:flex;gap:8px;margin-top:10px"><button class="btn" id="wFileReset" style="flex:0 0 100px;height:40px;font-size:13px">다시 선택</button><div style="flex:1;display:flex;align-items:center;font-size:11px;color:var(--text-muted)">세대 열이 없으면 아래 세대로 등록됩니다</div></div>' +
          (wizFileGens(w).length ? '' : '<div style="margin-top:10px"><div style="font-size:12px;color:var(--text-secondary);margin-bottom:6px">등록할 세대</div><div style="display:flex;flex-wrap:wrap;gap:8px">' + wizGenChoices(w).map(function (g) { var on = w.gens.indexOf(g) >= 0; return '<button class="pill wgen' + (on ? ' on' : '') + '" data-g="' + esc(g) + '">' + (on ? ico('check', 'var(--green-ink)', 13) + ' ' : '') + esc(g) + '</button>'; }).join('') + '<button class="pill" id="wGenAdd" style="border-style:dashed">' + ico('plus', 'var(--text-secondary)', 13) + ' 직접 입력</button></div></div>') +
          '<div style="font-size:11px;color:var(--text-muted);margin-top:10px">개체 수가 없는 행은 <b>' + w.indiv + '</b>개로 등록됩니다. <input class="ein" id="wIndiv" type="number" style="width:70px;height:32px;display:inline-block;vertical-align:middle;margin-left:4px" value="' + w.indiv + '"></div>';
      } else {
        bodyHtml = '<div class="card"><div style="font-size:12px;font-weight:600;margin-bottom:8px">' + ico('table', 'var(--green)', 14) + ' 파일 형식 (엑셀 · CSV · PDF · 사진)</div><div style="font-size:12px;color:var(--text-secondary);line-height:1.7">첫 줄 머리글, 한 줄에 한 계통. <b>라벨번호</b>만 있으면 되고 <b>품종명/Pedigree·세대·반복·개체수</b>는 선택입니다.</div>' +
          '<div style="margin-top:10px;font-family:ui-monospace,monospace;font-size:11px;background:var(--surface-2);border:0.5px solid var(--border);border-radius:8px;padding:9px 10px;color:var(--text-secondary);white-space:pre">라벨번호,품종명/Pedigree,세대,반복,개체수\n' + esc(w.prefix || yy()) + '-0001,금강/IT12345,F3,1,10\n' + esc(w.prefix || yy()) + '-0002,새금강/IT12346,F3,2,10</div></div>' +
          '<button class="btn" id="wTpl" style="width:100%;height:44px;font-size:14px;margin-top:12px;display:flex;align-items:center;justify-content:center;gap:6px">' + ico('file-download', 'var(--text-primary)', 16) + ' 빈 양식 내려받기</button>' +
          '<button class="btn primary" id="wPick" style="width:100%;height:50px;font-size:15px;margin-top:10px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('file-spreadsheet', 'var(--on-green)', 18) + ' 파일 선택 (엑셀·CSV·PDF)</button>' +
          '<button class="btn" id="wShot" style="width:100%;height:48px;font-size:14px;margin-top:10px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('camera', 'var(--text-primary)', 17) + ' 종이 표 촬영해서 인식</button>' +
          '<input type="file" id="wFile" accept=".xlsx,.xls,.csv,.tsv,.txt,.pdf,image/*" style="display:none">' +
          '<input type="file" id="wCam" accept="image/*" capture="environment" style="display:none">' +
          '<div style="font-size:11px;color:var(--text-muted);margin-top:10px;line-height:1.6">엑셀·CSV가 가장 정확합니다. 종이 표를 촬영하거나 PDF를 넣으면 <b>한글 머리글(라벨번호·품종명/Pedigree·세대·반복·개체수)</b>을 읽어 열을 맞춰 채웁니다(인쇄된 표 기준). 인식 결과는 미리보기에서 확인한 뒤 등록하고, 과제 수정 화면에서 고칠 수 있습니다.</div>';
      }
    }
    return tabs + bodyHtml +
      '<label style="font-size:12px;color:var(--text-secondary);display:block;margin:16px 0 6px">필드 / 구역</label><input class="ein" id="wZone" value="' + esc(w.zone) + '">' +
      '<div class="card" style="margin-top:14px"><div style="display:flex;align-items:center;gap:10px"><div style="flex:1"><div style="font-size:13px;font-weight:500">반복 배치 (RCBD)</div><div style="font-size:11px;color:var(--text-muted);margin-top:2px">같은 라벨번호를 반복 수만큼 배치 · 분산분석·유전력에 필요</div></div><div class="sw' + (w.rcbd ? ' on' : '') + '" id="wRcbd"><div class="knob"></div></div></div>' + reps + '</div>';
  }
  function wizFileGens(w) { var out = []; (w.rows || []).forEach(function (r) { if (r.gen && out.indexOf(r.gen) < 0) out.push(r.gen); }); return out; }
  function wizGenList(w) { if (w.src === 'file') { var fg = wizFileGens(w); if (fg.length) return fg; } return w.gens.slice().sort(byGen); }
  function stepTraits(w) {
    var set = wizBase(w);
    var rows = set.map(function (t, i) {
      var on = !w.traitOff[i];
      var tag = t.unit ? t.unit : (t.scale ? (typeof t.scale[0] === 'number' ? t.scale.join('·') : t.scale.join('/')) : (t.type === 'counter' ? '개수' : t.type === 'date' ? '날짜' : t.type === 'categorical' ? '항목' : ''));
      return '<div style="display:flex;align-items:center;gap:9px;padding:9px 0;border-bottom:0.5px solid var(--border)"><div style="flex:1;font-size:13px;font-weight:500;color:' + (on ? 'var(--text-primary)' : 'var(--text-muted)') + '">' + esc(t.name) + (tag ? ' <span style="font-size:10px;color:var(--text-muted);border:0.5px solid var(--border);border-radius:5px;padding:1px 5px">' + esc(tag) + '</span>' : '') + '</div><div class="sw wtoggle' + (on ? ' on' : '') + '" data-i="' + i + '"><div class="knob"></div></div></div>';
    }).join('');
    var types = [['numeric', '수치형'], ['ratio', '비율(%)'], ['rating', '등급'], ['counter', '카운터'], ['categorical', '항목형'], ['date', '날짜형'], ['text', '문자형']];
    var extras = (w.extraTraits || []).map(function (t, i) {
      var opts2 = types.map(function (tp) { return '<option value="' + tp[0] + '"' + (t.type === tp[0] ? ' selected' : '') + '>' + tp[1] + '</option>'; }).join('');
      return '<div class="card" style="margin-bottom:8px;border:0.5px solid var(--green-tbr);background:var(--surface-1)">' +
        '<div style="display:flex;gap:8px;align-items:center"><input class="ein wT-name" data-i="' + i + '" style="flex:1;height:38px" placeholder="형질명" value="' + esc(t.name) + '"><button class="btn wT-del" data-i="' + i + '" style="width:38px;height:38px;flex:0 0 auto;color:var(--danger);border-color:var(--danger-br);display:flex;align-items:center;justify-content:center">' + ico('trash', 'var(--danger)', 15) + '</button></div>' +
        '<div style="display:flex;gap:10px;align-items:center;margin-top:8px"><select class="ein wT-type" data-i="' + i + '" style="flex:1;height:38px">' + opts2 + '</select></div>' +
        teConfig(t, i, 'wT') + '</div>';
    }).join('');
    return '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:6px"><b>' + esc(w.crop) + ' · ' + wizGenList(w).join('·') + '</b> 형질세트 · 필요없는 항목은 끄세요</div>' +
      (w.loadedFrom ? '<div style="display:flex;align-items:center;gap:8px;font-size:11px;color:var(--green-d);background:var(--green-t);border-radius:8px;padding:7px 10px;margin-bottom:8px"><span style="flex:1">' + ico('download', 'var(--green-d)', 12) + ' 불러온 형질세트 · <b>' + esc(w.loadedFrom) + '</b></span><button class="btn" id="wTReset" style="height:26px;padding:0 8px;font-size:11px">기본으로</button></div>' : '') +
      '<div>' + rows + '</div>' +
      (extras ? '<div style="font-size:12px;color:var(--text-secondary);font-weight:500;margin:14px 0 6px">추가한 형질</div>' + extras : '') +
      '<div style="display:flex;gap:8px;margin-top:10px">' +
        '<button class="btn" id="wTAdd" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px;border-style:dashed;color:var(--text-secondary)">' + ico('plus', 'var(--text-secondary)', 16) + ' 형질 추가</button>' +
        '<button class="btn" id="wTLoad" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('download', 'var(--text-primary)', 16) + ' 형질 불러오기</button>' +
      '</div>';
  }
  function wizSummary(w) {
    var set = wizBase(w);
    var active = set.filter(function (t, i) { return !w.traitOff[i]; }).length + ((w.extraTraits || []).filter(function (t) { return (t.name || '').trim(); }).length);
    var gls = wizGenList(w), nG = gls.length, byFile = wizFileGens(w).length > 0;
    var labels, indivs;
    var reps = w.rcbd ? Math.max(1, w.reps) : 1;
    if (w.src === 'file' && w.rows && w.rows.length) {
      var noRep = w.rows.filter(function (r) { return !r.rep; }).length, withRep = w.rows.length - noRep;
      var plotsPerGen = noRep * reps + withRep;
      labels = byFile ? w.rows.length : w.rows.length * nG;
      indivs = w.rows.reduce(function (a, r) { return a + (r.indiv || w.indiv) * (r.rep ? 1 : reps); }, 0) * (byFile ? 1 : nG);
      w._plots = plotsPerGen * (byFile ? 1 : nG);
    } else { labels = w.lines * nG; indivs = w.lines * w.indiv * nG * reps; w._plots = w.lines * reps * nG; }
    return '<div style="display:flex;gap:8px;margin-bottom:8px">' +
      '<div style="flex:1;background:var(--green-t);border-radius:10px;padding:9px 11px"><div style="font-size:18px;font-weight:700;color:var(--green-ink)">' + labels + '</div><div style="font-size:11px;color:var(--green-d)">총 라벨번호</div></div>' +
      '<div style="flex:1;background:var(--green-t);border-radius:10px;padding:9px 11px"><div style="font-size:18px;font-weight:700;color:var(--green-ink)">' + indivs + '</div><div style="font-size:11px;color:var(--green-d)">총 개체수</div></div>' +
      (w.rcbd ? '<div style="flex:1;background:var(--green-t);border-radius:10px;padding:9px 11px"><div style="font-size:18px;font-weight:700;color:var(--green-ink)">' + (w._plots || 0) + '</div><div style="font-size:11px;color:var(--green-d)">시험구(반복 포함)</div></div>' : '') +
      '<div style="flex:1;background:var(--surface-2);border:0.5px solid var(--border);border-radius:10px;padding:9px 11px"><div style="font-size:18px;font-weight:700">' + active + '</div><div style="font-size:11px;color:var(--text-muted)">형질</div></div></div>';
  }
  function wizBlock(w) {
    if (w.step === 1) { if (!(w.name || '').trim()) return '과제명을 입력하세요.'; if (!w.crop) return '작물을 선택하세요.'; }
    if (w.step === 2) {
      if (w.src === 'file') {
        if (!w.rows || !w.rows.length) return '엑셀·CSV 파일을 선택하세요.';
        if (!wizFileGens(w).length && !w.gens.length) return '등록할 세대를 1개 이상 선택하세요.';
      } else {
        if (!w.gens.length) return '세대를 1개 이상 선택하세요.';
        if (!(w.lines > 0)) return '조합·계통 수를 입력하세요.';
        if (!(w.indiv > 0)) return '계통당 개체 수를 입력하세요.';
      }
      if (w.rcbd && !(w.reps > 0)) return '반복 수를 선택하세요.';
    }
    return '';
  }
  function wireNew(w) {
    $('wClose').onclick = function () { askConfirm('작성 중인 내용을 취소할까요?', { ok: '취소하기', danger: true }).then(function (ok) { if (ok) { S.wiz = null; go('home'); } }); };
    if ($('wPrev')) $('wPrev').onclick = function () { S._wizScroll = 0; w.step--; renderNew(); };
    $('wNext').onclick = function () { var r = wizBlock(w); if (r) { var h = $('wHint'); h.textContent = r; h.style.display = 'block'; return; } if (w.step < 3) { S._wizScroll = 0; w.step++; renderNew(); } else createProject(); };
    if (w.step === 1) {
      $('wName').oninput = function () { w.name = this.value; };
      document.querySelectorAll('.wcrop').forEach(function (b) { b.onclick = function () { w.crop = b.getAttribute('data-c'); w.traitOff = {}; renderNew(); }; });
      $('wAddCrop').onclick = function () { w.adding = true; w.nc = { name: '', prefix: '' }; renderNew(); };
      $('wPre').oninput = function () { w.prefix = this.value.replace(/[^0-9A-Za-z\-]/g, ''); w.prefixEdited = true; var p = $('wPrePrev'); if (p) p.textContent = w.prefix || yy(); };
      $('wGoal').oninput = function () { w.goal = this.value; };
      if (w.adding) {
        $('wNcName').oninput = function () { w.nc.name = this.value; };
        $('wNcPre').oninput = function () { w.nc.prefix = this.value.toUpperCase(); };
        $('wNcCancel').onclick = function () { w.adding = false; renderNew(); };
        $('wNcAdd').onclick = function () { var nm = (w.nc.name || '').trim(); if (!nm) { toast('작물명을 입력하세요'); return; } if (!wizCropMeta(nm)) { var pal = ['#8E7CC3', '#C2185B', '#00838F', '#5D8AA8', '#B8860B', '#6D4C41']; w.crops.push({ name: nm, color: pal[(w.crops.length - 6) % pal.length] || '#6D4C41', prefix: (w.nc.prefix || nm.slice(0, 2)).toUpperCase() }); } w.crop = nm; w.adding = false; w.traitOff = {}; renderNew(); };
      }
    } else if (w.step === 2) {
      document.querySelectorAll('.wsrc').forEach(function (b) { b.onclick = function () { w.src = b.getAttribute('data-s'); renderNew(); }; });
      document.querySelectorAll('.wgen').forEach(function (b) { b.onclick = function () { var g = b.getAttribute('data-g'), i = w.gens.indexOf(g); if (i >= 0) w.gens.splice(i, 1); else w.gens.push(g); renderNew(); }; });
      if ($('wGenAdd')) $('wGenAdd').onclick = function () { askGenLabel(function (v) { w.customGens = w.customGens || []; if (w.customGens.indexOf(v) < 0) w.customGens.push(v); if (w.gens.indexOf(v) < 0) w.gens.push(v); renderNew(); toast(v + ' 추가됨'); }); };
      if ($('wLines')) $('wLines').oninput = function () { w.lines = parseInt(this.value) || 0; };
      if ($('wIndiv')) $('wIndiv').oninput = function () { w.indiv = parseInt(this.value) || 0; };
      $('wZone').oninput = function () { w.zone = this.value; };
      $('wRcbd').onclick = function () { w.rcbd = !w.rcbd; renderNew(); };
      document.querySelectorAll('.wrep').forEach(function (b) { b.onclick = function () { w.reps = parseInt(b.getAttribute('data-n')); renderNew(); }; });
      if ($('wFileReset')) $('wFileReset').onclick = function () { w.rows = null; w.fileName = ''; renderNew(); };
      if ($('wTpl')) $('wTpl').onclick = function () { var pf = w.prefix || yy(); var csv = '라벨번호,품종명/Pedigree,세대,반복,개체수\r\n' +
        pf + '-0001,금강/IT12345,F3,1,10\r\n' + pf + '-0001,금강/IT12345,F3,2,10\r\n' + pf + '-0001,금강/IT12345,F3,3,10\r\n' +
        pf + '-0002,새금강/IT12346,F3,1,10\r\n' + pf + '-0002,새금강/IT12346,F3,2,10\r\n' + pf + '-0002,새금강/IT12346,F3,3,10\r\n';  downloadBlob(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }), 'label_template.csv'); toast('빈 양식 CSV 내려받음'); };
      if ($('wPick')) $('wPick').onclick = function () { $('wFile').click(); };
      if ($('wShot')) $('wShot').onclick = function () { $('wCam').click(); };
      if ($('wCam')) $('wCam').onchange = function () {
        var f = this.files && this.files[0]; this.value = '';
        readLabelFile(f, function (rows, note) { w.rows = rows; w.fileName = f.name; w.fromOCR = (note === 'ocr'); renderNew(); });
      };
      if ($('wFile')) $('wFile').onchange = function () {
        var f = this.files && this.files[0]; this.value = '';
        readLabelFile(f, function (rows, note) { w.rows = rows; w.fileName = f.name; w.fromOCR = (note === 'ocr'); renderNew(); });
      };
    } else {
      function keepScroll() { var bd = $('wBody'); S._wizScroll = bd ? bd.scrollTop : 0; }
      function syncWT() {
        document.querySelectorAll('.wT-name').forEach(function (inp) { var t = w.extraTraits[+inp.getAttribute('data-i')]; if (t) t.name = inp.value; });
        document.querySelectorAll('.wT-unit').forEach(function (inp) { var t = w.extraTraits[+inp.getAttribute('data-i')]; if (t) t.unit = inp.value.trim(); });
        document.querySelectorAll('.wT-scale').forEach(function (inp) { var t = w.extraTraits[+inp.getAttribute('data-i')]; if (t) t.scale = parseScale(inp.value); });
        (w.extraTraits || []).forEach(function (t, i) { if (t.type === 'categorical') { var arr = []; document.querySelectorAll('.wT-opt[data-i="' + i + '"]').forEach(function (inp) { var v2 = inp.value.trim(); if (v2) arr.push(v2); }); t.options = arr.length ? arr : ['항목1']; } });
      }
      document.querySelectorAll('.wtoggle').forEach(function (b) { b.onclick = function () { keepScroll(); syncWT(); var i = +b.getAttribute('data-i'); if (w.traitOff[i]) delete w.traitOff[i]; else w.traitOff[i] = 1; renderNew(); }; });
      $('wTLoad').onclick = function () { keepScroll(); syncWT(); loadTraitsPopup(w); };
      if ($('wTReset')) $('wTReset').onclick = function () { keepScroll(); syncWT(); w.baseTraits = null; w.loadedFrom = null; w.traitOff = {}; renderNew(); toast('기본 형질세트로 되돌림'); };
      $('wTAdd').onclick = function () { keepScroll(); syncWT(); w.extraTraits = w.extraTraits || []; var nt = { name: '새 형질', type: 'numeric', unit: '' }; nt.series = inferSeries(nt); w.extraTraits.push(nt); renderNew(); };
      document.querySelectorAll('.wT-name').forEach(function (inp) { inp.oninput = function () { var t = w.extraTraits[+inp.getAttribute('data-i')]; if (t) t.name = inp.value; }; });
      document.querySelectorAll('.wT-type').forEach(function (sel) { sel.onchange = function () { keepScroll(); syncWT(); var t = w.extraTraits[+sel.getAttribute('data-i')]; t.type = sel.value; if (t.type === 'rating' && !t.scale) t.scale = withUnreadable([1, 3, 5, 7, 9]); if (t.type === 'categorical' && (!t.options || !t.options.length)) t.options = ['항목1', '항목2', '항목3']; normalizeUnit(t); t.series = inferSeries(t); renderNew(); }; });
      document.querySelectorAll('.wT-del').forEach(function (b) { b.onclick = function () { keepScroll(); syncWT(); w.extraTraits.splice(+b.getAttribute('data-i'), 1); renderNew(); }; });
      document.querySelectorAll('.wT-uchip').forEach(function (b) { b.onclick = function () { keepScroll(); syncWT(); w.extraTraits[+b.getAttribute('data-i')].unit = b.getAttribute('data-u'); renderNew(); }; });
      document.querySelectorAll('.wT-unit').forEach(function (inp) { inp.oninput = function () { var t = w.extraTraits[+inp.getAttribute('data-i')]; if (t) t.unit = inp.value.trim(); }; });
      document.querySelectorAll('.wT-scale').forEach(function (inp) { inp.oninput = function () { var t = w.extraTraits[+inp.getAttribute('data-i')]; if (t) t.scale = parseScale(inp.value); }; });
      document.querySelectorAll('.wT-opt').forEach(function (inp) { inp.oninput = function () { var t = w.extraTraits[+inp.getAttribute('data-i')], oi = +inp.getAttribute('data-oi'); if (t && t.options) t.options[oi] = inp.value; }; });
      document.querySelectorAll('.wT-optdel').forEach(function (b) { b.onclick = function () { keepScroll(); syncWT(); var t = w.extraTraits[+b.getAttribute('data-i')]; t.options.splice(+b.getAttribute('data-oi'), 1); if (!t.options.length) t.options = ['항목1']; renderNew(); }; });
      document.querySelectorAll('.wT-optadd').forEach(function (b) { b.onclick = function () { keepScroll(); syncWT(); var t = w.extraTraits[+b.getAttribute('data-i')]; t.options = t.options || []; t.options.push('항목' + (t.options.length + 1)); renderNew(); }; });
    }
  }
  function createProject() {
    var w = S.wiz, meta = wizCropMeta(w.crop);
    var defs = wizBase(w).filter(function (t, i) { return !w.traitOff[i]; }).concat((w.extraTraits || []).filter(function (t) { return (t.name || '').trim(); }));
    var base = Date.now(), newGens = [], gls = wizGenList(w), byFileGen = wizFileGens(w).length > 0;
    gls.forEach(function (gl, gi) {
      var traits = defs.map(function (t, ti) { var o = { id: 't' + (ti + 1), name: t.name, type: t.type }; if (t.unit) o.unit = t.unit; if (t.scale) o.scale = t.scale.slice(); if (t.options) o.options = t.options.slice(); if (o.type === 'rating') o.scale = withUnreadable(o.scale); o.series = inferSeries(o); return o; });
      var lines = [], reps = w.rcbd ? Math.max(1, w.reps) : 1;
      if (w.src === 'file' && w.rows && w.rows.length) {
        var src = byFileGen ? w.rows.filter(function (r) { return r.gen === gl; }) : w.rows;
        src.forEach(function (r, i) {
          if (r.rep) { // 파일에 반복이 지정된 행은 그대로
            lines.push({ id: 'L' + String(i + 1).padStart(3, '0'), label: r.label, pedigree: r.pedigree || '', rep: r.rep, block: w.rcbd ? ('B-' + r.rep) : '', zone: w.zone, row: Math.floor(lines.length / 10) + 1, col: (lines.length % 10) + 1, indivTotal: r.indiv || w.indiv, selected: false });
          } else { // 반복이 없으면 같은 라벨을 반복 수만큼 생성
            for (var rp = 1; rp <= reps; rp++) {
              lines.push({ id: 'L' + String(i + 1).padStart(3, '0') + '_R' + rp, label: r.label, pedigree: r.pedigree || '', rep: rp, block: w.rcbd ? ('B-' + rp) : '', zone: w.zone, row: Math.floor(lines.length / 10) + 1, col: (lines.length % 10) + 1, indivTotal: r.indiv || w.indiv, selected: false });
            }
          }
        });
      } else {
        for (var i = 0; i < w.lines; i++) {
          var n = String(i + 1).padStart(4, '0'), lab = (w.prefix || yy()) + '-' + n;
          for (var rp2 = 1; rp2 <= reps; rp2++) {
            lines.push({ id: 'L' + String(i + 1).padStart(3, '0') + '_R' + rp2, label: lab, rep: rp2, block: w.rcbd ? ('B-' + rp2) : '', zone: w.zone, row: Math.floor(lines.length / 10) + 1, col: (lines.length % 10) + 1, indivTotal: w.indiv, selected: false });
          }
        }
      }
      if (!lines.length) return;
      newGens.push({ id: 'G' + base + '_' + gi, projId: 'P' + base, projName: w.name, crop: w.crop, color: (meta && meta.color) || '#639922', label: gl, prefix: (w.prefix || yy()), surveyDates: [todayStr()], traits: traits, lines: lines });
    });
    if (!newGens.length) { toast('등록할 계통이 없습니다'); return; }
    S.gens = newGens.concat(S.gens);
    S.genIdx = 0; S.lineIdx = 0; S.indiv = 1; S.date = todayStr(); S.trait = S.gens[0].traits[0].id; S.wiz = null;
    kvSet('gens', S.gens).then(function () { return loadVals(); }).then(function () { toast('과제 생성됨 · ' + newGens[0].projName); go('collect'); });
  }

  // ---------- HOME ----------
  // 홈의 동기화 띠 — 26.12.12에 홈에서 뺐다(설정으로 옮김). 쓰는 곳이 없지만 되살릴 때를 위해 남겨 둔다.
  function renderSyncStat(el) {
    var online = navigator.onLine, on = S.settings.syncOn !== false;
    if (!on) { el.style.cssText = base('var(--surface-1)', 'var(--border-strong)'); el.innerHTML = ico('cloud-off', 'var(--text-muted)', 24) + txt('동기화 꺼짐', 'var(--text-secondary)', '기기에만 저장됩니다 · 미전송 ' + S.pending + '건') + sw(false); wire(); return; }
    if (S.syncing) { el.style.cssText = base('var(--green-t)', 'var(--green-tbr)'); el.innerHTML = ico('cloud-upload', 'var(--green-d)', 24) + txt('동기화 중…', 'var(--green-ink)', '전송하고 있습니다') + sw(true); wire(); return; }
    if (!online) { el.style.cssText = base('var(--amber-bg)', 'var(--amber-br)'); el.innerHTML = ico('cloud-off', 'var(--amber)', 24) + txt('오프라인 · 미전송 ' + S.pending + '건', 'var(--amber-ink)', '연결되면 자동으로 올라갑니다') + sw(true); wire(); return; }
    if (S.pending > 0) { el.style.cssText = base('var(--amber-bg)', 'var(--amber-br)'); el.innerHTML = ico('cloud-upload', 'var(--amber)', 24) + txt('미전송 ' + S.pending + '건', 'var(--amber-ink)', '탭하여 지금 동기화') + sw(true); wire(); return; }
    el.style.cssText = base('var(--green-t)', 'var(--green-tbr)'); el.innerHTML = ico('cloud-check', 'var(--green-d)', 24) + txt('동기화됨', 'var(--green-ink)', S.lastSync ? tm(S.lastSync) + ' · 시트 반영' : '전송할 항목 없음') + sw(true); wire();
    function base(bg, bd) { return 'margin:4px 14px 0;padding:12px 13px;border-radius:12px;display:flex;align-items:center;gap:11px;cursor:pointer;background:' + bg + ';border:0.5px solid ' + bd; }
    function txt(a, c, b) { return '<div style="flex:1"><div style="font-size:13px;font-weight:600;color:' + c + '">' + a + '</div><div style="font-size:11px;color:' + c + ';opacity:.8;margin-top:1px">' + b + '</div></div>'; }
    function sw(isOn) { return '<div class="sw' + (isOn ? ' on' : '') + '" id="syncSw" style="flex:0 0 auto"><div class="knob"></div></div>'; }
    function wire() {
      var b = document.getElementById('syncSw'); if (!b) return;
      b.onclick = function (e) {
        e.stopPropagation();
        S.settings.syncOn = (S.settings.syncOn === false);
        kvSet('settings', S.settings).then(function () {
          renderSyncStat(el);
          if (S.settings.syncOn !== false) { toast('동기화 켜짐'); if (navigator.onLine && S.settings.syncUrl && S.pending > 0) trySync(true); }
          else toast('동기화 꺼짐 · 기기에만 저장');
        });
      };
    }
  }
  function ico(name, color, size) { return '<i class="ti ti-' + name + '" style="font-size:' + (size || 16) + 'px;color:' + color + '"></i>'; }
  /* 브랜드 표식 — **설치된 앱 아이콘(icons/*.png)과 같은 그림**이다.
     머리글·로그인 화면처럼 '이 앱이 무엇인지' 를 보여 주는 자리에만 쓴다.
     앱 안의 다른 새싹 아이콘(seeding — 개체 순번·품종명 옆)은 뜻이 달라 그대로 둔다.
     그림을 바꾸면 icons/ 의 PNG 5개도 같이 다시 뽑아야 한다(/root/work/iconbuild/gen.html). */
  function brandMark(size, color) {
    var c = color || '#fff';
    return '<svg width="' + (size || 23) + '" height="' + (size || 23) + '" viewBox="0 0 24 24" fill="none" style="display:block">' +
      '<path d="M12 10a6 6 0 0 0 -6 -6h-3v2a6 6 0 0 0 6 6h3z" fill="' + c + '"/>' +
      '<path d="M12 14a6 6 0 0 1 6 -6h3v1a6 6 0 0 1 -6 6h-3" stroke="' + c + '" stroke-width="2.05" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<path d="M12 20.5v-11" stroke="' + c + '" stroke-width="2.2" stroke-linecap="round"/></svg>';
  }
  function tm(ts) { var d = new Date(ts); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
  function bkWhen(ts) { var d = new Date(ts); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + tm(ts); }
  function sameDay(a, b) {
    if (!a || !b) return false;
    var x = new Date(a), y = new Date(b);
    return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
  }
  function bkToday() { return sameDay(S.lastBackup, Date.now()); }
  /* 하루에 한 번 자동 백업.
     **조용히 할 수 있을 때만** 한다 — 저장할 폴더를 정해 두었거나(데스크톱) 안드로이드 앱일 때.
     폰 브라우저에서는 백업이 '다운로드' 라서 자동으로 하면 파일이 쏟아진다. 그때는 홈 카드에
     '오늘 백업 안 됨' 만 보여 주고 사용자가 누르게 둔다. */
  function canBackupQuietly() {
    return !!(window.CM_NATIVE || S._bkDirReady);
  }
  async function autoBackupDaily() {
    try {
      if (bkToday()) return;
      if (!(S.bkPending > 0)) return;                 // 새로 저장한 것이 없으면 건너뛴다
      if (!canBackupQuietly()) return;
      if (S._autoBk) return; S._autoBk = 1;
      await startBackup(true);                        // 조용히
      S._autoBk = 0;
    } catch (e) { S._autoBk = 0; }
  }

  function homeEmptyHTML() {
    return '<div style="display:flex;align-items:center;gap:11px;padding:16px 16px 10px"><div style="width:40px;height:40px;border-radius:11px;background:var(--brand);display:flex;align-items:center;justify-content:center;flex:0 0 auto">' + brandMark(23) + '</div><div style="flex:1"><div style="font-size:18px;font-weight:700">Crop Memo Pro</div><div style="font-size:11px;color:var(--text-muted)">종자연구소 야장 · 버전정보 ' + APP_VERSION + '</div></div><button class="btn" id="heGear" style="width:38px;height:38px;display:flex;align-items:center;justify-content:center;border-radius:10px">' + ico('settings', 'var(--text-secondary)', 20) + '</button></div>' +
      '<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 24px;text-align:center;color:var(--text-muted)">' + ico('clipboard-list', 'var(--border-strong)', 48) + '<div style="font-size:14px;margin-top:14px">아직 과제가 없습니다</div><button class="btn primary" id="heNew" style="height:48px;padding:0 22px;font-size:15px;margin-top:18px;display:inline-flex;align-items:center;gap:6px">' + ico('plus', 'var(--on-green)', 18) + ' 새 과제 만들기</button>' +
      '<button class="btn" id="heLoad" style="height:46px;padding:0 20px;font-size:14px;margin-top:10px;display:inline-flex;align-items:center;gap:6px">' + ico('database-import', 'var(--text-primary)', 17) + ' 백업에서 불러오기</button></div>';
  }
  function selectGen(i) { S.genIdx = i; S.lineIdx = 0; S.indiv = 1; var g = curGen(); S.date = g.surveyDates[g.surveyDates.length - 1]; S.trait = g.traits[0].id; loadVals().then(function () { go('collect'); }); }
  // 과제 복제 — 구성(세대·라벨·형질)만 복사하고 조사 내용은 제외
  function duplicateProjectPopup(key) {
    var src = projectOf(key); if (!src) return;
    openOverlay(
      '<div class="ovl-title">과제 복제</div>' +
      '<div class="ovl-msg"><b>' + esc(src.name) + '</b>의 세대 ' + src.items.length + '개 · 라벨번호 ' + src.lines + '개와 형질세트를 그대로 복사합니다.<br><span style="color:var(--amber-ink)">조사값·사진·선발 표시는 복사되지 않습니다.</span></div>' +
      '<input class="ein" id="dupName" style="margin-top:12px;font-size:15px" value="' + esc(src.name + ' (복사)') + '">' +
      '<div class="ovl-btns"><button class="btn" id="dupCancel">취소</button><button class="btn primary" id="dupOk">복제</button></div>'
    );
    var inp = $('dupName'); try { inp.focus(); inp.select(); } catch (e) {}
    $('dupCancel').onclick = closeOverlay;
    $('dupOk').onclick = function () {
      var nm = (inp.value || '').trim() || (src.name + ' (복사)');
      closeOverlay(); duplicateProject(key, nm);
    };
  }
  function duplicateProject(key, newName) {
    var src = projectOf(key); if (!src) return;
    var base = Date.now(), pid = 'P' + base, made = [];
    src.items.forEach(function (it, gi) {
      var g = it.g;
      made.push({
        id: 'G' + base + '_' + gi, projId: pid, projName: newName, crop: g.crop, color: g.color,
        label: g.label, prefix: g.prefix, surveyDates: [todayStr()],
        traits: JSON.parse(JSON.stringify(g.traits || [])),
        lines: (g.lines || []).map(function (l) { var c = JSON.parse(JSON.stringify(l)); c.selected = false; return c; })
      });
    });
    if (!made.length) { toast('복제할 세대가 없습니다'); return; }
    var at = src.items[src.items.length - 1].idx + 1;
    S.gens.splice.apply(S.gens, [at, 0].concat(made));
    if (S.genIdx >= at) S.genIdx += made.length;
    var f = folderOf(key);
    if (f) { f.ids.push(pid); saveFolders(); }
    kvSet('gens', S.gens).then(function () { renderHome(); toast('복제됨 · ' + newName); });
  }
  async function deleteProject(key) {
    var p = projectOf(key); if (!p) return;
    if (!(await askConfirm('"' + p.name + '" 과제를 삭제할까요?\n세대 ' + p.items.length + '개와 수집한 데이터가 모두 삭제됩니다.', { title: '과제 삭제', danger: true, ok: '삭제' }))) return;
    var ids = p.items.map(function (it) { return it.g.id; });
    S.gens = S.gens.filter(function (g) { return ids.indexOf(g.id) < 0; });
    if (S.genIdx >= S.gens.length) S.genIdx = Math.max(0, S.gens.length - 1);
    // 조사값과 **사진**을 함께 지운다. 예전에는 사진이 그대로 남아 저장공간을 영영 차지했다.
    var delP = obsAll().then(function (all) {
      return txWrite('obs', function (st) { all.forEach(function (r) { if (ids.indexOf(r.genId) >= 0) st.delete(r.k); }); });
    }).then(function () { return deletePhotosOfGens(ids); });
    var wasHome = S.view === 'home';
    kvSet('gens', S.gens).then(function () {
      if (S.gens.length) { var g2 = curGen(); S.lineIdx = 0; S.indiv = 1; S.date = g2.surveyDates[g2.surveyDates.length - 1]; S.trait = g2.traits[0] ? g2.traits[0].id : null; }
      loadVals().then(function () {
        updatePending();
        if (wasHome) renderHomeKeepScroll();        // 홈에서 지웠으면 보던 자리 그대로
        else go('home');
      });
    });
    delP.then(function (n) { if (n) toast('과제 삭제됨 · 사진 ' + n + '장도 지움'); });
    toast('과제 삭제됨');
  }
  async function deleteGen(i) {
    var g = S.gens[i]; if (!g) return;
    if (!(await askConfirm('"' + g.projName + ' · ' + g.label + '"을(를) 삭제할까요?\n수집한 데이터도 함께 삭제됩니다.', { title: '세대 삭제', danger: true, ok: '삭제' }))) return;
    var gid = g.id; S.gens.splice(i, 1);
    if (S.genIdx >= S.gens.length) S.genIdx = S.gens.length - 1; if (S.genIdx < 0) S.genIdx = 0;
    obsAll().then(function (all) {
      return txWrite('obs', function (st) { all.forEach(function (r) { if (r.genId === gid) st.delete(r.k); }); });
    }).then(function () { return deletePhotosOfGens([gid]); });
    kvSet('gens', S.gens).then(function () {
      if (S.gens.length) { var g2 = curGen(); S.lineIdx = 0; S.indiv = 1; S.date = (g2.surveyDates && g2.surveyDates[g2.surveyDates.length - 1]) || todayStr(); S.trait = (g2.traits && g2.traits[0]) ? g2.traits[0].id : null; }
      loadVals().then(function () { updatePending(); go('home'); });
    });
    toast('삭제됨');
  }
  function addGenPopup(projKey, fromIdx, preset) {
    var p = projectOf(projKey), src = S.gens[fromIdx];
    var used = p.items.map(function (it) { return it.g.label; });
    var avail = GEN_ORDER.concat(S.customGens || []).filter(function (x, i, arr) { return used.indexOf(x) < 0 && arr.indexOf(x) === i; }).sort(byGen);
    openOverlay(
      '<div class="ovl-title">세대 추가</div>' +
      '<div class="ovl-msg">이 과제에 추가할 세대를 고르세요. 형질세트와 필드 정보는 <b>' + esc(src.label) + '</b>에서 복사됩니다.</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:7px;margin-top:12px">' + avail.map(function (x) { return '<button class="pill agchip" data-g="' + x + '">' + x + ' <span style="font-size:10px;color:var(--text-muted)">' + genRole(x) + '</span></button>'; }).join('') + '<button class="pill" id="agCustom" style="border-style:dashed">' + ico('plus', 'var(--text-secondary)', 13) + ' 직접 입력</button></div>' +
      '<div style="display:flex;gap:10px;align-items:center;margin-top:14px"><span style="font-size:12px;color:var(--text-secondary)">라벨번호 수</span><input class="ein" id="agN" type="number" value="' + (function () { var u = {}; src.lines.forEach(function (l) { u[l.label] = 1; }); return Object.keys(u).length; })() + '" style="height:40px;width:96px;text-align:center"></div>' +
      '<div class="ovl-btns"><button class="btn" id="agCancel">취소</button><button class="btn primary" id="agOk">추가</button></div>'
    );
    var pick = preset || null;
    document.querySelectorAll('.agchip').forEach(function (b) {
      if (pick && b.getAttribute('data-g') === pick) b.classList.add('on');
      b.onclick = function () { pick = b.getAttribute('data-g'); document.querySelectorAll('.agchip').forEach(function (x) { x.classList.remove('on'); }); b.classList.add('on'); };
    });
    if ($('agCustom')) $('agCustom').onclick = function () {
      askGenLabel(function (v) {
        if (used.indexOf(v) >= 0) { toast('이미 있는 세대입니다'); return; }
        S.customGens = S.customGens || []; if (S.customGens.indexOf(v) < 0) S.customGens.push(v);
        addGenPopup(projKey, fromIdx, v);
      });
    };
    $('agCancel').onclick = closeOverlay;
    $('agOk').onclick = function () {
      if (!pick) { toast('세대를 선택하세요'); return; }
      var n = parseInt($('agN').value) || 0;
      var repsSet = {}; src.lines.forEach(function (l) { repsSet[l.rep || 1] = 1; });
      var reps = Math.max(1, Object.keys(repsSet).length);
      var base = Date.now(), lines = [];
      for (var k = 0; k < n; k++) {
        var num = String(k + 1).padStart(4, '0'), lab = (src.prefix || yy()) + '-' + num;
        for (var rp = 1; rp <= reps; rp++) {
          lines.push({ id: 'L' + String(k + 1).padStart(3, '0') + '_R' + rp, label: lab, rep: rp, block: 'B-' + rp, zone: (src.lines[0] && src.lines[0].zone) || 'A동', row: Math.floor(lines.length / 10) + 1, col: (lines.length % 10) + 1, indivTotal: (src.lines[0] ? src.lines[0].indivTotal : 10), selected: false });
        }
      }
      var ng = { id: 'G' + base, projId: projKeyOf(src), projName: src.projName, crop: src.crop, color: src.color, label: pick, prefix: src.prefix, surveyDates: [todayStr()], traits: JSON.parse(JSON.stringify(src.traits)), lines: lines };
      S.gens.splice(fromIdx + 1, 0, ng);
      if (S.genIdx > fromIdx) S.genIdx++;
      closeOverlay();
      kvSet('gens', S.gens).then(function () { S.editIdx = fromIdx + 1; renderGenEdit(); toast(pick + ' 세대 추가됨'); });
    };
  }
  function geCropChips() {
    var out = WIZ_CROPS.map(function (c) { return { name: c.name, color: c.color }; });
    var pal = ['#8E7CC3', '#C2185B', '#00838F', '#5D8AA8', '#B8860B', '#6D4C41'];
    S.gens.forEach(function (x) { if (x.crop && !out.some(function (o) { return o.name === x.crop; })) out.push({ name: x.crop, color: x.color || pal[out.length % pal.length] }); });
    if (!out.some(function (o) { return o.name === '미분류'; })) out.push({ name: '미분류', color: 'var(--text-muted)' });
    if (S.geCrop && !out.some(function (o) { return o.name === S.geCrop; })) out.push({ name: S.geCrop, color: S.geColor || 'var(--green)' });
    return out;
  }
  function geCropPopup() {
    openOverlay(
      '<div class="ovl-title">작물 직접 입력</div>' +
      '<div class="ovl-msg">목록에 없는 작물명을 입력하세요.</div>' +
      '<input class="ein" id="gcpName" style="margin-top:12px;font-size:15px" placeholder="예) 양파">' +
      '<div class="ovl-btns"><button class="btn" id="gcpCancel">취소</button><button class="btn primary" id="gcpOk">적용</button></div>'
    );
    var inp = $('gcpName'); try { inp.focus(); } catch (e) {}
    $('gcpCancel').onclick = closeOverlay;
    $('gcpOk').onclick = function () {
      var nm = (inp.value || '').trim(); if (!nm) { toast('작물명을 입력하세요'); return; }
      var pal = ['#8E7CC3', '#C2185B', '#00838F', '#5D8AA8', '#B8860B', '#6D4C41'];
      S.geCrop = nm; S.geColor = pal[nm.length % pal.length]; S.geDirty = true;
      closeOverlay(); renderGenEdit();
    };
  }
  /* 형질세트는 과제 하나에 하나 — 세대마다 따로 두지 않는다. (2026-10-20)
   *   기준 세대(보통 과제 수정에서 편집한 세대)의 형질을 과제의 모든 세대에 똑같이 맞춘다.
   *   · 다른 세대에만 있던 형질은 버리지 않고 **뒤에 덧붙여** 합친다 — 적어 둔 값이 사라지면 안 된다.
   *   · 세대마다 형질 id 가 달랐더라도 **이름으로 짝을 맞춰** 조사값의 형질 id 를 새 id 로 옮긴다.
   *   바뀐 조사값 건수를 돌려준다.
   */
  function unifyProjectTraits(pk, master) {
    var items = [];
    S.gens.forEach(function (x) { if (projKeyOf(x) === pk) items.push(x); });
    if (items.length < 2 || !master) return Promise.resolve(0);

    // 1) 합친 형질 목록 — 기준 세대 먼저, 다른 세대에만 있던 이름은 뒤에 붙인다
    var merged = JSON.parse(JSON.stringify(master.traits || []));
    var byName = {}; merged.forEach(function (t) { byName[t.name] = t; });
    items.forEach(function (gg) {
      if (gg.id === master.id) return;
      (gg.traits || []).forEach(function (t) {
        if (byName[t.name]) return;
        var c = JSON.parse(JSON.stringify(t));
        c.id = 'T' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        merged.push(c); byName[c.name] = c;
      });
    });

    // 2) 세대마다 옛 형질 id → 합친 목록의 id 짝을 만든다
    var moves = [];
    items.forEach(function (gg) {
      var map = {}, changed = false;
      (gg.traits || []).forEach(function (t) {
        var hit = byName[t.name];
        if (hit && hit.id !== t.id) { map[t.id] = hit.id; changed = true; }
      });
      if (changed) moves.push({ genId: gg.id, map: map });
      gg.traits = JSON.parse(JSON.stringify(merged));
    });
    if (!moves.length) return Promise.resolve(0);

    // 3) 조사값의 형질 id 를 바꿔 다시 쓴다
    var byGen = {}; moves.forEach(function (m) { byGen[m.genId] = m.map; });
    return obsAll().then(function (all) {
      return new Promise(function (res) {
        var tx = DB.transaction('obs', 'readwrite'), st = tx.objectStore('obs'), n = 0;
        all.forEach(function (r) {
          var map = byGen[r.genId]; if (!map) return;
          var nid = map[r.traitId]; if (!nid) return;
          st.delete(r.k);
          r.traitId = nid;
          r.k = r.genId + ':' + r.lineId + ':' + r.indiv + ':' + r.traitId + (r.date ? ('@' + r.date) : '');
          r.dirty = 1; r.updatedAt = Date.now();
          st.put(r); n++;
        });
        tx.oncomplete = function () { res(n); }; tx.onerror = function () { res(n); };
      });
    }).then(function (n) { return loadVals().then(function () { return n; }); });
  }
  // 형질 묶음을 태그 모양으로 (세대 하나 분)
  function traitTagsOf(gg) {
    return (gg.traits || []).map(function (t) {
      var tag = t.unit ? t.unit : (t.scale ? (typeof t.scale[0] === 'number' ? t.scale.join('·') : t.scale.join('/')) : (t.type === 'counter' ? '개수' : t.type === 'date' ? '날짜' : t.type === 'categorical' ? '항목' : t.type === 'text' ? '문자' : ''));
      return '<span style="display:inline-flex;align-items:center;gap:4px;font-size:12px;background:var(--surface-1);border:0.5px solid var(--border);border-radius:14px;padding:4px 10px;margin:0 6px 6px 0">' + esc(t.name) + (tag ? '<span style="font-size:10px;color:var(--text-muted)">' + esc(tag) + '</span>' : '') + '</span>';
    }).join('');
  }
  function renderGenEdit() {
    var i = S.editIdx, g = S.gens[i]; if (!g) { go('home'); return; }
    if (S.geCropFor !== g.id) { S.geCrop = g.crop; S.geColor = g.color; S.geCropFor = g.id; S.geDirty = false; }
    var v = $('view-genedit');
    var traitTags = traitTagsOf(g);
    var proj = projectOf(projKeyOf(g)) || { items: [{ g: g, idx: i }], name: g.projName };
    var projLineN = proj.items.reduce(function (n, it) { return n + it.g.lines.length; }, 0);
    // 이 화면에서만 쓰는 보기 설정 — null 이면 '전체', 아니면 그 세대만 (저장된 자료는 그대로)
    var viewIdx = (S.geView != null && S.gens[S.geView] && projKeyOf(S.gens[S.geView]) === projKeyOf(g)) ? S.geView : null;
    var shown = (viewIdx == null) ? proj.items : proj.items.filter(function (it) { return it.idx === viewIdx; });
    // 보고 있는 세대의 계통을 한 표로 — 세대 칸을 고치면 저장할 때 그 세대로 옮겨진다
    var nAll = 0, rows = shown.map(function (it) {
      return it.g.lines.map(function (l, li) {
        nAll++;
        var cel = function (f, val, w, extra) {
          return '<td style="padding:3px 2px"><input class="geL" data-g="' + it.idx + '" data-i="' + li + '" data-f="' + f + '" ' + (extra || '') +
            ' value="' + esc(val == null ? '' : String(val)) + '" style="' + (w ? 'width:' + w + ';' : 'width:100%;min-width:0;') +
            'height:34px;font-size:12px;border:0.5px solid var(--border);border-radius:6px;padding:0 ' + (w ? '2px;text-align:center' : '5px') +
            ';background:var(--surface-2);color:var(--text-primary)"></td>';
        };
        return '<tr style="border-top:0.5px solid var(--border)">' +
          '<td style="padding:3px 1px;color:var(--text-muted);font-size:11px;text-align:center">' + nAll + '</td>' +
          cel('label', l.label) +
          cel('pedigree', l.pedigree || '', '', 'placeholder="품종명/Pedigree"') +
          cel('gen', l.gen || it.g.label || '', '44px') +
          cel('rep', l.rep || '', '38px', 'type="number"') +
          cel('indivTotal', l.indivTotal || '', '40px', 'type="number"') +
          '<td style="padding:3px 0"><button class="btn geLdel" data-g="' + it.idx + '" data-i="' + li + '" style="width:28px;height:28px;padding:0;display:flex;align-items:center;justify-content:center;color:var(--danger);border-color:var(--danger-br)">' + ico('circle-x', 'var(--danger)', 13) + '</button></td></tr>';
      }).join('');
    }).join('');
    // 세대 보기 — '전체'면 모아서, 세대를 고르면 그 세대만 (형질·계통 표 모두). 이 화면에서만 쓰는 설정이다.
    var genPick = proj.items.length > 1
      ? '<div style="margin-top:16px"><div class="scroll-x" style="gap:6px;align-items:center"><span style="font-size:12px;color:var(--text-secondary);font-weight:500;flex:0 0 auto">세대 보기</span>' +
        '<button class="pill gegen' + (viewIdx == null ? ' on' : '') + '" data-i="all">전체 <span style="font-size:10px;color:var(--text-muted)">세대 ' + proj.items.length + ' · 계통 ' + projLineN + '</span></button>' +
        proj.items.map(function (it) {
          var on = it.idx === viewIdx;
          return '<button class="pill gegen' + (on ? ' on' : '') + '" data-i="' + it.idx + '">' + esc(it.g.label) + ' <span style="font-size:10px;color:var(--text-muted)">' + genRole(it.g.label) + ' ' + it.g.lines.length + '</span></button>';
        }).join('') + '</div></div>'
      : '';
    v.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;padding:12px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="geBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">과제 수정</div><div style="font-size:11px;color:var(--text-muted)">' + (g.crop ? esc(g.crop) + ' · ' : '') + (viewIdx == null ? '세대 ' + proj.items.length + '개 · 계통 ' + projLineN + '개를 한 번에' : esc(g.label) + ' 세대만 보기 · 계통 ' + nAll + '개') + '</div></div></div>' +
      '<div style="flex:1;padding:16px 14px;overflow:auto">' +
        '<label style="font-size:12px;color:var(--text-secondary);font-weight:500">과제명 <span style="color:var(--text-muted);font-weight:400">(모든 세대에 적용)</span></label><input class="ein" id="geName" style="margin-top:6px" value="' + esc(g.projName) + '">' +
        '<div style="font-size:12px;color:var(--text-secondary);font-weight:500;margin:14px 0 6px">작물 <span style="color:var(--text-muted);font-weight:400">(모든 세대에 적용)</span></div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:8px">' + geCropChips().map(function (c) {
          var on = c.name === S.geCrop;
          return '<button class="pill gecrop' + (on ? ' on' : '') + '" data-c="' + esc(c.name) + '"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + c.color + ';margin-right:5px"></span>' + esc(c.name) + '</button>';
        }).join('') + '<button class="pill" id="geCropAdd" style="border-style:dashed">' + ico('plus', 'var(--text-secondary)', 13) + ' 직접 입력</button></div>' +
        '<label style="font-size:12px;color:var(--text-secondary);font-weight:500;display:block;margin-top:14px">필드 / 구역 <span style="color:var(--text-muted);font-weight:400">(모든 세대에 적용)</span></label><input class="ein" id="geZone" style="margin-top:6px" value="' + esc((g.lines[0] && g.lines[0].zone) || '') + '">' +
        // 경종 개요 — 파종일 · 정식일 (엑셀 야장 B2에 들어갑니다)
        '<div style="font-size:12px;color:var(--text-secondary);font-weight:500;margin:16px 0 6px">경종 개요 <span style="color:var(--text-muted);font-weight:400">(모든 세대에 적용)</span></div>' +
        '<div style="display:flex;gap:8px">' +
          '<div style="flex:1;min-width:0"><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">파종일</div>' +
            '<input class="ein" id="geSow" type="date" style="width:100%" value="' + esc(g.sowDate || '') + '"></div>' +
          '<div style="flex:1;min-width:0"><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">정식일</div>' +
            '<input class="ein" id="gePlant" type="date" style="width:100%" value="' + esc(g.plantDate || '') + '"></div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px">' +
          '<span style="font-size:11px;color:var(--text-muted);line-height:1.6">엑셀 야장의 <b>경종 개요</b> 칸에 들어갑니다.</span>' +
          '<button class="btn" id="geDateClr" style="height:28px;padding:0 10px;font-size:11px;color:var(--text-secondary);flex:0 0 auto">날짜 지우기</button>' +
        '</div>' +
        genPick +
        // traits — 형질세트는 과제 하나에 하나, 모든 세대가 같이 쓴다
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-top:16px;margin-bottom:8px"><span style="font-size:12px;color:var(--text-secondary);font-weight:500">적용 형질 <b style="color:var(--text-primary)">' + g.traits.length + '</b>개' + (proj.items.length > 1 ? ' <span style="color:var(--text-muted);font-weight:400">· 모든 세대 공통</span>' : '') + '</span><button class="btn" id="geTrait" style="height:32px;padding:0 11px;font-size:12px;display:inline-flex;align-items:center;gap:4px">' + ico('adjustments', 'var(--text-primary)', 14) + ' 형질 편집</button></div>' +
        '<div style="max-height:132px;overflow:auto;border:0.5px solid var(--border);border-radius:10px;padding:9px 9px 3px">' + (traitTags || '<span style="font-size:12px;color:var(--text-muted)">형질이 없습니다</span>') + '</div>' +
        (proj.items.length > 1 ? '<div style="font-size:11px;color:var(--text-muted);margin-top:6px;line-height:1.6">형질을 고치면 과제의 <b>세대 ' + proj.items.length + '개 모두</b>에 똑같이 적용됩니다. 적어 둔 조사값은 형질 이름을 따라 그대로 남습니다.</div>' : '') +
        // lines table
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-top:20px;margin-bottom:8px;gap:6px"><span style="font-size:12px;color:var(--text-secondary);font-weight:500;flex:1;min-width:0">등록 조합·계통 <b style="color:var(--text-primary)">' + nAll + '</b>' + (proj.items.length > 1 ? ' <span style="color:var(--text-muted);font-weight:400">· ' + (viewIdx == null ? '세대 ' + proj.items.length + '개 모아 보기' : esc(g.label) + '만 보기') + '</span>' : '') + '</span>' +
          '<button class="btn" id="geAddGen" style="height:32px;padding:0 10px;font-size:12px;display:inline-flex;align-items:center;gap:4px;flex:0 0 auto">' + ico('plus', 'var(--text-primary)', 13) + ' 세대</button>' +
          '<button class="btn" id="geBulk" style="height:32px;padding:0 10px;font-size:12px;display:inline-flex;align-items:center;gap:4px;flex:0 0 auto">' + ico('table', 'var(--text-primary)', 14) + ' 일괄등록</button></div>' +
        '<div style="max-height:360px;overflow:auto;border:0.5px solid var(--border);border-radius:10px">' +
          '<table style="width:100%;border-collapse:collapse;table-layout:fixed"><colgroup><col style="width:22px"><col><col><col style="width:48px"><col style="width:42px"><col style="width:44px"><col style="width:30px"></colgroup><thead><tr style="background:var(--surface-1);position:sticky;top:0;z-index:1"><th style="font-size:11px;padding:6px 1px">#</th><th style="font-size:11px;padding:6px 2px;text-align:left">라벨번호</th><th style="font-size:11px;padding:6px 2px;text-align:left">품종명/Pedigree</th><th style="font-size:11px;padding:6px 1px">세대</th><th style="font-size:11px;padding:6px 1px">반복</th><th style="font-size:11px;padding:6px 1px">개체수</th><th style="padding:0"></th></tr></thead><tbody>' + rows + '</tbody></table>' +
        '</div>' +
        '<button class="btn" id="geLadd" style="width:100%;height:40px;font-size:13px;margin-top:8px;border-style:dashed;color:var(--text-secondary);display:flex;align-items:center;justify-content:center;gap:5px">' + ico('plus', 'var(--text-secondary)', 15) + ' 계통 추가</button>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:8px;line-height:1.6">과제의 <b>모든 세대</b>를 한 표에서 수정합니다. <b>세대</b> 칸을 고치면 저장할 때 그 세대로 옮겨지고(없는 세대면 새로 만듭니다), 조사값·선발 표시도 함께 따라갑니다. 계통을 지우면 그 계통의 수집값도 삭제됩니다.</div>' +
        '<div style="display:flex;gap:8px;margin-top:20px">' +
          (proj.items.length > 1 && viewIdx != null ? '<button class="btn" id="geDelGen" style="flex:1;height:46px;font-size:13px;color:var(--danger);border-color:var(--danger-br);display:flex;align-items:center;justify-content:center;gap:5px">' + ico('trash', 'var(--danger)', 15) + ' ' + esc(g.label) + ' 세대 삭제</button>' : '') +
          '<button class="btn" id="geDel" style="flex:1;height:46px;font-size:13px;color:var(--danger);border-color:var(--danger-br);display:flex;align-items:center;justify-content:center;gap:5px">' + ico('trash', 'var(--danger)', 15) + ' 과제 전체 삭제</button></div>' +
      '</div>' +
      '<div style="padding:10px 14px 16px;border-top:0.5px solid var(--border);background:var(--surface-1)"><button class="btn primary" id="geSave" style="width:100%;height:48px;font-size:15px">저장</button></div>';
    function collect() {
      v.querySelectorAll('.geL').forEach(function (inp) {
        var gi = +inp.getAttribute('data-g'), li = +inp.getAttribute('data-i'), f = inp.getAttribute('data-f');
        var og = S.gens[gi]; if (!og) return;
        var l = og.lines[li]; if (!l) return;
        if (f === 'label') l.label = inp.value.trim() || l.label;
        else if (f === 'pedigree') l.pedigree = inp.value.trim();
        else if (f === 'gen') l.gen = inp.value.trim();
        else if (f === 'rep') { var r = parseInt(inp.value); l.rep = r > 0 ? r : 1; l.block = 'B-' + l.rep; }
        else if (f === 'indivTotal') { var n = parseInt(inp.value); l.indivTotal = n > 0 ? n : 1; }
      });
    }
    v.querySelectorAll('input, select').forEach(function (el) { el.addEventListener('input', function () { S.geDirty = true; }); el.addEventListener('change', function () { S.geDirty = true; }); });
    v.querySelectorAll('.gecrop').forEach(function (b) { b.onclick = function () { var nm = b.getAttribute('data-c'); var c = geCropChips().filter(function (x) { return x.name === nm; })[0]; S.geCrop = nm; S.geColor = (c && c.color) || S.geColor; S.geDirty = true; renderGenEdit(); }; });
    $('geCropAdd').onclick = function () { geCropPopup(); };
    if ($('geDateClr')) $('geDateClr').onclick = function () { $('geSow').value = ''; $('gePlant').value = ''; S.geDirty = true; };
    $('geBack').onclick = function () { askSaveGenEdit(); };
    $('geTrait').onclick = function () { collect(); kvSet('gens', S.gens).then(function () { S.genIdx = i; S.lineIdx = 0; S.indiv = 1; var gg = curGen(); S.date = gg.surveyDates[gg.surveyDates.length - 1]; S.trait = gg.traits[0] ? gg.traits[0].id : null; S.traitEdit = true; S.traitEditFrom = 'genedit'; loadVals().then(function () { go('collect'); }); }); };
    $('geBulk').onclick = function () { collect(); S.bulkIdx = (viewIdx == null ? i : viewIdx); S.bulkStage = 'idle'; S.bulkRows = null; S.bulkFileName = ''; go('bulk'); };
    $('geDel').onclick = function () { deleteProject(projKeyOf(g)); };
    if ($('geDelGen')) $('geDelGen').onclick = function () { collect(); deleteGen(i); };
    v.querySelectorAll('.gegen').forEach(function (b) { b.onclick = function () {
      collect();
      var d = b.getAttribute('data-i');
      kvSet('gens', S.gens).then(function () {
        if (d === 'all') S.geView = null;                 // 전체 보기 — 기준 세대는 그대로 둔다
        else { S.geView = +d; S.editIdx = +d; }           // 그 세대만 보기
        renderGenEdit();
      });
    }; });
    $('geAddGen').onclick = function () { addGenPopup(projKeyOf(g), i); };
    $('geLadd').onclick = function () { collect(); var tg = S.gens[viewIdx == null ? i : viewIdx] || g; var n = tg.lines.length + 1; tg.lines.push({ id: 'L' + Date.now() + '_' + n, label: (tg.prefix || yy()) + '-' + String(n).padStart(4, '0'), pedigree: '', gen: tg.label, rep: 1, block: 'B-1', zone: (tg.lines[0] && tg.lines[0].zone) || 'A동', row: Math.floor((n - 1) / 10) + 1, col: ((n - 1) % 10) + 1, indivTotal: (tg.lines[0] ? tg.lines[0].indivTotal : 10), selected: false }); renderGenEdit(); };
    v.querySelectorAll('.geLdel').forEach(function (b) { b.onclick = function () {
      var gi = +b.getAttribute('data-g'), li = +b.getAttribute('data-i');
      var og = S.gens[gi]; if (!og) return;
      var l = og.lines[li]; if (!l) return;
      var tot = 0; proj.items.forEach(function (it) { tot += it.g.lines.length; });
      if (tot <= 1) { toast('계통은 최소 1개 필요합니다'); return; }
      askConfirm('"' + l.label + '" (' + og.label + ') 계통을 삭제할까요?\n이 계통의 수집값도 삭제됩니다.', { title: '계통 삭제', danger: true, ok: '삭제' }).then(function (ok) {
        if (!ok) return;
        collect();
        var lid = l.id, gid = og.id;
        og.lines.splice(li, 1);
        // 세대가 통째로 비면 그 세대도 없앤다 (지금 편집 기준이던 세대면 남은 첫 세대로 옮긴다)
        if (!og.lines.length) {
          var at = S.gens.indexOf(og);
          S.gens.splice(at, 1);
          var left = projects().filter(function (x) { return x.id === proj.id; })[0];
          S.editIdx = (left && left.items[0]) ? left.items[0].idx : 0;
          if (S.genIdx >= S.gens.length) S.genIdx = Math.max(0, S.gens.length - 1);
        } else if (S.editIdx >= S.gens.length) S.editIdx = S.gens.length - 1;
        obsAll().then(function (all) { var st = os('obs', 'readwrite'); all.forEach(function (r) { if (r.genId === gid && r.lineId === lid) st.delete(r.k); }); });
        kvSet('gens', S.gens).then(function () { renderGenEdit(); });
      });
    }; });
    S._geSave = function () {
      collect();
      var newName = $('geName').value.trim() || g.projName;
      var pk = projKeyOf(g);
      var newCrop = S.geCrop || g.crop, newColor = S.geColor || g.color;
      var sow = ($('geSow') ? $('geSow').value : '') || '', plant = ($('gePlant') ? $('gePlant').value : '') || '';
      S.gens.forEach(function (x) { if (projKeyOf(x) === pk) { x.projName = newName; x.crop = newCrop; x.color = newColor; x.sowDate = sow; x.plantDate = plant; } });
      var zn = $('geZone').value.trim();
      if (zn) S.gens.forEach(function (x) { if (projKeyOf(x) === pk) x.lines.forEach(function (l) { l.zone = zn; }); });
      S.geDirty = false;
      unifyProjectTraits(pk, g)                       // 형질세트는 과제 하나에 하나
        .then(function () { return regroupProjectGens(pk); })
        .then(function (moved) { kvSet('gens', S.gens).then(function () { toast(moved ? '저장됨 · 세대 ' + moved + '건 옮김' : '저장됨'); go('home'); }); });
    };
    $('geSave').onclick = function () { S._geSave(); };
  }
  /* 과제 전체를 '세대' 칸 값대로 다시 묶는다 (과제 수정 화면이 모든 세대를 한 표로 보여 주므로,
   * 어느 줄이든 세대를 고칠 수 있다)
   *   · 이미 있는 세대 이름으로 적으면 그 세대로 **옮기고**, 없는 이름이면 세대를 새로 만든다.
   *   · 옮겨진 계통의 조사값·개체 선발 표시도 함께 따라간다.
   *   · 보내는 쪽과 받는 쪽의 형질 id 가 다르면 **형질 이름으로 짝을 맞춰** 값이 사라지지 않게 한다.
   *     (이름이 같은 형질이 없으면 그 형질을 받는 세대에 복사해 넣는다)
   *   옮긴 계통 수를 돌려준다 (0 이면 바뀐 것 없음).
   */
  function regroupProjectGens(pk) {
    var items = [];
    S.gens.forEach(function (x, ix) { if (projKeyOf(x) === pk) items.push({ g: x, i: ix }); });
    if (!items.length) return Promise.resolve(0);

    // 1) 희망 세대 이름별로 계통을 모은다
    var want = {}, order = [], changed = 0;
    items.forEach(function (it) {
      it.g.lines.forEach(function (l) {
        var lab = String(l.gen == null ? '' : l.gen).trim() || it.g.label;
        if (!want[lab]) { want[lab] = []; order.push(lab); }
        want[lab].push({ l: l, from: it.g });
        if (lab !== it.g.label) changed++;
      });
    });
    items.forEach(function (it) { it.g.lines.forEach(function (l) { delete l.gen; }); });
    if (!changed) return Promise.resolve(0);

    var base = items[0].g;
    var byLabel = {}; items.forEach(function (it) { if (!byLabel[it.g.label]) byLabel[it.g.label] = it.g; });

    // 받는 세대에 같은 이름의 형질이 없으면 복사해 넣고, 보내는 세대의 형질 id → 받는 세대 id 짝을 만든다
    function traitMap(from, to) {
      if (from.id === to.id) return null;
      var byName = {}; (to.traits || []).forEach(function (t) { byName[t.name] = t; });
      var map = {};
      (from.traits || []).forEach(function (t) {
        var hit = byName[t.name];
        if (!hit) { hit = JSON.parse(JSON.stringify(t)); hit.id = 'T' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); to.traits.push(hit); byName[t.name] = hit; }
        map[t.id] = hit.id;
      });
      return map;
    }

    var moves = [], newGens = [], seq = [];
    order.forEach(function (lab, n) {
      var tgt = byLabel[lab];
      if (!tgt) {                                   // 없는 세대 — 새로 만든다
        tgt = { id: 'G' + Date.now() + '_' + n, projId: pk, projName: base.projName, crop: base.crop, color: base.color,
                label: lab, prefix: base.prefix, surveyDates: (base.surveyDates || []).slice(),
                sowDate: base.sowDate || '', plantDate: base.plantDate || '',
                traits: JSON.parse(JSON.stringify(base.traits || [])), lines: [] };
        byLabel[lab] = tgt; newGens.push(tgt);
      }
      var used = {};                                // 받는 세대에서 이미 쓰고 있는 계통 id
      want[lab].forEach(function (w) { if (w.from.id === tgt.id) used[w.l.id] = 1; });
      // 원래 그 세대에 있던 계통이 먼저, 옮겨 온 계통은 뒤에
      var ordered = want[lab].filter(function (w) { return w.from.id === tgt.id; })
                    .concat(want[lab].filter(function (w) { return w.from.id !== tgt.id; }));
      var lines = [];
      ordered.forEach(function (w) {
        var l = w.l;
        if (w.from.id !== tgt.id) {
          var oldId = l.id;
          if (used[l.id]) l.id = 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);   // id 가 겹치면 새로 준다
          used[l.id] = 1;
          moves.push({ fromGen: w.from.id, fromLine: oldId, toGen: tgt.id, toLine: l.id, tmap: traitMap(w.from, tgt) });
        }
        lines.push(l);
      });
      lines.forEach(function (l, li) { l.row = Math.floor(li / 10) + 1; l.col = (li % 10) + 1; });
      tgt.lines = lines;
      seq.push(tgt);
    });

    // 2) 과제의 세대 목록을 새로 만든 뒤 제자리에 끼워 넣는다 (빈 세대는 버린다)
    var keep = seq.filter(function (x) { return x.lines.length; });
    keep.sort(function (a, b) { return byGen(a.label, b.label); });
    var out = [], placed = false;
    S.gens.forEach(function (x) {
      if (projKeyOf(x) === pk) { if (!placed) { out = out.concat(keep); placed = true; } return; }
      out.push(x);
    });
    if (!placed) out = out.concat(keep);
    S.gens = out;
    var first = 0; for (var q = 0; q < S.gens.length; q++) if (projKeyOf(S.gens[q]) === pk) { first = q; break; }
    S.editIdx = first;
    if (!S.gens[S.genIdx] || projKeyOf(S.gens[S.genIdx]) !== pk) S.genIdx = first;
    S.lineIdx = 0; S.indiv = 1;

    if (!moves.length) return Promise.resolve(0);

    // 3) 개체 선발 표시 — 계통 id 가 바뀐 것만 옮긴다
    var idChanged = moves.filter(function (m) { return m.fromLine !== m.toLine; });
    if (idChanged.length) {
      // 계통 id 는 세대마다 따로 매겨져 같은 id 가 다른 세대에도 있을 수 있다.
      // 그 id 를 아직 쓰는 계통이 남아 있으면 원래 표시를 지우지 않고 복사만 한다.
      var stillUsed = {};
      S.gens.forEach(function (x) { x.lines.forEach(function (l) { stillUsed[l.id] = 1; }); });
      idChanged.forEach(function (m) {
        Object.keys(S.indivSel).forEach(function (k) {
          if (k.indexOf(m.fromLine + ':') !== 0) return;
          var iv = k.slice(m.fromLine.length + 1);
          if (S.indivSel[k]) S.indivSel[m.toLine + ':' + iv] = true;
          if (!stillUsed[m.fromLine]) delete S.indivSel[k];
        });
      });
      kvSet('indivSel', S.indivSel);
    }

    // 4) 조사값을 새 세대·새 계통 id 로 옮긴다
    var key = {};
    moves.forEach(function (m) { key[m.fromGen + '|' + m.fromLine] = m; });
    return obsAll().then(function (all) {
      return new Promise(function (res) {
        var tx = DB.transaction('obs', 'readwrite'), st = tx.objectStore('obs');
        all.forEach(function (r) {
          var m = key[r.genId + '|' + r.lineId]; if (!m) return;
          st.delete(r.k);
          r.genId = m.toGen; r.lineId = m.toLine;
          if (m.tmap && m.tmap[r.traitId]) r.traitId = m.tmap[r.traitId];
          r.k = r.genId + ':' + r.lineId + ':' + r.indiv + ':' + r.traitId + (r.date ? ('@' + r.date) : '');
          r.dirty = 1; r.updatedAt = Date.now();
          st.put(r);
        });
        tx.oncomplete = function () { res(moves.length); };
        tx.onerror = function () { res(moves.length); };
      });
    }).then(function (n) { return loadVals().then(function () { return updatePending(); }).then(function () { return n; }); });
  }

  function projRowHTML(p, inFolder) {
    var cur = p.id === curProjKey();
    return '<div class="hprojrow" data-p="' + esc(p.id) + '" style="border:0.5px solid ' + (cur ? 'var(--green)' : 'var(--border-strong)') + ';background:' + (cur ? 'var(--surface-1)' : 'var(--surface-2)') + ';border-radius:11px;margin-bottom:8px;padding:10px 10px' + (inFolder ? ';margin-left:12px' : '') + '">' +
      '<div style="display:flex;align-items:center;gap:9px">' +
        '<div style="width:4px;height:32px;border-radius:2px;background:' + (p.color || 'var(--green)') + '"></div>' +
        '<div class="hprojopen" data-p="' + esc(p.id) + '" style="flex:1;min-width:0;cursor:pointer"><div style="font-size:13px;font-weight:500">' + esc(p.name) + '</div><div style="font-size:11px;color:var(--text-muted)">세대 ' + p.items.length + ' · 라벨번호 ' + p.lines + '</div></div>' +
        (inFolder ? '<button class="btn hprojout" data-p="' + esc(p.id) + '" style="height:30px;padding:0 8px;font-size:11px;flex:0 0 auto">빼기</button>' : '') +
        '<button class="btn hprojcopy" data-p="' + esc(p.id) + '" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center;flex:0 0 auto">' + ico('copy', 'var(--text-secondary)', 16) + '</button>' +
        '<button class="btn hprojedit" data-p="' + esc(p.id) + '" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center;flex:0 0 auto">' + ico('pencil', 'var(--text-secondary)', 16) + '</button>' +
        '<button class="btn hprojdel" data-p="' + esc(p.id) + '" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center;flex:0 0 auto;color:var(--danger);border-color:var(--danger-br)">' + ico('trash', 'var(--danger)', 16) + '</button>' +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:8px;margin-top:9px">' +
        '<div class="scroll-x" style="gap:6px;flex:1;min-width:0">' + p.items.map(function (it) {
          var on = it.idx === S.genIdx;
          return '<button class="pill hgenchip' + (on ? ' on' : '') + '" data-i="' + it.idx + '">' + esc(it.g.label) + ' <span style="font-size:10px;color:var(--text-muted)">' + genRole(it.g.label) + ' ' + it.g.lines.length + '</span></button>';
        }).join('') + '</div>' +
        projDateChip(p) +
      '</div>' +
    '</div>';
  }
  // 과제 카드 오른쪽 — 마지막 조사일 (조사 기록이 없으면 만들어 둔 조사일을 흐리게)
  function projDateChip(p) {
    var d = projDate(p); if (!d || !d.label) return '';
    var col = d.has ? 'var(--text-secondary)' : 'var(--text-muted)';
    return '<div style="flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;font-size:11px;color:' + col + ';white-space:nowrap">' +
      ico('calendar-event', d.has ? 'var(--green-d)' : 'var(--text-muted)', 12) + '조사 ' + esc(d.label) + '</div>';
  }
  // 과제 행을 꾹 눌러 다른 과제·폴더 위로 끌면 폴더로 묶임
  function setupProjDrag() {
    var rows = Array.prototype.slice.call(document.querySelectorAll('.hprojrow'));
    if (!rows.length) return;
    var drag = null, lp = null, target = null, sx = 0, sy = 0;
    function clearHi() { document.querySelectorAll('.hprojrow,.hfolder').forEach(function (e) { e.style.outline = ''; }); }
    function start(row, x, y) {
      if (drag) return;
      drag = { row: row, x0: x, y0: y };
      row.style.opacity = '0.92'; row.style.boxShadow = '0 10px 24px rgba(0,0,0,.22)';
      row.style.position = 'relative'; row.style.zIndex = '5'; row.style.pointerEvents = 'none';
      haptic(18); toast('다른 과제나 폴더 위로 끌어 놓으세요');
    }
    function move(x, y) {
      if (!drag) return;
      drag.row.style.transform = 'translate(' + (x - drag.x0) + 'px,' + (y - drag.y0) + 'px)';
      var el = document.elementFromPoint(x, y);
      var t = el && el.closest ? (el.closest('.hprojrow') || el.closest('.hfolder')) : null;
      if (t === drag.row) t = null;
      if (t !== target) { clearHi(); target = t; if (target) { target.style.outline = '2px solid #639922'; haptic(8); } }
    }
    function end() {
      if (!drag) return;
      var row = drag.row, t = target; drag = null; target = null;
      row.style.transform = ''; row.style.opacity = ''; row.style.boxShadow = ''; row.style.zIndex = ''; row.style.position = ''; row.style.pointerEvents = '';
      clearHi();
      if (!t) return;
      var src = row.getAttribute('data-p');
      if (t.classList.contains('hfolder')) addToFolder(t.getAttribute('data-f'), src);
      else {
        var dst = t.getAttribute('data-p');
        var f = folderOf(dst);
        if (f) addToFolder(f.id, src); else makeFolder(dst, src);
      }
    }
    rows.forEach(function (row) {
      // 그룹화용 드래그: 살짝만 스와이프해도 잡히지 않도록 더 길게(650ms) 지그시 누른 뒤 시작
      function press(x, y) { sx = x; sy = y; cancelLp(); lp = setTimeout(function () { lp = null; start(row, x, y); }, 650); }
      row.addEventListener('pointerdown', function (e) { if (e.target.closest && e.target.closest('button,.pill')) return; press(e.clientX, e.clientY); });
      row.addEventListener('touchstart', function (e) { if (e.target.closest && e.target.closest('button,.pill')) return; var t = e.touches[0]; if (t) press(t.clientX, t.clientY); }, { passive: true });
    });
    function cancelLp() { if (lp) { clearTimeout(lp); lp = null; } }
    // 대기 중 손가락이 조금이라도(12px↑) 움직이면 스크롤/스와이프로 보고 픽업을 취소
    function moveWait(x, y) { if (lp != null && (Math.abs(x - sx) > 12 || Math.abs(y - sy) > 12)) cancelLp(); }
    S._projDrag = { move: move, moveWait: moveWait, end: end, cancel: cancelLp, active: function () { return !!drag; } };
    if (!S._projDragBound) {
      S._projDragBound = true;
      var R = function () { return S._projDrag || null; };
      document.addEventListener('pointermove', function (e) { var r = R(); if (!r) return; if (r.active()) { e.preventDefault(); r.move(e.clientX, e.clientY); } else r.moveWait(e.clientX, e.clientY); }, { passive: false });
      document.addEventListener('touchmove', function (e) { var r = R(); if (!r) return; if (r.active()) { var t = e.touches[0]; if (t) { e.preventDefault(); r.move(t.clientX, t.clientY); } } else { var t2 = e.touches[0]; if (t2) r.moveWait(t2.clientX, t2.clientY); } }, { passive: false });
      document.addEventListener('pointerup', function () { var r = R(); if (r) { r.cancel(); r.end(); } });
      document.addEventListener('touchend', function () { var r = R(); if (r) { r.cancel(); r.end(); } });
    }
  }
  function renderProjList() {
    cleanFolders();
    ensureProjDates();
    var all = projects(), byId = {};
    all.forEach(function (p) { byId[p.id] = p; });
    var html = '', used = {};
    S.folderOpen = S.folderOpen || {};
    folders().forEach(function (f) {
      var ps = f.ids.map(function (k) { return byId[k]; }).filter(Boolean);
      if (!ps.length && !f.manual) return;                  // 끌어서 만든 폴더는 비면 표시하지 않는다
      ps.forEach(function (p) { used[p.id] = 1; });
      var open = S.folderOpen[f.id] === true;   // 기본은 접힘 · 앱 사용 중 사용자가 연 폴더만 열린 상태 유지
      html += '<div class="hfolder" data-f="' + esc(f.id) + '" style="border:0.5px dashed var(--border-strong);border-radius:12px;padding:8px 8px 2px;margin-bottom:10px;background:var(--surface-1)">' +
        '<div style="display:flex;align-items:center;gap:8px;padding:2px 4px 8px">' +
          '<button class="btn hfoldtoggle" data-f="' + esc(f.id) + '" style="width:30px;height:30px;padding:0;display:flex;align-items:center;justify-content:center">' + ico(open ? 'chevron-down' : 'chevron-right', 'var(--text-secondary)', 16) + '</button>' +
          '<div style="flex:1;min-width:0;font-size:13px;font-weight:600">' + ico('folder', 'var(--green)', 14) + ' ' + esc(f.name) + ' <span style="font-size:11px;color:var(--text-muted);font-weight:400">과제 ' + ps.length + '</span></div>' +
          '<button class="btn hfoldedit" data-f="' + esc(f.id) + '" style="width:32px;height:32px;padding:0;display:flex;align-items:center;justify-content:center">' + ico('pencil', 'var(--text-secondary)', 15) + '</button>' +
        '</div>' +
        (open ? (ps.length ? ps.map(function (p) { return projRowHTML(p, true); }).join('')
                           : '<div style="font-size:11px;color:var(--text-muted);text-align:center;padding:10px 6px 12px;line-height:1.6">아직 비어 있습니다<br>아래 과제를 <b>꾹 눌러</b> 이 폴더 위로 끌어다 놓으세요</div>') : '') +
      '</div>';
    });
    all.forEach(function (p) { if (!used[p.id]) html += projRowHTML(p, false); });
    return html;
  }
  // 홈을 다시 그리되 보고 있던 자리(스크롤)를 그대로 둔다 — 과제·세대를 지운 뒤에 쓴다
  function renderHomeKeepScroll() {
    var y = window.scrollY || document.documentElement.scrollTop || 0;
    renderHome();
    var back = function () {
      var max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      window.scrollTo(0, Math.min(y, max));
    };
    back();
    requestAnimationFrame(back);
  }
  function renderHome() {
    var v = $('view-home');
    if (!S.gens.length) { v.innerHTML = homeEmptyHTML(); if ($('heGear')) $('heGear').onclick = function () { go('settings'); }; if ($('heNew')) $('heNew').onclick = function () { startNew(); }; if ($('heLoad')) $('heLoad').onclick = function () { importPopup(); }; return; }
    var g = curGen(), l = curLine();
    var hc = projCounts(projectOf(curProjKey()));
    var pr = projProgress();
    v.innerHTML =
      '<div style="display:flex;align-items:center;gap:11px;padding:16px 16px 10px">' +
        '<div style="width:40px;height:40px;border-radius:11px;background:var(--brand);display:flex;align-items:center;justify-content:center;flex:0 0 auto">' + brandMark(23) + '</div>' +
        '<div style="flex:1"><div style="font-size:18px;font-weight:700">Crop Memo Pro</div><div style="font-size:11px;color:var(--text-muted)">종자연구소 야장 · 버전정보 ' + APP_VERSION + '</div></div>' +
        '<button class="btn" id="hGear" style="width:38px;height:38px;display:flex;align-items:center;justify-content:center;border-radius:10px">' + ico('settings', 'var(--text-secondary)', 20) + '</button>' +
      '</div>' +
      // 기기 백업 — 다운로드 폴더의 CropMemo 폴더로 저장
      '<div id="bkCard" style="margin:8px 14px 0;padding:12px 13px;border-radius:12px;background:var(--surface-1);border:0.5px solid var(--border);display:flex;align-items:center;gap:11px;cursor:pointer">' +
        ico('device-floppy', 'var(--green-d)', 24) +
        '<div style="flex:1"><div style="font-size:13px;font-weight:600">기기 백업</div>' +
          '<div style="font-size:11px;color:' + (bkToday() ? 'var(--green-d)' : 'var(--text-muted)') + ';margin-top:1px">' +
            (bkToday() ? '오늘 백업됨 · ' + bkWhen(S.lastBackup)
                       : (S.lastBackup ? '마지막 백업 ' + bkWhen(S.lastBackup) + (S.bkPending ? ' · 그 뒤 ' + S.bkPending + '건' : '') : '다운로드 폴더 · CropMemo')) + '</div></div>' +
        ico('chevron-right', 'var(--text-muted)', 18) +
      '</div>' +
      '<div style="margin:14px 14px 0;padding:14px;border-radius:14px;background:var(--green-t);border:0.5px solid var(--green-tbr)">' +
        '<div style="font-size:11px;color:var(--green-d);font-weight:600">이어서 수집</div>' +
        '<div style="display:flex;align-items:center;gap:10px;margin-top:8px">' +
          '<div style="width:44px;height:44px;border-radius:10px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;flex:0 0 auto"><span style="font-size:15px;font-weight:700;color:var(--green-ink)">' + esc(g.label) + '</span></div>' +
          '<div style="flex:1"><div style="font-size:14px;font-weight:600">' + esc(g.projName) + '</div><div style="font-size:12px;color:var(--text-secondary);margin-top:1px">' + esc(l.label) + ' · 개체 <b>' + S.indiv + '</b>/' + l.indivTotal + ' · 조합 <b>' + hc.comb + '</b> · 계통 <b>' + hc.line + '</b></div></div>' +
        '</div>' +
        (pr && pr.total ? '<div style="margin-top:11px">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--green-d)">' +
            '<span>' + esc(S.date) + ' 조사 진행</span><span><b>' + pr.done + '</b> / ' + pr.total + ' 개체 · ' + pr.pct + '%</span></div>' +
          '<div style="height:7px;border-radius:4px;background:var(--surface-2);margin-top:5px;overflow:hidden">' +
            '<div style="height:100%;width:' + pr.pct + '%;background:var(--green);border-radius:4px"></div></div>' +
        '</div>' : '') +
        '<button class="btn primary" id="hResume" style="width:100%;height:50px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px;margin-top:12px">' + ico('clipboard-list', 'var(--on-green)', 20) + ' 야장 수집 계속</button>' +
      '</div>' +
      '<div style="display:flex;gap:8px;margin:14px 14px 0">' +
        stat(hc.comb, '조합') + stat(hc.line, '계통') + stat(hc.sel, '선발') +
      '</div>' +
      '<div style="margin:16px 14px 0"><div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px"><span style="font-size:13px;font-weight:600">과제 · 세대</span>' +
          '<div style="display:flex;gap:6px">' +
            '<button class="btn" id="hFolder" style="padding:5px 10px;font-size:12px;display:inline-flex;align-items:center;gap:4px">' + ico('folder-plus', 'var(--text-primary)', 14) + ' 새 폴더</button>' +
            '<button class="btn" id="hNew" style="padding:5px 10px;font-size:12px;display:inline-flex;align-items:center;gap:4px">' + ico('plus', 'var(--text-primary)', 14) + ' 새 과제</button>' +
            '<button class="btn" id="hLoad" style="padding:5px 10px;font-size:12px;display:inline-flex;align-items:center;gap:4px">' + ico('database-import', 'var(--text-primary)', 14) + ' 불러오기</button>' +
          '</div></div>' +
        '<div class="projgrid">' + renderProjList() + '</div>' +
      '</div>' +
      '<div style="height:20px"></div>';
    $('bkCard').onclick = function () { startBackup(); };
    $('hGear').onclick = function () { go('settings'); };
    $('hResume').onclick = function () { go('collect'); };
    $('hFolder').onclick = function () { newFolderPopup(); };
    $('hNew').onclick = function () { startNew(); };
    $('hLoad').onclick = function () { importPopup(); };
    document.querySelectorAll('.hprojopen').forEach(function (b) { b.onclick = function () { var p = projectOf(b.getAttribute('data-p')); if (p && p.items.length) selectGen(p.items[0].idx); }; });
    document.querySelectorAll('.hgenchip').forEach(function (b) { b.onclick = function () { selectGen(+b.getAttribute('data-i')); }; });
    document.querySelectorAll('.hprojedit').forEach(function (b) { b.onclick = function () {
      var p = projectOf(b.getAttribute('data-p')); if (!p || !p.items.length) return;
      S.editIdx = p.items[0].idx; S.geView = null;
      // 세대마다 형질이 갈라져 있었다면 여기서 한 벌로 합친다 (값은 형질 이름을 따라 그대로 남는다)
      unifyProjectTraits(p.id, p.items[0].g).then(function (n) {
        return (n ? kvSet('gens', S.gens) : null);
      }).then(function () { go('genedit'); });
    }; });
    document.querySelectorAll('.hprojdel').forEach(function (b) { b.onclick = function () { deleteProject(b.getAttribute('data-p')); }; });
    document.querySelectorAll('.hprojcopy').forEach(function (b) { b.onclick = function () { duplicateProjectPopup(b.getAttribute('data-p')); }; });
    document.querySelectorAll('.hprojout').forEach(function (b) { b.onclick = function () { removeFromFolder(b.getAttribute('data-p')); }; });
    document.querySelectorAll('.hfoldedit').forEach(function (b) { b.onclick = function () { renameFolderPopup(b.getAttribute('data-f')); }; });
    document.querySelectorAll('.hfoldtoggle').forEach(function (b) { b.onclick = function () { var id = b.getAttribute('data-f'); S.folderOpen = S.folderOpen || {}; S.folderOpen[id] = !S.folderOpen[id]; renderHome(); }; });
    setupProjDrag();
    function stat(n, label) { return '<div style="flex:1;min-width:0;background:var(--surface-1);border-radius:11px;padding:10px 8px"><div style="font-size:19px;font-weight:600">' + n + '</div><div style="font-size:11px;color:var(--text-muted);margin-top:1px">' + label + '</div></div>'; }
  }

  /* 조사 진행률 — 지금 과제의 이번 조사일에 값이 하나라도 들어간 개체 수.
     값은 이미 올라와 있어(S.vals) 기기를 읽지 않는다. */
  function projProgress() {
    if (!valsReady()) return null;
    var key = curProjKey(), done = 0, total = 0, date = S.date;
    S.gens.forEach(function (g) {
      if (projKeyOf(g) !== key) return;
      var ts = g.traits || [];
      (g.lines || []).forEach(function (l) {
        for (var iv = 1; iv <= (l.indivTotal || 0); iv++) {
          total++;
          for (var i = 0; i < ts.length; i++) {
            var v = S.vals[g.id + ':' + l.id + ':' + iv + ':' + ts[i].id + '@' + date];
            if (v != null && v !== '') { done++; break; }
          }
        }
      });
    });
    return { done: done, total: total, pct: total ? Math.round(done / total * 100) : 0, date: date };
  }
  // 이번 조사일에 아직 값이 없는 개체들
  function missingCells() {
    var key = curProjKey(), out = [], date = S.date;
    S.gens.forEach(function (g, gi) {
      if (projKeyOf(g) !== key) return;
      var ts = g.traits || [];
      (g.lines || []).forEach(function (l, li) {
        for (var iv = 1; iv <= (l.indivTotal || 0); iv++) {
          var has = false;
          for (var i = 0; i < ts.length; i++) {
            var v = S.vals[g.id + ':' + l.id + ':' + iv + ':' + ts[i].id + '@' + date];
            if (v != null && v !== '') { has = true; break; }
          }
          if (!has) out.push({ gi: gi, li: li, iv: iv, label: l.label, gen: g.label });
        }
      });
    });
    return out;
  }
  function missingPopup() {
    if (!valsReady()) { toast('조사값을 불러오는 중입니다'); return; }
    var miss = missingCells(), pr = projProgress();
    var head = '<div class="ovl-title">' + ico('search', 'var(--green-d)', 18) + ' 빠진 칸 찾기</div>';
    if (!miss.length) {
      openOverlay(head + '<div class="ovl-msg"><b>' + esc(S.date) + '</b> 조사는 빠진 칸이 없습니다.<br>개체 ' + (pr ? pr.total : 0) + '개 모두 값이 들어 있습니다.</div>' +
        '<div class="ovl-btns"><button class="btn primary" id="mcClose">확인</button></div>');
      $('mcClose').onclick = closeOverlay; return;
    }
    // 라벨번호별로 묶어 보여 준다
    var byLab = [], seen = {};
    miss.forEach(function (m) {
      var k = m.gi + '|' + m.li;
      if (!seen[k]) { seen[k] = { gi: m.gi, li: m.li, label: m.label, gen: m.gen, ivs: [] }; byLab.push(seen[k]); }
      seen[k].ivs.push(m.iv);
    });
    var rows = byLab.slice(0, 80).map(function (r) {
      return '<div class="mcRow" data-g="' + r.gi + '" data-l="' + r.li + '" data-i="' + r.ivs[0] + '" style="display:flex;align-items:center;gap:9px;padding:9px 2px;border-top:1px solid var(--border);cursor:pointer">' +
        '<div style="flex:1;min-width:0"><div style="font-size:13px;font-weight:600;color:var(--text-primary)">' + esc(r.label) + '<span style="font-size:10.5px;color:var(--text-muted);font-weight:400;margin-left:6px">' + esc(r.gen) + '</span></div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:1px">개체 ' + r.ivs.slice(0, 12).join(', ') + (r.ivs.length > 12 ? ' 외 ' + (r.ivs.length - 12) + '개' : '') + '</div></div>' +
        ico('chevron-right', 'var(--text-muted)', 16) + '</div>';
    }).join('');
    openOverlay(head +
      '<div class="ovl-msg"><b>' + esc(S.date) + '</b> 조사 · 아직 값이 없는 개체 <b style="color:var(--amber-ink)">' + miss.length + '개</b>' +
        (pr ? ' (전체 ' + pr.total + '개 중 ' + pr.done + '개 완료)' : '') + '</div>' +
      '<div style="max-height:46vh;overflow:auto;margin-top:4px">' + rows +
        (byLab.length > 80 ? '<div style="padding:9px 2px;font-size:11px;color:var(--text-muted)">… 라벨번호 ' + (byLab.length - 80) + '개 더</div>' : '') + '</div>' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:9px">줄을 누르면 그 개체로 바로 갑니다.</div>' +
      '<div class="ovl-btns"><button class="btn" id="mcClose">닫기</button></div>');
    $('mcClose').onclick = closeOverlay;
    document.querySelectorAll('.mcRow').forEach(function (r) {
      r.onclick = function () {
        closeOverlay();
        S.genIdx = +r.getAttribute('data-g'); S.lineIdx = +r.getAttribute('data-l'); S.indiv = +r.getAttribute('data-i');
        var g2 = curGen();
        if (!traitById(S.trait)) S.trait = (g2.traits[0] || {}).id || null;
        go('collect');
      };
    });
  }

  // ---------- COLLECT ----------
  function wireMissBtn() {
    var b = $('cMiss'); if (b) b.onclick = function () { missingPopup(); };
  }
  function renderCollect() {
    var g = curGen(), l = curLine();
    if (S.traitEdit) { renderTraitEditor(); return; }
    var v = $('view-collect');
    v.innerHTML =
      // compact header
      '<div id="cHead" style="display:flex;align-items:flex-start;gap:9px;padding:10px 12px 9px;border-bottom:0.5px solid var(--border)">' +
        '<button class="btn" id="cBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center;flex:0 0 auto">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button>' +
        '<div style="flex:1;min-width:0"><div style="font-size:16px;font-weight:600">야장 수집</div>' +
          '<div style="font-size:11px;color:var(--text-muted);margin-top:2px">' + esc(g.projName) + ' · ' + esc(g.label) + '</div></div>' +
        '<div style="flex:0 0 auto;display:flex;flex-direction:column;align-items:flex-end;gap:3px">' +
          '<div style="display:flex;gap:6px">' +
          '<button class="btn" id="cUndo" style="padding:5px 9px;font-size:12px;display:flex;align-items:center;gap:4px">' + ico('arrow-back-up', 'var(--text-primary)', 15) + ' 되돌리기<b id="cUndoN" style="font-weight:600;color:var(--green-d)"></b></button>' +
          '<button class="btn" id="cMap" style="padding:5px 10px;font-size:12px;display:flex;align-items:center;gap:4px">' + ico('map-2', 'var(--text-primary)', 15) + ' 필드맵</button>' +
          '</div>' +
          '<span style="font-size:10px;color:var(--text-success)">' + ico('device-floppy', 'var(--text-success)', 12) + ' ' + (S.lastSaved ? tm(S.lastSaved) + ' 저장' : '자동저장') + '</span>' +
        '</div>' +
      '</div>' +
      '<div id="cGenBar" style="padding:8px 12px 0"></div>' +
      '<div id="cSide"><div id="cMapWrap" class="hidden" style="margin:10px 14px 0"></div></div>' +
      '<div id="cMain">' +
      // card
      '<div id="cCard" style="margin:12px 14px 0"></div>' +
      // survey date
      '<div id="cDate" style="padding:10px 14px 2px"></div>' +
      // trait pills
      '<div class="scroll-x" id="cPills" style="padding:8px 14px 8px"></div>' +
      // input
      '<div id="cInput" style="padding:2px 14px 8px;min-height:180px"></div>' +
      '<div id="cHist" style="padding:0 14px 10px"></div>' +
      '<div id="cQuick" style="display:flex;gap:8px;padding:0 14px 10px">' +
        '<button class="btn" id="qPhoto" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('photo', 'var(--text-primary)', 18) + ' 사진<span id="qPhotoN" style="color:var(--green-d);font-weight:600"></span></button>' +
        '<button class="btn" id="qDraw" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('brush', 'var(--text-primary)', 18) + ' 그리기</button>' +
        '<button class="btn" id="qVoice" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('microphone', 'var(--text-primary)', 18) + ' 음성</button>' +
      '</div>' +
      '</div>' +
      // line nav
      '<div id="cNav" style="padding:10px 14px 18px;border-top:0.5px solid var(--border);background:var(--surface-1)">' +
        '<div style="display:flex;align-items:center;justify-content:center;gap:6px;font-size:11px;color:var(--text-muted);margin-bottom:8px">' + ico('chevron-left', 'var(--text-muted)', 15) + ' 좌우: 개체 · 상하: 라벨번호 · <span id="cNum">개체</span> ' + ico('chevron-right', 'var(--text-muted)', 15) + '</div>' +
        '<div style="display:flex;gap:10px">' +
          '<button class="btn" id="cPrev" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:4px">' + ico('chevron-left', 'var(--text-primary)', 16) + ' 이전 라벨번호</button>' +
          '<button class="btn" id="cNext" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:4px">다음 라벨번호 ' + ico('chevron-right', 'var(--text-primary)', 16) + '</button>' +
        '</div>' +
      '</div>' +
      // 하단 빈 공간 채우기 — 이 영역에서도 스와이프로 개체/라벨번호 이동
      '<div id="cFill"></div>';
    v.className = 'view on' + (S.showMap ? ' mapOn' : '');
    renderCard(); renderDate(); renderPills(); renderInput(); renderHist(); renderMap(); renderGenBar();
    $('cNum').textContent = '개체 ' + S.indiv + '/' + total();
    $('cBack').onclick = function () { go('home'); };
    $('cMap').onclick = function () { S.showMap = !S.showMap; renderCollect(); };
    $('cUndo').onclick = function () { undoLast(); };
    paintUndo();
    $('cPrev').onclick = function () { moveLine(-1); };
    $('cNext').onclick = function () { moveLine(1); };
    $('qPhoto').onclick = function () { openPhotos(); };
    $('qDraw').onclick = function () { openDraw(); };
    $('qVoice').onclick = function () { S.voice = { transcript: '', parsed: [], listening: false }; go('voice'); };
    updatePhotoBadge();
    $('cMapWrap').classList.toggle('hidden', !S.showMap);
    // swipe — 좌우: 개체 이동 · 상하: 라벨번호(계통) 이동
    attachSwipe($('cInput'), moveIndiv, moveLine);
    attachSwipe($('cCard'), moveIndiv, moveLine);
    attachSwipe($('cHist'), moveIndiv, moveLine);
    attachSwipe($('cQuick'), moveIndiv, moveLine);
    attachSwipe($('cNav'), moveIndiv, moveLine);
    attachSwipe($('cFill'), moveIndiv, moveLine);
  }
  function refreshCollect() {
    if (S.view !== 'collect' || S.traitEdit) return;
    renderCard(); renderInput(); renderHist();
    // 필드맵은 계통이 바뀔 때만 통째로 다시 그린다. 개체만 옮겼으면 칸 색만 고치면 된다.
    if (S._mapLine !== curLine().id) renderMap(); else paintIndivCur();
    var n = $('cNum'); if (n) n.textContent = '개체 ' + S.indiv + '/' + total();
  }
  /* 과제의 모든 세대를 한 목록으로 본다.
   *   예전에는 세대 칩(F1·F3·F#)을 눌러 한 세대씩만 봤지만, 지금은 세대를 가로질러
   *   라벨번호가 한 줄로 이어진다. 이 줄은 '전체 몇 번째인지'와 지금 세대를 알려 준다.
   *   (이동 자체는 예전부터 projSeq() 로 세대를 넘나들었다)
   */
  function renderGenBar() {
    var bar = $('cGenBar'); if (!bar) return;
    var seq = projSeq(), pos = seqPos(seq);
    if (seq.length < 2) { bar.innerHTML = ''; bar.style.padding = '0'; return; }
    var g = curGen(), p = projectOf(curProjKey());
    var pct = Math.round(((pos + 1) / seq.length) * 100);
    var genTag = (p && p.items.length > 1)
      ? '<span style="flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--text-secondary)">' +
          '<span style="background:var(--green-t);color:var(--green-ink);border-radius:9px;padding:2px 8px;font-weight:600">' + esc(g.label) + '</span>' +
          esc(genRole(g.label)) + ' 세대</span>'
      : '';
    bar.style.padding = '8px 12px 0';
    var pr = projProgress();
    var prTag = pr ? '<button class="btn" id="cMiss" style="flex:0 0 auto;padding:3px 9px;font-size:10.5px;display:inline-flex;align-items:center;gap:4px;border-radius:12px">' +
        '<b style="color:' + (pr.done >= pr.total ? 'var(--green-ink)' : 'var(--text-primary)') + '">' + pr.done + '/' + pr.total + '</b>' +
        '<span style="color:var(--text-muted)">' + (pr.done >= pr.total ? '다 됨' : '빠진 칸') + '</span></button>' : '';
    setTimeout(wireMissBtn, 0);
    bar.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px">' + prTag +
        '<span style="flex:1;min-width:0;font-size:11px;color:var(--text-secondary)">' +
          ico('list-numbers', 'var(--green)', 13) + ' 라벨번호 <b style="color:var(--green-ink)">' + (pos + 1) + '</b> / ' + seq.length +
          (p && p.items.length > 1 ? ' <span style="color:var(--text-muted)">· 세대 ' + p.items.length + '개를 이어서</span>' : '') +
        '</span>' + genTag +
      '</div>' +
      '<div style="height:3px;border-radius:2px;background:var(--surface-1);margin-top:5px;overflow:hidden"><div style="height:100%;width:' + pct + '%;background:#9FBE7C"></div></div>';
  }
  function moveIndiv(d) {
    var nv = Math.max(1, Math.min(total(), S.indiv + d));
    if (nv === S.indiv) return; S.indiv = nv;
    (window.requestAnimationFrame || function (f) { setTimeout(f, 16); })(function () { refreshCollect(); });
  }
  function attachSwipe(el, cb, cbV) {
    if (!el) return;
    el.style.touchAction = cbV ? 'none' : 'pan-y';
    var x0 = null, y0 = null, t0 = 0, sw = false, dir = null;
    function trig(dx) { haptic(15); cb(dx < 0 ? 1 : -1); }
    el.addEventListener('touchstart', function (e) { var t = e.touches && e.touches[0]; if (!t) return; x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); sw = false; dir = null; }, { passive: true });
    el.addEventListener('touchmove', function (e) { if (x0 == null) return; var t = e.touches && e.touches[0]; if (!t) return; var dx = t.clientX - x0, dy = t.clientY - y0;
      if (!dir && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) dir = Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
      if (dir === 'h') { sw = true; e.preventDefault(); }
      else if (dir === 'v' && cbV) { sw = true; e.preventDefault(); }
    }, { passive: false });
    el.addEventListener('touchend', function (e) { if (x0 == null) return; var t = e.changedTouches && e.changedTouches[0]; var dx = t ? t.clientX - x0 : 0, dy = t ? t.clientY - y0 : 0, dt = Date.now() - t0; x0 = null;
      if (sw && dt < 800) {
        if (dir === 'h' && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3) { e.preventDefault(); trig(dx); }
        else if (dir === 'v' && cbV && Math.abs(dy) > 55 && Math.abs(dy) > Math.abs(dx) * 1.3) { e.preventDefault(); haptic(15); cbV(dy < 0 ? 1 : -1); }
      }
      sw = false; dir = null; }, { passive: false });
    el.addEventListener('pointerdown', function (e) { if (e.pointerType === 'touch') return; x0 = e.clientX; y0 = e.clientY; t0 = Date.now(); });
    el.addEventListener('pointerup', function (e) { if (e.pointerType === 'touch') return; if (x0 == null) return; var dx = e.clientX - x0, dy = e.clientY - y0, dt = Date.now() - t0; x0 = null; if (dt >= 800) return;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3) trig(dx);
      else if (cbV && Math.abs(dy) > 55 && Math.abs(dy) > Math.abs(dx) * 1.3) { haptic(15); cbV(dy < 0 ? 1 : -1); }
    });
  }
  function projSeq() {
    var p = projectOf(curProjKey()), seq = [];
    (p ? p.items : []).forEach(function (it) { it.g.lines.forEach(function (l, li) { seq.push({ gi: it.idx, li: li }); }); });
    return seq;
  }
  // 지금 보고 있는 라벨번호가 과제 전체에서 몇 번째인지
  function seqPos(seq) {
    seq = seq || projSeq();
    for (var i = 0; i < seq.length; i++) if (seq[i].gi === S.genIdx && seq[i].li === S.lineIdx) return i;
    return -1;
  }
  // 과제 전체 순서에서 np 번째 라벨번호로 간다 (세대를 넘어가면 형질·조사일을 맞춰 준다)
  function gotoSeqPos(np, quiet) {
    var seq = projSeq();
    if (np < 0 || np >= seq.length) { toast(np < 0 ? '과제의 첫 라벨번호입니다' : '과제의 마지막 라벨번호입니다'); return; }
    var t = seq[np];
    if (t.gi === S.genIdx) { if (t.li === S.lineIdx) return; S.lineIdx = t.li; S.indiv = 1; renderCollect(); return; }
    var keepName = (traitById(S.trait) || {}).name;
    S.genIdx = t.gi; S.lineIdx = t.li; S.indiv = 1;
    var g2 = curGen();
    S.date = (g2.surveyDates && g2.surveyDates[g2.surveyDates.length - 1]) || todayStr();
    var same = null;
    (g2.traits || []).forEach(function (tt) { if (!same && tt.name === keepName) same = tt; });
    S.trait = (same || g2.traits[0] || {}).id || null;
    renderCollect();                 // 값은 이미 올라와 있다 — 바로 넘어간다
  }
  function moveLine(d) {
    var seq = projSeq(), pos = seqPos(seq);
    if (pos < 0) { // 안전장치: 세대 내에서만 이동
      var g0 = curGen(), nv0 = Math.max(0, Math.min(g0.lines.length - 1, S.lineIdx + d));
      if (nv0 === S.lineIdx) return; S.lineIdx = nv0; S.indiv = 1; renderCollect(); return;
    }
    gotoSeqPos(pos + d);
  }

  function renderCard() {
    var g = curGen(), l = curLine(), c = $('cCard'); if (!c) return;
    var isel = !!S.indivSel[l.id + ':' + S.indiv];
    var lsel = !!l.selected;
    var sc = function () { return '<i class="ti ' + (lsel ? 'ti-star-filled' : 'ti-star') + '" style="font-size:9px;color:' + (lsel ? 'var(--green)' : 'var(--text-muted)') + '"></i>'; };
    c.innerHTML = '<div class="card"><div style="display:flex;align-items:flex-start;justify-content:space-between">' +
      '<div style="min-width:0"><div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">' +
        '<span id="cLabel" style="font-size:17px;font-weight:600;cursor:pointer;border-bottom:1px dashed var(--border-strong)">' + esc(l.label) + '</span>' +
        '<span style="font-size:10px;color:var(--text-muted)">' + ico('pencil', 'var(--text-muted)', 12) + ' 정보수정</span>' +
        '<button class="btn" id="cScan" style="padding:2px 7px;font-size:10px;display:inline-flex;align-items:center;gap:3px">' + ico('camera', 'var(--text-primary)', 12) + ' 스캔</button>' +
      '</div>' +
      (l.pedigree ? '<div style="font-size:13px;color:var(--green-d);font-weight:600;margin-top:3px">' + ico('seeding', 'var(--green)', 13) + ' ' + esc(l.pedigree) + '</div>' : '') +
      '<div style="font-size:15px;color:var(--text-secondary);margin-top:3px">개체 <b style="color:var(--green-ink)">' + S.indiv + '</b>/' + l.indivTotal + ' · ' + esc(l.zone) + ' · ' + l.row + '행 ' + l.col + '열 · 반복 ' + l.rep + '</div></div>' +
      '<div style="display:flex;gap:8px;flex:0 0 auto">' +
        '<button class="btn" id="cIsel" style="width:46px;height:46px;display:flex;flex-direction:column;align-items:center;justify-content:center;border-radius:10px;gap:1px' + (isel ? ';background:var(--green-t);border-color:var(--green)' : '') + '"><i class="ti ' + (isel ? 'ti-star-filled' : 'ti-star') + '" style="font-size:20px;color:' + (isel ? 'var(--green)' : 'var(--text-muted)') + '"></i><span style="font-size:8px;color:' + (isel ? 'var(--green-d)' : 'var(--text-muted)') + '">선발</span></button>' +
        '<button class="btn" id="cLsel" style="width:46px;height:46px;display:flex;flex-direction:column;align-items:center;justify-content:center;border-radius:10px;gap:2px' + (lsel ? ';background:var(--green-t);border-color:var(--green)' : '') + '"><span style="display:grid;grid-template-columns:1fr 1fr;gap:1px;line-height:1">' + sc() + sc() + sc() + sc() + '</span><span style="font-size:8px;color:' + (lsel ? 'var(--green-d)' : 'var(--text-muted)') + '">선발</span></button>' +
      '</div></div></div>';
    $('cLabel').onclick = function () { editLine(); };
    $('cScan').onclick = function () { S.ocr = { stage: 'idle', img: null, text: '', conf: 0, status: '' }; go('ocr'); };
    $('cIsel').onclick = function () { var k = l.id + ':' + S.indiv; S.indivSel[k] = !S.indivSel[k]; kvSet('indivSel', S.indivSel); renderCard(); renderMap(); };
    $('cLsel').onclick = function () { l.selected = !l.selected; kvSet('gens', S.gens); renderCard(); renderMap(); };
  }

  function editLine() {
    // 네이티브 prompt()는 설치형 PWA에서 간헐적으로 차단되어(대화상자 반복 차단) 팝업이 안 뜨는 문제가 있어
    // 앱 자체 오버레이 폼으로 교체 — 항상 안정적으로 표시됨
    var l = curLine();
    var fld = function (id, label, val, extra) {
      return '<div style="margin-top:10px"><label style="font-size:12px;color:var(--text-secondary);font-weight:500">' + label + '</label>' +
        '<input class="ein" id="' + id + '" ' + (extra || '') + ' style="margin-top:5px;font-size:15px" value="' + esc(val == null ? '' : String(val)) + '"></div>';
    };
    openOverlay(
      '<div class="ovl-title">' + ico('pencil', 'var(--green-d)', 18) + ' 라벨 정보 수정</div>' +
      fld('elLabel', '라벨번호', l.label) +
      fld('elPed', '품종명/Pedigree', l.pedigree || '') +
      fld('elIndiv', '개체 수', l.indivTotal, 'type="number" inputmode="numeric" min="1"') +
      fld('elRep', '반복(rep)', l.rep, 'type="number" inputmode="numeric" min="1"') +
      '<div class="ovl-btns"><button class="btn" id="elCancel">취소</button><button class="btn primary" id="elOk">저장</button></div>'
    );
    var inp = $('elLabel'); try { inp.focus(); inp.select(); } catch (e) {}
    $('elCancel').onclick = function () { closeOverlay(); };
    $('elOk').onclick = function () {
      var nl = ($('elLabel').value || '').trim(); if (nl) l.label = nl;
      l.pedigree = ($('elPed').value || '').trim();
      var ni = parseInt($('elIndiv').value); if (ni > 0) { l.indivTotal = ni; if (S.indiv > l.indivTotal) S.indiv = l.indivTotal; }
      var nr = parseInt($('elRep').value); if (nr > 0) { l.rep = nr; l.block = 'B-' + nr; }
      closeOverlay();
      kvSet('gens', S.gens); renderCollect(); toast('저장됨');
    };
  }

  function renderDate() {
    var g = curGen(), bar = $('cDate'); if (!bar) return;
    var html = '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">' + ico('calendar-event', 'var(--green-d)', 13) + ' <span style="font-size:11px;color:var(--text-secondary)">조사일</span>';
    g.surveyDates.forEach(function (d) {
      var act = d === S.date;
      html += '<button class="btn" data-d="' + esc(d) + '" style="padding:5px 11px;font-size:12px;border-radius:16px;display:inline-flex;align-items:center;gap:4px' + (act ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">' + esc(d) + (act ? ' ' + ico('pencil', 'var(--green-d)', 11) : '') + '</button>';
    });
    html += '<button class="btn" id="cNewDate" style="padding:5px 10px;font-size:12px;border-radius:16px;border-style:dashed;color:var(--text-secondary)">' + ico('plus', 'var(--text-secondary)', 13) + ' 새 조사</button></div>' +
      '<div style="font-size:10px;color:var(--text-muted);margin-top:4px">조사일 탭 → 수정·삭제 · ' + ico('clock', 'var(--green-d)', 10) + ' 값은 조사일마다 따로 저장됩니다</div>';
    bar.innerHTML = html;
    bar.querySelectorAll('[data-d]').forEach(function (b) { b.onclick = function () { var d = b.getAttribute('data-d'); if (d === S.date) { dateMenu(d); } else { S.date = d; loadValsThen(renderCollect); } }; });
    $('cNewDate').onclick = function () { newDatePopup(); };
  }
  function loadValsThen(cb) { loadVals().then(cb); }
  function closeOverlay() {
    clearInterval(S._bkTick); tipStop(); var o = document.getElementById('ovl'); if (o && o.parentNode) o.parentNode.removeChild(o); }
  function openOverlay(html) {
    closeOverlay();
    var o = document.createElement('div'); o.className = 'ovl'; o.id = 'ovl';
    o.innerHTML = '<div class="ovl-box">' + html + '</div>';
    o.addEventListener('click', function (e) { if (e.target === o && !o.classList.contains('lock')) closeOverlay(); });
    document.body.appendChild(o);
    return o;
  }
  // 확인 팝업 — 브라우저 기본 confirm 은 '주소 내용:' 이 함께 떠서 앱 팝업으로 대신한다
  function askConfirm(msg, opts) {
    opts = opts || {};
    var body = esc(msg).replace(/\n/g, '<br>');
    return new Promise(function (resolve) {
      openOverlay(
        (opts.title ? '<div class="ovl-title">' + esc(opts.title) + '</div>' : '') +
        '<div class="ovl-msg"' + (opts.big ? ' style="font-size:26px;line-height:1.45;color:var(--text-primary);font-weight:600;text-align:center;padding:8px 0 4px"' : '') + '>' + body + '</div>' +
        '<div class="ovl-btns"><button class="btn" id="cfNo">취소</button>' +
        '<button class="btn' + (opts.danger ? '' : ' primary') + '" id="cfYes"' +
          (opts.danger ? ' style="background:var(--danger-fill);border-color:#A5342A;color:#fff;font-weight:600"' : '') + '>' + esc(opts.ok || '확인') + '</button></div>'
      );
      $('cfNo').onclick = function () { closeOverlay(); resolve(false); };
      $('cfYes').onclick = function () { closeOverlay(); resolve(true); };
    });
  }
  function dateMenu(d) {
    var g = curGen(), only = g.surveyDates.length <= 1;
    openOverlay(
      '<div class="ovl-title">' + ico('calendar-event', 'var(--green-d)', 18) + ' 조사일 ' + esc(d) + '</div>' +
      '<div class="ovl-msg">이 조사일을 수정하거나 삭제할 수 있습니다.' + (only ? '<br><span style="color:var(--amber)">조사일이 하나뿐이라 삭제할 수 없습니다.</span>' : '') + '</div>' +
      '<div class="ovl-btns">' +
        '<button class="btn" id="dmCancel">취소</button>' +
        '<button class="btn primary" id="dmEdit">' + ico('pencil', 'var(--on-green)', 15) + ' 수정</button>' +
        '<button class="btn" id="dmDel" style="color:var(--danger);border-color:var(--danger-br)' + (only ? ';opacity:.45' : '') + '">' + ico('trash', 'var(--danger)', 15) + ' 삭제</button>' +
      '</div>'
    );
    $('dmCancel').onclick = closeOverlay;
    $('dmEdit').onclick = function () { dateEditPopup(d); };
    $('dmDel').onclick = function () { if (only) { toast('조사일은 최소 1개 필요합니다'); return; } dateDeletePopup(d); };
  }
  function dateEditPopup(d) {
    openOverlay(
      '<div class="ovl-title">조사일 수정</div>' +
      '<div class="ovl-msg">새 조사일을 입력하세요. 이 날짜로 입력한 값도 함께 옮겨집니다.</div>' +
      '<input class="ein" id="dmInput" style="margin-top:12px;text-align:center;font-size:16px;font-weight:600" value="' + esc(d) + '">' +
      '<div class="ovl-btns"><button class="btn" id="dmBack">취소</button><button class="btn primary" id="dmSave">저장</button></div>'
    );
    var inp = $('dmInput'); try { inp.focus(); inp.select(); } catch (e) {}
    $('dmBack').onclick = closeOverlay;
    $('dmSave').onclick = function () {
      var nv = (inp.value || '').trim();
      if (!nv) { toast('조사일을 입력하세요'); return; }
      closeOverlay();
      if (nv !== d) renameSurveyDate(d, nv);
    };
  }
  function dateDeletePopup(d) {
    openOverlay(
      '<div class="ovl-title" style="color:var(--danger)">조사일 삭제</div>' +
      '<div class="ovl-msg"><b>' + esc(d) + '</b> 조사일을 삭제할까요?<br>이 날짜에 입력한 시계열 값도 함께 삭제되며 되돌릴 수 없습니다.</div>' +
      '<div class="ovl-btns"><button class="btn" id="dmNo">취소</button><button class="btn" id="dmYes" style="background:var(--danger-fill);border-color:#A93226;color:#fff;font-weight:600">삭제</button></div>'
    );
    $('dmNo').onclick = closeOverlay;
    $('dmYes').onclick = function () { closeOverlay(); deleteSurveyDate(d); };
  }
  function deleteSurveyDate(d) {
    var g = curGen(), idx = g.surveyDates.indexOf(d); if (idx < 0) return;
    if (g.surveyDates.length <= 1) { toast('조사일은 최소 1개 필요합니다'); return; }
    g.surveyDates.splice(idx, 1);
    if (S.date === d) S.date = g.surveyDates[g.surveyDates.length - 1];
    obsAll().then(function (all) {
      return new Promise(function (res) {
        var tx = DB.transaction('obs', 'readwrite'), st = tx.objectStore('obs');
        all.forEach(function (r) { if (r.genId !== g.id || r.date !== d) return; if (recSeries(r)) st.delete(r.k); else { r.date = ''; r.dirty = 1; r.updatedAt = Date.now(); st.put(r); } });
        tx.oncomplete = function () { res(); }; tx.onerror = function () { res(); };
      });
    }).then(function () { return kvSet('gens', S.gens); }).then(function () { return loadVals(); }).then(function () { updatePending(); renderCollect(); toast('조사일 삭제됨 · ' + d); });
  }
  function newDatePopup() {
    var g = curGen();
    openOverlay(
      '<div class="ovl-title">새 조사 시작</div>' +
      '<div class="ovl-msg">조사일을 입력하세요. 앞선 조사일의 값은 그대로 남고, 새 조사일은 빈 칸에서 시작합니다.</div>' +
      '<input class="ein" id="dmInput" style="margin-top:12px;text-align:center;font-size:16px;font-weight:600" value="' + esc(todayStr()) + '">' +
      '<div class="ovl-btns"><button class="btn" id="dmBack">취소</button><button class="btn primary" id="dmSave">시작</button></div>'
    );
    var inp = $('dmInput'); try { inp.focus(); inp.select(); } catch (e) {}
    $('dmBack').onclick = closeOverlay;
    $('dmSave').onclick = function () {
      var d = (inp.value || '').trim(); if (!d) { toast('조사일을 입력하세요'); return; }
      closeOverlay();
      if (g.surveyDates.indexOf(d) < 0) { g.surveyDates.push(d); kvSet('gens', S.gens); }
      S.date = d; loadValsThen(renderCollect); toast(d + ' 조사 시작');
    };
  }
  function renameSurveyDate(oldD, newD) {
    var g = curGen(), idx = g.surveyDates.indexOf(oldD); if (idx < 0) return;
    if (g.surveyDates.indexOf(newD) >= 0) { toast('이미 있는 조사일입니다'); return; }
    g.surveyDates[idx] = newD; if (S.date === oldD) S.date = newD;
    obsAll().then(function (all) {
      return new Promise(function (res) {
        var tx = DB.transaction('obs', 'readwrite'), st = tx.objectStore('obs');
        all.forEach(function (r) { if (r.genId === g.id && r.date === oldD) { if (recSeries(r)) { st.delete(r.k); r.k = r.k.replace('@' + oldD, '@' + newD); } r.date = newD; r.dirty = 1; r.updatedAt = Date.now(); st.put(r); } });
        tx.oncomplete = function () { res(); }; tx.onerror = function () { res(); };
      });
    }).then(function () { return kvSet('gens', S.gens); }).then(function () { return loadVals(); }).then(function () { updatePending(); renderCollect(); toast('조사일 수정됨 · ' + newD); });
  }

  function renderPills() {
    var g = curGen(), p = $('cPills'); if (!p) return; p.innerHTML = '';
    g.traits.forEach(function (t) {
      var has = getValFor(t.id) != null && getValFor(t.id) !== '';
      var b = document.createElement('button');
      b.className = 'pill' + (t.id === S.trait ? ' on' : '');
      b.innerHTML = (has ? '<i class="ti ti-check" style="font-size:13px"></i>' : '') + esc(t.name);
      b.onclick = function () { S.trait = t.id; renderPills(); renderInput(); renderHist(); };
      p.appendChild(b);
    });
    var eb = document.createElement('button'); eb.className = 'btn'; eb.style.cssText = 'border-radius:18px;padding:6px 12px;font-size:12px;white-space:nowrap;display:inline-flex;align-items:center;gap:4px;color:var(--text-secondary);flex:0 0 auto'; eb.innerHTML = ico('adjustments', 'var(--text-secondary)', 14) + ' 형질 수정'; eb.onclick = function () { S.traitEdit = true; S.traitEditFrom = null; renderCollect(); }; p.appendChild(eb);
  }
  function getValFor(tid) { return S.vals[valKey(curLine().id, S.indiv, tid)]; }

  function renderInput() {
    var t = traitById(S.trait), area = $('cInput'); if (!area) return; area.innerHTML = '';
    var v = getValFor(t.id);
    var head = document.createElement('div'); head.style.cssText = 'display:flex;align-items:baseline;justify-content:space-between;margin-bottom:8px';
    var hu = headUnit(t);
    head.innerHTML = '<div style="font-size:15px;font-weight:600">' + esc(t.name) + (hu ? ' <span style="font-size:12px;color:var(--text-muted);font-weight:400">(' + hu + ')</span>' : '') + ' <span style="font-size:11px;color:var(--green-d)">· ' + S.date + '</span>' + '</div><div id="cAvg" style="font-size:11px;color:var(--text-muted)"></div>';
    area.appendChild(head);

    if (t.type === 'numeric' || t.type === 'counter' || t.type === 'ratio') {
      var disp = document.createElement('div');
      disp.className = 'numDisp'; disp.style.cssText = 'height:54px;border:0.5px solid var(--border-strong);border-radius:12px;display:flex;align-items:center;justify-content:flex-end;gap:6px;padding:0 16px;font-size:28px;font-weight:500;color:' + ((v == null || v === '') ? 'var(--text-muted)' : 'var(--text-primary)');
      disp.innerHTML = '<span>' + ((v == null || v === '') ? '—' : esc(v)) + '</span>' + (t.type === 'ratio' ? '<span style="font-size:17px;color:var(--text-secondary)">%</span>' : '');
      area.appendChild(disp);
      var pad = document.createElement('div'); pad.className = 'grid'; pad.style.cssText = 'grid-template-columns:repeat(3,1fr);gap:8px;margin-top:10px';
      ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'del'].forEach(function (kk) {
        var b = document.createElement('button'); b.className = 'key';
        b.innerHTML = kk === 'del' ? '<i class="ti ti-backspace" style="font-size:22px"></i>' : kk;
        b.onclick = function () {
          var cur = (getValFor(t.id) || '').toString();
          if (kk === 'del') cur = cur.slice(0, -1);
          else if (kk === '.') { if (cur.indexOf('.') < 0 && cur !== '') cur += '.'; }
          else cur += kk;
          if (t.type === 'ratio' && parseFloat(cur) > 100) cur = '100';
          setVal(t.id, cur).then(function () { renderInput(); renderPills(); renderHist(); });
        };
        pad.appendChild(b);
      });
      area.appendChild(pad);
      renderAvg(t);
    } else if (t.type === 'rating' || t.type === 'categorical') {
      var opts = t.type === 'rating' ? t.scale : t.options;
      // 등급·항목형 칸은 화면 오른쪽에 모아 둔다 — 한 손으로 들고 엄지로 누르기 쉽게.
      // (칸이 많아 넘치면 왼쪽으로 밀려 나므로 잘리지 않는다)
      var wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:2px;width:72%;margin-left:auto';
      opts.forEach(function (o) {
        var on = String(v) === String(o);
        var b = document.createElement('button'); b.className = 'btn'; b.style.cssText = 'min-width:52px;height:48px;font-size:16px;font-weight:600;border-radius:12px' + (on ? ';background:var(--green);border-color:var(--green-d);color:#fff' : '');
        b.textContent = o;
        b.onclick = function () { var cur = getValFor(t.id); var nv = (String(cur) === String(o)) ? '' : String(o); setVal(t.id, nv).then(function () { renderInput(); renderPills(); renderHist(); }); };
        wrap.appendChild(b);
      });
      // 목록에 없는 값이 이미 들어 있으면 그 값도 칸으로 보여 준다 (예전 항목명·불러온 자료)
      var vv = String(v == null ? '' : v).trim();
      if (vv && !opts.some(function (o) { return String(o) === vv; })) {
        var ob = document.createElement('button'); ob.className = 'btn';
        ob.style.cssText = 'min-width:52px;height:48px;font-size:16px;font-weight:600;border-radius:12px;background:var(--amber);border-color:#8A5A14;color:#fff';
        ob.textContent = vv;
        ob.onclick = function () { setVal(t.id, '').then(function () { renderInput(); renderPills(); renderHist(); }); };
        wrap.appendChild(ob);
        var w2 = document.createElement('div');
        w2.style.cssText = 'font-size:11px;color:var(--amber);margin-top:8px;line-height:1.6';
        w2.textContent = '‘' + vv + '’ 은(는) 지금 ' + (t.type === 'rating' ? '척도' : '항목') + ' 목록에 없는 값입니다. 값은 그대로 저장돼 있고, 눌러서 지우거나 형질 수정에서 목록에 다시 넣을 수 있습니다.';
        area.appendChild(wrap); area.appendChild(w2);
      } else area.appendChild(wrap);
      if (t.type === 'rating') { var note = document.createElement('div'); note.style.cssText = 'font-size:11px;color:var(--text-muted);margin-top:10px'; note.textContent = (typeof t.scale[0] === 'number') ? '척도 ' + t.scale.join('·') + ' · 평균 집계' : '표현형/유전형 등급 · 분포 집계'; area.appendChild(note); }
    } else if (t.type === 'date') {
      var inp = document.createElement('input'); inp.type = 'date'; inp.className = 'ein'; if (v) inp.value = v;
      inp.onchange = function () { setVal(t.id, inp.value).then(function () { renderPills(); }); };
      area.appendChild(inp);
    } else { // text
      var isImg = typeof v === 'string' && v.indexOf('data:image') === 0;
      if (isImg) {
        var box = document.createElement('div');
        box.innerHTML = '<img src="' + v + '" style="width:100%;max-height:200px;object-fit:contain;border:0.5px solid var(--border-strong);border-radius:10px;background:var(--surface-2)">' +
          '<div style="display:flex;gap:8px;margin-top:8px"><button class="btn" id="txDraw" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('pencil', 'var(--text-primary)', 16) + ' 다시 그리기</button><button class="btn" id="txText" style="flex:1;height:44px;font-size:13px">글자로 입력</button></div>';
        area.appendChild(box);
        $('txDraw').onclick = function () { S.write = { tid: t.id }; go('write'); };
        $('txText').onclick = function () { setVal(t.id, '').then(function () { renderInput(); renderPills(); renderHist(); }); };
      } else {
        var ta = document.createElement('textarea'); ta.className = 'ein'; ta.style.height = '84px'; ta.style.padding = '10px 12px'; ta.style.resize = 'none'; if (v) ta.value = v;
        // 글자를 칠 때마다 저장하면 쓰기가 너무 잦다 — 잠깐 멈추면 저장하고, 칸을 벗어날 때 한 번 더 저장한다
        ta.oninput = function () {
          S.vals[valKey(curLine().id, S.indiv, t.id)] = ta.value;   // 화면·집계용 값은 즉시 반영
          clearTimeout(S._taT); S._taT = setTimeout(function () { setVal(t.id, ta.value); }, 350);
        };
        ta.onblur = function () { clearTimeout(S._taT); setVal(t.id, ta.value).then(renderPills); };
        area.appendChild(ta);
        var db = document.createElement('button'); db.className = 'btn'; db.style.cssText = 'width:100%;height:44px;font-size:13px;margin-top:8px;display:flex;align-items:center;justify-content:center;gap:6px';
        db.innerHTML = ico('pencil', 'var(--text-primary)', 16) + ' 손글씨 · 그리기';
        db.onclick = function () { S.write = { tid: t.id }; go('write'); };
        area.appendChild(db);
        var note = document.createElement('div'); note.style.cssText = 'font-size:11px;color:var(--text-muted);margin-top:8px'; note.textContent = '사용자가 쓰거나 그릴 수 있습니다.'; area.appendChild(note);
      }
    }
  }
  function renderAvg(t) {
    var el = $('cAvg'); if (!el) return;
    var g = curGen(), l = curLine(), vals = [];
    for (var iv = 1; iv <= l.indivTotal; iv++) { var val = S.vals[valKey(l.id, iv, t.id)]; if (val != null && val !== '' && !isNaN(parseFloat(val))) vals.push(parseFloat(val)); }
    if ((t.type === 'numeric' || t.type === 'ratio' || t.type === 'counter') && vals.length) {
      var m = vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
      el.textContent = '계통 평균 ' + (Math.round(m * 10) / 10) + headUnit(t) + ' (n=' + vals.length + ')';
    } else el.textContent = '';
  }

  function renderHist() {
    var h = $('cHist'); if (!h) return; h.innerHTML = '';
    var t = traitById(S.trait), g = curGen(), l = curLine();
    if (!t) return;
    var parts = g.surveyDates.map(function (d) { var vv = S.vals[g.id + ':' + l.id + ':' + S.indiv + ':' + t.id + '@' + d]; return '<span style="' + (d === S.date ? 'color:var(--green-ink);font-weight:600' : 'color:var(--text-secondary)') + '">' + d + ' ' + ((vv == null || vv === '') ? '—' : esc(vv)) + '</span>'; });
    h.innerHTML = '<div class="card" style="font-size:11px;color:var(--text-secondary)">' + ico('history', 'var(--green-d)', 12) + ' 이 개체 ' + esc(t.name) + ' 추이 · ' + parts.join(' → ') + '</div>';
  }

  var UNREADABLE = '판독불가';
  // 모든 등급(rating) 척도에 '판독불가'를 마지막에 한 번만 추가한다.
  // - 숫자 척도(1·3·5·7·9)든 문자 척도(R/IR/S)든, 기본값이든 사용자가 값을 바꾼 경우든 '판독불가'를 붙임
  // - 이미 '판독불가'가 있으면 중복 없이 그대로 유지
  // (rating 형질에만 호출되므로 무조건 추가해도 안전)
  function withUnreadable(scale) {
    scale = (scale && scale.length) ? scale.slice() : [1, 3, 5, 7, 9];
    if (scale.some(function (x) { return String(x) === UNREADABLE; })) return scale;
    scale.push(UNREADABLE);
    return scale;
  }
  function parseScale(s) {
    var parts = String(s).split(/[\s,·]+/).filter(function (x) { return x !== ''; });
    if (!parts.length) return withUnreadable([1, 3, 5, 7, 9]);
    // 토큰별로 숫자는 숫자로, 나머지(판독불가 등)는 문자로 보존 → 숫자 등급은 계속 평균 집계됨
    var mapped = parts.map(function (x) { return /^-?\d+(\.\d+)?$/.test(x) ? Number(x) : x; });
    return withUnreadable(mapped);
  }
  function teConfig(t, i, px) {
    px = px || 'tE';
    if (t.type === 'numeric') {
      var units = ['mm', 'cm', 'm', 'g', 'kg', 'mg', 'SHU', 'Brix', '°', '점'];
      var chips = units.map(function (u) { return '<button class="btn ' + px + '-uchip" data-i="' + i + '" data-u="' + u + '" style="padding:4px 9px;font-size:12px;border-radius:14px' + (t.unit === u ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink)' : '') + '">' + u + '</button>'; }).join('');
      return '<div style="margin-top:9px"><div style="font-size:11px;color:var(--text-secondary);margin-bottom:5px">측정 단위</div><div style="display:flex;flex-wrap:wrap;gap:6px">' + chips + '</div><input class="ein ' + px + '-unit" data-i="' + i + '" placeholder="직접 입력 (예: mmol/L)" style="height:36px;margin-top:6px;font-size:13px" value="' + esc(t.unit || '') + '"></div>';
    }
    if (t.type === 'rating') {
      return '<div style="margin-top:9px"><div style="font-size:11px;color:var(--text-secondary);margin-bottom:5px">척도 · 공백이나 콤마로 구분</div><input class="ein ' + px + '-scale" data-i="' + i + '" data-old="' + esc((t.scale || withUnreadable([1, 3, 5, 7, 9])).join(' ')) + '" placeholder="예: 1 3 5 7 9  또는  R IR S" style="height:38px;font-size:14px" value="' + esc((t.scale || withUnreadable([1, 3, 5, 7, 9])).join(' ')) + '"><div style="font-size:10px;color:var(--text-muted);margin-top:4px">숫자만 입력하면 평균·분산분석, 문자는 분포로 집계됩니다. 등급에는 <b>판독불가</b>가 자동 포함됩니다.</div></div>';
    }
    if (t.type === 'categorical') {
      var items = (t.options || []).map(function (o, oi) { return '<div style="display:flex;gap:6px;align-items:center;margin-bottom:5px"><input class="ein ' + px + '-opt" data-i="' + i + '" data-oi="' + oi + '" data-old="' + esc(o) + '" style="flex:1;height:36px;font-size:13px" value="' + esc(o) + '"><button class="btn ' + px + '-optdel" data-i="' + i + '" data-oi="' + oi + '" style="width:36px;height:36px;flex:0 0 auto;color:var(--danger);border-color:var(--danger-br);display:flex;align-items:center;justify-content:center">' + ico('circle-x', 'var(--danger)', 15) + '</button></div>'; }).join('');
      return '<div style="margin-top:9px"><div style="font-size:11px;color:var(--text-secondary);margin-bottom:5px">항목 · 추가·이름 변경</div>' + items + '<button class="btn ' + px + '-optadd" data-i="' + i + '" style="width:100%;height:38px;font-size:13px;border-style:dashed;color:var(--text-secondary);display:flex;align-items:center;justify-content:center;gap:5px">' + ico('plus', 'var(--text-secondary)', 15) + ' 항목 추가</button></div>';
    }
    if (t.type === 'text') {
      return '<div style="margin-top:9px;font-size:12px;color:var(--green-d);background:var(--green-t);border-radius:8px;padding:8px 10px">' + ico('pencil', 'var(--green-d)', 13) + ' 사용자가 쓰거나 그릴 수 있습니다.</div>';
    }
    return '';
  }
  /* 항목·척도의 이름을 바꾸면 이미 적어 둔 조사값도 새 이름으로 함께 바꾼다.
     (예전에는 값이 옛 이름 그대로 남아 목록에 없는 글자가 되어 화면에서 사라진 것처럼 보였다) */
  function teRename(tid, from, to) {
    from = String(from == null ? '' : from).trim(); to = String(to == null ? '' : to).trim();
    if (!from || !to || from === to) return;
    S.teRenames = S.teRenames || [];
    for (var i = 0; i < S.teRenames.length; i++) {
      var r = S.teRenames[i];
      if (r.tid === tid && r.from === from) { r.to = to; return; }   // 같은 칸을 또 고쳤으면 덮어쓴다
    }
    S.teRenames.push({ tid: tid, from: from, to: to });
  }
  // 적어 둔 이름 변경을 조사값에 한 번에 적용한다 (바뀐 값 개수를 돌려준다)
  async function applyTraitRenames(g) {
    var list = S.teRenames || []; S.teRenames = [];
    if (!list.length || !g) return 0;
    var byTrait = {};
    list.forEach(function (r) { byTrait[r.tid] = byTrait[r.tid] || {}; if (!(r.from in byTrait[r.tid])) byTrait[r.tid][r.from] = r.to; });
    var all = await obsAll(), n = 0;
    await new Promise(function (res) {
      var tx = DB.transaction('obs', 'readwrite'), st = tx.objectStore('obs');
      all.forEach(function (r) {
        if (r.genId !== g.id) return;
        var m = byTrait[r.traitId]; if (!m) return;
        var v = String(r.value == null ? '' : r.value).trim();
        if (!v || !(v in m)) return;
        r.value = m[v]; r.updatedAt = Date.now(); r.dirty = 1;
        st.put(r); n++;
      });
      tx.oncomplete = function () { res(); }; tx.onerror = function () { res(); };
    });
    return n;
  }
  function syncTE() {
    var g = curGen();
    document.querySelectorAll('.tE-name').forEach(function (inp) { var t = g.traits[+inp.getAttribute('data-i')]; if (t) t.name = inp.value.trim() || t.name; });
    document.querySelectorAll('.tE-unit').forEach(function (inp) { var t = g.traits[+inp.getAttribute('data-i')]; if (t) t.unit = inp.value.trim(); });
    document.querySelectorAll('.tE-scale').forEach(function (inp) {
      var t = g.traits[+inp.getAttribute('data-i')]; if (!t) return;
      var next = parseScale(inp.value), prev = parseScale(inp.getAttribute('data-old') || '');
      for (var k = 0; k < Math.min(prev.length, next.length); k++) teRename(t.id, prev[k], next[k]);
      inp.setAttribute('data-old', next.join(' '));
      t.scale = next;
    });
    g.traits.forEach(function (t, i) {
      if (t.type !== 'categorical') return;
      var arr = [];
      document.querySelectorAll('.tE-opt[data-i="' + i + '"]').forEach(function (inp) {
        var val = inp.value.trim(), old = inp.getAttribute('data-old');
        if (val && old) { teRename(t.id, old, val); inp.setAttribute('data-old', val); }
        if (val) arr.push(val);
      });
      t.options = arr.length ? arr : ['항목1'];
    });
  }
  function renderTraitEditor() {
    var g = curGen(), v = $('view-collect');
    var types = [['numeric', '수치형'], ['ratio', '비율(%)'], ['rating', '등급'], ['counter', '카운터'], ['categorical', '항목형'], ['date', '날짜형'], ['text', '문자형']];
    var rows = g.traits.map(function (t, i) {
      var opts = types.map(function (tp) { return '<option value="' + tp[0] + '"' + (t.type === tp[0] ? ' selected' : '') + '>' + tp[1] + '</option>'; }).join('');
      return '<div class="tE-card" data-i="' + i + '" style="background:var(--surface-1);border-radius:12px;padding:11px 12px;margin-bottom:8px"><div style="display:flex;gap:6px;align-items:center">' +
        '<button class="btn tE-grip" data-i="' + i + '" title="끌어서 순서 바꾸기" style="width:40px;height:46px;flex:0 0 auto;padding:0;display:flex;align-items:center;justify-content:center;touch-action:none;cursor:grab;background:var(--surface-2);border-color:var(--border-strong)">' + ico('grip-vertical', 'var(--text-secondary)', 19) + '</button>' +
        '<input class="ein tE-name" data-i="' + i + '" style="flex:1;min-width:0;height:40px" value="' + esc(t.name) + '">' +
        '<button class="btn tE-up" data-i="' + i + '" style="width:30px;height:38px;flex:0 0 auto;padding:0;font-size:13px;line-height:1' + (i === 0 ? ';opacity:.35' : '') + '">▲</button>' +
        '<button class="btn tE-down" data-i="' + i + '" style="width:30px;height:38px;flex:0 0 auto;padding:0;font-size:13px;line-height:1' + (i === g.traits.length - 1 ? ';opacity:.35' : '') + '">▼</button>' +
        '<button class="btn tE-del" data-i="' + i + '" style="width:38px;height:38px;flex:0 0 auto;color:var(--danger);border-color:var(--danger-br);display:flex;align-items:center;justify-content:center;padding:0">' + ico('trash', 'var(--danger)', 16) + '</button></div><div style="display:flex;gap:10px;align-items:center;margin-top:8px"><select class="ein tE-type" data-i="' + i + '" style="flex:1;height:40px">' + opts + '</select></div>' + teConfig(t, i) + '</div>';
    }).join('');
    v.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;padding:12px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="tEBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">형질세트 편집</div><div style="font-size:11px;color:var(--text-muted)">' + (g.crop ? esc(g.crop) + ' · ' : '') + esc(g.label) + ' · ' + g.traits.length + '개 형질</div></div></div>' +
      '<div class="tewrap"><div class="tescroll" style="flex:1;padding:14px 26px 14px 14px" id="tEScroll"><div id="tEList">' + rows + '</div>' +
        '<button class="btn" id="tEAdd" style="width:100%;height:46px;font-size:14px;margin-top:6px;display:flex;align-items:center;justify-content:center;gap:6px;border-style:dashed;color:var(--text-secondary)">' + ico('plus', 'var(--text-secondary)', 18) + ' 형질 추가</button>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:12px;line-height:1.6">' + ico('grip-vertical', 'var(--text-secondary)', 13) + ' <b>왼쪽 손잡이(점 여섯 개)를 눌러서 끌면</b> 형질 순서가 바뀝니다. <b>▲▼ 버튼</b>으로도 됩니다. 손잡이 말고 다른 곳은 아무리 눌러도 순서가 바뀌지 않으니, 이름·척도 칸은 마음 놓고 누르고 화면도 자유롭게 넘기세요. 종류마다 아래 칸에서 단위·척도·항목을 설정할 수 있습니다. <b>항목·척도의 이름을 바꾸면 이미 적어 둔 조사값도 새 이름으로 함께 바뀝니다.</b></div>' +
      '</div>' +
      '<div class="tebar" id="tEBar"><div class="tethumb" id="tEThumb"></div></div></div>' +
      '<div style="padding:10px 14px 16px;border-top:0.5px solid var(--border);background:var(--surface-1)"><button class="btn primary" id="tEDone" style="width:100%;height:48px;font-size:15px">완료</button></div>';
    function done() {
      syncTE(); S.traitEdit = false; var back = S.traitEditFrom; S.traitEditFrom = null;
      applyTraitRenames(g)
        .then(function (n) { if (n) { updatePending(); toast('바뀐 이름에 맞춰 조사값 ' + n + '건도 함께 고쳤습니다'); } })
        .then(function () { return kvSet('gens', S.gens); })
        .then(function () { return loadVals(); })
        .then(function () { return back === 'genedit' ? unifyProjectTraits(projKeyOf(g), g) : null; })
        .then(function () { return kvSet('gens', S.gens); })
        .then(function () { if (!traitById(S.trait)) S.trait = g.traits[0] ? g.traits[0].id : null; if (back === 'genedit') { S.editIdx = S.genIdx; go('genedit'); } else renderCollect(); });
    }
    $('tEBack').onclick = done; $('tEDone').onclick = done;
    v.querySelectorAll('.tE-name').forEach(function (inp) { inp.onchange = function () { var t = g.traits[+inp.getAttribute('data-i')]; t.name = inp.value.trim() || t.name; }; });
    v.querySelectorAll('.tE-type').forEach(function (sel) { sel.onchange = function () { syncTE(); var t = g.traits[+sel.getAttribute('data-i')]; t.type = sel.value; if (t.type === 'rating' && !t.scale) t.scale = withUnreadable([1, 3, 5, 7, 9]); if (t.type === 'categorical' && (!t.options || !t.options.length)) t.options = ['항목1', '항목2', '항목3']; normalizeUnit(t); t.series = inferSeries(t); renderTraitEditor(); }; });
    v.querySelectorAll('.tE-del').forEach(function (b) { b.onclick = function () { var i = +b.getAttribute('data-i'); if (g.traits.length <= 1) { toast('형질은 최소 1개 필요합니다'); return; } askConfirm('"' + g.traits[i].name + '" 형질을 삭제할까요?', { title: '형질 삭제', danger: true, ok: '삭제' }).then(function (ok) { if (!ok) return; syncTE(); var tid = g.traits[i].id; g.traits.splice(i, 1); obsAll().then(function (all) { var st = os('obs', 'readwrite'); all.forEach(function (r) { if (r.genId === g.id && r.traitId === tid) st.delete(r.k); }); }); renderTraitEditor(); }); }; });
    v.querySelectorAll('.tE-unit').forEach(function (inp) { inp.oninput = function () { g.traits[+inp.getAttribute('data-i')].unit = inp.value.trim(); }; });
    v.querySelectorAll('.tE-uchip').forEach(function (b) { b.onclick = function () { syncTE(); g.traits[+b.getAttribute('data-i')].unit = b.getAttribute('data-u'); renderTraitEditor(); }; });
    v.querySelectorAll('.tE-scale').forEach(function (inp) { inp.oninput = function () { g.traits[+inp.getAttribute('data-i')].scale = parseScale(inp.value); }; });
    v.querySelectorAll('.tE-opt').forEach(function (inp) { inp.oninput = function () { var t = g.traits[+inp.getAttribute('data-i')], oi = +inp.getAttribute('data-oi'); if (t.options) t.options[oi] = inp.value; }; });
    v.querySelectorAll('.tE-optdel').forEach(function (b) { b.onclick = function () { syncTE(); var t = g.traits[+b.getAttribute('data-i')], oi = +b.getAttribute('data-oi'); t.options.splice(oi, 1); if (!t.options.length) t.options = ['항목1']; renderTraitEditor(); }; });
    v.querySelectorAll('.tE-optadd').forEach(function (b) { b.onclick = function () { syncTE(); var t = g.traits[+b.getAttribute('data-i')]; t.options = t.options || []; t.options.push('항목' + (t.options.length + 1)); renderTraitEditor(); }; });
    $('tEAdd').onclick = function () { syncTE(); var nt = { id: 't' + Date.now(), name: '새 형질', type: 'numeric', unit: '' }; nt.series = inferSeries(nt); g.traits.push(nt); renderTraitEditor(); };
    v.querySelectorAll('.tE-up').forEach(function (b) { b.onclick = function () { var i = +b.getAttribute('data-i'); if (i <= 0) return; syncTE(); moveTrait(g, i, i - 1); }; });
    v.querySelectorAll('.tE-down').forEach(function (b) { b.onclick = function () { var i = +b.getAttribute('data-i'); if (i >= g.traits.length - 1) return; syncTE(); moveTrait(g, i, i + 1); }; });
    setupTraitReorder(g);
    setupTraitScrollbar();
  }
  function moveTrait(g, from, to) {
    if (to < 0 || to >= g.traits.length || from === to) return;
    var t = g.traits.splice(from, 1)[0];
    g.traits.splice(to, 0, t);
    kvSet('gens', S.gens).then(function () { renderTraitEditor(); haptic(14); });
  }
  /* 형질세트 편집의 오른쪽 스크롤 띠 — 눌러서 그 자리로, 끌어서 따라 움직인다.
     안드로이드 기본 스크롤바는 넘길 때만 잠깐 보여 잡기 어려워 직접 만든다.
     이 화면은 창(window) 전체가 움직이므로 창 스크롤을 기준으로 계산한다. */
  function setupTraitScrollbar() {
    var bar = $('tEBar'), th = $('tEThumb');
    if (!bar || !th) return;
    var MIN = 46;
    function place() {
      var tb = document.getElementById('tabbar');
      var bottom = (tb && !tb.classList.contains('hidden')) ? Math.max(0, window.innerHeight - tb.getBoundingClientRect().top) : 0;
      bar.style.top = '0px'; bar.style.bottom = bottom + 'px';
    }
    function sizes() {
      var vh = window.innerHeight, dh = document.documentElement.scrollHeight;
      var bh = bar.clientHeight, max = Math.max(0, dh - vh);
      var h = max ? Math.max(MIN, Math.round(bh * vh / dh)) : bh;
      return { bh: bh, max: max, h: h, run: Math.max(1, bh - h) };
    }
    function paint() {
      place();
      var z = sizes();
      if (!z.max) { bar.classList.add('hide'); return; }
      bar.classList.remove('hide');
      th.style.height = z.h + 'px';
      var y = window.scrollY || document.documentElement.scrollTop || 0;
      th.style.top = Math.round(y / z.max * z.run) + 'px';
    }
    function jump(clientY) {
      var z = sizes(); if (!z.max) return;
      var r = bar.getBoundingClientRect();
      var y = clientY - r.top - z.h / 2;                     // 손가락이 손잡이 가운데에 오도록
      window.scrollTo(0, Math.max(0, Math.min(z.max, y / z.run * z.max)));
      paint();
    }
    var dragging = false;
    function down(y) { dragging = true; bar.classList.add('on'); jump(y); }
    function up() { if (!dragging) return; dragging = false; bar.classList.remove('on'); }
    bar.addEventListener('pointerdown', function (e) { e.preventDefault(); e.stopPropagation(); down(e.clientY); });
    bar.addEventListener('touchstart', function (e) { var t = e.touches[0]; if (t) { e.preventDefault(); e.stopPropagation(); down(t.clientY); } }, { passive: false });
    if (!S._tebarBound) {
      S._tebarBound = true;
      document.addEventListener('pointermove', function (e) { if (S._tebarMove) S._tebarMove(e.clientY, e); }, { passive: false });
      document.addEventListener('touchmove', function (e) { var t = e.touches[0]; if (t && S._tebarMove) S._tebarMove(t.clientY, e); }, { passive: false });
      document.addEventListener('pointerup', function () { if (S._tebarUp) S._tebarUp(); });
      document.addEventListener('touchend', function () { if (S._tebarUp) S._tebarUp(); });
      document.addEventListener('pointercancel', function () { if (S._tebarUp) S._tebarUp(); });
      window.addEventListener('scroll', function () { if (S._tebarPaint) S._tebarPaint(); }, { passive: true });
      window.addEventListener('resize', function () { if (S._tebarPaint) S._tebarPaint(); });
    }
    S._tebarMove = function (y, e) { if (!dragging) return; if (e && e.cancelable) e.preventDefault(); jump(y); };
    S._tebarUp = up;
    S._tebarPaint = function () { if (document.getElementById('tEBar')) paint(); else S._tebarPaint = null; };
    paint();
    setTimeout(paint, 80);                                   // 글꼴·그림이 자리잡은 뒤 한 번 더
  }
  function setupTraitReorder(g) {
    var list = $('tEList'); if (!list) return;
    var drag = null, lp = null;
    function cards() { return Array.prototype.slice.call(list.querySelectorAll('.tE-card')); }
    function startDrag(card, y) {
      if (drag) return;
      syncTE();
      drag = { card: card, y0: y, dy: 0 };
      card.style.transition = 'none'; card.style.opacity = '0.94'; card.style.boxShadow = '0 10px 24px rgba(0,0,0,.22)';
      card.style.position = 'relative'; card.style.zIndex = '5'; card.style.pointerEvents = 'none';
      haptic(18);
    }
    // 손가락 아래에 있는 카드를 기준으로 자리를 바꾸고, 끌던 카드는 손가락에 붙어 있게 유지
    function moveDrag(x, y) {
      if (!drag) return;
      drag.dy = y - drag.y0;
      drag.card.style.transform = 'translateY(' + drag.dy + 'px)';
      var el = document.elementFromPoint(x == null ? 40 : x, y);
      var over = el && el.closest ? el.closest('.tE-card') : null;
      if (!over || over === drag.card || over.parentNode !== list) return;
      if (Date.now() - (drag.lastSwap || 0) < 220) return;
      var r = over.getBoundingClientRect();
      var below = !!(drag.card.compareDocumentPosition(over) & 4); // 아래쪽 카드인가
      var enter = below ? (y > r.top + r.height * 0.35) : (y < r.bottom - r.height * 0.35);
      if (!enter) return;
      var beforeTop = drag.card.getBoundingClientRect().top;
      list.insertBefore(drag.card, below ? over.nextSibling : over);
      drag.card.style.transform = 'translateY(0px)';
      var newTop = drag.card.getBoundingClientRect().top;
      drag.dy = beforeTop - newTop;
      drag.y0 = y - drag.dy;
      drag.card.style.transform = 'translateY(' + drag.dy + 'px)';
      drag.lastSwap = Date.now();
      haptic(10);
    }
    function endDrag() {
      if (!drag) return;
      var card = drag.card; drag = null;
      card.style.transform = ''; card.style.opacity = ''; card.style.boxShadow = ''; card.style.zIndex = ''; card.style.position = ''; card.style.pointerEvents = '';
      var order = cards().map(function (c) { return +c.getAttribute('data-i'); });
      if (order.every(function (v, i) { return v === i; })) return;
      g.traits = order.map(function (idx) { return g.traits[idx]; });
      kvSet('gens', S.gens).then(function () { renderTraitEditor(); toast('형질 순서 변경됨'); });
    }
    list.querySelectorAll('.tE-grip').forEach(function (h) {
      h.addEventListener('pointerdown', function (e) { e.preventDefault(); startDrag(h.closest('.tE-card'), e.clientY); });
      h.addEventListener('touchstart', function (e) { var t = e.touches[0]; if (t) { e.preventDefault(); startDrag(h.closest('.tE-card'), t.clientY); } }, { passive: false });
    });
    // 카드 아무 데나 꾹 눌러도 끌리던 동작은 없앴다.
    // 칸을 고르거나 화면을 넘기다가 형질 순서가 제멋대로 바뀌는 일이 많아,
    // 순서 바꾸기는 왼쪽 손잡이(⠿)와 ▲▼ 버튼으로만 한다.
    function cancelLp() { if (lp) { clearTimeout(lp); lp = null; } }
    S._reorder = { move: moveDrag, end: endDrag, cancel: cancelLp, active: function () { return !!drag; } };
    if (!S._reorderBound) {
      S._reorderBound = true;
      var R = function () { return S._reorder || null; };
      document.addEventListener('pointermove', function (e) { var r = R(); if (!r) return; if (r.active()) { e.preventDefault(); r.move(e.clientX, e.clientY); } else r.cancel(); }, { passive: false });
      document.addEventListener('touchmove', function (e) { var r = R(); if (!r) return; if (r.active()) { var t = e.touches[0]; if (t) { e.preventDefault(); r.move(t.clientX, t.clientY); } } else r.cancel(); }, { passive: false });
      document.addEventListener('pointerup', function () { var r = R(); if (r) { r.cancel(); r.end(); } });
      document.addEventListener('touchend', function () { var r = R(); if (r) { r.cancel(); r.end(); } });
      document.addEventListener('pointercancel', function () { var r = R(); if (r) { r.cancel(); r.end(); } });
    }
  }

  // ---------- FIELD MAP ----------
  function renderMap() {
    var wrap = $('cMapWrap'); if (!wrap) return;
    var g = curGen(), l = curLine();
    wrap.innerHTML =
      '<div class="card">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">' +
          '<span style="font-size:12px;font-weight:600">' + ico('map-2', 'var(--green)', 14) + ' 필드맵</span>' +
          '<button class="btn" id="mFilter" style="padding:5px 11px;font-size:12px;border-radius:16px' + (S.showSelOnly ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink)' : '') + '">' + ico('star', S.showSelOnly ? 'var(--green)' : 'var(--text-secondary)', 13) + ' 선발만 보기</button>' +
        '</div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--text-secondary);margin-bottom:6px"><span>' + ico('seeding', 'var(--green)', 13) + ' 개체 순번 (탭 이동)</span><span><span style="color:var(--gold)">★</span> 선발 · <span id="mIhint"></span></span></div>' +
        '<div class="grid" id="mIndiv" style="gap:4px"></div>' +
        '<div class="mlgd"><span><i class="mk mk-some"></i>일부 적음</span><span><i class="mk mk-all"></i>다 적음</span><span><i class="mk mk-cur"></i>지금 칸</span></div>' +
        '<div id="mIfoot" style="font-size:11px;color:var(--text-muted);margin-top:6px"></div>' +
        '<div style="height:1px;background:var(--border);margin:12px 0"></div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--text-secondary);margin-bottom:6px"><span>' + ico('layout-grid', 'var(--green)', 12) + ' 조합·계통 순번 · 과제 전체 (탭 이동)</span><span><span style="color:var(--gold-lite)">★</span> 계통 · <span style="color:var(--gold);font-size:8px">★</span> 개체</span></div>' +
        '<div id="mLineScroll" style="overflow:auto"><div class="grid" id="mLine" style="gap:4px"></div></div>' +
        '<div id="mLfoot" style="font-size:11px;color:var(--text-muted);margin-top:6px"></div>' +
      '</div>';
    $('mFilter').onclick = function () { S.showSelOnly = !S.showSelOnly; renderMap(); };
    var cols = 10, cell = Math.max(24, Math.floor((wrap.clientWidth - 24 - 4 * 9) / 10));
    S._mapLine = l.id;
    // 개체 선발이 있는 계통을 한 번에 모아 둔다 (계통마다 선발목록 전체를 훑으면 계통수 × 선발수 만큼 늘어난다)
    var selLines = {};
    for (var sk in S.indivSel) { if (S.indivSel[sk]) selLines[sk.slice(0, sk.lastIndexOf(':'))] = 1; }

    // individual map
    var gi = $('mIndiv'); gi.style.gridTemplateColumns = 'repeat(' + Math.min(cols, total()) + ',' + cell + 'px)';
    var ish = 0;
    for (var iv = 1; iv <= total(); iv++) (function (iv) {
      if (S.showSelOnly && !S.indivSel[l.id + ':' + iv]) return;
      var b = document.createElement('button'); b.className = 'mm'; b.style.width = cell + 'px'; b.style.height = cell + 'px';
      b.setAttribute('data-iv', iv);
      b.textContent = iv;
      paintCell(b, iv === S.indiv, indivFill(l.id, iv));
      if (S.indivSel[l.id + ':' + iv]) { var st = document.createElement('span'); st.className = 'mstar'; st.textContent = '★'; st.style.cssText = 'position:absolute;top:-2px;right:0;font-size:9px;color:' + (iv === S.indiv ? 'var(--on-green)' : 'var(--gold)'); b.appendChild(st); }
      b.onclick = function () { S.indiv = iv; renderCollect(); };
      gi.appendChild(b); ish++;
    })(iv);
    if (S.showSelOnly && ish === 0) gi.innerHTML = '<div style="grid-column:1/-1;font-size:11px;color:var(--text-muted);text-align:center;padding:6px 0">선발된 개체가 없습니다</div>';
    var iselN = 0; for (var q = 1; q <= total(); q++) if (S.indivSel[l.id + ':' + q]) iselN++;
    $('mIfoot').textContent = l.label + ' · ' + (S.showSelOnly ? '선발 ' + iselN + '개체' : '총 ' + total() + '개체 · 선발 ' + iselN);
    $('mIhint').textContent = '현재 ' + S.indiv + '/' + total();

    // line map — 과제의 모든 세대를 한 줄로 이어서 보여 준다 (세대가 바뀌는 칸은 테두리로 표시)
    var gl2 = $('mLine'); gl2.style.gridTemplateColumns = 'repeat(' + cols + ',' + cell + 'px)';
    var seq = projSeq(), here = seqPos(seq);
    var lsh = 0, lselN = 0, lselI = 0, prevGi = null;
    seq.forEach(function (sq, i) {
      var sg = S.gens[sq.gi]; if (!sg) return;
      var ln = sg.lines[sq.li]; if (!ln) return;
      if (ln.selected) lselN++; else if (selLines[ln.id]) lselI++;
      var newGen = prevGi !== null && sq.gi !== prevGi; prevGi = sq.gi;
      if (S.showSelOnly && !ln.selected && !selLines[ln.id]) return;
      var b = document.createElement('button'); b.className = 'mm'; b.style.width = cell + 'px'; b.style.height = cell + 'px';
      var isCur = i === here;
      if (isCur) { b.style.background = 'var(--green)'; b.style.color = 'var(--on-green)'; b.style.borderColor = 'var(--green-d)'; }
      if (newGen) { b.style.borderLeft = '2px solid #639922'; }      // 세대가 바뀌는 자리
      if (ln.selected) {
        b.innerHTML = '<span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:' + Math.round(cell * 0.98) + 'px;color:' + (isCur ? '#E0B94F' : '#EBCB78') + ';pointer-events:none">★</span><span style="position:relative;z-index:1;font-weight:600">' + (i + 1) + '</span>';
      } else {
        b.textContent = (i + 1);
        if (selLines[ln.id]) { var stq = document.createElement('span'); stq.textContent = '★'; stq.style.cssText = 'position:absolute;top:-2px;right:0;font-size:9px;color:' + (isCur ? 'var(--on-green)' : 'var(--gold)'); b.appendChild(stq); }
      }
      b.title = sg.label + ' · ' + ln.label;
      b.onclick = function () { gotoSeqPos(i, true); };
      gl2.appendChild(b); lsh++;
    });
    if (S.showSelOnly && lsh === 0) gl2.innerHTML = '<div style="grid-column:1/-1;font-size:11px;color:var(--text-muted);text-align:center;padding:6px 0">선발된 항목이 없습니다</div>';
    var pj = projectOf(curProjKey());
    var genTxt = (pj && pj.items.length > 1) ? ' · 세대 ' + pj.items.length + '개 이어 보기' : '';
    $('mLfoot').textContent = S.showSelOnly ? ('계통선발 ' + lselN + ' · 개체선발 있는 계통 ' + lselI) : ('총 ' + seq.length + ' 계통' + genTxt + ' · 선발 ' + lselN);
  }
  // 개체만 옮겼을 때 — 필드맵을 다시 만들지 않고 개체 칸 색만 고친다
  function paintIndivCur() {
    var gi = $('mIndiv'); if (!gi) { renderMap(); return; }
    var l = curLine();
    for (var i = 0; i < gi.children.length; i++) {
      var b = gi.children[i], iv = +b.getAttribute('data-iv'); if (!iv) continue;
      var cur = iv === S.indiv;
      paintCell(b, cur, indivFill(l.id, iv));
      var st = b.querySelector('span.mstar'); if (st) st.style.color = cur ? 'var(--on-green)' : 'var(--gold)';
    }
    var ih = $('mIhint'); if (ih) ih.textContent = '현재 ' + S.indiv + '/' + total();
  }
  /* 필드맵 개체 칸 색 (26.12.3)
       0 = 아직 안 함 · 1 = 일부만 적음 · 2 = 이 조사일의 형질을 모두 적음
     예전에는 '하나라도 있으면' 한 가지 색이었고, 그 색마저 바탕색과 거의 같아 보이지 않았다.
     진행률·빠진 칸 찾기의 기준('하나라도 있으면 완료')은 그대로다 — 여기서만 한 단계 더 나눈다. */
  function indivFill(lineId, iv) {
    var g = curGen(), ts = (g && g.traits) || [], pre = g.id + ':' + lineId + ':' + iv + ':', suf = '@' + S.date, got = 0;
    for (var i = 0; i < ts.length; i++) {
      var v = S.vals[pre + ts[i].id + suf];
      if (v != null && v !== '') got++;
    }
    return !got ? 0 : (got >= ts.length ? 2 : 1);
  }
  function paintCell(b, cur, fill) {
    b.classList.remove('mm-some', 'mm-all', 'mm-cur');
    b.classList.add(cur ? 'mm-cur' : (fill === 2 ? 'mm-all' : (fill === 1 ? 'mm-some' : 'mm-none')));
    if (cur || fill) b.classList.remove('mm-none');
  }
  function indivEntered(lineId, iv) { return indivFill(lineId, iv) > 0; }

  // ---------- PUBLICATION CHARTS (ggpubr style) ----------
  var CW = 720, CH = 470, CM = { l: 84, r: 26, t: 54, b: 78 };
  function axLabel(t) { return esc(t == null ? '' : String(t)); }
  function niceTicks(min, max, n) {
    if (!(max > min)) { max = min + 1; }
    var span = max - min, step = Math.pow(10, Math.floor(Math.log(span / n) / Math.LN10));
    var err = (span / n) / step;
    if (err >= 7.5) step *= 10; else if (err >= 3.5) step *= 5; else if (err >= 1.5) step *= 2;
    var t0 = Math.ceil(min / step) * step, out = [];
    for (var v = t0; v <= max + step * 0.5; v += step) out.push(Math.round(v * 1e6) / 1e6);
    return out;
  }
  function svgOpen() { return '<svg xmlns="http://www.w3.org/2000/svg" width="' + CW + '" height="' + CH + '" viewBox="0 0 ' + CW + ' ' + CH + '" font-family="Helvetica, Arial, \'Noto Sans KR\', sans-serif"><rect width="' + CW + '" height="' + CH + '" fill="var(--surface-2)"/>'; }
  function svgFrame(title, xlab, ylab) {
    var x0 = CM.l, y0 = CH - CM.b, x1 = CW - CM.r, y1 = CM.t;
    return '<text x="' + (CW / 2) + '" y="30" text-anchor="middle" font-size="19" font-weight="700" fill="var(--text-primary)">' + axLabel(title) + '</text>' +
      '<line x1="' + x0 + '" y1="' + y0 + '" x2="' + x1 + '" y2="' + y0 + '" stroke="var(--text-primary)" stroke-width="1.3"/>' +
      '<line x1="' + x0 + '" y1="' + y0 + '" x2="' + x0 + '" y2="' + y1 + '" stroke="var(--text-primary)" stroke-width="1.3"/>' +
      '<text x="' + ((x0 + x1) / 2) + '" y="' + (CH - 22) + '" text-anchor="middle" font-size="15" fill="var(--text-primary)">' + axLabel(xlab) + '</text>' +
      '<text x="24" y="' + ((y0 + y1) / 2) + '" text-anchor="middle" font-size="15" fill="var(--text-primary)" transform="rotate(-90 24 ' + ((y0 + y1) / 2) + ')">' + axLabel(ylab) + '</text>';
  }
  function pTxt(p) { return p < 0.0001 ? 'p < 0.0001' : 'p = ' + (p < 0.001 ? p.toExponential(1) : round(p, 4)); }

  function chartHistogram(vals, tName, unit, title, dom) {
    if (!vals.length) return null;
    var x0 = CM.l, y0 = CH - CM.b, x1 = CW - CM.r, y1 = CM.t;
    var mn, mx, k;
    if (dom) { mn = dom.mn; mx = dom.mx; k = dom.k; }
    else {
      mn = Math.min.apply(null, vals); mx = Math.max.apply(null, vals);
      if (mn === mx) { mn -= 0.5; mx += 0.5; }
      k = Math.max(5, Math.min(20, Math.ceil(Math.sqrt(vals.length))));
    }
    var bw = (mx - mn) / k, bins = new Array(k).fill(0);
    vals.forEach(function (v) { var i = Math.min(k - 1, Math.max(0, Math.floor((v - mn) / bw))); bins[i]++; });
    var top = dom && dom.ymax ? dom.ymax : Math.max.apply(null, bins), yt = niceTicks(0, top, 5), ymax = yt[yt.length - 1];
    var xt = niceTicks(mn, mx, 6);
    var sx = function (v) { return x0 + (v - mn) / (mx - mn) * (x1 - x0); };
    var sy = function (v) { return y0 - v / ymax * (y0 - y1); };
    var s = svgOpen() + svgFrame(title, tName + (unit ? ' (' + unit + ')' : ''), 'count');
    bins.forEach(function (c, i) {
      if (!c) return;
      var bx = sx(mn + i * bw), bx2 = sx(mn + (i + 1) * bw);
      s += '<rect x="' + bx.toFixed(1) + '" y="' + sy(c).toFixed(1) + '" width="' + Math.max(1, bx2 - bx - 1.5).toFixed(1) + '" height="' + (y0 - sy(c)).toFixed(1) + '" fill="#7FB069" fill-opacity="0.65" stroke="var(--green-d)" stroke-width="1"/>';
    });
    var mean = vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
    s += '<line x1="' + sx(mean).toFixed(1) + '" y1="' + y0 + '" x2="' + sx(mean).toFixed(1) + '" y2="' + y1 + '" stroke="#C0392B" stroke-width="1.6" stroke-dasharray="6 4"/>' +
      '<text x="' + (sx(mean) + 6).toFixed(1) + '" y="' + (y1 + 14) + '" font-size="13" fill="#C0392B">mean = ' + round(mean, 2) + '</text>';
    xt.forEach(function (v) { if (v < mn - 1e-9 || v > mx + 1e-9) return; s += '<line x1="' + sx(v).toFixed(1) + '" y1="' + y0 + '" x2="' + sx(v).toFixed(1) + '" y2="' + (y0 + 5) + '" stroke="var(--text-primary)"/><text x="' + sx(v).toFixed(1) + '" y="' + (y0 + 22) + '" text-anchor="middle" font-size="13" fill="var(--text-primary)">' + v + '</text>'; });
    yt.forEach(function (v) { s += '<line x1="' + (x0 - 5) + '" y1="' + sy(v).toFixed(1) + '" x2="' + x0 + '" y2="' + sy(v).toFixed(1) + '" stroke="var(--text-primary)"/><text x="' + (x0 - 10) + '" y="' + (sy(v) + 4).toFixed(1) + '" text-anchor="end" font-size="13" fill="var(--text-primary)">' + v + '</text>'; });
    s += '<text x="' + x1 + '" y="' + (y1 - 12) + '" text-anchor="end" font-size="13" fill="var(--text-secondary)">n = ' + vals.length + ' · SD = ' + round(Math.sqrt(vals.reduce(function (a, b) { return a + Math.pow(b - mean, 2); }, 0) / Math.max(1, vals.length - 1)), 2) + '</text>';
    return s + '</svg>';
  }

  function quantile(sorted, q) { var pos = (sorted.length - 1) * q, b = Math.floor(pos), rest = pos - b; return sorted[b + 1] !== undefined ? sorted[b] + rest * (sorted[b + 1] - sorted[b]) : sorted[b]; }
  function chartBox(groups, tName, unit, title, xlab, dom) {
    groups = groups.filter(function (g) { return g.vals.length; });
    if (groups.length < 1) return null;
    var x0 = CM.l, y0 = CH - CM.b, x1 = CW - CM.r, y1 = CM.t;
    var all = []; groups.forEach(function (g) { all = all.concat(g.vals); });
    var lo, hi;
    if (dom) { lo = dom.lo; hi = dom.hi; }
    else {
      var mn = Math.min.apply(null, all), mx = Math.max.apply(null, all), pad = (mx - mn) * 0.12 || 1;
      lo = mn - pad; hi = mx + pad * 1.6;
    }
    var yt = niceTicks(lo, hi, 6);
    var sy = function (v) { return y0 - (v - lo) / (hi - lo) * (y0 - y1); };
    var bwid = (x1 - x0) / groups.length, box = Math.min(64, bwid * 0.5);
    var s = svgOpen() + svgFrame(title, xlab, tName + (unit ? ' (' + unit + ')' : ''));
    yt.forEach(function (v) { if (v < lo || v > hi) return; s += '<line x1="' + (x0 - 5) + '" y1="' + sy(v).toFixed(1) + '" x2="' + x0 + '" y2="' + sy(v).toFixed(1) + '" stroke="var(--text-primary)"/><text x="' + (x0 - 10) + '" y="' + (sy(v) + 4).toFixed(1) + '" text-anchor="end" font-size="13" fill="var(--text-primary)">' + v + '</text>'; });
    var pal = ['#3B6D11', '#C0392B', '#2f6fb0', '#B0721A', '#6D4C41', '#00838F'];
    groups.forEach(function (g, i) {
      var cx = x0 + bwid * (i + 0.5), sorted = g.vals.slice().sort(function (a, b) { return a - b; });
      var q1 = quantile(sorted, 0.25), q2 = quantile(sorted, 0.5), q3 = quantile(sorted, 0.75), iqr = q3 - q1;
      var wlo = sorted[0], whi = sorted[sorted.length - 1];
      sorted.forEach(function (v) { if (v >= q1 - 1.5 * iqr && v <= q3 + 1.5 * iqr) { if (v < wlo || wlo < q1 - 1.5 * iqr) wlo = Math.max(wlo, v); } });
      wlo = Math.min.apply(null, sorted.filter(function (v) { return v >= q1 - 1.5 * iqr; }));
      whi = Math.max.apply(null, sorted.filter(function (v) { return v <= q3 + 1.5 * iqr; }));
      var col = pal[i % pal.length];
      s += '<line x1="' + cx + '" y1="' + sy(wlo).toFixed(1) + '" x2="' + cx + '" y2="' + sy(whi).toFixed(1) + '" stroke="' + col + '" stroke-width="1.2"/>' +
        '<line x1="' + (cx - box / 3) + '" y1="' + sy(whi).toFixed(1) + '" x2="' + (cx + box / 3) + '" y2="' + sy(whi).toFixed(1) + '" stroke="' + col + '" stroke-width="1.2"/>' +
        '<line x1="' + (cx - box / 3) + '" y1="' + sy(wlo).toFixed(1) + '" x2="' + (cx + box / 3) + '" y2="' + sy(wlo).toFixed(1) + '" stroke="' + col + '" stroke-width="1.2"/>' +
        '<rect x="' + (cx - box / 2) + '" y="' + sy(q3).toFixed(1) + '" width="' + box + '" height="' + Math.max(1, sy(q1) - sy(q3)).toFixed(1) + '" fill="var(--surface-2)" stroke="' + col + '" stroke-width="1.5"/>' +
        '<line x1="' + (cx - box / 2) + '" y1="' + sy(q2).toFixed(1) + '" x2="' + (cx + box / 2) + '" y2="' + sy(q2).toFixed(1) + '" stroke="' + col + '" stroke-width="2"/>';
      sorted.forEach(function (v) { if (v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr) s += '<circle cx="' + cx + '" cy="' + sy(v).toFixed(1) + '" r="2.6" fill="none" stroke="' + col + '"/>'; });
      var lbl = g.name.length > 9 ? g.name.slice(0, 8) + '…' : g.name;
      s += '<text x="' + cx + '" y="' + (y0 + 20) + '" text-anchor="middle" font-size="12" fill="var(--text-primary)"' + (groups.length > 8 ? ' transform="rotate(-35 ' + cx + ' ' + (y0 + 20) + ')"' : '') + '>' + axLabel(lbl) + '</text>' +
        '<text x="' + cx + '" y="' + (y0 + 38) + '" text-anchor="middle" font-size="10" fill="var(--text-muted)">n=' + g.vals.length + '</text>';
    });
    if (groups.length >= 2) {
      var an = anova1(groups.map(function (g) { return g.vals; }));
      if (an && isFinite(an.F)) s += '<text x="' + ((x0 + x1) / 2) + '" y="' + (y1 - 12) + '" text-anchor="middle" font-size="14" fill="var(--text-primary)">' + (groups.length === 2 ? 't-test' : 'ANOVA') + ', ' + pTxt(an.p) + '</text>';
    }
    return s + '</svg>';
  }

  function chartScatter(pts, xName, xUnit, yName, yUnit, title, dom) {
    if (pts.length < 3) return null;
    var x0 = CM.l, y0 = CH - CM.b, x1 = CW - CM.r, y1 = CM.t;
    var xs = pts.map(function (p) { return p.x; }), ys = pts.map(function (p) { return p.y; });
    var xmn, xmx, ymn, ymx;
    if (dom) { xmn = dom.xmn; xmx = dom.xmx; ymn = dom.ymn; ymx = dom.ymx; }
    else {
      xmn = Math.min.apply(null, xs); xmx = Math.max.apply(null, xs); ymn = Math.min.apply(null, ys); ymx = Math.max.apply(null, ys);
      var xp = (xmx - xmn) * 0.08 || 1, yp = (ymx - ymn) * 0.12 || 1;
      xmn -= xp; xmx += xp; ymn -= yp; ymx += yp * 1.4;
    }
    var sx = function (v) { return x0 + (v - xmn) / (xmx - xmn) * (x1 - x0); };
    var sy = function (v) { return y0 - (v - ymn) / (ymx - ymn) * (y0 - y1); };
    var s = svgOpen() + svgFrame(title, xName + (xUnit ? ' (' + xUnit + ')' : ''), yName + (yUnit ? ' (' + yUnit + ')' : ''));
    niceTicks(xmn, xmx, 6).forEach(function (v) { if (v < xmn || v > xmx) return; s += '<line x1="' + sx(v).toFixed(1) + '" y1="' + y0 + '" x2="' + sx(v).toFixed(1) + '" y2="' + (y0 + 5) + '" stroke="var(--text-primary)"/><text x="' + sx(v).toFixed(1) + '" y="' + (y0 + 22) + '" text-anchor="middle" font-size="13" fill="var(--text-primary)">' + v + '</text>'; });
    niceTicks(ymn, ymx, 6).forEach(function (v) { if (v < ymn || v > ymx) return; s += '<line x1="' + (x0 - 5) + '" y1="' + sy(v).toFixed(1) + '" x2="' + x0 + '" y2="' + sy(v).toFixed(1) + '" stroke="var(--text-primary)"/><text x="' + (x0 - 10) + '" y="' + (sy(v) + 4).toFixed(1) + '" text-anchor="end" font-size="13" fill="var(--text-primary)">' + v + '</text>'; });
    var st = pearson(xs, ys);
    if (st) {
      // 95% confidence band for the regression line
      var mse = st.sse / Math.max(1, st.df), tcrit = 1.96 + 2.4 / Math.max(1, st.df);
      var up = [], dn = [], steps = 40;
      for (var i = 0; i <= steps; i++) {
        var xv = xmn + (xmx - xmn) * i / steps, yv = st.intercept + st.slope * xv;
        var se = Math.sqrt(mse * (1 / st.n + Math.pow(xv - st.mx, 2) / st.sxx));
        up.push(sx(xv).toFixed(1) + ',' + sy(yv + tcrit * se).toFixed(1));
        dn.push(sx(xv).toFixed(1) + ',' + sy(yv - tcrit * se).toFixed(1));
      }
      s += '<polygon points="' + up.join(' ') + ' ' + dn.reverse().join(' ') + '" fill="var(--border-strong)" fill-opacity="0.45"/>';
      s += '<line x1="' + sx(xmn).toFixed(1) + '" y1="' + sy(st.intercept + st.slope * xmn).toFixed(1) + '" x2="' + sx(xmx).toFixed(1) + '" y2="' + sy(st.intercept + st.slope * xmx).toFixed(1) + '" stroke="#1B3A6B" stroke-width="2"/>';
    }
    pts.forEach(function (p) { s += '<circle cx="' + sx(p.x).toFixed(1) + '" cy="' + sy(p.y).toFixed(1) + '" r="3.6" fill="var(--green-d)" fill-opacity="0.55" stroke="var(--green-ink)" stroke-width="0.8"/>'; });
    if (st) s += '<text x="' + (x0 + 10) + '" y="' + (y1 - 12) + '" font-size="14" fill="var(--text-primary)">R = ' + round(st.r, 3) + ', ' + pTxt(st.p) + ' (n = ' + st.n + ')</text>';
    return s + '</svg>';
  }
  // ---------- ggarrange: combine charts into one page ----------
  function svgInner(s) { return String(s || '').replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, ''); }
  function combineCharts(list, cols, noLetters) {
    if (!list.length) return null;
    cols = Math.max(1, Math.min(2, cols || 1));
    var rows = Math.ceil(list.length / cols);
    var W = CW * cols, H = CH * rows;
    var s = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="Helvetica, Arial, \'Noto Sans KR\', sans-serif"><rect width="' + W + '" height="' + H + '" fill="var(--surface-2)"/>';
    var letters = 'ABCDEFGH';
    list.forEach(function (item, i) {
      var cx = (i % cols) * CW, cy = Math.floor(i / cols) * CH;
      s += '<g transform="translate(' + cx + ',' + cy + ')">' + svgInner(item.svg) +
        (noLetters ? '' : '<text x="16" y="30" font-size="23" font-weight="700" fill="var(--text-primary)">' + letters[i] + '</text>') + '</g>';
    });
    return s + '</svg>';
  }
  /* 저장하는 그래프는 논문용 흰 배경 그대로 — 화면 색과 상관없이 */
  var LIGHT_HEX = {
    'surface-1': '#F4F6F2', 'surface-2': '#FFFFFF', 'bg': '#ECEFE8',
    'border': '#E4E7E0', 'border-strong': '#C9CFC3',
    'text-primary': '#1B1E19', 'text-secondary': '#59634F', 'text-muted': '#8C9583',
    'green': '#639922', 'green-d': '#3B6D11', 'green-t': '#EAF3DE', 'green-cell': '#F1F6E8',
    'green-ink': '#27500A', 'green-tbr': '#CFE0BA', 'green-ink-fill': '#27500A',
    'amber-bg': '#FAEEDA', 'amber-ink': '#8A5A12', 'amber': '#B0721A', 'amber-br': '#EAD6A8',
    'gold': '#C08A2B', 'gold-lite': '#E8B84B',
    'danger': '#C0392B', 'danger-fill': '#C0392B', 'danger-br': '#E3B4AE', 'on-green': '#FFFFFF'
  };
  function svgLight(s) {
    return String(s == null ? '' : s).replace(/var\(--([a-z0-9-]+)\)/g, function (m, k) {
      return LIGHT_HEX[k] || '#1B1E19';
    });
  }
  /* 화면에 맞춰 그래프를 넣는다.
     예전에는 height="auto" 로 바꿨는데 SVG 속성에는 쓸 수 없는 값이라
     그릴 때마다 콘솔에 오류가 났다. 크기는 style 로 넘기고 viewBox 가 비율을 맡는다. */
  function svgFit(svgStr) {
    return String(svgStr || '').replace(/width="\d+" height="\d+"/, 'style="width:100%;height:auto;display:block"');
  }
  function svgToPng(svgStr, w, h, filename) {
    svgStr = svgLight(svgStr);
    try {
      var blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () {
        var sc = 2, cv = document.createElement('canvas'); cv.width = w * sc; cv.height = h * sc;
        var ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(url);
        if (cv.toBlob) cv.toBlob(function (b) { downloadBlob(b, filename); toast('PNG 저장됨'); }, 'image/png');
        else { downloadBlob(new Blob([dataURLtoBytes(cv.toDataURL('image/png'))], { type: 'image/png' }), filename); toast('PNG 저장됨'); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); toast('PNG 변환 실패 · SVG로 저장해 보세요'); };
      img.src = url;
    } catch (e) { toast('PNG 저장 실패'); }
  }

  // ---------- facet (격자 분할) ----------
  function facetLevels(mode) {
    var g = curGen(), t = traitById(S.anTrait), out = [];
    if (mode === 'rep') { var seen = {}; g.lines.forEach(function (l) { var r = l.rep || 1; if (!seen[r]) { seen[r] = 1; out.push({ key: r, name: '반복 ' + r }); } }); out.sort(function (a, b) { return a.key - b.key; }); }
    else if (mode === 'sel') { out = [{ key: true, name: '선발' }, { key: false, name: '비선발' }]; }
    else if (mode === 'date') { out = (g.surveyDates || []).map(function (d) { return { key: d, name: d + ' 조사' }; }); }
    return out;
  }
  function lineInFacet(l, mode, key) {
    if (mode === 'rep') return (l.rep || 1) === key;
    if (mode === 'sel') return !!l.selected === key;
    return true;
  }
  function facetValues(t, mode, lv) {
    var g = curGen(), out = [];
    g.lines.forEach(function (l) {
      if (!lineIncluded(l) || !lineInFacet(l, mode, lv.key)) return;
      for (var iv = 1; iv <= l.indivTotal; iv++) {
        var dt = mode === 'date' ? lv.key : S.date;
        var k = g.id + ':' + l.id + ':' + iv + ':' + t.id + ('@' + dt);
        var v = parseFloat(S.vals[k]); if (!isNaN(v)) out.push(v);
      }
    });
    return out;
  }
  function facetPairs(tx, ty, mode, lv) {
    var g = curGen(), pts = [];
    g.lines.forEach(function (l) {
      if (!lineIncluded(l) || !lineInFacet(l, mode, lv.key)) return;
      for (var iv = 1; iv <= l.indivTotal; iv++) {
        var dt = mode === 'date' ? lv.key : S.date;
        var kx = g.id + ':' + l.id + ':' + iv + ':' + tx.id + ('@' + dt);
        var ky = g.id + ':' + l.id + ':' + iv + ':' + ty.id + ('@' + dt);
        var xv = parseFloat(S.vals[kx]), yv = parseFloat(S.vals[ky]);
        if (!isNaN(xv) && !isNaN(yv)) pts.push({ x: xv, y: yv });
      }
    });
    return pts;
  }
  function facetBoxGroups(t, gmode, mode, lv) {
    var g = curGen(), map = {}, order = [];
    g.lines.forEach(function (l) {
      if (!lineIncluded(l) || !lineInFacet(l, mode, lv.key)) return;
      for (var iv = 1; iv <= l.indivTotal; iv++) {
        var dt = mode === 'date' ? lv.key : S.date;
        var k = g.id + ':' + l.id + ':' + iv + ':' + t.id + ('@' + dt);
        var v = parseFloat(S.vals[k]); if (isNaN(v)) continue;
        var key = gmode === 'rep' ? ('반복 ' + (l.rep || 1)) : (gmode === 'sel' ? (l.selected ? '선발' : '비선발') : l.label);
        if (!map[key]) { map[key] = []; order.push(key); }
        map[key].push(v);
      }
    });
    return order.map(function (k) { return { name: k, vals: map[k] }; });
  }
  function buildFacetSVG() {
    var g = curGen(), t = traitById(S.anTrait), c = S.chart, mode = c.facet;
    var levels = facetLevels(mode); if (levels.length < 2) return null;
    var panels = [], i;
    if (c.type === 'hist') {
      var sets = levels.map(function (lv) { return { lv: lv, vals: facetValues(t, mode, lv) }; }).filter(function (s) { return s.vals.length; });
      if (sets.length < 2) return null;
      var all = []; sets.forEach(function (s) { all = all.concat(s.vals); });
      var mn = Math.min.apply(null, all), mx = Math.max.apply(null, all); if (mn === mx) { mn -= 0.5; mx += 0.5; }
      var k = Math.max(5, Math.min(20, Math.ceil(Math.sqrt(all.length / sets.length))));
      var bw = (mx - mn) / k, ymax = 0;
      sets.forEach(function (s) { var b = new Array(k).fill(0); s.vals.forEach(function (v) { b[Math.min(k - 1, Math.max(0, Math.floor((v - mn) / bw)))]++; }); ymax = Math.max(ymax, Math.max.apply(null, b)); });
      var dom = { mn: mn, mx: mx, k: k, ymax: ymax };
      sets.forEach(function (s) { panels.push({ svg: chartHistogram(s.vals, t.name, t.unit || (t.type === 'ratio' ? '%' : ''), s.lv.name, dom), name: s.lv.name }); });
    } else if (c.type === 'box') {
      var gm = c.group || 'rep';
      if (gm === mode) gm = (mode === 'rep') ? 'sel' : 'rep';   // 격자 기준과 같으면 다른 축으로 묶기
      var gsets = levels.map(function (lv) { return { lv: lv, groups: facetBoxGroups(t, gm, mode, lv) }; }).filter(function (s) { return s.groups.length; });
      if (gsets.length < 2) return null;
      var av = []; gsets.forEach(function (s) { s.groups.forEach(function (gr) { av = av.concat(gr.vals); }); });
      var bmn = Math.min.apply(null, av), bmx = Math.max.apply(null, av), bpad = (bmx - bmn) * 0.12 || 1;
      var bdom = { lo: bmn - bpad, hi: bmx + bpad * 1.6 };
      var glab = gm === 'rep' ? '반복' : (gm === 'sel' ? '선발 여부' : '조합·계통');
      gsets.forEach(function (s) { var gr = s.groups.length > 12 ? s.groups.slice(0, 12) : s.groups; panels.push({ svg: chartBox(gr, t.name, t.unit || (t.type === 'ratio' ? '%' : ''), s.lv.name, glab, bdom), name: s.lv.name }); });
    } else {
      var tx = traitById(c.x), ty = traitById(c.y); if (!tx || !ty || tx.id === ty.id) return null;
      var psets = levels.map(function (lv) { return { lv: lv, pts: facetPairs(tx, ty, mode, lv) }; }).filter(function (s) { return s.pts.length >= 3; });
      if (psets.length < 2) return null;
      var ax = [], ay = []; psets.forEach(function (s) { s.pts.forEach(function (p) { ax.push(p.x); ay.push(p.y); }); });
      var xmn = Math.min.apply(null, ax), xmx = Math.max.apply(null, ax), ymn = Math.min.apply(null, ay), ymx = Math.max.apply(null, ay);
      var xp = (xmx - xmn) * 0.08 || 1, yp = (ymx - ymn) * 0.12 || 1;
      var sdom = { xmn: xmn - xp, xmx: xmx + xp, ymn: ymn - yp, ymx: ymx + yp * 1.4 };
      psets.forEach(function (s) { panels.push({ svg: chartScatter(s.pts, tx.name, tx.unit || '', ty.name, ty.unit || '', s.lv.name, sdom), name: s.lv.name }); });
    }
    panels = panels.filter(function (p) { return p.svg; });
    if (panels.length < 2) return null;
    return combineCharts(panels, panels.length > 2 ? 2 : 2, true);
  }

  function pairedPoints(tx, ty) {
    var g = curGen(), pts = [];
    g.lines.forEach(function (l) {
      if (!lineIncluded(l)) return;
      for (var iv = 1; iv <= l.indivTotal; iv++) {
        var kx = g.id + ':' + l.id + ':' + iv + ':' + tx.id + ('@' + S.date);
        var ky = g.id + ':' + l.id + ':' + iv + ':' + ty.id + ('@' + S.date);
        var xv = parseFloat(S.vals[kx]), yv = parseFloat(S.vals[ky]);
        if (!isNaN(xv) && !isNaN(yv)) pts.push({ x: xv, y: yv });
      }
    });
    return pts;
  }
  function boxGroups(t, mode) {
    var g = curGen(), map = {}, order = [];
    g.lines.forEach(function (l) {
      if (!lineIncluded(l)) return;
      for (var iv = 1; iv <= l.indivTotal; iv++) {
        var k = g.id + ':' + l.id + ':' + iv + ':' + t.id + ('@' + S.date);
        var v = parseFloat(S.vals[k]); if (isNaN(v)) continue;
        var key = mode === 'rep' ? ('반복 ' + (l.rep || 1)) : (mode === 'sel' ? (l.selected ? '선발' : '비선발') : l.label);
        if (!map[key]) { map[key] = []; order.push(key); }
        map[key].push(v);
      }
    });
    return order.map(function (k) { return { name: k, vals: map[k] }; });
  }
  function currentChartSVG() {
    var g = curGen(), t = traitById(S.anTrait), c = S.chart;
    if (c.facet && c.facet !== 'none') { var fs2 = buildFacetSVG(); if (fs2) return fs2; }
    var title = g.projName + ' · ' + g.label + ' (' + S.date + ')';
    if (c.type === 'hist') {
      var vals = [];
      anGather(t).forEach(function (o) { o.vals.forEach(function (v) { var n = parseFloat(v); if (!isNaN(n)) vals.push(n); }); });
      return chartHistogram(vals, t.name, traitUnit(t) === 'index' ? 'index' : (t.unit || (t.type === 'ratio' ? '%' : '')), title);
    }
    if (c.type === 'box') {
      var mode = c.group || 'rep', groups = boxGroups(t, mode);
      if (groups.length > 12) groups = groups.slice(0, 12);
      return chartBox(groups, t.name, t.unit || (t.type === 'ratio' ? '%' : ''), title, mode === 'rep' ? '반복' : (mode === 'sel' ? '선발 여부' : '조합·계통'));
    }
    var tx = traitById(c.x), ty = traitById(c.y);
    if (!tx || !ty || tx.id === ty.id) return null;
    return chartScatter(pairedPoints(tx, ty), tx.name, tx.unit || (tx.type === 'ratio' ? '%' : ''), ty.name, ty.unit || (ty.type === 'ratio' ? '%' : ''), title);
  }
  function renderChartPanel(body, t, byLine) {
    var g = curGen(), meas = g.traits.filter(isMeasure);
    if (!S.chart) S.chart = { type: 'hist', group: 'rep', x: null, y: null };
    var c = S.chart;
    if (!c.x || !traitById(c.x)) c.x = (meas[0] || {}).id;
    if (!c.y || !traitById(c.y)) c.y = (meas[1] || meas[0] || {}).id;
    var types = [['hist', '히스토그램'], ['box', '박스플롯'], ['scatter', '산점도']];
    var opts = '';
    if (c.type === 'box') {
      opts = '<div style="display:flex;align-items:center;gap:7px;margin-top:8px;flex-wrap:wrap"><span style="font-size:11px;color:var(--text-secondary)">그룹</span>' +
        [['rep', '반복'], ['sel', '선발 여부'], ['line', '조합·계통']].map(function (m) { return '<button class="btn chGrp" data-m="' + m[0] + '" style="padding:5px 11px;font-size:12px;border-radius:15px' + ((c.group || 'rep') === m[0] ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink)' : '') + '">' + m[1] + '</button>'; }).join('') + '</div>';
    } else if (c.type === 'scatter') {
      var sel = function (id, cur) { return '<select class="ein ' + id + '" style="height:36px;font-size:12px;flex:1">' + meas.map(function (m) { return '<option value="' + m.id + '"' + (m.id === cur ? ' selected' : '') + '>' + esc(m.name) + '</option>'; }).join('') + '</select>'; };
      opts = '<div style="display:flex;align-items:center;gap:7px;margin-top:8px"><span style="font-size:11px;color:var(--text-secondary);flex:0 0 18px">X</span>' + sel('chX', c.x) + '<span style="font-size:11px;color:var(--text-secondary);flex:0 0 18px">Y</span>' + sel('chY', c.y) + '</div>';
    }
    var set = S.chartSet || (S.chartSet = []);
    var setHtml = '<div style="margin-top:16px;border-top:0.5px solid var(--border);padding-top:12px">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px"><span style="font-size:12px;font-weight:600">그래프 모음 <span style="color:var(--text-muted);font-weight:400">· 여러 장을 한 페이지로</span></span><span style="font-size:12px;color:var(--green-d);font-weight:600">' + set.length + '장</span></div>' +
      '<button class="btn" id="chAdd" style="width:100%;height:44px;font-size:14px;display:flex;align-items:center;justify-content:center;gap:6px">' + ico('plus', 'var(--text-primary)', 16) + ' 현재 그래프 담기</button>';
    if (set.length) {
      setHtml += '<div style="margin-top:8px">' + set.map(function (it, i) {
        return '<div style="display:flex;align-items:center;gap:8px;padding:7px 9px;background:var(--surface-1);border-radius:9px;margin-bottom:6px"><span style="font-size:13px;font-weight:700;color:var(--green-ink);width:16px">' + 'ABCDEFGH'[i] + '</span><span style="flex:1;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(it.name) + '</span><button class="btn chDel" data-i="' + i + '" style="width:28px;height:28px;padding:0;display:flex;align-items:center;justify-content:center;color:var(--danger);border-color:var(--danger-br)">' + ico('circle-x', 'var(--danger)', 14) + '</button></div>';
      }).join('') + '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;margin-top:6px"><span style="font-size:11px;color:var(--text-secondary)">배치</span>' +
          [[1, '세로 1열'], [2, '2열 격자']].map(function (m) { return '<button class="btn chCols" data-c="' + m[0] + '" style="padding:5px 11px;font-size:12px;border-radius:15px' + ((S.chartCols || 2) === m[0] ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink)' : '') + '">' + m[1] + '</button>'; }).join('') +
        '</div>' +
        '<div style="display:flex;gap:8px;margin-top:10px"><button class="btn" id="chArrPng" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('download', 'var(--text-primary)', 16) + ' 모음 PNG</button><button class="btn" id="chArrSvg" style="flex:1;height:44px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('download', 'var(--text-primary)', 16) + ' 모음 SVG</button><button class="btn" id="chClear" style="flex:0 0 74px;height:44px;font-size:13px;color:var(--danger);border-color:var(--danger-br)">비우기</button></div>' +
        '<div id="chArrPrev" style="margin-top:10px;border:0.5px solid var(--border);border-radius:12px;overflow:auto;background:var(--surface-2)"></div>';
    }
    setHtml += '</div>';
    var facetOpts = [['none', '없음'], ['rep', '반복별'], ['sel', '선발 여부']];
    if ((g.surveyDates || []).length > 1) facetOpts.push(['date', '조사일별']);
    var facetHtml = '<div style="display:flex;align-items:center;gap:7px;margin-top:8px;flex-wrap:wrap"><span style="font-size:11px;color:var(--text-secondary)">격자 분할</span>' +
      facetOpts.map(function (m) { return '<button class="btn chFac" data-f="' + m[0] + '" style="padding:5px 11px;font-size:12px;border-radius:15px' + ((c.facet || 'none') === m[0] ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink)' : '') + '">' + m[1] + '</button>'; }).join('') + '</div>';
    body.innerHTML =
      '<div style="display:flex;gap:8px">' + types.map(function (ty2) { return '<button class="btn chType" data-t="' + ty2[0] + '" style="flex:1;height:40px;font-size:13px' + (c.type === ty2[0] ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">' + ty2[1] + '</button>'; }).join('') + '</div>' +
      opts + facetHtml +
      '<div id="chWrap" style="margin-top:12px;border:0.5px solid var(--border);border-radius:12px;overflow:auto;background:var(--surface-2)"></div>' +
      '<div style="display:flex;gap:8px;margin-top:10px"><button class="btn" id="chPng" style="flex:1;height:46px;font-size:14px;display:flex;align-items:center;justify-content:center;gap:6px">' + ico('download', 'var(--text-primary)', 17) + ' PNG 저장</button><button class="btn" id="chSvg" style="flex:1;height:46px;font-size:14px;display:flex;align-items:center;justify-content:center;gap:6px">' + ico('download', 'var(--text-primary)', 17) + ' SVG 저장</button></div>' +
      setHtml +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:10px;line-height:1.6">논문용 스타일(흰 배경·검은 축)로 저장됩니다. 화면이 어두울 때는 화면에서만 어둡게 보이고, 저장하는 그림은 늘 흰 배경입니다. 히스토그램은 평균선, 박스플롯은 ANOVA·t검정 p값, 산점도는 회귀선·95% 신뢰구간과 상관계수 R·p를 표시합니다.' + (c.type === 'box' && (c.group || 'rep') === 'line' ? ' 계통이 많으면 앞 12개만 표시됩니다.' : '') + '</div>';
    var svg = null;
    try { svg = currentChartSVG(); } catch (e) { svg = null; }
    $('chWrap').innerHTML = svg ? '<div style="min-width:520px">' + svgFit(svg) + '</div>'
      : '<div style="padding:36px 12px;text-align:center;color:var(--text-muted);font-size:13px">그릴 데이터가 부족합니다' + (c.type === 'scatter' ? '<br>두 형질에 모두 값이 있는 개체가 3개 이상 필요합니다.' : '') + '</div>';
    document.querySelectorAll('.chType').forEach(function (b) { b.onclick = function () { c.type = b.getAttribute('data-t'); renderAnBody(); }; });
    document.querySelectorAll('.chFac').forEach(function (b) { b.onclick = function () { c.facet = b.getAttribute('data-f'); renderAnBody(); }; });
    document.querySelectorAll('.chGrp').forEach(function (b) { b.onclick = function () { c.group = b.getAttribute('data-m'); renderAnBody(); }; });
    var xs = document.querySelector('.chX'), ys = document.querySelector('.chY');
    if (xs) xs.onchange = function () { c.x = xs.value; renderAnBody(); };
    if (ys) ys.onchange = function () { c.y = ys.value; renderAnBody(); };
    $('chPng').onclick = function () { saveChart('png'); };
    $('chSvg').onclick = function () { saveChart('svg'); };
    $('chAdd').onclick = function () {
      var sv = null; try { sv = currentChartSVG(); } catch (e) {}
      if (!sv) { toast('담을 그래프가 없습니다'); return; }
      if (S.chartSet.length >= 8) { toast('최대 8장까지 담을 수 있습니다'); return; }
      S.chartSet.push({ svg: svgLight(sv), name: chartLabelName() });
      toast('담김 · 총 ' + S.chartSet.length + '장'); renderAnBody();
    };
    document.querySelectorAll('.chDel').forEach(function (b) { b.onclick = function () { S.chartSet.splice(+b.getAttribute('data-i'), 1); renderAnBody(); }; });
    document.querySelectorAll('.chCols').forEach(function (b) { b.onclick = function () { S.chartCols = +b.getAttribute('data-c'); renderAnBody(); }; });
    if ($('chClear')) $('chClear').onclick = function () { S.chartSet = []; renderAnBody(); };
    if ($('chArrPrev')) {
      var cols = S.chartCols || 2, comb = combineCharts(S.chartSet, cols);
      var rowsN = Math.ceil(S.chartSet.length / Math.min(2, cols));
      $('chArrPrev').innerHTML = comb ? '<div style="min-width:520px">' + svgFit(comb) + '</div>' : '';
      if ($('chArrPng')) $('chArrPng').onclick = function () { svgToPng(comb, CW * Math.min(2, cols), CH * rowsN, arrangeFileName('png')); };
      if ($('chArrSvg')) $('chArrSvg').onclick = function () { downloadBlob(new Blob([svgLight(comb)], { type: 'image/svg+xml;charset=utf-8' }), arrangeFileName('svg')); toast('SVG 저장됨'); };
    }
  }
  function chartLabelName() {
    var t = traitById(S.anTrait), c = S.chart;
    if (c.type === 'hist') return t.name + ' 히스토그램';
    if (c.type === 'box') return t.name + ' 박스플롯 (' + ((c.group || 'rep') === 'rep' ? '반복' : (c.group === 'sel' ? '선발' : '계통')) + ')';
    return (traitById(c.x) || {}).name + ' vs ' + (traitById(c.y) || {}).name + ' 산점도';
  }
  function arrangeFileName(ext) {
    var g = curGen();
    return safeName(g.projName) + '_' + safeName(g.label) + '_arrange' + S.chartSet.length + '_' + ymd() + '.' + ext;
  }
  function chartFileName(ext) {
    var g = curGen(), t = traitById(S.anTrait), c = S.chart;
    var kind = (c.type === 'hist' ? 'histogram' : (c.type === 'box' ? 'boxplot' : 'scatter')) + ((c.facet && c.facet !== 'none') ? '-facet-' + c.facet : '');
    var nm = c.type === 'scatter' ? (safeName((traitById(c.x) || {}).name) + '-' + safeName((traitById(c.y) || {}).name)) : safeName(t.name);
    return safeName(g.projName) + '_' + safeName(g.label) + '_' + nm + '_' + kind + '_' + ymd() + '.' + ext;
  }
  function saveChart(kind) {
    var svg = null;
    try { svg = currentChartSVG(); } catch (e) {}
    if (!svg) { toast('저장할 그래프가 없습니다'); return; }
    if (kind === 'svg') { downloadBlob(new Blob([svgLight(svg)], { type: 'image/svg+xml;charset=utf-8' }), chartFileName('svg')); toast('SVG 저장됨'); return; }
    try {
      var blob = new Blob([svgLight(svg)], { type: 'image/svg+xml;charset=utf-8' });
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () {
        var sc = 2, cv = document.createElement('canvas'); cv.width = CW * sc; cv.height = CH * sc;
        var ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(url);
        cv.toBlob ? cv.toBlob(function (b) { downloadBlob(b, chartFileName('png')); toast('PNG 저장됨'); }, 'image/png')
                  : (function () { downloadBlob(new Blob([dataURLtoBytes(cv.toDataURL('image/png'))], { type: 'image/png' }), chartFileName('png')); toast('PNG 저장됨'); })();
      };
      img.onerror = function () { URL.revokeObjectURL(url); toast('PNG 변환 실패 · SVG로 저장해 보세요'); };
      img.src = url;
    } catch (e) { toast('PNG 저장 실패'); }
  }

  // ---------- ANALYSIS ----------
  function anSelMap() { var g = curGen(); S.anSelByGen = S.anSelByGen || {}; if (!S.anSelByGen[g.id]) S.anSelByGen[g.id] = {}; return S.anSelByGen[g.id]; }
  function lineIncluded(l) { if (S.anScope !== 'some') return true; return !!anSelMap()[l.id]; }
  function anLineStats() {
    var g = curGen(), t = traitById(S.anTrait), out = [];
    g.lines.forEach(function (l) {
      var n = 0;
      for (var iv = 1; iv <= l.indivTotal; iv++) {
        var k = g.id + ':' + l.id + ':' + iv + ':' + t.id + ('@' + S.date);
        var v = S.vals[k]; if (v != null && v !== '') n++;
      }
      if (n) out.push({ line: l, n: n });
    });
    if (!out.length) {
      g.lines.forEach(function (l) {
        var any = 0;
        g.traits.forEach(function (tt) { for (var iv = 1; iv <= l.indivTotal; iv++) { var k2 = g.id + ':' + l.id + ':' + iv + ':' + tt.id + ('@' + S.date); if (S.vals[k2] != null && S.vals[k2] !== '') any++; } });
        if (any) out.push({ line: l, n: any });
      });
    }
    return out;
  }
  /* ===== AUDPC (병 진전 곡선 아래 면적) =====
   * 같은 형질을 여러 날 조사했을 때, 고른 조사일들을 이어 사다리꼴로 면적을 구한다.
   *   AUDPC = Σ ((y1 + y2) / 2) × (t2 - t1)      t 는 조사일 사이의 '일수'
   * 개체마다 따로 구한다. 값이 없거나 숫자가 아닌 날(판독불가 등)은 건너뛰고 양옆을 잇는다.
   */
  // 조사일 라벨('9/28' · '2026-09-28') → 날짜 일련번호(일)
  function dayNum(label) {
    var t = String(label == null ? '' : label).trim();
    var m = t.match(/^(\d{4})\D(\d{1,2})\D(\d{1,2})$/), d;
    if (m) d = new Date(+m[1], +m[2] - 1, +m[3]);
    else {
      var m2 = t.match(/^(\d{1,2})\D(\d{1,2})$/);
      if (!m2) return null;
      d = new Date(new Date().getFullYear(), +m2[1] - 1, +m2[2]);
    }
    return Math.round(d.getTime() / 86400000);
  }
  // 고른 조사일들을 순서대로 '며칠째'로 바꾼다 (해를 넘기면 365일을 더해 거꾸로 가지 않게)
  function dayOffsets(labels) {
    var out = [], prev = null, bump = 0;
    labels.forEach(function (lab) {
      var n = dayNum(lab);
      if (n == null) { out.push(null); return; }
      n += bump;
      if (prev != null && n < prev) { bump += 365; n += 365; }
      prev = n; out.push(n);
    });
    return out;
  }
  /* 고른 조사일 (처음에는 모두 고른 상태)
   * 조사일은 **만든 순서**를 그대로 쓴다. 월/일만 적힌 '12/28 → 1/4' 같은 해 넘김을
   * 월·일 크기로 정렬하면 1/4 가 앞으로 와 날짜 간격이 358일로 뒤집히기 때문이다.
   * (해를 넘긴 것은 dayOffsets 가 365일을 더해 바로잡는다)
   */
  function audpcDates() {
    var g = curGen(), all = (g.surveyDates || []).slice();
    var sel = S.audpcSel || {};
    var picked = all.filter(function (d) { return sel[d]; });
    return picked.length ? picked : all;
  }
  // 개체마다 AUDPC 한 줄씩
  function audpcRows(t, dates) {
    var g = curGen(), off = dayOffsets(dates), out = [];
    if (!t || dates.length < 2) return out;
    g.lines.forEach(function (l) {
      if (!lineIncluded(l)) return;
      for (var iv = 1; iv <= l.indivTotal; iv++) {
        var xs = [], ys = [];
        for (var i = 0; i < dates.length; i++) {
          if (off[i] == null) continue;
          var raw = S.vals[g.id + ':' + l.id + ':' + iv + ':' + t.id + '@' + dates[i]];
          if (raw == null || raw === '') continue;
          var v = parseFloat(raw); if (isNaN(v)) continue;      // 판독불가 등은 건너뛴다
          xs.push(off[i]); ys.push(v);
        }
        if (xs.length < 2) continue;
        var a = 0;
        for (var k = 0; k + 1 < xs.length; k++) a += ((ys[k] + ys[k + 1]) / 2) * (xs[k + 1] - xs[k]);
        out.push({ line: l, indiv: iv, n: xs.length, days: xs[xs.length - 1] - xs[0], audpc: a });
      }
    });
    return out;
  }
  /* 라벨번호 평균값 기준 AUDPC
   * 개체마다 면적을 구해 평균 내는 것(개체별)과 달리, **조사일마다 라벨번호 안 개체들의 값을
   * 먼저 평균** 낸 뒤 그 평균값 곡선으로 면적을 구한다.
   * 개체마다 빠진 날이 다를 때 두 값이 달라지므로, 어느 쪽인지 화면에 분명히 적어 둔다.
   */
  function audpcLineRows(t, dates) {
    var g = curGen(), off = dayOffsets(dates), out = [];
    if (!t || dates.length < 2) return out;
    g.lines.forEach(function (l) {
      if (!lineIncluded(l)) return;
      var xs = [], ys = [], ivMax = 0;
      for (var i = 0; i < dates.length; i++) {
        if (off[i] == null) continue;
        var sum = 0, n = 0;
        for (var iv = 1; iv <= l.indivTotal; iv++) {
          var raw = S.vals[g.id + ':' + l.id + ':' + iv + ':' + t.id + '@' + dates[i]];
          if (raw == null || raw === '') continue;
          var v = parseFloat(raw); if (isNaN(v)) continue;     // 판독불가 등은 평균에서 뺀다
          sum += v; n++;
        }
        if (!n) continue;                                      // 그 날은 통째로 건너뛴다
        if (n > ivMax) ivMax = n;
        xs.push(off[i]); ys.push(sum / n);
      }
      if (xs.length < 2) return;
      var a = 0;
      for (var k = 0; k + 1 < xs.length; k++) a += ((ys[k] + ys[k + 1]) / 2) * (xs[k + 1] - xs[k]);
      out.push({ line: l, indivN: ivMax, n: xs.length, days: xs[xs.length - 1] - xs[0], audpc: a });
    });
    return out;
  }
  function isMeasure(t) { return t.type === 'numeric' || t.type === 'ratio' || t.type === 'counter' || (t.type === 'rating' && t.scale && typeof t.scale[0] === 'number'); }
  function renderAnalysis() {
    var g = curGen(), v = $('view-analysis');
    if (!traitById(S.anTrait)) S.anTrait = g.traits[0].id;
    if (!S.anTab) S.anTab = 'stat';
    v.innerHTML =
      '<div style="padding:14px 16px 8px;border-bottom:0.5px solid var(--border)"><div style="font-size:18px;font-weight:700">분석</div><div style="font-size:11px;color:var(--text-muted);margin-top:2px">' + esc(g.projName) + ' · ' + esc(g.label) + (g.crop ? ' · ' + esc(g.crop) : '') + '</div></div>' +
      '<div style="display:flex;gap:8px;padding:10px 14px 2px">' +
        '<button class="btn anTab" data-t="stat" style="flex:1;height:38px;font-size:13px' + (S.anTab === 'stat' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">요약 · 통계</button>' +
        '<button class="btn anTab" data-t="chart" style="flex:1;height:38px;font-size:13px' + (S.anTab === 'chart' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">그래프 생성</button>' +
        '<button class="btn anTab" data-t="audpc" style="flex:1;height:38px;font-size:13px' + (S.anTab === 'audpc' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">AUDPC</button>' +
      '</div>' +
      '<div style="display:flex;gap:8px;padding:8px 14px 2px;align-items:center">' +
        '<span style="font-size:11px;color:var(--text-secondary);flex:0 0 auto">분석 대상</span>' +
        '<button class="btn anScope" data-s="all" style="flex:1;height:34px;font-size:12px' + (S.anScope !== 'some' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">전체</button>' +
        '<button class="btn anScope" data-s="some" style="flex:1;height:34px;font-size:12px' + (S.anScope === 'some' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">일부 선택</button>' +
      '</div>' +
      '<div id="anPick" style="padding:0 14px"></div>' +
      '<div class="scroll-x" id="anPills" style="padding:10px 14px 6px"></div>' +
      '<div id="anDate" style="padding:0 14px 4px"></div>' +
      '<div id="anBody" style="flex:1;padding:8px 14px 16px;overflow:auto"></div>';
    document.querySelectorAll('.anTab').forEach(function (b) { b.onclick = function () { S.anTab = b.getAttribute('data-t'); renderAnalysis(); }; });
    document.querySelectorAll('.anScope').forEach(function (b) { b.onclick = function () {
      var v2 = b.getAttribute('data-s');
      if (v2 === 'some' && S.anScope !== 'some') { var m = anSelMap(); if (!Object.keys(m).length) anLineStats().forEach(function (r) { m[r.line.id] = 1; }); }
      S.anScope = v2; renderAnalysis();
    }; });
    renderAnPick();
    renderAnPills(); renderAnDate(); renderAnBody();
  }
  function renderAnPick() {
    var box = $('anPick'); if (!box) return;
    if (S.anScope !== 'some') { box.innerHTML = ''; return; }
    var rows = anLineStats(), sel = anSelMap();
    var nSel = rows.filter(function (r) { return sel[r.line.id]; }).length;
    if (!rows.length) { box.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:10px 2px">조사된 라벨번호가 없습니다.</div>'; return; }
    box.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin:6px 0 6px"><span style="font-size:11px;color:var(--text-secondary);flex:1">선택 <b style="color:var(--green-ink)">' + nSel + '</b> / ' + rows.length + ' · 행을 탭하거나 오른쪽 칸을 위아래로 <b>드래그</b></span>' +
        '<button class="btn" id="anAll" style="height:28px;padding:0 9px;font-size:11px">전체선택</button><button class="btn" id="anNone" style="height:28px;padding:0 9px;font-size:11px">해제</button></div>' +
      '<div style="max-height:190px;overflow:auto;border:0.5px solid var(--border);border-radius:10px">' +
      '<table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:var(--surface-1);position:sticky;top:0;z-index:1">' +
      '<th style="text-align:left;padding:6px 9px">라벨번호</th><th style="text-align:center;padding:6px 6px;width:64px">개체수</th><th style="text-align:center;padding:6px 6px;width:86px">분석 적용</th></tr></thead><tbody id="anPickBody">' +
      rows.map(function (r, i) {
        var on = !!sel[r.line.id];
        return '<tr class="anRow" data-id="' + esc(r.line.id) + '" data-i="' + i + '" style="border-top:0.5px solid var(--border);background:' + (on ? 'var(--green-cell)' : 'transparent') + '">' +
          '<td style="padding:7px 9px;font-weight:500' + (on ? ';color:var(--green-ink)' : '') + '">' + esc(r.line.label) + '</td>' +
          '<td style="padding:7px 6px;text-align:center;color:var(--text-secondary)">' + r.n + '</td>' +
          '<td class="anCell" data-id="' + esc(r.line.id) + '" style="padding:7px 6px;text-align:center;touch-action:none;cursor:pointer">' +
            '<span style="display:inline-flex;width:22px;height:22px;border-radius:6px;align-items:center;justify-content:center;border:1.2px solid ' + (on ? 'var(--green)' : 'var(--border-strong)') + ';background:' + (on ? 'var(--green)' : 'var(--surface-2)') + ';color:#fff;font-size:13px">' + (on ? '✓' : '') + '</span></td></tr>';
      }).join('') + '</tbody></table></div>';
    $('anAll').onclick = function () { rows.forEach(function (r) { sel[r.line.id] = 1; }); renderAnPick(); renderAnBody(); };
    $('anNone').onclick = function () { rows.forEach(function (r) { delete sel[r.line.id]; }); renderAnPick(); renderAnBody(); };
    function toggle(id, val) { if (val) sel[id] = 1; else delete sel[id]; }
    function paint() {
      box.querySelectorAll('.anRow').forEach(function (tr) {
        var on = !!sel[tr.getAttribute('data-id')];
        tr.style.background = on ? 'var(--green-cell)' : 'transparent';
        var td = tr.querySelector('td'), span = tr.querySelector('.anCell span');
        td.style.color = on ? 'var(--green-ink)' : '';
        span.style.borderColor = on ? 'var(--green)' : 'var(--border-strong)';
        span.style.background = on ? 'var(--green)' : 'var(--surface-2)';
        span.textContent = on ? '✓' : '';
      });
      var cnt = box.querySelector('b'); if (cnt) cnt.textContent = rows.filter(function (r) { return sel[r.line.id]; }).length;
    }
    // tap on a row toggles
    box.querySelectorAll('.anRow').forEach(function (tr) {
      tr.onclick = function (e) { if (e.target.closest && e.target.closest('.anCell')) return; var id = tr.getAttribute('data-id'); toggle(id, !sel[id]); paint(); renderAnBody(); };
    });
    // drag over the right column selects/deselects a range
    var dragging = false, mode = true, changed = false;
    function idAt(x, y) { var el = document.elementFromPoint(x, y); var cell = el && el.closest ? el.closest('.anCell') : null; return cell ? cell.getAttribute('data-id') : null; }
    function start(x, y) { var id = idAt(x, y); if (!id) return; dragging = true; mode = !sel[id]; toggle(id, mode); changed = true; paint(); }
    function move(x, y) { if (!dragging) return; var id = idAt(x, y); if (!id) return; if (!!sel[id] !== mode) { toggle(id, mode); changed = true; paint(); } }
    function end() { if (!dragging) return; dragging = false; if (changed) { changed = false; renderAnBody(); } }
    box.querySelectorAll('.anCell').forEach(function (c) {
      c.addEventListener('pointerdown', function (e) { e.preventDefault(); start(e.clientX, e.clientY); });
      c.addEventListener('touchstart', function (e) { var t = e.touches[0]; if (t) { e.preventDefault(); start(t.clientX, t.clientY); } }, { passive: false });
    });
    box.addEventListener('pointermove', function (e) { if (dragging) { e.preventDefault(); move(e.clientX, e.clientY); } });
    box.addEventListener('touchmove', function (e) { if (dragging) { var t = e.touches[0]; if (t) { e.preventDefault(); move(t.clientX, t.clientY); } } }, { passive: false });
    /* 화면을 다시 그릴 때마다 document 에 리스너를 더하면 앱을 끌 때까지 쌓인다
       (전에는 '전체 ↔ 일부' 를 10번 오가면 11개가 됐다). 다른 끌기 기능들과 같은 방식으로
       한 번만 걸고, 지금 화면의 함수를 S._anPickEnd 로 바꿔 끼운다. */
    S._anPickEnd = end;
    if (!S._anPickBound) {
      S._anPickBound = true;
      var fire = function () { if (S._anPickEnd) S._anPickEnd(); };
      document.addEventListener('pointerup', fire);
      document.addEventListener('touchend', fire);
      document.addEventListener('pointercancel', fire);
    }
  }
  function renderAnPills() {
    var g = curGen(), p = $('anPills'); p.innerHTML = '';
    g.traits.forEach(function (t) {
      var b = document.createElement('button'); b.className = 'pill' + (t.id === S.anTrait ? ' on' : '');
      b.innerHTML = esc(t.name) + (isMeasure(t) ? ' <i class="ti ti-chart-bar" style="font-size:11px;color:var(--green-d)"></i>' : '');
      b.onclick = function () { S.anTrait = t.id; renderAnPills(); renderAnDate(); renderAnBody(); };
      p.appendChild(b);
    });
  }
  function renderAnDate() {
    var g = curGen(), t = traitById(S.anTrait), bar = $('anDate'); bar.innerHTML = '';
    if (!t) return;
    if (S.anTab === 'audpc') { renderAudpcDates(bar, g); return; }
    var html = '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">' + ico('calendar-event', 'var(--green-d)', 13) + ' <span style="font-size:11px;color:var(--text-secondary)">조사일</span>';
    g.surveyDates.forEach(function (d) { html += '<button class="btn anD" data-d="' + d + '" style="padding:4px 10px;font-size:12px;border-radius:16px' + (d === S.date ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">' + d + '</button>'; });
    html += '</div>'; bar.innerHTML = html;
    bar.querySelectorAll('.anD').forEach(function (b) { b.onclick = function () { S.date = b.getAttribute('data-d'); renderAnDate(); renderAnBody(); }; });
  }
  // AUDPC 탭의 조사일 고르기 — 여러 날을 체크해서 쓴다
  function renderAudpcDates(bar, g) {
    var all = (g.surveyDates || []).slice();          // 만든 순서 그대로 (audpcDates 주석 참고)
    var picked = audpcDates(), on = {}; picked.forEach(function (d) { on[d] = 1; });
    bar.innerHTML =
      '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">' + ico('calendar-event', 'var(--green-d)', 13) +
        '<span style="font-size:11px;color:var(--text-secondary);flex:0 0 auto">조사일 <b style="color:var(--green-ink)">' + picked.length + '</b>/' + all.length + ' 선택</span>' +
        all.map(function (d) {
          var o = !!on[d];
          return '<button class="btn apD" data-d="' + esc(d) + '" style="padding:4px 10px;font-size:12px;border-radius:16px' + (o ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : ';color:var(--text-muted)') + '">' + (o ? '✓ ' : '') + esc(d) + '</button>';
        }).join('') +
        '<button class="btn" id="apAll" style="padding:4px 9px;font-size:11px;border-radius:16px;color:var(--text-secondary)">전체</button>' +
      '</div>';
    bar.querySelectorAll('.apD').forEach(function (b) { b.onclick = function () {
      var d = b.getAttribute('data-d');
      var sel = S.audpcSel || (S.audpcSel = {});
      if (!Object.keys(sel).length) all.forEach(function (x) { sel[x] = 1; });   // 처음 누르면 '모두 선택'에서 시작
      if (sel[d]) delete sel[d]; else sel[d] = 1;
      renderAnDate(); renderAnBody();
    }; });
    $('apAll').onclick = function () { S.audpcSel = {}; renderAnDate(); renderAnBody(); };
  }
  function renderAudpc(body, t) {
    var g = curGen(), all = (g.surveyDates || []);
    var mode = (S.audpcMode === 'line') ? 'line' : 'indiv';
    var modeBar =
      '<div style="display:flex;gap:8px;margin-bottom:10px">' +
        '<button class="btn apMode" data-m="indiv" style="flex:1;height:36px;font-size:12.5px' + (mode === 'indiv' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">개체별</button>' +
        '<button class="btn apMode" data-m="line" style="flex:1;height:36px;font-size:12.5px' + (mode === 'line' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">라벨번호 평균</button>' +
      '</div>';
    var wire = function () {
      body.querySelectorAll('.apMode').forEach(function (b) {
        b.onclick = function () { S.audpcMode = b.getAttribute('data-m'); renderAnBody(); };
      });
    };
    var stop = function (html) { body.innerHTML = modeBar + '<div style="padding:26px 10px;text-align:center;color:var(--text-muted)">' + html + '</div>'; wire(); };

    if (!isMeasure(t)) return stop('AUDPC 는 <b>숫자로 집계되는 형질</b>에서만 구할 수 있습니다.<br><span style="font-size:12px">숫자 척도의 등급 · 수치형 · 비율 · 카운터 형질을 고르세요.</span>');
    if (all.length < 2) return stop('조사일이 하나뿐입니다.<br><span style="font-size:12px">조사 화면에서 <b>+ 새 조사</b>로 다른 날짜를 추가하면 AUDPC 를 구할 수 있습니다.</span>');
    var dates = audpcDates();
    if (dates.length < 2) return stop('조사일을 <b>2개 이상</b> 고르세요.');

    var rows = (mode === 'line') ? audpcLineRows(t, dates) : audpcRows(t, dates);
    if (!rows.length) {
      return stop(mode === 'line'
        ? '고른 조사일에 <b>두 날 이상 값이 있는 라벨번호</b>가 없습니다.'
        : '고른 조사일에 <b>두 번 이상 값이 있는 개체</b>가 없습니다.<br><span style="font-size:12px">개체마다 최소 두 날짜의 값이 있어야 면적을 구할 수 있습니다.</span>');
    }
    if (S.audpcSort === 'val') rows.sort(function (a, b) { return a.audpc - b.audpc; });

    var r1 = function (x) { return Math.round(x * 10) / 10; };
    var vs = rows.map(function (r) { return r.audpc; });
    var mean = vs.reduce(function (a, b) { return a + b; }, 0) / vs.length;
    var mn = Math.min.apply(null, vs), mx = Math.max.apply(null, vs);
    var sd = Math.sqrt(vs.reduce(function (a, b) { return a + Math.pow(b - mean, 2); }, 0) / Math.max(1, vs.length - 1));

    var head =
      '<div style="font-size:11px;color:var(--text-secondary);line-height:1.7;background:var(--surface-1);border-radius:10px;padding:9px 11px">' +
        ico('chart-bar', 'var(--green-d)', 13) + ' <b>' + esc(t.name) + '</b> · 조사일 ' + dates.map(esc).join(' → ') + '<br>' +
        (mode === 'line'
          ? '조사일마다 <b>라벨번호 안 개체들의 값을 먼저 평균</b> 낸 뒤, 그 평균값 곡선으로 면적을 구했습니다.'
          : '<b>개체마다</b> 따로 면적을 구했습니다.') +
        ' 값이 없거나 숫자가 아닌 날은 건너뛰고 양옆을 이었습니다.' +
      '</div>';

    var tools =
      '<div style="display:flex;align-items:center;gap:8px;margin-top:14px;margin-bottom:6px">' +
        '<span style="font-size:12px;color:var(--text-secondary);font-weight:500;flex:1">' + (mode === 'line' ? '라벨번호별 AUDPC' : '개체별 AUDPC') + '</span>' +
        '<button class="btn" id="apSort" style="height:30px;padding:0 10px;font-size:11.5px">' + (S.audpcSort === 'val' ? '값 작은 순 ↑' : '라벨번호 순') + '</button>' +
        '<button class="btn" id="apCsv" style="height:30px;padding:0 10px;font-size:11.5px;display:inline-flex;align-items:center;gap:4px">' + ico('download', 'var(--text-primary)', 13) + ' CSV</button>' +
      '</div>';

    var note = '<div style="font-size:11px;color:var(--text-muted);margin-top:6px;line-height:1.6">‘조사’ 칸은 실제로 쓰인 조사일 수입니다. 고른 날 수(' + dates.length + ')보다 적으면 <span style="color:var(--amber)">주황색</span>으로 표시됩니다.</div>';

    if (mode === 'line') {
      body.innerHTML = modeBar + head +
        '<div style="display:flex;gap:8px;margin-top:10px">' + stcell('라벨번호', rows.length) + stcell('평균', r1(mean)) + stcell('표준편차', r1(sd)) + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:8px">' + stcell('최소', r1(mn)) + stcell('최대', r1(mx)) + stcell('조사일', dates.length) + '</div>' +
        tools +
        '<div style="max-height:400px;overflow:auto;border:0.5px solid var(--border);border-radius:10px">' +
          '<table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:var(--surface-1);position:sticky;top:0;z-index:1">' +
            '<th style="text-align:left;padding:7px 9px">라벨번호</th><th style="text-align:center;padding:7px 4px;width:50px">개체</th>' +
            '<th style="text-align:center;padding:7px 4px;width:48px">조사</th><th style="text-align:right;padding:7px 10px;width:84px">AUDPC</th></tr></thead><tbody>' +
          rows.map(function (r) {
            return '<tr style="border-top:0.5px solid var(--border)">' +
              '<td style="padding:6px 9px">' + esc(r.line.label) + (r.line.pedigree ? ' <span style="color:var(--text-muted)">' + esc(r.line.pedigree) + '</span>' : '') + '</td>' +
              '<td style="padding:6px 4px;text-align:center;color:var(--text-secondary)">' + r.indivN + '</td>' +
              '<td style="padding:6px 4px;text-align:center;color:' + (r.n < dates.length ? 'var(--amber)' : 'var(--text-muted)') + '">' + r.n + '</td>' +
              '<td style="padding:6px 10px;text-align:right;font-weight:600;color:var(--green-ink)">' + r1(r.audpc) + '</td></tr>';
          }).join('') + '</tbody></table></div>' +
        note +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:4px;line-height:1.6">‘개체’ 칸은 평균에 쓰인 개체 수(가장 많은 날 기준)입니다.</div>';
    } else {
      var byLine = {}, lineOrder = [];
      rows.forEach(function (r) { var k = r.line.id; if (!byLine[k]) { byLine[k] = { line: r.line, vs: [] }; lineOrder.push(k); } byLine[k].vs.push(r.audpc); });
      body.innerHTML = modeBar + head +
        '<div style="display:flex;gap:8px;margin-top:10px">' + stcell('개체 수', rows.length) + stcell('평균', r1(mean)) + stcell('표준편차', r1(sd)) + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:8px">' + stcell('최소', r1(mn)) + stcell('최대', r1(mx)) + stcell('라벨번호', lineOrder.length) + '</div>' +
        tools +
        '<div style="max-height:330px;overflow:auto;border:0.5px solid var(--border);border-radius:10px">' +
          '<table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:var(--surface-1);position:sticky;top:0;z-index:1">' +
            '<th style="text-align:left;padding:7px 9px">라벨번호</th><th style="text-align:center;padding:7px 4px;width:50px">개체</th>' +
            '<th style="text-align:center;padding:7px 4px;width:48px">조사</th><th style="text-align:right;padding:7px 10px;width:84px">AUDPC</th></tr></thead><tbody>' +
          rows.map(function (r) {
            return '<tr style="border-top:0.5px solid var(--border)">' +
              '<td style="padding:6px 9px">' + esc(r.line.label) + (r.line.pedigree ? ' <span style="color:var(--text-muted)">' + esc(r.line.pedigree) + '</span>' : '') + '</td>' +
              '<td style="padding:6px 4px;text-align:center;color:var(--text-secondary)">' + r.indiv + '</td>' +
              '<td style="padding:6px 4px;text-align:center;color:' + (r.n < dates.length ? 'var(--amber)' : 'var(--text-muted)') + '">' + r.n + '</td>' +
              '<td style="padding:6px 10px;text-align:right;font-weight:600;color:var(--green-ink)">' + r1(r.audpc) + '</td></tr>';
          }).join('') + '</tbody></table></div>' +
        note +
        '<div style="font-size:12px;color:var(--text-secondary);font-weight:500;margin-top:16px;margin-bottom:6px">라벨번호별 평균 <span style="color:var(--text-muted);font-weight:400">· 개체 AUDPC 들의 평균</span></div>' +
        '<div style="max-height:240px;overflow:auto;border:0.5px solid var(--border);border-radius:10px">' +
          '<table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:var(--surface-1);position:sticky;top:0;z-index:1">' +
            '<th style="text-align:left;padding:7px 9px">라벨번호</th><th style="text-align:center;padding:7px 4px;width:50px">개체</th><th style="text-align:right;padding:7px 10px;width:84px">평균</th></tr></thead><tbody>' +
          lineOrder.map(function (k) {
            var o = byLine[k], m = o.vs.reduce(function (a, b) { return a + b; }, 0) / o.vs.length;
            return '<tr style="border-top:0.5px solid var(--border)"><td style="padding:6px 9px">' + esc(o.line.label) + '</td>' +
              '<td style="padding:6px 4px;text-align:center;color:var(--text-secondary)">' + o.vs.length + '</td>' +
              '<td style="padding:6px 10px;text-align:right;font-weight:600">' + r1(m) + '</td></tr>';
          }).join('') + '</tbody></table></div>';
    }
    wire();
    $('apSort').onclick = function () { S.audpcSort = (S.audpcSort === 'val') ? 'line' : 'val'; renderAnBody(); };
    $('apCsv').onclick = function () { audpcCSV(t, dates, rows, mode); };
  }
  function audpcCSV(t, dates, rows, mode) {
    var g = curGen(), p = projectOf(curProjKey()), isLine = (mode === 'line');
    var head = ['No.', '과제명', '세대', '라벨번호', '품종명/Pedigree', '반복',
      isLine ? '쓰인 개체수' : '개체', '형질', '기준', '조사일', '쓰인 조사수', '조사 기간(일)', 'AUDPC'];
    var out = [head], n = 0, ds = dates.join(' '), basis = isLine ? '라벨번호 평균' : '개체별';
    rows.forEach(function (r) {
      out.push([++n, projSaveName(p), r.line.gen || g.label, r.line.label, r.line.pedigree || '', r.line.rep || '',
        isLine ? r.indivN : r.indiv, t.name, basis, ds, r.n, r.days, Math.round(r.audpc * 1000) / 1000]);
    });
    var gn = projGroupName(p);
    var name = (gn ? gn + '_' : '') + safeName(projSaveName(p)) + '_AUDPC(' + safeName(t.name) + (isLine ? '·라벨평균' : '·개체별') + ')_' + projStamp(p) + '.csv';
    downloadBlob(new Blob(['﻿' + out.map(csvLine).join('\r\n')], { type: 'text/csv;charset=utf-8' }), name);
    toast('AUDPC ' + rows.length + (isLine ? '개 라벨번호' : '개체') + ' 내려받음');
  }
  function anGather(t) {
    var g = curGen(), out = [];
    g.lines.forEach(function (l) { if (!lineIncluded(l)) return; var vals = []; for (var iv = 1; iv <= l.indivTotal; iv++) { var k = g.id + ':' + l.id + ':' + iv + ':' + t.id + ('@' + S.date); var raw = S.vals[k]; if (raw != null && raw !== '') vals.push(raw); } if (vals.length) out.push({ line: l, vals: vals }); });
    return out;
  }
  function renderAnBody() {
    var t = traitById(S.anTrait), body = $('anBody');
    var byLine = anGather(t);
    var total = byLine.reduce(function (a, b) { return a + b.vals.length; }, 0);
    if (S.anTab === 'audpc') { renderAudpc(body, t); return; }
    if (S.anTab === 'chart') { renderChartPanel(body, t, byLine); return; }
    if (total === 0) { body.innerHTML = '<div style="padding:30px 10px;text-align:center;color:var(--text-muted)">이 형질의 입력값이 없습니다' + ' (' + S.date + ' 조사)' + '<br><span style="font-size:12px">조사 탭에서 값을 입력하면 여기에 통계가 나타납니다.</span></div>'; return; }
    if (isMeasure(t)) renderMeasure(body, t, byLine); else renderCategory(body, t, byLine);
  }
  function stcell(l, val) { return '<div style="flex:1;min-width:66px;background:var(--surface-1);border-radius:9px;padding:8px 9px"><div style="font-size:15px;font-weight:600">' + val + '</div><div style="font-size:10px;color:var(--text-muted)">' + l + '</div></div>'; }
  function renderMeasure(body, t, byLine) {
    byLine.forEach(function (o) { o.nvals = o.vals.map(parseFloat).filter(function (x) { return !isNaN(x); }); o.mean = o.nvals.length ? o.nvals.reduce(function (a, b) { return a + b; }, 0) / o.nvals.length : 0; });
    byLine = byLine.filter(function (o) { return o.nvals.length; });
    var nums = []; byLine.forEach(function (o) { nums = nums.concat(o.nvals); });
    var n = nums.length, mean = nums.reduce(function (a, b) { return a + b; }, 0) / n;
    var sd = Math.sqrt(nums.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / (n > 1 ? n - 1 : 1));
    var mn = Math.min.apply(null, nums), mx = Math.max.apply(null, nums), cv = mean ? sd / mean * 100 : 0;
    var groups = byLine.map(function (o) { return o.nvals; });
    var an = (groups.length >= 2 && (n - groups.length) >= 1) ? anova1(groups) : null;
    var ranked = byLine.slice().sort(function (a, b) { return b.mean - a.mean; });
    var maxM = ranked[0].mean, minM = ranked[ranked.length - 1].mean;
    var letters = ranked.map(function () { return ''; });
    if (an && an.mse > 0 && ranked.length <= 16) letters = cldRuns(ranked.map(function (o) { return o.mean; }), ranked.map(function (o) { return o.nvals.length; }), an.mse, an.dfe);
    var html = '<div class="card" style="margin:0 0 10px"><div style="display:flex;gap:6px;flex-wrap:wrap">' +
      stcell('개체 수', n) + stcell('평균', round(mean, 2) + (t.unit && t.unit !== '%' ? '' : (t.unit || ''))) + stcell('표준편차', round(sd, 2)) + stcell('범위', round(mn, 1) + '–' + round(mx, 1)) + stcell('CV%', round(cv, 1)) + '</div></div>';
    if (an) {
      html += '<div class="card" style="margin:0 0 10px"><div style="font-size:12px;font-weight:600;margin-bottom:8px">' + ico('chart-bar', 'var(--green)', 14) + ' 분산분석 · 유전력 <span style="font-size:10px;color:var(--text-muted);font-weight:400">(라벨번호 효과 · 개체 반복)</span></div><div style="font-size:13px;line-height:2;color:var(--text-secondary)">F = <b style="color:var(--text-primary)">' + round(an.F, 2) + '</b> · p = <b style="color:' + (an.p < 0.05 ? 'var(--green-d)' : 'var(--text-primary)') + '">' + (an.p < 0.001 ? '<0.001' : round(an.p, 3)) + '</b>' + (an.p < 0.05 ? ' <span style="color:var(--green-d)">라벨번호 간 유의차</span>' : ' <span style="color:var(--text-muted)">유의차 없음</span>') + '<br>오차 MSe = ' + round(an.mse, 2) + ' · CV% = ' + round(an.cv, 1) + '<br>유전력 H² <span style="font-size:10px;color:var(--text-muted)">(개체평균 기준)</span> = <b style="color:var(--green-ink)">' + round(Math.max(0, Math.min(1, an.h2)), 2) + '</b></div></div>';
    } else {
      html += '<div class="card" style="margin:0 0 10px;font-size:12px;color:var(--text-muted);line-height:1.6">라벨번호당 개체(반복)가 부족해 분산분석·유전력은 계산할 수 없습니다. 라벨번호당 2개 이상 개체를 입력하면 F·p·H²·Tukey가 표시됩니다.</div>';
    }
    html += '<div style="font-size:12px;font-weight:600;margin:4px 0 8px">라벨번호 순위 <span style="font-size:10px;color:var(--text-muted);font-weight:400">평균 내림차순' + (letters.some(function (x) { return x; }) ? ' · 같은 문자=Tukey 유의차 없음' : '') + '</span></div>';
    html += ranked.map(function (o, i) {
      var w = maxM > minM ? ((o.mean - minM) / (maxM - minM) * 94 + 6) : 100; var sel = o.line.selected;
      return '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px"><div style="width:74px;flex:0 0 auto;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' + (sel ? 'color:var(--green-ink);font-weight:600' : '') + '">' + (sel ? '<i class="ti ti-star-filled" style="font-size:11px;color:var(--gold)"></i> ' : '') + esc(o.line.label) + '</div><div style="flex:1;height:20px;background:var(--surface-1);border-radius:5px;overflow:hidden"><div style="width:' + w + '%;height:100%;background:' + (sel ? 'var(--gold)' : 'var(--green)') + '"></div></div><div style="width:78px;flex:0 0 auto;text-align:right;font-size:12px">' + round(o.mean, 1) + ' <b style="color:var(--green-d)">' + letters[i] + '</b></div></div>';
    }).join('');
    html += '<div style="font-size:11px;color:var(--text-muted);margin-top:10px">라벨번호 ' + ranked.length + '개 · 선발 ' + ranked.filter(function (o) { return o.line.selected; }).length + '개 · 결측·복잡한 설계는 CSV로 내보내 R에서 분석 권장</div>';
    body.innerHTML = html;
  }
  function renderCategory(body, t, byLine) {
    var counts = {}, total = 0;
    byLine.forEach(function (o) { o.vals.forEach(function (val) { counts[val] = (counts[val] || 0) + 1; total++; }); });
    var cats = (t.options || (t.scale ? t.scale.map(String) : [])).slice();
    Object.keys(counts).forEach(function (c) { if (cats.indexOf(c) < 0) cats.push(c); });
    var html = '<div class="card" style="margin:0 0 10px;font-size:12px;font-weight:600">' + esc(t.name) + ' 분포 <span style="color:var(--text-muted);font-weight:400">· 총 ' + total + '</span></div>';
    html += cats.map(function (c) {
      var nn = counts[c] || 0, pct = total ? nn / total * 100 : 0;
      return '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px"><div style="width:90px;flex:0 0 auto;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(c) + '</div><div style="flex:1;height:20px;background:var(--surface-1);border-radius:5px;overflow:hidden"><div style="width:' + pct + '%;height:100%;background:var(--green)"></div></div><div style="width:66px;text-align:right;font-size:12px">' + nn + ' (' + Math.round(pct) + '%)</div></div>';
    }).join('');
    html += '<div style="font-size:11px;color:var(--text-muted);margin-top:10px">항목형·등급(문자) 형질은 빈도 분포로 표시됩니다. 범주 연관성은 카이제곱 검정을 권장합니다.</div>';
    body.innerHTML = html;
  }

  // ---------- BULK LABEL REGISTRATION ----------
  function csvSplit(ln, delim) { var out = [], cur = '', q = false; for (var i = 0; i < ln.length; i++) { var c = ln[i]; if (q) { if (c === '"') { if (ln[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; } else { if (c === '"') q = true; else if (c === delim) { out.push(cur); cur = ''; } else cur += c; } } out.push(cur); return out; }
  function mapRows(rows) {
    rows = (rows || []).filter(function (r) { return r && r.some(function (c) { return String(c == null ? '' : c).trim() !== ''; }); });
    if (!rows.length) return [];
    var header = rows[0].map(function (s) { return String(s == null ? '' : s).trim(); });
    var hasHeader = header.some(function (h) { return /라벨|label|반복|rep|개체|indiv|세대|gen|품종|품명|pedigree|variety/i.test(h); });
    var li = 0, ri = -1, ii = -1, gi = -1, pi = -1, start = 0;
    if (hasHeader) { start = 1; header.forEach(function (h, idx) { if (/품종|품명|pedigree|variety/i.test(h) && pi < 0) pi = idx; else if (/라벨|label/i.test(h) && li === 0) li = idx; if (/반복|rep|block/i.test(h)) ri = idx; if (/개체|indiv/i.test(h)) ii = idx; if (/세대|generation|^gen$/i.test(h)) gi = idx; }); }
    var out = [];
    for (var r = start; r < rows.length; r++) { var row = rows[r]; var label = String(row[li] == null ? '' : row[li]).trim(); if (!label) continue; var rec = { label: label }; if (pi >= 0 && row[pi] != null && String(row[pi]).trim() !== '') rec.pedigree = String(row[pi]).trim(); if (ri >= 0 && row[ri] != null && String(row[ri]).trim() !== '') rec.rep = parseInt(row[ri]) || null; if (ii >= 0 && row[ii] != null && String(row[ii]).trim() !== '') rec.indiv = parseInt(row[ii]) || null; if (gi >= 0 && row[gi] != null && String(row[gi]).trim() !== '') rec.gen = String(row[gi]).trim(); out.push(rec); }
    return out;
  }
  function looksBinary(txt) {
    var s = String(txt || '').slice(0, 4000), bad = 0;
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); if (c === 0 || c === 0xFFFD || c < 9 || (c > 13 && c < 32)) bad++; }
    return s.length > 0 && bad / s.length > 0.02;
  }
  function sanitizeRows(rows) {
    return (rows || []).filter(function (r) {
      var lb = String(r.label == null ? '' : r.label).trim();
      if (!lb || lb.length > 40) return false;
      if (/[\uFFFD\u0000-\u0008\u000E-\u001F]/.test(lb)) return false;
      return /[0-9A-Za-z가-힣]/.test(lb);
    });
  }
  // 라벨 목록 파일 읽기 — 엑셀·CSV / 사진(OCR) / PDF 지원
  function readLabelFile(f, onOk) {
    if (!f) return;
    var nm = (f.name || '').toLowerCase();
    var isSheet = /\.(xlsx|xls)$/.test(nm), isText = /\.(csv|tsv|txt)$/.test(nm);
    var isImg = /\.(jpg|jpeg|png|gif|heic|heif|webp|bmp)$/.test(nm) || /^image\//.test(f.type || '');
    var isPdf = /\.pdf$/.test(nm) || (f.type || '') === 'application/pdf';
    if (!isSheet && !isText && !isImg && !isPdf) { toast('지원하지 않는 형식입니다 · 엑셀·CSV·사진·PDF를 선택하세요'); return; }
    function done(rows, note) {
      rows = sanitizeRows(rows);
      if (!rows.length) { toast('라벨을 인식하지 못했습니다 · 표가 선명하게 보이도록 다시 찍어보세요'); return; }
      onOk(rows, note);
    }
    if (isSheet) {
      ensureXLSX(function (ok) {
        if (!ok) { toast('엑셀 파서를 불러오지 못했습니다 · 온라인에서 한 번 실행해 주세요'); return; }
        var rd = new FileReader();
        rd.onload = function () { try { done(parseXlsx(rd.result)); } catch (e) { toast('엑셀을 읽지 못했습니다'); } };
        rd.onerror = function () { toast('파일을 읽지 못했습니다'); };
        rd.readAsArrayBuffer(f);
      });
      return;
    }
    if (isText) {
      var rd = new FileReader();
      rd.onload = function () {
        var txt = rd.result;
        if (looksBinary(txt)) { toast('텍스트 파일이 아닙니다 · 엑셀(.xlsx)이나 CSV를 선택하세요'); return; }
        done(parseLabels(txt));
      };
      rd.onerror = function () { toast('파일을 읽지 못했습니다'); };
      rd.readAsText(f, 'utf-8');
      return;
    }
    if (isImg) {
      toast('사진에서 표 인식 중… 잠시만요');
      runOCRBlock(f, function (m) { if (m && m.status === 'recognizing text') toast('인식 중 ' + Math.round((m.progress || 0) * 100) + '%'); })
        .then(function (r) { var rows = parseByHeader(r.lines) || parseTextTable(r.text); done(rows, 'ocr'); })
        .catch(function () { toast('인식 엔진을 불러오지 못했습니다 · 온라인에서 한 번 실행해 주세요'); });
      return;
    }
    // PDF: use embedded text when available, otherwise rasterize pages and OCR
    toast('PDF 읽는 중…');
    ensurePDFJS().then(function (ok) {
      if (!ok) { toast('PDF 모듈을 불러오지 못했습니다 · 온라인에서 한 번 실행해 주세요'); return; }
      var rd = new FileReader();
      rd.onerror = function () { toast('파일을 읽지 못했습니다'); };
      rd.onload = function () {
        window.pdfjsLib.getDocument({ data: new Uint8Array(rd.result) }).promise.then(function (doc) {
          var maxPages = Math.min(doc.numPages, 5), texts = [], seq = Promise.resolve();
          for (var p = 1; p <= maxPages; p++) {
            (function (pn) { seq = seq.then(function () { return doc.getPage(pn).then(function (pg) { return pg.getTextContent().then(function (tc) { var last = null, line = []; var lines = []; tc.items.forEach(function (it) { var y = Math.round(it.transform[5]); if (last !== null && Math.abs(y - last) > 3) { lines.push(line.join(' ')); line = []; } line.push(it.str); last = y; }); if (line.length) lines.push(line.join(' ')); texts.push(lines.join('\n')); }); }); }); })(p);
          }
          seq.then(function () {
            var joined = texts.join('\n');
            var rows = sanitizeRows(parseTextTable(joined));
            if (rows.length) { done(rows, 'pdf-text'); return; }
            // scanned PDF → render first pages to canvas, then OCR
            toast('스캔 PDF · 표 인식 중…');
            var ocrSeq = Promise.resolve(), accLines = [], accText = [];
            for (var q = 1; q <= Math.min(doc.numPages, 3); q++) {
              (function (pn) {
                ocrSeq = ocrSeq.then(function () {
                  return doc.getPage(pn).then(function (pg) {
                    var vp = pg.getViewport({ scale: 2 });
                    var cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
                    return pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise.then(function () {
                      return runOCRBlock(cv.toDataURL('image/jpeg', 0.9)).then(function (r) { accLines = accLines.concat(r.lines || []); accText.push(r.text || ''); });
                    });
                  });
                });
              })(q);
            }
            ocrSeq.then(function () { done(parseByHeader(accLines) || parseTextTable(accText.join('\n')), 'ocr'); })
              .catch(function () { toast('PDF에서 표를 인식하지 못했습니다'); });
          });
        }).catch(function () { toast('PDF를 열지 못했습니다'); });
      };
      rd.readAsArrayBuffer(f);
    });
  }
  function ensurePDFJS() {
    return new Promise(function (res) {
      if (window.pdfjsLib) { res(true); return; }
      if (window.__pdfCbs) { window.__pdfCbs.push(res); return; }
      window.__pdfCbs = [res];
      var s = document.createElement('script'); s.src = './pdf/pdf.min.js';
      s.onload = function () { var ok = !!window.pdfjsLib; if (ok) { try { window.pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf/pdf.worker.min.js'; } catch (e) {} } window.__pdfCbs.forEach(function (f) { f(ok); }); window.__pdfCbs = null; };
      s.onerror = function () { window.__pdfCbs.forEach(function (f) { f(false); }); window.__pdfCbs = null; };
      document.head.appendChild(s);
    });
  }
  // OCR a full text block, returning both text and word boxes (for header/column mapping)
  function runOCRBlock(src, onp) {
    return ensureTesseract().then(function (ok) {
      if (!ok) throw new Error('no-engine');
      return window.Tesseract.createWorker('kor+eng', 1, { workerPath: './ocr/worker.min.js', corePath: './ocr/tesseract-core-lstm.wasm.js', langPath: './ocr/', logger: onp });
    }).then(function (worker) {
      return worker.setParameters({ tessedit_pageseg_mode: '6' })
        .then(function () { return worker.recognize(src, {}, { blocks: true, text: true }); })
        .then(function (r) { return worker.terminate().then(function () { return { text: (r.data && r.data.text) || '', lines: ocrLines(r.data) }; }); });
    });
  }
  function ocrLines(data) {
    var out = [];
    try {
      (data.blocks || []).forEach(function (b) {
        (b.paragraphs || []).forEach(function (p) {
          (p.lines || []).forEach(function (ln) {
            var words = (ln.words || []).map(function (wd) { return { text: String(wd.text || '').trim(), x0: wd.bbox ? wd.bbox.x0 : 0, x1: wd.bbox ? wd.bbox.x1 : 0 }; }).filter(function (wd) { return wd.text; });
            if (words.length) out.push(words);
          });
        });
      });
    } catch (e) {}
    return out;
  }
  // Header keyword sets (Korean + English)
  var HDR = {
    pedigree: /품종|품명|pedigree|variety/i,
    label: /라벨|라밸|번호|계통|조합|label|line|code|no\.?$/i,
    gen: /세대|세[대다]|gen|generation/i,
    rep: /반복|블[록럭]|rep|block/i,
    indiv: /개체|주수|포기|plant|indiv/i
  };
  function headerCols(lines) {
    for (var i = 0; i < Math.min(lines.length, 6); i++) {
      var ws = lines[i], cols = {}, hits = 0;
      ws.forEach(function (wd) {
        var t = wd.text.replace(/[^0-9A-Za-z가-힣.]/g, '');
        if (!t) return;
        ['pedigree', 'label', 'gen', 'rep', 'indiv'].forEach(function (k) {
          if (cols[k] == null && HDR[k].test(t)) { cols[k] = (wd.x0 + wd.x1) / 2; hits++; }
        });
      });
      // need at least the label column plus one more to trust the header
      if (cols.label != null && hits >= 2) return { row: i, cols: cols };
    }
    return null;
  }
  function parseByHeader(lines) {
    var h = headerCols(lines); if (!h) return null;
    var keys = Object.keys(h.cols), out = [];
    for (var i = h.row + 1; i < lines.length; i++) {
      var rec = {}, ws = lines[i];
      ws.forEach(function (wd) {
        var cx = (wd.x0 + wd.x1) / 2, best = null, bd = 1e9;
        keys.forEach(function (k) { var d = Math.abs(cx - h.cols[k]); if (d < bd) { bd = d; best = k; } });
        if (!best) return;
        var t = wd.text.trim();
        if (best === 'label') rec.label = (rec.label ? rec.label + t : t);
        else if (best === 'pedigree') rec.pedigree = (rec.pedigree ? rec.pedigree + ' ' + t : t);
        else if (best === 'gen') rec.gen = t.toUpperCase();
        else { var n = parseInt(t.replace(/[^0-9]/g, ''), 10); if (!isNaN(n)) rec[best] = n; }
      });
      if (rec.label && /\d/.test(rec.label)) out.push(rec);
    }
    return out.length ? out : null;
  }
  // Parse OCR'd / PDF text lines into label rows (fallback when no header found).
  function parseTextTable(text) {
    var out = [];
    String(text || '').split(/\r?\n/).forEach(function (raw) {
      var line = raw.replace(/[|/\\]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!line) return;
      var toks = line.split(' ');
      // label = first token containing a digit and at least 3 chars (e.g. 26-0001, CU24-001)
      var li = -1;
      for (var i = 0; i < toks.length; i++) { var t = toks[i]; if (/\d/.test(t) && /^[0-9A-Za-z가-힣\-\.]{3,40}$/.test(t) && !/^\d{1,2}$/.test(t)) { li = i; break; } }
      if (li < 0) return;
      var rec = { label: toks[li].replace(/[.,]+$/, '') };
      var rest = toks.slice(li + 1);
      rest.forEach(function (t) {
        if (rec.gen == null && /^[FfBbSs]\d{1,2}$/.test(t)) { rec.gen = t.toUpperCase(); return; }
        var n = parseInt(t, 10);
        if (!isNaN(n) && String(n) === t.replace(/^0+(?=\d)/, '')) {
          if (rec.rep == null) rec.rep = n; else if (rec.indiv == null) rec.indiv = n;
        }
      });
      out.push(rec);
    });
    return out;
  }
  function parseLabels(text) {
    text = String(text).replace(/^\uFEFF/, '');
    var lines = text.split(/\r?\n/).filter(function (l) { return l.trim() !== ''; });
    if (!lines.length) return [];
    var delim = (lines[0].indexOf('\t') >= 0 && (lines[0].indexOf(',') < 0 || lines[0].indexOf('\t') < lines[0].indexOf(','))) ? '\t' : ',';
    return mapRows(lines.map(function (l) { return csvSplit(l, delim); }));
  }
  function parseXlsx(buf) {
    try { var wb = XLSX.read(new Uint8Array(buf), { type: 'array' }); var ws = wb.Sheets[wb.SheetNames[0]]; if (!ws) return []; return mapRows(XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, raw: false })); } catch (e) { return []; }
  }
  function ensureXLSX(cb) {
    if (typeof XLSX !== 'undefined') { cb(true); return; }
    if (window.__xlsxCbs) { window.__xlsxCbs.push(cb); return; }
    window.__xlsxCbs = [cb];
    var s = document.createElement('script'); s.src = 'xlsx.min.js';
    s.onload = function () { var ok = typeof XLSX !== 'undefined'; window.__xlsxCbs.forEach(function (f) { f(ok); }); window.__xlsxCbs = null; };
    s.onerror = function () { window.__xlsxCbs.forEach(function (f) { f(false); }); window.__xlsxCbs = null; };
    document.head.appendChild(s);
  }
  function bulkPrefix(g) { var p = String((g && g.prefix) || ''); return /^\d{2}$/.test(p) ? p : yy(); }
  function bulkTemplate() {
    var g = S.gens[S.bulkIdx] || S.gens[0];
    var pf = (g && /^\d{2}$/.test(String(g.prefix || '')) ? g.prefix : yy());
    var gl = (g && g.label) || 'F3';
    var csv = '라벨번호,품종명/Pedigree,세대,반복,개체수\r\n' +
      pf + '-0001,금강/IT12345,' + gl + ',1,10\r\n' + pf + '-0001,금강/IT12345,' + gl + ',2,10\r\n' + pf + '-0001,금강/IT12345,' + gl + ',3,10\r\n' +
      pf + '-0002,새금강/IT12346,' + gl + ',1,10\r\n' + pf + '-0002,새금강/IT12346,' + gl + ',2,10\r\n' + pf + '-0002,새금강/IT12346,' + gl + ',3,10\r\n';
    downloadBlob(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }), 'label_template.csv');
    toast('빈 양식 CSV 내려받음');
  }
  function applyBulk() {
    var g = S.gens[S.bulkIdx], rows = S.bulkRows || []; if (!g || !rows.length) return;
    var base = Date.now();
    rows.forEach(function (rec, i) {
      var l = g.lines[i];
      if (l) { l.label = rec.label; if (rec.pedigree != null) l.pedigree = rec.pedigree; if (rec.rep) { l.rep = rec.rep; l.block = 'B-' + rec.rep; } if (rec.indiv) l.indivTotal = rec.indiv; if (rec.gen) l.gen = rec.gen; }
      else { var rep = rec.rep || ((i % 3) + 1); g.lines.push({ id: 'L' + base + '_' + i, label: rec.label, pedigree: rec.pedigree || '', gen: rec.gen || undefined, rep: rep, block: 'B-' + rep, zone: (g.lines[0] && g.lines[0].zone) || 'A동', row: Math.floor(i / 10) + 1, col: (i % 10) + 1, indivTotal: rec.indiv || (g.lines[0] ? g.lines[0].indivTotal : 10), selected: false }); }
    });
    kvSet('gens', S.gens).then(function () { toast(rows.length + '개 라벨 등록됨'); S.bulkStage = 'idle'; S.bulkRows = null; S.bulkFileName = ''; S.editIdx = S.bulkIdx; go('genedit'); });
  }
  function renderBulk() {
    var g = S.gens[S.bulkIdx]; if (!g) { go('home'); return; }
    var v = $('view-bulk');
    var head = '<div style="display:flex;align-items:center;gap:10px;padding:12px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="bBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">라벨 일괄등록</div><div style="font-size:11px;color:var(--text-muted)">' + (g.crop ? esc(g.crop) + ' · ' : '') + esc(g.label) + ' · 계통 ' + g.lines.length + '</div></div></div>';
    if (S.bulkStage === 'parsed' && S.bulkRows) {
      var rows = S.bulkRows, prev = rows.slice(0, 20);
      var table = '<div style="overflow:auto;border:0.5px solid var(--border);border-radius:10px"><table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:var(--surface-1)"><th style="text-align:left;padding:7px 9px">#</th><th style="text-align:left;padding:7px 9px">라벨번호</th><th style="text-align:left;padding:7px 9px">품종명/Pedigree</th><th style="text-align:center;padding:7px 9px">세대</th><th style="text-align:center;padding:7px 9px">반복</th><th style="text-align:center;padding:7px 9px">개체수</th></tr></thead><tbody>' +
        prev.map(function (r, i) { return '<tr style="border-top:0.5px solid var(--border)"><td style="padding:6px 9px;color:var(--text-muted)">' + (i + 1) + '</td><td style="padding:6px 9px;font-weight:500">' + esc(r.label) + '</td><td style="padding:6px 9px;color:var(--text-secondary)">' + esc(r.pedigree || '-') + '</td><td style="padding:6px 9px;text-align:center">' + esc(r.gen || g.label) + '</td><td style="padding:6px 9px;text-align:center">' + (r.rep || '-') + '</td><td style="padding:6px 9px;text-align:center">' + (r.indiv || '-') + '</td></tr>'; }).join('') + '</tbody></table></div>';
      v.innerHTML = head + '<div style="flex:1;padding:14px 14px;overflow:auto"><div style="font-size:13px;color:var(--text-secondary);margin-bottom:10px">' + esc(S.bulkFileName) + ' · <b style="color:var(--text-primary)">' + rows.length + '개</b> 라벨 인식' + (rows.length > 20 ? ' (앞 20개 미리보기)' : '') + '</div>' + table +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:10px;line-height:1.6">순서대로 기존 계통에 라벨이 채워지고, 초과분은 계통으로 추가됩니다. 품종명/Pedigree·반복·개체수가 있으면 함께 반영됩니다. 기존 수집값은 유지됩니다.</div></div>' +
        '<div style="padding:10px 14px 16px;border-top:0.5px solid var(--border);background:var(--surface-1)"><div style="display:flex;gap:10px"><button class="btn" id="bReset" style="flex:0 0 100px;height:48px;font-size:14px">다시 선택</button><button class="btn primary" id="bApply" style="flex:1;height:48px;font-size:15px">' + esc(g.label) + ' 세대에 ' + rows.length + '개 등록</button></div></div>';
      $('bReset').onclick = function () { S.bulkStage = 'idle'; S.bulkRows = null; renderBulk(); };
      $('bApply').onclick = applyBulk;
    } else {
      v.innerHTML = head + '<div style="flex:1;padding:14px 14px;overflow:auto"><div class="card"><div style="font-size:12px;font-weight:600;margin-bottom:8px">' + ico('table', 'var(--green)', 14) + ' 파일 형식 (엑셀 · CSV · PDF · 사진)</div><div style="font-size:12px;color:var(--text-secondary);line-height:1.7">첫 줄은 머리글, 이후 한 줄에 한 계통. <b>라벨번호</b>만 있으면 되고 <b>품종명/Pedigree·세대·반복·개체수</b>는 선택입니다.</div>' +
        '<div style="margin-top:10px;font-family:ui-monospace,monospace;font-size:11px;background:var(--surface-2);border:0.5px solid var(--border);border-radius:8px;padding:9px 10px;color:var(--text-secondary);white-space:pre">라벨번호,품종명/Pedigree,세대,반복,개체수\n' + esc(bulkPrefix(g)) + '-0001,금강/IT12345,' + esc(g.label) + ',1,10\n' + esc(bulkPrefix(g)) + '-0002,새금강/IT12346,' + esc(g.label) + ',2,10</div></div>' +
        '<button class="btn" id="bTpl" style="width:100%;height:46px;font-size:14px;margin-top:12px;display:flex;align-items:center;justify-content:center;gap:6px">' + ico('file-download', 'var(--text-primary)', 16) + ' 빈 양식 내려받기</button>' +
        '<button class="btn primary" id="bPick" style="width:100%;height:52px;font-size:15px;margin-top:10px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('file-spreadsheet', 'var(--on-green)', 18) + ' 파일 선택 (엑셀·CSV·PDF)</button>' +
        '<button class="btn" id="bShot" style="width:100%;height:48px;font-size:14px;margin-top:10px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('camera', 'var(--text-primary)', 17) + ' 종이 표 촬영해서 인식</button>' +
        '<input type="file" id="bCam" accept="image/*" capture="environment" style="display:none">' +
        '<input type="file" id="bFile" accept=".xlsx,.xls,.csv,.tsv,.txt,.pdf,image/*" style="display:none">' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:12px;line-height:1.6">엑셀·CSV가 가장 정확합니다. 종이 표를 촬영하거나 PDF를 넣으면 <b>한글 머리글</b>을 읽어 열을 맞춰 채웁니다(인쇄된 표 기준). 인식 결과는 미리보기에서 확인하세요.</div></div>';
      $('bTpl').onclick = bulkTemplate;
      $('bPick').onclick = function () { $('bFile').click(); };
      if ($('bShot')) $('bShot').onclick = function () { $('bCam').click(); };
      if ($('bCam')) $('bCam').onchange = function () { var f = this.files && this.files[0]; this.value = ''; readLabelFile(f, function (rows, note) { S.bulkRows = rows; S.bulkFileName = f.name; S.bulkFromOCR = (note === 'ocr'); S.bulkStage = 'parsed'; renderBulk(); }); };
      $('bFile').onchange = function () {
        var f = this.files && this.files[0]; this.value = '';
        readLabelFile(f, function (rows, note) { S.bulkRows = rows; S.bulkFileName = f.name; S.bulkFromOCR = (note === 'ocr'); S.bulkStage = 'parsed'; renderBulk(); });
      };
    }
    $('bBack').onclick = function () { if (S.bulkStage === 'parsed') { S.bulkStage = 'idle'; S.bulkRows = null; renderBulk(); } else { S.editIdx = S.bulkIdx; go('genedit'); } };
  }

  // ---------- LABEL OCR (card scan) ----------
  function ensureTesseract() {
    return new Promise(function (res) {
      if (window.Tesseract) { res(true); return; }
      if (window.__tessCbs) { window.__tessCbs.push(res); return; }
      window.__tessCbs = [res];
      var s = document.createElement('script'); s.src = './ocr/tesseract.min.js';
      s.onload = function () { var ok = !!window.Tesseract; window.__tessCbs.forEach(function (f) { f(ok); }); window.__tessCbs = null; };
      s.onerror = function () { window.__tessCbs.forEach(function (f) { f(false); }); window.__tessCbs = null; };
      document.head.appendChild(s);
    });
  }
  function runOCR(file, onp) {
    return ensureTesseract().then(function (ok) {
      if (!ok) throw new Error('no-engine');
      return window.Tesseract.createWorker('eng', 1, { workerPath: './ocr/worker.min.js', corePath: './ocr/tesseract-core-lstm.wasm.js', langPath: './ocr/', logger: onp });
    }).then(function (worker) {
      return worker.setParameters({ tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-. ', tessedit_pageseg_mode: '7' })
        .then(function () { return worker.recognize(file); })
        .then(function (r) { return worker.terminate().then(function () { return { text: (r.data.text || '').replace(/\s+/g, '').trim(), conf: Math.round(r.data.confidence || 0) }; }); });
    });
  }
  function renderOCR() {
    var g = curGen(), l = curLine(), v = $('view-ocr'), o = S.ocr || (S.ocr = { stage: 'idle' });
    var head = '<div style="display:flex;align-items:center;gap:10px;padding:12px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="oBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">라벨 스캔 (OCR)</div><div style="font-size:11px;color:var(--text-muted)">' + esc(g.label) + ' · 현재 계통 ' + esc(l.label) + '</div></div></div>';
    var bodyInner = '';
    if (o.stage === 'idle') {
      bodyInner =
        '<div class="card" style="text-align:center;padding:26px 16px"><div style="width:64px;height:64px;border-radius:16px;background:var(--green-t);display:flex;align-items:center;justify-content:center;margin:0 auto 14px">' + ico('camera', 'var(--green)', 32) + '</div><div style="font-size:14px;font-weight:500">라벨을 촬영하세요</div><div style="font-size:12px;color:var(--text-muted);margin-top:6px;line-height:1.6">인쇄된 영문·숫자 라벨(예: ' + esc(g.prefix || 'CU') + '24-001) 인식에 최적화되어 있습니다. 밝고 반듯하게, 라벨이 화면을 꽉 채우도록 찍으면 정확합니다.</div></div>' +
        '<div style="display:flex;gap:8px;margin-top:14px"><button class="btn primary" id="oShot" style="flex:1;height:52px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('camera', 'var(--on-green)', 20) + ' 카메라 촬영</button>' +
        '<button class="btn" id="oPick" style="flex:1;height:52px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('photo', 'var(--text-primary)', 20) + ' 앨범에서 선택</button></div>' +
        '<input type="file" id="oFile" accept="image/*" capture="environment" style="display:none">' +
        '<input type="file" id="oPickFile" accept="image/*" style="display:none">' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:12px;line-height:1.6">손글씨 라벨은 인식률이 낮을 수 있어 결과를 확인·수정한 뒤 적용하세요. 첫 사용 시 엔진을 내려받으므로 온라인에서 한 번 실행해두면 이후 오프라인에서도 됩니다.</div>';
    } else if (o.stage === 'running') {
      bodyInner =
        (o.img ? '<img src="' + o.img + '" style="width:100%;max-height:220px;object-fit:contain;border-radius:12px;border:0.5px solid var(--border);background:#000">' : '') +
        '<div class="card" style="margin-top:12px;text-align:center;padding:22px 16px"><div style="font-size:14px;font-weight:500">인식 중…</div><div style="height:8px;background:var(--surface-2);border-radius:4px;overflow:hidden;margin-top:12px"><div style="width:' + Math.round((o.prog || 0) * 100) + '%;height:100%;background:var(--green);transition:width .2s"></div></div><div style="font-size:11px;color:var(--text-muted);margin-top:8px">' + esc(o.status || '준비 중') + '</div></div>';
    } else { // done
      bodyInner =
        (o.img ? '<img src="' + o.img + '" style="width:100%;max-height:200px;object-fit:contain;border-radius:12px;border:0.5px solid var(--border);background:#000">' : '') +
        '<label style="font-size:12px;color:var(--text-secondary);font-weight:500;display:block;margin-top:14px">인식된 라벨번호 <span style="color:var(--text-muted);font-weight:400">· 신뢰도 ' + (o.conf || 0) + '%</span></label>' +
        '<input class="ein" id="oText" style="margin-top:6px;font-size:18px;font-weight:600;letter-spacing:.5px" value="' + esc(o.text || '') + '">' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:8px">글자가 틀리면 직접 고친 뒤 적용하세요. (예: O↔0, I↔1, B↔8 혼동 주의)</div>' +
        '<div style="display:flex;gap:10px;margin-top:16px"><button class="btn" id="oRetry" style="flex:0 0 96px;height:48px;font-size:14px">다시 촬영</button><button class="btn primary" id="oApply" style="flex:1;height:48px;font-size:15px">이 라벨로 적용</button></div>';
    }
    v.innerHTML = head + '<div style="flex:1;padding:14px 14px;overflow:auto">' + bodyInner + '</div>';
    $('oBack').onclick = function () { go('collect'); };
    if (o.stage === 'idle') {
      $('oShot').onclick = function () { $('oFile').click(); };
      $('oPick').onclick = function () { $('oPickFile').click(); };
      $('oPickFile').onchange = function () { var f = this.files && this.files[0]; this.value = ''; if (f) startOCRWith(f); };
      $('oFile').onchange = function () { var f = this.files && this.files[0]; this.value = ''; if (f) startOCRWith(f); };
      function startOCRWith(f) {
        try { o.img = URL.createObjectURL(f); } catch (e) { o.img = null; }
        o.stage = 'running'; o.prog = 0; o.status = '엔진 불러오는 중…'; renderOCR();
        runOCR(f, function (m) { if (m && m.status) { o.status = m.status + (m.progress != null ? ' ' + Math.round(m.progress * 100) + '%' : ''); if (m.status.indexOf('recognizing') >= 0) o.prog = m.progress || 0; if ($('view-ocr').classList.contains('on') && S.ocr === o && o.stage === 'running') renderOCR(); } })
          .then(function (r) { if (S.ocr !== o) return; o.text = r.text || ''; o.conf = r.conf || 0; o.stage = 'done'; renderOCR(); })
          .catch(function () { if (S.ocr !== o) return; o.stage = 'done'; o.text = ''; o.conf = 0; renderOCR(); toast('인식 엔진을 불러오지 못했습니다. 라벨을 직접 입력하세요.'); });
      }
    } else if (o.stage === 'done') {
      $('oText').oninput = function () { o.text = this.value; };
      $('oRetry').onclick = function () { o.stage = 'idle'; o.text = ''; o.conf = 0; renderOCR(); };
      $('oApply').onclick = function () { var val = ($('oText').value || '').trim(); if (!val) { toast('라벨을 입력하세요'); return; } curLine().label = val; kvSet('gens', S.gens).then(function () { toast('라벨 적용됨 · ' + val); go('collect'); }); };
    }
  }

  // ---------- PHOTO · DRAW · VOICE ----------
  function updatePhotoBadge() { var g = curGen(), l = curLine(); photosForLine(g.id, l.id).then(function (ps) { var b = $('qPhotoN'); if (b) b.textContent = ps.length ? ' ' + ps.length : ''; }); }
  function openPhotos() { var g = curGen(), l = curLine(); photosForLine(g.id, l.id).then(function (ps) { S.photos = ps; go('photo'); }); }
  function openDraw() { var g = curGen(), l = curLine(); photosForLine(g.id, l.id).then(function (ps) { S.photos = ps; if (ps.length) { S.drawId = ps[ps.length - 1].id; go('draw'); } else { go('photo'); toast('먼저 사진을 촬영하세요'); } }); }
  function renderPhoto() {
    var g = curGen(), l = curLine(), v = $('view-photo'), ps = S.photos || [];
    var sel = S.photoSel || (S.photoSel = {});
    var selN = 0; Object.keys(sel).forEach(function (k) { if (sel[k]) selN++; });
    var grid = ps.length ? ('<div class="grid" style="grid-template-columns:1fr 1fr;gap:8px">' + ps.map(function (p) {
      var on = !!sel[p.id];
      return '<div style="position:relative;border-radius:10px;overflow:hidden;border:1.5px solid ' + (on ? 'var(--green)' : 'var(--border)') + '"><img class="pThumb" data-id="' + p.id + '" src="' + (p.anno || p.orig) + '" style="width:100%;height:120px;object-fit:cover;display:block;cursor:pointer">' +
        (p.anno ? '<span style="position:absolute;left:5px;top:5px;background:var(--green-ink-fill);color:#fff;font-size:9px;padding:1px 6px;border-radius:10px">주석</span>' : '') +
        '<button class="btn pSel" data-id="' + p.id + '" style="position:absolute;left:5px;bottom:5px;width:26px;height:26px;border-radius:7px;padding:0;display:flex;align-items:center;justify-content:center;background:' + (on ? 'var(--green)' : 'rgba(255,255,255,.9)') + '">' + ico('check', on ? 'var(--on-green)' : 'var(--text-muted)', 14) + '</button>' +
        '<button class="btn pSave" data-id="' + p.id + '" style="position:absolute;right:37px;top:5px;width:28px;height:28px;border-radius:8px;display:flex;align-items:center;justify-content:center;padding:0">' + ico('download', 'var(--text-primary)', 14) + '</button>' +
        '<button class="btn pDel" data-id="' + p.id + '" style="position:absolute;right:5px;top:5px;width:28px;height:28px;border-radius:8px;display:flex;align-items:center;justify-content:center;color:var(--danger);padding:0">' + ico('trash', 'var(--danger)', 14) + '</button>' +
        '<span style="position:absolute;right:5px;bottom:5px;background:rgba(0,0,0,.55);color:#fff;font-size:9px;padding:1px 6px;border-radius:9px">' + esc(p.traitName || '사진') + ' · 개체 ' + (p.indiv || 1) + '</span></div>';
    }).join('') + '</div>') : '<div style="text-align:center;color:var(--text-muted);padding:40px 10px">' + ico('photo', 'var(--border-strong)', 44) + '<div style="font-size:13px;margin-top:12px">이 계통의 사진이 없습니다</div></div>';
    v.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;padding:12px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="phBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">사진</div><div style="font-size:11px;color:var(--text-muted)">' + esc(g.label) + ' · ' + esc(l.label) + ' · ' + ps.length + '장' + (selN ? ' · 선택 ' + selN : '') + '</div></div>' + (ps.length ? '<button class="btn" id="phAll" style="height:34px;padding:0 12px;font-size:12px">' + (selN === ps.length ? '선택해제' : '전체선택') + '</button>' : '') + '</div>' +
      '<div style="flex:1;padding:14px 14px;overflow:auto">' + grid + '<div style="font-size:11px;color:var(--text-muted);margin-top:14px;line-height:1.6">사진을 탭하면 그리기(주석)로 편집됩니다. ' + ico('download', 'var(--text-muted)', 12) + ' 로 한 장씩, 아래 버튼으로 선택한 여러 장을 기기에 저장합니다.<br>파일명: 과제명_라벨번호_개체번호_형질_촬영일자.jpg</div></div>' +
      '<div style="padding:10px 14px 16px;border-top:0.5px solid var(--border);background:var(--surface-1)">' +
        (selN ? '<button class="btn" id="phSaveSel" style="width:100%;height:46px;font-size:14px;margin-bottom:8px;display:flex;align-items:center;justify-content:center;gap:6px">' + ico('download', 'var(--text-primary)', 17) + ' 선택한 ' + selN + '장 기기에 저장</button>' : '') +
        '<div style="display:flex;gap:8px"><button class="btn primary" id="phShot" style="flex:1;height:52px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('camera', 'var(--on-green)', 20) + ' 카메라 촬영</button>' +
        '<button class="btn" id="phPick" style="flex:1;height:52px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('photo', 'var(--text-primary)', 20) + ' 앨범에서 선택</button></div>' +
        '<input type="file" id="phCam" accept="image/*" capture="environment" style="display:none">' +
        '<input type="file" id="phFile" accept="image/*" multiple style="display:none"></div>';
    $('phBack').onclick = function () { go('collect'); };
    $('phShot').onclick = function () { $('phCam').click(); };
    $('phPick').onclick = function () { $('phFile').click(); };
    if ($('phAll')) $('phAll').onclick = function () { var all = selN === ps.length; ps.forEach(function (p) { sel[p.id] = !all; }); renderPhoto(); };
    if ($('phSaveSel')) $('phSaveSel').onclick = function () { var picked = ps.filter(function (p) { return sel[p.id]; }); if (!picked.length) return; toast(picked.length + '장 저장 중…'); picked.forEach(function (p, i) { setTimeout(function () { savePhotoFile(p); }, i * 400); }); };
    function addPhotos(fl) {
      if (!fl || !fl.length) return;
      var t = traitById(S.trait), tn = t ? t.name : '사진';
      toast(fl.length + '장 저장 중…');
      var seq = Promise.resolve();
      Array.prototype.slice.call(fl).forEach(function (f, i) {
        seq = seq.then(function () { return preparePhoto(f); }).then(function (url) { return photoPut({ id: 'ph' + Date.now() + '_' + i, genId: g.id, lineId: l.id, indiv: S.indiv, traitId: t ? t.id : null, traitName: tn, orig: url, anno: null, date: S.date, createdAt: Date.now() }); });
      });
      seq.then(function () { return photosForLine(g.id, l.id); }).then(function (ps2) { S.photos = ps2; renderPhoto(); toast(fl.length + '장 저장됨'); }).catch(function () { toast('사진 처리 실패'); });
    }
    // 주의: FileList 는 input.value 를 비우면 함께 비므로, 먼저 배열로 복사한다
    $('phFile').onchange = function () { var arr = Array.prototype.slice.call(this.files || []); this.value = ''; if (!arr.length) return; addPhotos(arr); };
    $('phCam').onchange = function () { var arr = Array.prototype.slice.call(this.files || []); this.value = ''; if (!arr.length) { toast('촬영이 취소되었습니다'); return; } addPhotos(arr); };
    v.querySelectorAll('.pThumb').forEach(function (im) { im.onclick = function () { S.drawId = im.getAttribute('data-id'); go('draw'); }; });
    v.querySelectorAll('.pSel').forEach(function (b) { b.onclick = function () { var id = b.getAttribute('data-id'); sel[id] = !sel[id]; renderPhoto(); }; });
    v.querySelectorAll('.pSave').forEach(function (b) { b.onclick = function () { var id = b.getAttribute('data-id'); var p = ps.filter(function (x) { return x.id === id; })[0]; if (p) { savePhotoFile(p); toast('저장됨'); } }; });
    v.querySelectorAll('.pDel').forEach(function (b) { b.onclick = function () { var id = b.getAttribute('data-id'); askConfirm('사진을 삭제할까요?', { big: true, danger: true, ok: '삭제' }).then(function (ok) { if (!ok) return; photoDelete(id).then(function () { return photosForLine(g.id, l.id); }).then(function (ps2) { S.photos = ps2; delete sel[id]; renderPhoto(); }); }); }; });
  }
  function renderDraw() {
    var l = curLine(), v = $('view-draw');
    photoGet(S.drawId).then(function (p) {
      if (!p) { go('photo'); return; }
      v.innerHTML =
        '<div style="display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="drBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">그리기 (주석)</div><div style="font-size:11px;color:var(--text-muted)">' + esc(l.label) + '</div></div><button class="btn primary" id="drSave" style="height:38px;padding:0 16px;font-size:14px">저장</button></div>' +
        '<div id="drCanvasWrap" style="position:relative;flex:1;display:flex;align-items:center;justify-content:center;background:#111;overflow:hidden;min-height:240px"><canvas id="drBg" style="position:absolute"></canvas><canvas id="drFg" style="position:absolute;touch-action:none"></canvas></div>' +
        '<div style="padding:10px 12px 16px;border-top:0.5px solid var(--border);background:var(--surface-1)"><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
          ['#D64545', '#E0A82E', '#2E7D5B', '#2f6fb0', '#111111', '#ffffff'].map(function (c) { return '<button class="btn drColor" data-c="' + c + '" style="width:30px;height:30px;border-radius:50%;padding:0;background:' + c + '"></button>'; }).join('') +
          '<div style="flex:1"></div><button class="btn drSize" data-s="3" style="width:38px;height:34px;padding:0;font-size:12px">가늘</button><button class="btn drSize" data-s="7" style="width:38px;height:34px;padding:0;font-size:12px">중</button><button class="btn drSize" data-s="14" style="width:38px;height:34px;padding:0;font-size:12px">굵</button></div>' +
          '<div style="display:flex;gap:8px;margin-top:8px"><button class="btn" id="drErase" style="flex:1;height:42px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('eraser', 'var(--text-primary)', 16) + ' 지우개</button><button class="btn" id="drUndo" style="flex:1;height:42px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('arrow-back-up', 'var(--text-primary)', 16) + ' 되돌리기</button><button class="btn" id="drClear" style="flex:1;height:42px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px;color:var(--danger);border-color:var(--danger-br)">' + ico('circle-x', 'var(--danger)', 16) + ' 전체지우기</button></div></div>';
      setupDraw(p);
    });
  }
  function setupDraw(p) {
    var wrap = $('drCanvasWrap'), bg = $('drBg'), fg = $('drFg');
    var st = { color: '#D64545', size: 7, erase: false, strokes: [], cur: null };
    var img = new Image();
    img.onload = function () {
      var maxW = wrap.clientWidth || 320, maxH = wrap.clientHeight || Math.round((window.innerHeight || 600) * 0.5);
      var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height; var sc = Math.min(maxW / iw, maxH / ih) || 1; var cw = Math.max(1, Math.round(iw * sc)), ch = Math.max(1, Math.round(ih * sc));
      [bg, fg].forEach(function (cv) { cv.width = cw; cv.height = ch; cv.style.width = cw + 'px'; cv.style.height = ch + 'px'; });
      var bctx = bg.getContext('2d'), ctx = fg.getContext('2d');
      bctx.drawImage(img, 0, 0, cw, ch);
      function wire() {
        function pos(e) { var r = fg.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
        function drawStroke(s) { ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = s.size; if (s.erase) { ctx.globalCompositeOperation = 'destination-out'; ctx.strokeStyle = 'rgba(0,0,0,1)'; } else { ctx.globalCompositeOperation = 'source-over'; ctx.strokeStyle = s.color; } ctx.beginPath(); s.points.forEach(function (pt, i) { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); }); if (s.points.length === 1) ctx.lineTo(s.points[0].x + 0.1, s.points[0].y + 0.1); ctx.stroke(); ctx.restore(); }
        function redraw() { ctx.clearRect(0, 0, cw, ch); st.strokes.forEach(drawStroke); }
        fg.addEventListener('pointerdown', function (e) { e.preventDefault(); if (fg.setPointerCapture) try { fg.setPointerCapture(e.pointerId); } catch (x) {} st.cur = { color: st.color, size: st.size, erase: st.erase, points: [pos(e)] }; st.strokes.push(st.cur); drawStroke(st.cur); });
        fg.addEventListener('pointermove', function (e) { if (!st.cur) return; e.preventDefault(); st.cur.points.push(pos(e)); redraw(); });
        var endfn = function () { st.cur = null; }; fg.addEventListener('pointerup', endfn); fg.addEventListener('pointercancel', endfn);
        function markSel() { document.querySelectorAll('.drColor').forEach(function (b) { b.style.outline = (b.getAttribute('data-c') === st.color && !st.erase) ? '3px solid #27500A' : 'none'; }); document.querySelectorAll('.drSize').forEach(function (b) { var on = parseInt(b.getAttribute('data-s')) === st.size; b.style.background = on ? '#EAF3DE' : ''; b.style.borderColor = on ? '#639922' : ''; }); $('drErase').style.background = st.erase ? '#EAF3DE' : ''; }
        document.querySelectorAll('.drColor').forEach(function (b) { b.onclick = function () { st.color = b.getAttribute('data-c'); st.erase = false; markSel(); }; });
        document.querySelectorAll('.drSize').forEach(function (b) { b.onclick = function () { st.size = parseInt(b.getAttribute('data-s')); markSel(); }; });
        $('drErase').onclick = function () { st.erase = !st.erase; markSel(); };
        $('drUndo').onclick = function () { st.strokes.pop(); redraw(); };
        $('drClear').onclick = function () { st.strokes = []; redraw(); };
        $('drBack').onclick = function () { go('photo'); };
        $('drSave').onclick = function () { var out = document.createElement('canvas'); out.width = cw; out.height = ch; var octx = out.getContext('2d'); octx.drawImage(bg, 0, 0); octx.drawImage(fg, 0, 0); p.anno = out.toDataURL('image/jpeg', Math.max(0.85, photoQ().q)); photoPut(p).then(function () { toast('주석 저장됨'); openPhotos(); }); };
        markSel();
      }
      if (p.anno) { var ai = new Image(); ai.onload = function () { bctx.drawImage(ai, 0, 0, cw, ch); wire(); }; ai.onerror = wire; ai.src = p.anno; } else wire();
    };
    img.src = p.orig;
  }
  function renderWrite() {
    var l = curLine(), t = traitById(S.write && S.write.tid), v = $('view-write');
    if (!t) { go('collect'); return; }
    var cur = getValFor(t.id), hasImg = typeof cur === 'string' && cur.indexOf('data:image') === 0;
    v.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="wrBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">' + esc(t.name) + ' · 손글씨</div><div style="font-size:11px;color:var(--text-muted)">' + esc(l.label) + ' · 개체 ' + S.indiv + '</div></div><button class="btn primary" id="wrSave" style="height:38px;padding:0 16px;font-size:14px">저장</button></div>' +
      '<div id="wrCanvasWrap" style="position:relative;flex:1;display:flex;align-items:center;justify-content:center;background:var(--surface-2);overflow:hidden;min-height:260px"><canvas id="wrFg" style="position:absolute;touch-action:none;background:var(--surface-2)"></canvas></div>' +
      '<div style="padding:10px 12px 16px;border-top:0.5px solid var(--border);background:var(--surface-1)"><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
        ['#111111', '#D64545', '#2f6fb0', '#2E7D5B'].map(function (c) { return '<button class="btn wrColor" data-c="' + c + '" style="width:30px;height:30px;border-radius:50%;padding:0;background:' + c + '"></button>'; }).join('') +
        '<div style="flex:1"></div><button class="btn wrSize" data-s="3" style="width:38px;height:34px;padding:0;font-size:12px">가늘</button><button class="btn wrSize" data-s="6" style="width:38px;height:34px;padding:0;font-size:12px">중</button><button class="btn wrSize" data-s="12" style="width:38px;height:34px;padding:0;font-size:12px">굵</button></div>' +
        '<div style="display:flex;gap:8px;margin-top:8px"><button class="btn" id="wrErase" style="flex:1;height:42px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('eraser', 'var(--text-primary)', 16) + ' 지우개</button><button class="btn" id="wrUndo" style="flex:1;height:42px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px">' + ico('arrow-back-up', 'var(--text-primary)', 16) + ' 되돌리기</button><button class="btn" id="wrClear" style="flex:1;height:42px;font-size:13px;display:flex;align-items:center;justify-content:center;gap:5px;color:var(--danger);border-color:var(--danger-br)">' + ico('circle-x', 'var(--danger)', 16) + ' 전체지우기</button></div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:8px">사용자가 쓰거나 그릴 수 있습니다.</div></div>';
    setupWrite(hasImg ? cur : null);
  }
  function setupWrite(bgDataUrl) {
    var wrap = $('wrCanvasWrap'), fg = $('wrFg');
    var st = { color: '#111111', size: 6, erase: false, strokes: [] };
    function init(bgImg) {
      var cw = Math.max(1, wrap.clientWidth || 320), ch = Math.max(1, wrap.clientHeight || Math.round((window.innerHeight || 600) * 0.5));
      fg.width = cw; fg.height = ch; fg.style.width = cw + 'px'; fg.style.height = ch + 'px';
      var ctx = fg.getContext('2d');
      function redrawAll() { ctx.save(); ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch); ctx.restore(); if (bgImg) ctx.drawImage(bgImg, 0, 0, cw, ch); st.strokes.forEach(drawStroke); }
      function drawStroke(s) { ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round'; if (s.erase) { ctx.strokeStyle = '#fff'; ctx.lineWidth = s.size * 3; } else { ctx.strokeStyle = s.color; ctx.lineWidth = s.size; } ctx.beginPath(); s.points.forEach(function (pt, i) { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); }); if (s.points.length === 1) ctx.lineTo(s.points[0].x + 0.1, s.points[0].y + 0.1); ctx.stroke(); ctx.restore(); }
      redrawAll();
      function pos(e) { var r = fg.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
      var cur = null;
      fg.addEventListener('pointerdown', function (e) { e.preventDefault(); if (fg.setPointerCapture) try { fg.setPointerCapture(e.pointerId); } catch (x) {} cur = { color: st.color, size: st.size, erase: st.erase, points: [pos(e)] }; st.strokes.push(cur); drawStroke(cur); });
      fg.addEventListener('pointermove', function (e) { if (!cur) return; e.preventDefault(); cur.points.push(pos(e)); drawStroke(cur); });
      var end = function () { cur = null; }; fg.addEventListener('pointerup', end); fg.addEventListener('pointercancel', end);
      function markSel() { document.querySelectorAll('.wrColor').forEach(function (b) { b.style.outline = (b.getAttribute('data-c') === st.color && !st.erase) ? '3px solid #27500A' : 'none'; }); document.querySelectorAll('.wrSize').forEach(function (b) { var on = parseInt(b.getAttribute('data-s')) === st.size; b.style.background = on ? '#EAF3DE' : ''; b.style.borderColor = on ? '#639922' : ''; }); $('wrErase').style.background = st.erase ? '#EAF3DE' : ''; }
      document.querySelectorAll('.wrColor').forEach(function (b) { b.onclick = function () { st.color = b.getAttribute('data-c'); st.erase = false; markSel(); }; });
      document.querySelectorAll('.wrSize').forEach(function (b) { b.onclick = function () { st.size = parseInt(b.getAttribute('data-s')); markSel(); }; });
      $('wrErase').onclick = function () { st.erase = !st.erase; markSel(); };
      $('wrUndo').onclick = function () { st.strokes.pop(); redrawAll(); };
      $('wrClear').onclick = function () { st.strokes = []; redrawAll(); };
      $('wrBack').onclick = function () { go('collect'); };
      $('wrSave').onclick = function () { var tt = traitById(S.write.tid); var url = fg.toDataURL('image/jpeg', 0.8); setVal(tt.id, url).then(function () { toast('저장됨'); go('collect'); }); };
      markSel();
    }
    if (bgDataUrl) { var im = new Image(); im.onload = function () { init(im); }; im.onerror = function () { init(null); }; im.src = bgDataUrl; } else { init(null); }
  }
  function traitByName(nm) { var ts = curGen().traits; for (var i = 0; i < ts.length; i++) if (ts[i].name === nm) return ts[i]; return null; }
  function parseVoice(text) {
    if (!text) return []; var g = curGen(), out = [];
    g.traits.forEach(function (t) {
      if (t.type === 'numeric' || t.type === 'ratio' || t.type === 'counter' || (t.type === 'rating' && t.scale && typeof t.scale[0] === 'number')) {
        var re = new RegExp(t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(?:은|는|이|가|:|=)?\\s*([0-9]+(?:\\.[0-9]+)?)');
        var m = text.match(re); if (m) out.push({ traitId: t.id, name: t.name, value: m[1] });
      } else if (t.type === 'rating' || t.type === 'categorical') {
        var opts = (t.type === 'rating' ? t.scale : t.options) || [];
        for (var i = 0; i < opts.length; i++) { var o = String(opts[i]); if (text.indexOf(t.name) >= 0 && text.indexOf(o) >= 0) { out.push({ traitId: t.id, name: t.name, value: o }); break; } }
      }
    });
    return out;
  }
  function renderVoice() {
    var l = curLine(), v = $('view-voice'), vo = S.voice || (S.voice = { transcript: '', parsed: [], listening: false });
    // 안드로이드 WebView에는 웹 표준 SpeechRecognition이 없음 →
    //  (1) 앱(네이티브)에서는 native-bridge.js가 안드로이드 SpeechRecognizer를 같은 형태로 주입해 마이크 버튼이 동작
    //  (2) 그마저 없는 환경에서는 키보드 마이크(IME 음성 입력)로 대체
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition, supported = !!SR;
    var nativeSR = !!window.CM_SPEECH_NATIVE;
    function parsedListHtml() {
      if (!(vo.parsed && vo.parsed.length)) return '<div style="font-size:12px;color:var(--text-muted);padding:6px 2px">형질 이름과 값을 말하거나 입력하면 여기에 인식된 값이 표시됩니다. 예: “병징 5 발병면적률 30 마디수 12”</div>';
      return vo.parsed.map(function (pp, i) { return '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px"><div style="flex:1;font-size:13px"><b>' + esc(pp.name) + '</b> → ' + esc(String(pp.value)) + '</div><button class="btn vApply" data-i="' + i + '" style="height:34px;padding:0 12px;font-size:12px">적용</button></div>'; }).join('') +
        '<button class="btn primary" id="voApplyAll" style="width:100%;height:42px;font-size:13px;margin-top:4px">인식된 ' + vo.parsed.length + '개 값 전체 적용</button>';
    }
    v.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;padding:12px 12px;border-bottom:0.5px solid var(--border)"><button class="btn" id="voBack" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center">' + ico('arrow-left', 'var(--text-primary)', 18) + '</button><div style="flex:1"><div style="font-size:15px;font-weight:600">음성 입력</div><div style="font-size:11px;color:var(--text-muted)">' + esc(l.label) + ' · 개체 ' + S.indiv + '</div></div></div>' +
      '<div style="flex:1;padding:16px 16px;overflow:auto">' +
      // 1) 웹 음성인식이 되는 환경(크롬 등)에서는 마이크 버튼 제공
      (supported ?
        '<div style="text-align:center;padding:4px 0 8px"><button class="btn ' + (vo.listening ? '' : 'primary') + '" id="voMic" style="width:80px;height:80px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center' + (vo.listening ? ';background:var(--danger-fill);border-color:#8f2b20;color:#fff' : '') + '">' + ico(vo.listening ? 'player-stop' : 'microphone', 'var(--on-green)', 34) + '</button><div style="font-size:12px;color:var(--text-secondary);margin-top:8px">' + (vo.listening ? '듣는 중… 다시 누르면 정지' : '마이크를 눌러 말하세요') + '</div>' + (nativeSR ? '<div style="font-size:11px;color:var(--text-muted);margin-top:3px">앱 내장 음성인식 · 인터넷 없이도 동작(언어팩 설치 시)</div>' : '') + '</div>'
        : '<div class="card" style="line-height:1.7;font-size:13px;color:var(--text-secondary)">' + ico('microphone', 'var(--green-d)', 15) + ' 이 앱에서는 웹 음성인식을 쓸 수 없어, <b>키보드의 마이크 버튼</b>으로 음성 입력합니다.<br><span style="color:var(--text-muted)">아래 칸을 누르면 키보드가 뜹니다 → 키보드의 <b>🎤 마이크</b>를 눌러 말하면 글자로 입력됩니다.</span></div>') +
      // 2) 키보드 마이크/직접 입력 칸 — 모든 환경 공통, 말한 내용이 그대로 파싱됨
      '<div style="font-size:12px;font-weight:600;margin:14px 0 6px">' + (supported ? '또는 키보드 마이크로 입력' : '음성·직접 입력') + '</div>' +
      '<textarea class="ein" id="voManual" style="height:84px;padding:10px 12px;resize:none;font-size:15px;line-height:1.5" placeholder="예: 병징 5 발병면적률 30 마디수 12">' + esc(vo.transcript || '') + '</textarea>' +
      // 3) 인식 결과 · 적용
      '<div style="font-size:12px;font-weight:600;margin:14px 0 8px">인식된 형질 값</div>' +
      '<div id="voParsed">' + parsedListHtml() + '</div>' +
      '<button class="btn" id="voNote" style="width:100%;height:44px;font-size:13px;margin-top:12px">문장 전체를 비고에 저장</button>' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:14px;line-height:1.6">키보드 음성 입력은 인터넷 없이도 동작할 수 있습니다(안드로이드 음성 언어팩 설치 시). 인식된 값은 반드시 확인 후 적용하세요.</div></div>';

    function refreshParsed() { var box = $('voParsed'); if (box) { box.innerHTML = parsedListHtml(); wireParsed(); } }
    function wireParsed() {
      v.querySelectorAll('.vApply').forEach(function (b) { b.onclick = function () { var pp = vo.parsed[+b.getAttribute('data-i')]; if (!pp) return; setVal(pp.traitId, pp.value).then(function () { toast(pp.name + ' = ' + pp.value + ' 적용'); }); }; });
      if ($('voApplyAll')) $('voApplyAll').onclick = function () {
        var list = (vo.parsed || []).slice(); if (!list.length) return;
        var seq = Promise.resolve(); list.forEach(function (pp) { seq = seq.then(function () { return setVal(pp.traitId, pp.value); }); });
        seq.then(function () { toast(list.length + '개 형질값 적용됨'); renderCard(); renderPills(); renderMap(); });
      };
    }

    $('voBack').onclick = function () { if (vo._rec) { try { vo._rec.stop(); } catch (e) {} } go('collect'); };

    // 텍스트(키보드 마이크 포함) 입력 → 실시간 파싱 (재렌더 없이 결과 칸만 갱신해 키보드/커서 유지)
    var ta = $('voManual');
    if (ta) {
      ta.oninput = function () { vo.transcript = ta.value; vo.parsed = parseVoice(vo.transcript); refreshParsed(); };
      if (!supported) { try { ta.focus(); } catch (e) {} }
    }
    wireParsed();

    if (supported) {
      $('voMic').onclick = function () {
        if (vo.listening) { if (vo._rec) { try { vo._rec.stop(); } catch (e) {} } return; }
        var rec = new SR(); vo._rec = rec; rec.lang = 'ko-KR'; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
        var finalT = '';
        rec.onresult = function (e) { var interim = ''; for (var i = e.resultIndex; i < e.results.length; i++) { var r = e.results[i]; if (r.isFinal) finalT += r[0].transcript; else interim += r[0].transcript; } vo.transcript = (finalT + ' ' + interim).trim(); var t2 = $('voManual'); if (t2) t2.value = vo.transcript; };
        rec.onerror = function (e) { vo.listening = false; vo._err = (e && e.message) ? e.message : ''; renderVoice(); if (vo._err) toast(vo._err); };
        rec.onend = function () { vo.listening = false; vo.transcript = (finalT || vo.transcript || '').trim(); vo.parsed = parseVoice(vo.transcript); renderVoice(); };
        vo.listening = true; renderVoice(); try { rec.start(); } catch (e) { vo.listening = false; renderVoice(); }
      };
    }

    $('voNote').onclick = function () { var nt = traitByName('비고'); var txt = (($('voManual') && $('voManual').value) || vo.transcript || '').trim(); if (!txt) { toast('내용을 입력하세요'); return; } if (!nt) { toast('비고 형질이 없습니다'); return; } setVal(nt.id, txt).then(function () { toast('비고 저장됨'); }); };
  }

  // ----- 내보내기 묶음 만들기 (기기 백업과 같은 폴더 구조) -----
  //   opts: { csv, labels, photos } — 담을 것 고르기
  async function projExportFiles(p, stamp, opts, allObs, phIdx) {
    var dir = backupPathOf(p), now = Date.now(), out = [], rows = 0, imgs = [];
    if (opts.csv !== false) {
      var built = await buildCSV(p, allObs);
      if (built) { out.push({ name: dir + csvFileName(p, stamp), data: txtBytes(built.csv), mtime: now }); rows = built.rows; }
    }
    if (opts.xlsx !== false && opts.csv !== false) {
      var xl = await buildXLSX(p, allObs);
      if (xl) out.push({ name: dir + xlsxFileName(p, stamp), data: xl.data, mtime: now });
    }
    if (opts.labels !== false) {
      var lab = buildLabelCSV(p);
      if (lab) out.push({ name: dir + labelCsvName(p, stamp), data: txtBytes(lab), mtime: now });
    }
    if (opts.photos !== false) {
      imgs = await collectProjImages(p, allObs, phIdx);
      for (var j = 0; j < imgs.length; j++) {
        try { out.push({ name: dir + '사진/' + imgs[j].name, data: dataURLtoBytes(imgs[j].url), mtime: imgs[j].ts, photo: true }); } catch (e) {}
        imgs[j].url = null;
      }
    }
    return { files: out, rows: rows, photos: imgs.length };
  }

  // 여러 과제를 모아 ZIP 하나로 저장
  async function exportBundle(list, opts, zipName, label) {
    if (!list || !list.length) { toast('내보낼 과제가 없습니다'); return; }
    backupProgress('자료를 읽는 중…', { title: '내보내기', icon: 'file-export', curLabel: '지금 담는 중',
      foot: '앱을 닫지 마세요 · 다운로드 폴더에 ZIP 으로 저장됩니다' });
    await bkYield();
    try {
      // 조사기록·사진 목록은 한 번만 읽어 과제마다 돌려 쓴다 (buildBackupFiles 와 같은 이유)
      var allObs = await obsAll();
      refreshProjDates(allObs);
      var phIdx = await photoIndexByGen();
      // 백업과 같이 **전체 개수를 먼저 세어** 막대가 고르게 움직이게 한다
      var hasObs0 = {};
      allObs.forEach(function (r0) { hasObs0[r0.genId] = 1; });
      var tP = 0, tS = 0, tC = 0;
      list.forEach(function (p0) {
        var any = false, nS = 0;
        p0.items.forEach(function (it) { if (hasObs0[it.g.id]) any = true; });
        if (opts.photos !== false) planProjImages(p0, allObs, phIdx).forEach(function (e) { tP++; tC += W_FILE + e.bytes; });
        if (opts.labels !== false) nS += 1;
        if (opts.csv !== false && any) nS += 1 + (opts.xlsx !== false ? 1 : 0);
        tS += nS; tC += W_PROJ + nS * W_FILE;
      });
      var tTail = Math.round(tC * 0.10);               // ZIP 으로 묶는 몫
      bkTotals(tP, tS, list.length, tC + tTail, tTail);
      var stamp = ymd(), files = [], nPhoto = 0;
      for (var i = 0; i < list.length; i++) {
        bkSetWhat('자료 모으는 중', list[i].name, i + 1);
        await bkYield();
        bkWork(W_PROJ);
        var r = await projExportFiles(list[i], stamp, opts, allObs, phIdx);
        r.files.forEach(function (f0) { bkCount(!!f0.photo); bkWork(W_FILE + (f0.data ? f0.data.length : 0)); });
        bkPaint();
        files = files.concat(r.files); nPhoto += r.photos;
      }
      if (!files.length) { closeOverlay(); toast('내보낼 자료가 없습니다'); return; }
      var bytes = 0; files.forEach(function (f) { bytes += f.data.length; });
      if (BKP) { BKP.tail = 1; bkSetWhat('압축하는 중 · 파일 ' + files.length + '개 · ' + bkSize(bytes)); }
      await bkYield();
      downloadBlob(makeZipBlob(files), zipName.replace('{d}', stamp) + '.zip');
      await bkDone(label + ' 저장됨', '파일 ' + files.length + '개 · ' + bkSize(bytes) + (nPhoto ? '<br>사진 ' + nPhoto + '장' : ''));
      closeOverlay();
    } catch (e) {
      closeOverlay();
      toast('내보내기 실패 · ' + ((e && e.name === 'QuotaExceededError') ? '저장 공간이 부족합니다' : '자료가 너무 많을 수 있습니다'));
    }
  }

  function curProject() { return projectOf(curProjKey()); }
  // 선택 과제 — 엑셀 야장 한 개
  async function exportXLSX() {
    var p = curProject(); if (!p) { toast('과제를 찾을 수 없습니다'); return; }
    toast('엑셀 만드는 중…');
    await bkYield();
    try {
      var xl = await buildXLSX(p);
      if (!xl) { toast('내보낼 자료가 없습니다'); return; }
      downloadBlob(new Blob([xl.data], { type: XLSX_MIME }), xl.name);
      toast('Excel 야장(사용자 조사용) 저장됨 · ' + xl.rows + '행 · 형질 ' + xl.cols + '열');
    } catch (e) { toast('엑셀 만들기 실패'); }
  }
  // 전체 과제 — 엑셀 야장 ZIP
  async function exportAllXLSX() {
    cleanFolders();
    var list = projects();
    if (!list.length) { toast('내보낼 과제가 없습니다'); return; }
    backupProgress('엑셀 만드는 중…');
    await bkYield();
    try {
      var stamp = ymd(), files = [], now = Date.now();
      for (var i = 0; i < list.length; i++) {
        bkStep('엑셀 만드는 중 · 과제 ' + (i + 1) + '/' + list.length + '\n' + list[i].name, (i / list.length) * 0.9);
        await bkYield();
        var xl = await buildXLSX(list[i]);
        if (xl) files.push({ name: 'CropMemo/' + projDirPath(list[i]) + '/' + xl.name, data: xl.data, mtime: now });
      }
      if (!files.length) { closeOverlay(); toast('내보낼 자료가 없습니다'); return; }
      downloadBlob(makeZipBlob(files), 'CropMemo_전체과제_엑셀_' + stamp + '.zip');
      closeOverlay();
      toast('엑셀 야장 ' + files.length + '개 저장됨');
    } catch (e) { closeOverlay(); toast('엑셀 만들기 실패'); }
  }
  function exportProjBundle() {
    var p = curProject(); if (!p) { toast('과제를 찾을 수 없습니다'); return; }
    exportBundle([p], {}, 'CropMemo_' + safeName(projSaveName(p)) + '_{d}', '선택 과제 파일');
  }
  function exportAllBundle() {
    cleanFolders();
    exportBundle(projects(), {}, 'CropMemo_전체과제_{d}', '전체 과제 파일');
  }
  function exportAllCSV() {
    cleanFolders();
    exportBundle(projects(), { photos: false, xlsx: false }, 'CropMemo_전체과제_CSV_{d}', '전체 과제 CSV');
  }
  function exportAllPhotoZip() {
    cleanFolders();
    exportBundle(projects(), { csv: false, labels: false }, 'CropMemo_전체사진_{d}', '전체 사진');
  }

  // ----- 사진 개별 선택 다운로드 -----
  function photoPickerPopup() {
    var p = curProject(); if (!p) { toast('과제를 찾을 수 없습니다'); return; }
    toast('사진 모으는 중…');
    collectProjImages(p).then(function (imgs) {
      if (!imgs.length) { toast('내보낼 사진·그림이 없습니다'); return; }
      S.pick = { imgs: imgs, sel: {} };
      renderPhotoPicker();
    });
  }
  function renderPhotoPicker() {
    var K = S.pick; if (!K) return;
    var nSel = Object.keys(K.sel).filter(function (k) { return K.sel[k]; }).length;
    var cells = K.imgs.map(function (im, i) {
      var on = !!K.sel[i];
      return '<div class="pkCell" data-i="' + i + '" style="position:relative;border-radius:9px;overflow:hidden;border:2.5px solid ' + (on ? 'var(--green)' : 'transparent') + ';cursor:pointer;background:var(--surface-1)">' +
        '<img src="' + im.url + '" style="width:100%;aspect-ratio:1;object-fit:cover;display:block">' +
        '<div style="position:absolute;left:5px;top:5px;width:20px;height:20px;border-radius:5px;background:' + (on ? 'var(--green)' : 'rgba(255,255,255,.85)') + ';border:1px solid ' + (on ? 'var(--green-d)' : 'var(--border-strong)') + ';display:flex;align-items:center;justify-content:center">' + (on ? ico('check', 'var(--on-green)', 13) : '') + '</div>' +
        '</div>';
    }).join('');
    var o = openOverlay(
      '<div class="ovl-title">' + ico('photo', 'var(--green-d)', 18) + ' 사진 고르기 <span style="font-size:12px;font-weight:400;color:var(--text-muted)">' + nSel + '/' + K.imgs.length + '</span></div>' +
      '<div style="margin-top:10px;max-height:46vh;overflow:auto;display:grid;grid-template-columns:repeat(3,1fr);gap:6px">' + cells + '</div>' +
      '<div class="ovl-btns"><button class="btn" id="pkAll" style="flex:0 0 92px">' + (nSel === K.imgs.length ? '모두 해제' : '전체선택') + '</button>' +
      '<button class="btn" id="pkCancel">취소</button>' +
      '<button class="btn primary" id="pkOk"' + (nSel ? '' : ' style="opacity:.45"') + '>' + nSel + '장 저장</button></div>'
    );
    o.querySelectorAll('.pkCell').forEach(function (el) {
      el.onclick = function () { var i = +el.getAttribute('data-i'); K.sel[i] = !K.sel[i]; renderPhotoPicker(); };
    });
    $('pkAll').onclick = function () {
      var all = nSel === K.imgs.length;
      K.sel = {}; if (!all) K.imgs.forEach(function (x, i) { K.sel[i] = true; });
      renderPhotoPicker();
    };
    $('pkCancel').onclick = function () { S.pick = null; closeOverlay(); };
    $('pkOk').onclick = async function () {
      var idx = Object.keys(K.sel).filter(function (k) { return K.sel[k]; }).map(Number);
      if (!idx.length) { toast('사진을 고르세요'); return; }
      closeOverlay();
      if (idx.length > 5 && !(await askConfirm(idx.length + '장을 다운로드 폴더에 저장할까요?\n(브라우저가 여러 파일 저장 허용을 물어볼 수 있습니다)', { title: '사진 저장', ok: '저장' }))) { S.pick = null; return; }
      for (var n = 0; n < idx.length; n++) {
        var im = K.imgs[idx[n]];
        try { downloadBlob(new Blob([dataURLtoBytes(im.url)], { type: 'image/jpeg' }), im.name); } catch (e) {}
        await new Promise(function (r) { setTimeout(r, 160); });
      }
      toast(idx.length + '장 저장됨');
      S.pick = null;
    };
  }

  // 내보낼 과제 고르기 — 조사 화면으로 넘어가지 않고 현재 과제만 바꾼다
  function pickProjectPopup(after) {
    cleanFolders();
    var all = projects(), cur = curProjKey();
    if (all.length <= 1) { toast('과제가 하나뿐입니다'); return; }
    var rows = all.map(function (p) {
      var f = folderOf(p.id), on = (p.id === cur);
      return '<button class="btn ppRow" data-p="' + esc(p.id) + '" style="width:100%;text-align:left;padding:11px 12px;margin-top:7px;background:var(--surface-2);display:flex;align-items:center;gap:9px' + (on ? ';border-color:var(--green);background:var(--green-t)' : '') + '">' +
        '<div style="width:4px;height:30px;border-radius:2px;background:' + (p.color || 'var(--green)') + ';flex:0 0 auto"></div>' +
        '<div style="flex:1;min-width:0"><div style="font-size:13px;font-weight:600' + (on ? ';color:var(--green-ink)' : '') + '">' + esc(p.name) + '</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:1px">' + (f ? esc(f.name) + ' · ' : '') + '세대 ' + p.items.length + ' · 라벨번호 ' + p.lines + '</div></div>' +
        (on ? ico('check', 'var(--green-d)', 17) : '') + '</button>';
    }).join('');
    var o = openOverlay(
      '<div class="ovl-title">' + ico('clipboard-list', 'var(--green-d)', 18) + ' 과제 고르기</div>' +
      '<div style="max-height:52vh;overflow:auto;margin-top:4px">' + rows + '</div>' +
      '<div class="ovl-btns"><button class="btn" id="ppCancel">취소</button></div>'
    );
    $('ppCancel').onclick = closeOverlay;
    o.querySelectorAll('.ppRow').forEach(function (b) {
      b.onclick = function () {
        var p = projectOf(b.getAttribute('data-p'));
        closeOverlay();
        if (!p || !p.items.length) return;
        S.genIdx = p.items[0].idx; S.lineIdx = 0; S.indiv = 1;
        var g = curGen();
        S.date = (g.surveyDates && g.surveyDates[g.surveyDates.length - 1]) || todayStr();
        S.trait = (g.traits && g.traits[0]) ? g.traits[0].id : null;
        loadVals().then(function () { if (after) after(); toast('과제 · ' + p.name); });
      };
    });
  }

  // ---------- EXPORT ----------
  function renderExport() {
    var g = curGen(), v = $('view-export');
    var proj = curProject(), fold = proj ? folderOf(proj.id) : null;
    var nProj = projects().length;
    function btn(id, icon, text, primary) {
      return '<button class="btn' + (primary ? ' primary' : '') + '" id="' + id + '" style="width:100%;height:52px;font-size:14.5px;display:flex;align-items:center;justify-content:center;gap:8px;margin-top:9px">' +
        ico(icon, primary ? 'var(--on-green)' : 'var(--text-primary)', 19) + ' ' + text + '</button>';
    }
    v.innerHTML =
      '<div style="padding:16px 16px 12px;border-bottom:0.5px solid var(--border)"><div style="font-size:18px;font-weight:700">내보내기</div></div>' +
      '<div style="padding:14px 16px 24px">' +
        '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">' +
          '<span style="font-size:13px;font-weight:600;display:inline-flex;align-items:center;gap:6px;flex:0 0 auto">' + ico('clipboard-list', 'var(--green)', 16) + ' 선택 과제 내보내기</span>' +
          '<button class="btn" id="ePickProj" style="flex:1;min-width:0;height:32px;padding:0 10px;font-size:12px;display:flex;align-items:center;gap:5px;background:var(--green-t);border-color:var(--green-tbr);color:var(--green-ink);font-weight:600">' +
            '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left">' + (fold ? esc(fold.name) + ' · ' : '') + esc(g.projName) + '</span>' +
            ico('chevron-down', 'var(--green-d)', 15) + '</button>' +
        '</div>' +
        btn('eProjAll', 'file-zip', '선택 과제 파일 (CSV, Excel, 사진) 다운로드', true) +
        btn('eCsv', 'file-type-csv', '선택 과제 CSV (통계 분석용) 다운로드') +
        btn('eXlsx', 'file-spreadsheet', '선택 과제 Excel 야장 (사용자 조사용) 다운로드') +
        btn('eZip', 'photo', '선택 과제 사진 ZIP 다운로드') +
        btn('ePick', 'checks', '사진 개별 선택 다운로드') +
        '<div style="height:22px"></div>' +
        '<div style="font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px">' + ico('layout-grid', 'var(--green)', 16) + ' 전체 과제 내보내기 <span style="font-weight:400;color:var(--text-muted);font-size:11px">과제 ' + nProj + '개</span></div>' +
        btn('eAllZip', 'file-zip', '전체 과제 파일 ZIP 다운로드', true) +
        btn('eAllCsv', 'file-type-csv', '전체 과제 CSV (통계 분석용) 다운로드') +
        btn('eAllXlsx', 'file-spreadsheet', '전체 과제 Excel (사용자 조사용) ZIP 다운로드') +
        btn('eAllPhoto', 'photo', '전체 사진 ZIP 다운로드') +
      '</div>';
    $('ePickProj').onclick = function () { pickProjectPopup(function () { renderExport(); }); };
    $('eProjAll').onclick = function () { exportProjBundle(); };
    $('eCsv').onclick = function () { exportCSV(); };
    $('eXlsx').onclick = function () { exportXLSX(); };
    $('eZip').onclick = function () { exportPhotoZip(false); };
    $('ePick').onclick = function () { photoPickerPopup(); };
    $('eAllZip').onclick = function () { exportAllBundle(); };
    $('eAllCsv').onclick = function () { exportAllCSV(); };
    $('eAllXlsx').onclick = function () { exportAllXLSX(); };
    $('eAllPhoto').onclick = function () { exportAllPhotoZip(); };
  }

  function exportPhotoZip(groupMode) {
    var proj = projectOf(curProjKey());
    if (!proj) { toast('과제를 찾을 수 없습니다'); return; }
    var fold = folderOf(proj.id);
    var list = (groupMode && fold) ? projects().filter(function (p) { return fold.ids.indexOf(p.id) >= 0; }) : [proj];
    if (!list.length) list = [proj];
    toast('사진 모으는 중…');
    var files = [], seq = Promise.resolve();
    list.forEach(function (p) {
      seq = seq.then(function () { return collectProjImages(p); }).then(function (imgs) {
        var root = 'CropMemo/' + projDirPath(p) + '/';
        imgs.forEach(function (im) {
          try { files.push({ name: root + im.name, data: dataURLtoBytes(im.url), mtime: im.ts }); } catch (e) {}
          im.url = null;
        });
      });
    });
    seq.then(function () {
      if (!files.length) { toast('내보낼 사진·그림이 없습니다'); return; }
      try {
        var base = (groupMode && fold) ? safeName(fold.name) : safeName(projSaveName(proj));
        downloadBlob(makeZipBlob(files), 'CropMemo_' + base + '_' + ymd() + '.zip');
        toast(files.length + '개 파일 ZIP 저장됨 · 과제 ' + list.length + '개');
      } catch (e) { toast('ZIP 생성 실패 · 사진이 너무 많을 수 있습니다'); }
    });
  }

  /* 사진 목록을 세대별로 한 번에 만든다 (사진 자료는 빼고 이름표만)
   * photosForGen() 은 부를 때마다 사진 저장소를 처음부터 끝까지 훑으면서 사진 한 장 한 장의
   * 큰 글자(base64)까지 읽어 온다. 과제·세대 수만큼 되풀이되면 백업이 느려진다.
   * 그래서 한 번만 훑어 세대별 목록을 만들어 두고, 실제 사진은 쓸 때 id 로 하나씩 꺼낸다.
   */
  function photoCount() {
    return new Promise(function (res) {
      try { var r = os('photos', 'readonly').count(); r.onsuccess = function () { res(r.result || 0); }; r.onerror = function () { res(0); }; }
      catch (e) { res(0); }
    });
  }
  /* 사진 목록 읽기 — 사진이 많으면 여기서만 몇 초가 간다.
     그동안 막대가 0% 에 멈춰 있지 않도록 몇 장째인지·몇 바이트째인지 알려 준다. */
  function photoIndexByGen(onStep) {
    return new Promise(function (res) {
      var idx = {}, r = os('photos', 'readonly').openCursor(), seen = 0, sum = 0;
      r.onsuccess = function (e) {
        var c = e.target.result;
        if (c) {
          var v = c.value, bb = dataURLBytes(v.anno || v.orig);
          seen++; sum += bb;
          if (onStep && (seen % 25) === 0 && onStep(seen, sum) === false) { res(idx); return; }
          (idx[v.genId] = idx[v.genId] || []).push({
            id: v.id, genId: v.genId, lineId: v.lineId, indiv: v.indiv,
            traitId: v.traitId, traitName: v.traitName, date: v.date,
            createdAt: v.createdAt, updatedAt: v.updatedAt,
            // 저장될 파일의 크기 — 값을 이미 읽고 있으니 세어 두는 건 공짜다
            bytes: bb
          });
          c.continue();
        } else {
          Object.keys(idx).forEach(function (k) { idx[k].sort(function (a, b) { return a.createdAt - b.createdAt; }); });
          if (onStep) onStep(seen, sum);
          res(idx);
        }
      };
      r.onerror = function () { res(idx); };
    });
  }
  /* 과제의 사진 목록을 **본문을 읽지 않고** 이름·크기만으로 먼저 세운다.
     백업을 시작하기 전에 '무엇을 건너뛸지' 알아내는 데 쓴다.
     이름 짓는 규칙과 겹칠 때 (2) 를 붙이는 순서는 collectProjImages 와 똑같아야 한다. */
  function planProjImages(p, allObs, phIdx) {
    var items = (p && p.items) || [], out = [], used = {};
    function take(name) { var n = name, c = 2; while (used[n]) { n = name.replace(/\.jpg$/, '') + '(' + (c++) + ').jpg'; } used[n] = 1; return n; }
    items.forEach(function (it) {
      (phIdx[it.g.id] || []).forEach(function (m) { out.push({ name: take(photoFileName(it.g, m)), bytes: m.bytes || 0 }); });
    });
    items.forEach(function (it) {
      var lineById = {}; it.g.lines.forEach(function (l) { lineById[l.id] = l; });
      (allObs || []).forEach(function (r) {
        if (r.genId !== it.g.id || typeof r.value !== 'string' || r.value.indexOf('data:image') !== 0) return;
        var t = traitOfGen(it.g, r.traitId), l = lineById[r.lineId] || {};
        out.push({ name: take(safeName(saveNameOf(it.g.projName)) + '_' + safeName(l.label || r.lineId) + '_' + r.indiv + '_' + safeName(t ? t.name : r.traitId) + '_' + fullDateOf(r.date, r.updatedAt) + '.jpg'), bytes: dataURLBytes(r.value) });
      });
    });
    return out;
  }
  // skipSet 을 주면 그 이름의 사진은 **데이터베이스에서 읽지도 않는다** (다시 백업이 빨라지는 핵심)
  function collectProjImages(p, allObs, phIdx, skipSet, onPhoto) {
    p = p || projectOf(curProjKey());
    var items = (p && p.items) || [];
    var out = [], used = {};
    function take(name) { var n = name, c = 2; while (used[n]) { n = name.replace(/\.jpg$/, '') + '(' + (c++) + ').jpg'; } used[n] = 1; return n; }
    function push(name, dataUrl, ts) { out.push({ name: take(name), url: dataUrl, ts: ts || Date.now() }); }
    var seq = Promise.resolve();
    items.forEach(function (it) {
      seq = seq.then(function () {
        if (!phIdx) return photosForGen(it.g.id).then(function (ps) { ps.forEach(function (ph) { push(photoFileName(it.g, ph), ph.anno || ph.orig, ph.updatedAt || ph.createdAt); }); });
        var metas = phIdx[it.g.id] || [];
        return metas.reduce(function (q, m) {
          return q.then(function () {
            var nm = take(photoFileName(it.g, m)), ts = m.updatedAt || m.createdAt;
            // 이미 폴더에 있는 것으로 미리 확인된 사진 — 읽지 않고 '건너뜀' 으로만 남긴다
            if (skipSet && skipSet[nm]) { var e0 = { name: nm, url: null, ts: ts, skip: true, bytes: m.bytes || 0 }; out.push(e0); if (onPhoto) onPhoto(e0); return; }
            return photoGet(m.id).then(function (ph) { if (!ph) return; var e1 = { name: nm, url: ph.anno || ph.orig, ts: ts, bytes: m.bytes || 0 }; out.push(e1); if (onPhoto) onPhoto(e1); });
          });
        }, Promise.resolve());
      });
    });
    return seq.then(function () { return allObs || obsAll(); }).then(function (all) {
      items.forEach(function (it) {
        var lineById = {}; it.g.lines.forEach(function (l) { lineById[l.id] = l; });
        all.forEach(function (r) {
          if (r.genId !== it.g.id || typeof r.value !== 'string' || r.value.indexOf('data:image') !== 0) return;
          var t = traitOfGen(it.g, r.traitId), l = lineById[r.lineId] || {};
          push(safeName(saveNameOf(it.g.projName)) + '_' + safeName(l.label || r.lineId) + '_' + r.indiv + '_' + safeName(t ? t.name : r.traitId) + '_' + fullDateOf(r.date, r.updatedAt) + '.jpg', r.value, r.updatedAt);
        });
      });
      return out;
    });
  }
  function collectGenImages(g) {
    return photosForGen(g.id).then(function (ps) {
      var out = [], used = {};
      function push(name, dataUrl) { var n = name, c = 2; while (used[n]) { n = name.replace(/\.jpg$/, '') + '(' + (c++) + ').jpg'; } used[n] = 1; out.push({ name: n, url: dataUrl }); }
      ps.forEach(function (p) { push(photoFileName(g, p), p.anno || p.orig); });
      return obsAll().then(function (all) {
        var lineById = {}; g.lines.forEach(function (l) { lineById[l.id] = l; });
        all.forEach(function (r) {
          if (r.genId !== g.id || typeof r.value !== 'string' || r.value.indexOf('data:image') !== 0) return;
          var t = traitById(r.traitId), l = lineById[r.lineId] || {};
          push(safeName(g.projName) + '_' + safeName(l.label || r.lineId) + '_' + r.indiv + '_' + safeName(t ? t.name : r.traitId) + '_' + ymd(r.updatedAt) + '.jpg', r.value);
        });
        return out;
      });
    });
  }
  function exportPhotoFiles() {
    toast('사진 모으는 중…');
    collectProjImages().then(async function (files) {
      if (!files.length) { toast('내보낼 사진·그림이 없습니다'); return; }
      if (files.length > 5 && !(await askConfirm(files.length + '개 파일을 다운로드 폴더에 저장할까요?\n(브라우저가 여러 파일 저장 허용을 물어볼 수 있습니다)', { title: '사진 다운로드', ok: '저장' }))) return;
      toast(files.length + '개 저장 중…');
      files.forEach(function (f, i) {
        setTimeout(function () {
          try { downloadBlob(new Blob([dataURLtoBytes(f.url)], { type: 'image/jpeg' }), f.name); } catch (e) {}
          if (i === files.length - 1) toast(files.length + '개 저장 완료 · 다운로드 폴더 확인');
        }, i * 450);
      });
    });
  }

  // ---------- SETTINGS ----------
  // 동기화로 보낼 때 쓸 사진 화질 (기본: 저장된 그대로)
  function syncPhotoQ() { return PHOTO_Q[(S.settings && S.settings.syncPhotoQ) || 'orig'] || PHOTO_Q.orig; }
  // 데이터URL 사진을 정해진 크기로 줄인다 ('원본'이면 그대로 돌려준다)
  function shrinkDataURL(url, dim, q) {
    return new Promise(function (res) {
      try {
        var img = new Image();
        img.onload = function () {
          var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
          var sc = Math.min(1, dim / Math.max(w, h || 1));
          if (sc >= 1) { res(url); return; }
          var c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(w * sc)); c.height = Math.max(1, Math.round(h * sc));
          var cx = c.getContext('2d'); cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high';
          cx.drawImage(img, 0, 0, c.width, c.height);
          try { res(c.toDataURL('image/jpeg', q)); } catch (e) { res(url); }
        };
        img.onerror = function () { res(url); };
        img.src = url;
      } catch (e) { res(url); }
    });
  }
  function syncPhotoURL(url) {
    var pq = syncPhotoQ();
    if (pq.orig) return Promise.resolve(url);
    return shrinkDataURL(url, pq.dim, pq.q);
  }

  function renderSettings() {
    var v = $('view-settings'), st = S.settings, prov = st.provider || 'gas';
    function sect(icon, title, sub) {
      return '<div style="display:flex;align-items:center;gap:7px;margin-bottom:4px"><div style="width:26px;height:26px;border-radius:8px;background:var(--green-t);display:flex;align-items:center;justify-content:center;flex:0 0 auto">' + ico(icon, 'var(--green-d)', 15) + '</div>' +
        '<div style="font-size:15px;font-weight:700">' + title + '</div></div>' +
        (sub ? '<div style="font-size:11px;color:var(--text-muted);margin-bottom:10px">' + sub + '</div>' : '<div style="height:8px"></div>');
    }
    function card(inner) { return '<div style="background:var(--surface-1);border:0.5px solid var(--border);border-radius:13px;padding:13px 13px;margin-bottom:12px">' + inner + '</div>'; }
    function qTiles(cls, cur, note) {
      return '<div style="display:flex;gap:8px;margin-top:9px">' +
        ['low', 'orig'].map(function (k) {
          var on = (cur === k), o = PHOTO_Q[k];
          return '<button class="btn ' + cls + '" data-q="' + k + '" style="flex:1;height:58px;font-size:13px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:0 4px;background:var(--surface-2)' + (on ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">' + o.name +
            '<span style="font-size:10px;font-weight:400;line-height:1.3;color:' + (on ? 'var(--green-d)' : 'var(--text-muted)') + '">' + (note && note[k] ? note[k] : o.sub) + '</span></button>';
        }).join('') + '</div>';
    }

    v.innerHTML =
      '<div style="padding:16px 16px 10px;border-bottom:0.5px solid var(--border)"><div style="font-size:18px;font-weight:700">설정</div></div>' +
      '<div style="padding:16px 14px 26px">' +

      /* ===== 1. 백업 ===== */
      sect('device-floppy', '백업') +
      card(
        '<div style="font-size:13px;font-weight:600">기기 백업 폴더</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:2px" id="sBkDirNow">확인 중…</div>' +
        '<div style="display:flex;gap:8px;margin-top:9px">' +
          '<button class="btn" id="sBkDir" style="flex:1;height:46px;font-size:14px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;gap:7px">' + ico('folder', 'var(--text-primary)', 18) + ' 폴더 선택</button>' +
          '<button class="btn" id="sBkDirClear" style="flex:0 0 80px;height:46px;font-size:13px;background:var(--surface-2)">해제</button>' +
        '</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:8px;line-height:1.6">홈의 <b>기기 백업</b>을 누르면 이 폴더에 바로 저장됩니다.</div>'
      ) +
      card(
        '<div style="display:flex;align-items:center;gap:10px"><div style="flex:1"><div style="font-size:13px;font-weight:600">동기화 사용</div><div style="font-size:11px;color:var(--text-muted);margin-top:1px">끄면 기기에만 저장됩니다</div></div><div class="sw' + (st.syncOn !== false ? ' on' : '') + '" id="sSyncOn"><div class="knob"></div></div></div>' +
        /* 홈에서 뺀 '미전송 건수' 와 '지금 전송' 을 여기로 옮겨 왔다(26.12.12) — 홈을 단순하게 하려고 */
        '<div style="height:1px;background:var(--border);margin:12px 0"></div>' +
        '<div style="display:flex;align-items:center;gap:10px">' +
          '<div style="flex:1"><div style="font-size:13px;font-weight:600" id="sPendN">' + (S.pending > 0 ? '미전송 ' + S.pending + '건' : '모두 전송됨') + '</div>' +
          '<div style="font-size:11px;color:var(--text-muted);margin-top:1px">' + (S.lastSync ? '마지막 전송 ' + bkWhen(S.lastSync) : '아직 전송한 적이 없습니다') + '</div></div>' +
          '<button class="btn" id="sSyncNow" style="flex:0 0 auto;height:40px;padding:0 14px;font-size:13px;background:var(--surface-2);display:inline-flex;align-items:center;gap:6px">' + ico('cloud-upload', 'var(--text-primary)', 16) + ' 지금 전송</button>' +
        '</div>' +
        '<div style="height:1px;background:var(--border);margin:12px 0"></div>' +
        '<div style="font-size:12px;color:var(--text-secondary);font-weight:500;margin-bottom:6px">저장 위치</div>' +
        '<div style="display:flex;gap:8px">' +
          '<button class="btn sProv" data-v="gas" style="flex:1;height:42px;font-size:13px;background:var(--surface-2)' + (prov === 'gas' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">구글 드라이브</button>' +
          '<button class="btn sProv" data-v="od" style="flex:1;height:42px;font-size:13px;background:var(--surface-2)' + (prov === 'od' ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">OneDrive</button>' +
        '</div>' +
        (prov === 'gas' ?
          ('<label style="font-size:12px;color:var(--text-secondary);font-weight:500;display:block;margin-top:14px">동기화 URL <span style="color:var(--text-muted);font-weight:400">(Apps Script 웹앱 /exec)</span></label>' +
           '<input class="ein" id="sUrl" style="margin-top:6px" placeholder="https://script.google.com/macros/s/.../exec" value="' + esc(st.syncUrl) + '">')
          :
          ('<label style="font-size:12px;color:var(--text-secondary);font-weight:500;display:block;margin-top:14px">OneDrive 클라이언트 ID <span style="color:var(--text-muted);font-weight:400">(Azure 앱 등록 후 발급)</span></label>' +
           '<input class="ein" id="sOdCid" style="margin-top:6px" placeholder="예) 12ab34cd-56ef-78ab-90cd-1234567890ab" value="' + esc(st.odClientId || '') + '">' +
           '<label style="font-size:12px;color:var(--text-secondary);font-weight:500;display:block;margin-top:14px">공유 토큰 <span style="color:var(--text-muted);font-weight:400">(선택)</span></label>' +
           '<input class="ein" id="sTok" style="margin-top:6px" placeholder="(선택)" value="' + esc(st.token) + '">' +
           '<div style="display:flex;gap:8px;margin-top:10px">' +
             '<button class="btn primary" id="sOdLogin" style="flex:1;height:46px;font-size:14px;display:flex;align-items:center;justify-content:center;gap:6px">' + ico('cloud-upload', 'var(--on-green)', 17) + ' OneDrive 연결</button>' +
             '<button class="btn" id="sOdOut" style="flex:0 0 96px;height:46px;font-size:13px;background:var(--surface-2)">연결 해제</button>' +
           '</div>' +
           '<div id="sOdStat" style="font-size:11px;color:var(--text-muted);margin-top:8px">연결 상태 확인 중…</div>' +
           '<div style="font-size:11px;color:var(--text-muted);margin-top:6px;line-height:1.6">리디렉션 주소(Azure에 등록): <b style="word-break:break-all">' + esc(odRedirect()) + '</b></div>')
        ) +
        '<div style="height:1px;background:var(--border);margin:14px 0"></div>' +
        '<div style="font-size:13px;font-weight:600">동기화 전송 사진 화질</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:2px">동기화로 <b>보낼 때만</b> 적용됩니다. 기기에 저장된 사진은 그대로입니다.</div>' +
        qTiles('sSyncQ', st.syncPhotoQ || 'orig', { low: '2600px로 줄여 전송', orig: '저장된 그대로 전송' }) +
        '<div style="display:flex;gap:10px;margin-top:14px">' +
          '<button class="btn" id="sPing" style="flex:1;height:46px;font-size:14px;background:var(--surface-2)">연결 테스트</button>' +
          '<button class="btn primary" id="sSave" style="flex:1;height:46px;font-size:14px">저장</button>' +
        '</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:10px">기기 ID ' + esc(st.deviceId) + '</div>'
      ) +
      card(
        '<div id="sHelpHead" style="display:flex;align-items:center;gap:6px;cursor:pointer">' + ico('info-circle', 'var(--green)', 14) +
          '<span style="font-size:13px;font-weight:600;flex:1">동기화 방법</span>' +
          ico(S.setHelpOpen ? 'chevron-down' : 'chevron-right', 'var(--text-muted)', 16) + '</div>' +
        (!S.setHelpOpen ? '' : '<div style="margin-top:10px">' +
        (prov === 'gas' ?
        ('<div style="font-size:12px;color:var(--text-secondary);line-height:1.85">' +
          '동기화하면 구글 <b>드라이브</b>의 <b>CropMemo / 모음 폴더명 / 과제명</b>(과제 모음에 묶인 경우) 또는 <b>CropMemo / 과제명</b> 폴더에 CSV와 사진·그림이 저장되고, 조사값은 시트에도 쌓입니다.<br><br>' +
          '<b>1.</b> 아래에서 <b>GAS 코드</b>를 내려받습니다.<br>' +
          '<b>2.</b> 브라우저에서 <b>sheets.new</b> 로 새 시트를 만들고 <b>확장 프로그램 → Apps Script</b> 를 엽니다.<br>' +
          '<b>3.</b> 기본 코드를 지우고 내려받은 코드를 <b>붙여넣기</b> 한 뒤, <b>setup</b> 함수를 한 번 실행해 권한을 승인합니다.<br>' +
          '<b>4.</b> <b>배포 → 새 배포 → 웹 앱</b>, 액세스 권한을 <b>모든 사용자</b>로 두고 배포합니다.<br>' +
          '<b>5.</b> 생성된 <b>/exec 주소</b>를 위 <b>동기화 URL</b> 칸에 붙여넣고 저장 → <b>연결 테스트</b>로 확인합니다.' +
        '</div>' +
        '<button class="btn" id="sGas" style="width:100%;height:46px;font-size:14px;margin-top:10px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;gap:6px">' + ico('file-download', 'var(--text-primary)', 17) + ' GAS 코드 내려받기 (.gs)</button>')
        :
        ('<div style="font-size:12px;color:var(--text-secondary);line-height:1.85">' +
          '연결하면 <b>OneDrive</b>의 <b>CropMemo / 모음 폴더명 / 과제명</b>(과제 모음에 묶인 경우) 또는 <b>CropMemo / 과제명</b> 폴더에 CSV와 사진·그림이 저장됩니다. 폴더는 자동으로 만들어집니다.<br><br>' +
          '<b>1.</b> <b>portal.azure.com</b> → <b>Microsoft Entra ID(Azure AD)</b> → <b>앱 등록</b> → <b>새 등록</b>.<br>' +
          '<b>2.</b> 이름은 자유(예: Crop Memo Pro), 계정 유형은 <b>모든 조직 + 개인 Microsoft 계정</b>을 선택합니다.<br>' +
          '<b>3.</b> 리디렉션 URI에서 플랫폼을 <b>단일 페이지 애플리케이션(SPA)</b>으로 고르고, 위에 표시된 <b>리디렉션 주소</b>를 그대로 붙여넣습니다.<br>' +
          '<b>4.</b> 등록 후 <b>API 사용 권한 → Microsoft Graph → 위임된 권한</b>에서 <b>Files.ReadWrite</b>, <b>offline_access</b>를 추가합니다.<br>' +
          '<b>5.</b> 개요 화면의 <b>애플리케이션(클라이언트) ID</b>를 복사해 위 칸에 붙여넣고 <b>OneDrive 연결</b>을 누릅니다.' +
          '<br><br><span style="color:var(--amber-ink)">앱 등록은 팀에서 <b>한 번만</b> 하면 되고, 팀원은 각자 로그인해 자기 OneDrive에 저장합니다.</span>' +
        '</div>')) + '</div>') ) +

      /* ===== 2. 기기 설정 ===== */
      '<div style="height:8px"></div>' +
      sect('device-mobile', '기기 설정', '이 기기에서만 적용됩니다') +
      card(
        '<div style="font-size:13px;font-weight:600">야장 저장 사진 화질</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:2px">촬영한 사진을 기기에 저장할 때의 화질입니다</div>' +
        qTiles('sPhotoQ', st.photoQ || 'orig') +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:8px" id="sStore">기기 저장 사용량 확인 중…</div>' +
        '<button class="btn" id="sPhotoMan" style="width:100%;height:42px;font-size:13px;margin-top:9px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;gap:6px">' + ico('photo', 'var(--text-primary)', 16) + ' 사진 용량 관리</button>'
      ) +
      card(
        '<div style="font-size:13px;font-weight:600">화면 색</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:2px">어두운 곳에서 눈이 덜 부시게 합니다</div>' +
        '<div style="display:flex;gap:8px;margin-top:9px">' +
        [['auto', '자동', '휴대폰 설정을 따름'], ['light', '밝게', '늘 밝은 화면'], ['dark', '어둡게', '늘 어두운 화면']].map(function (o) {
          var on = (themeMode() === o[0]);
          return '<button class="btn sTheme" data-t="' + o[0] + '" style="flex:1;height:58px;font-size:13px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:0 4px;background:var(--surface-2)' + (on ? ';background:var(--green-t);border-color:var(--green);color:var(--green-ink);font-weight:600' : '') + '">' + o[1] +
            '<span style="font-size:10px;font-weight:400;line-height:1.3;color:' + (on ? 'var(--green-d)' : 'var(--text-muted)') + '">' + o[2] + '</span></button>';
        }).join('') + '</div>'
      ) +
      card(
        '<div style="display:flex;align-items:center;gap:10px"><div style="flex:1"><div style="font-size:13px;font-weight:600">진동 피드백</div><div style="font-size:11px;color:var(--text-muted);margin-top:1px">버튼·스와이프 시 짧게 진동 (안드로이드)</div></div><div class="sw' + (st.haptic !== false ? ' on' : '') + '" id="sHaptic"><div class="knob"></div></div></div>'
      ) +
      card(
        '<button class="btn" id="sGuide" style="width:100%;height:46px;font-size:14px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;gap:7px">' + ico('bulb', 'var(--text-primary)', 18) + ' 사용 가이드 다시 보기</button>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:8px;line-height:1.6">앱 화면을 순서대로 보여주는 첫 실행 안내입니다.</div>'
      ) +

      /* ===== 3. 초기화 ===== */
      '<div style="height:8px"></div>' +
      '<button class="btn" id="sReset" style="width:100%;height:46px;font-size:13.5px;color:var(--danger);border-color:var(--danger-br)">모든 로컬 데이터 삭제 (초기화)</button>' +

      /* ===== 4. 사용자 기록 (맨 아래) ===== */
      '<div style="height:20px"></div>' +
      sect('circle-check', '사용자 기록') +
      card(
        '<div style="font-size:12px;color:var(--text-secondary);line-height:1.7">' +
          (S.user && S.user.email
            ? '<b style="font-size:13px;color:var(--text-primary)">' + esc(S.user.name || '') + '</b><br>' + esc(S.user.email) +
              '<br><span style="font-size:11px;color:' + ((S.user.status === 'BLOCKED') ? 'var(--danger)' : 'var(--green-d)') + '">' + ((S.user.status === 'BLOCKED') ? '차단됨 · 관리자에게 문의하세요' : '승인됨 (ACTIVE)') + '</span>' +
              (S.user.at ? '<span style="font-size:11px;color:var(--text-muted)"> · 확인 ' + bkWhen(S.user.at) + '</span>' : '')
            : '<span style="color:var(--text-muted)">아직 등록하지 않았습니다</span>') + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:10px">' +
          '<button class="btn" id="sUser" style="flex:1;height:44px;font-size:13.5px;background:var(--surface-2)">' + (S.user && S.user.email ? '등록 정보 수정' : '사용자 등록') + '</button>' +
          (S.user && S.user.email ? '<button class="btn" id="sUserChk" style="flex:0 0 96px;height:44px;font-size:13px;background:var(--surface-2)">상태 확인</button>' : '') +
        '</div>'
      ) +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:6px;line-height:1.7;text-align:center">Crop Memo Pro · 버전정보 ' + APP_VERSION + '<br>현장에서 인터넷 없이 저장되고, 연결되면 시트·드라이브로 동기화됩니다.</div>' +
      '</div>';

    document.querySelectorAll('.sProv').forEach(function (b) { b.onclick = function () { st.provider = b.getAttribute('data-v'); kvSet('settings', st).then(function () { renderSettings(); toast(st.provider === 'od' ? 'OneDrive 저장으로 전환' : '구글 드라이브 저장으로 전환'); }); }; });
    if ($('sOdCid')) $('sOdCid').oninput = function () { st.odClientId = this.value.trim(); };
    if ($('sOdLogin')) $('sOdLogin').onclick = function () { st.odClientId = ($('sOdCid').value || '').trim(); kvSet('settings', st).then(function () { odLogin(); }); };
    if ($('sOdOut')) $('sOdOut').onclick = function () { odLogout(); };
    if ($('sOdStat')) {
      odEnsureToken(true).then(function (tk) {
        var el = $('sOdStat'); if (!el) return;
        if (!tk) { el.innerHTML = '<span style="color:var(--amber)">연결 안 됨 · 클라이언트 ID 입력 후 연결하세요</span>'; return; }
        el.innerHTML = '<span style="color:var(--green-d)">연결됨 ✓</span>';
        odWhoAmI(tk).then(function (who) { if (who && $('sOdStat')) $('sOdStat').innerHTML = '<span style="color:var(--green-d)">연결됨 ✓ ' + esc(who) + '</span>'; });
      });
    }
    $('sSave').onclick = function () { if ($('sUrl')) st.syncUrl = $('sUrl').value.trim(); if ($('sTok')) st.token = $('sTok').value.trim(); if ($('sOdCid')) st.odClientId = $('sOdCid').value.trim(); kvSet('settings', st).then(function () { toast('저장됨'); if (navigator.onLine && st.syncOn !== false && st.syncUrl) trySync(true); }); };
    $('sPing').onclick = function () { if ((st.provider || 'gas') === 'od') { odEnsureToken().then(function (tk) { if (tk) odWhoAmI(tk).then(function (who) { toast('연결됨 ✓ ' + (who || '')); }); }); return; } S.settings.syncUrl = $('sUrl').value.trim(); pingSync(); };
    if ($('sGas')) $('sGas').onclick = function () {
      toast('코드 준비 중…');
      fetch('./CropMemoPro_GAS_Code.gs').then(function (r) { if (!r.ok) throw 0; return r.text(); })
        .then(function (txt) { downloadBlob(new Blob([txt], { type: 'text/plain;charset=utf-8' }), 'CropMemoPro_GAS_Code.gs'); toast('GAS 코드 내려받음'); })
        .catch(function () { toast('코드를 불러오지 못했습니다 · 온라인에서 한 번 실행해 주세요'); });
    };
    $('sSyncNow').onclick = function () {
      if (S.settings.syncOn === false) { toast('동기화가 꺼져 있습니다 · 위 스위치로 켜세요'); return; }
      if (!S.settings.syncUrl && (S.settings.provider || 'gas') === 'gas') { toast('동기화 주소를 먼저 넣어 주세요'); return; }
      if (!navigator.onLine) { toast('인터넷에 연결되어 있지 않습니다'); return; }
      trySync(false);
    };
    $('sSyncOn').onclick = function () { st.syncOn = (st.syncOn === false); this.classList.toggle('on', st.syncOn !== false); kvSet('settings', st).then(function () { toast(st.syncOn !== false ? '동기화 켜짐' : '동기화 꺼짐'); }); };
    document.querySelectorAll('.sPhotoQ').forEach(function (b) {
      b.onclick = function () { st.photoQ = b.getAttribute('data-q'); kvSet('settings', st).then(function () { renderSettings(); toast('야장 저장 사진 화질 · ' + PHOTO_Q[st.photoQ].name); }); };
    });
    document.querySelectorAll('.sSyncQ').forEach(function (b) {
      b.onclick = function () { st.syncPhotoQ = b.getAttribute('data-q'); kvSet('settings', st).then(function () { renderSettings(); toast('동기화 전송 사진 화질 · ' + PHOTO_Q[st.syncPhotoQ].name); }); };
    });
    if ($('sStore') && navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (e) {
        var el = $('sStore'); if (!el) return;
        var used = (e.usage || 0) / 1048576, quota = (e.quota || 0) / 1048576;
        var prot = (S.persisted === true) ? ' · 기기 보호됨 ✓' : (S.persisted === false ? ' · 보호 안 됨' : '');
        el.textContent = '기기 저장 사용량 ' + (used > 1024 ? (used / 1024).toFixed(1) + 'GB' : used.toFixed(1) + 'MB') +
          (quota ? ' / 사용 가능 ' + (quota > 1024 ? (quota / 1024).toFixed(1) + 'GB' : quota.toFixed(0) + 'MB') : '') + prot;
        el.title = (S.persisted === true) ? '저장공간이 모자라도 이 앱의 자료는 브라우저가 지우지 않습니다'
                 : '브라우저가 저장공간을 정리할 때 이 앱의 자료가 지워질 수 있습니다';
      }).catch(function () {});
    }
    [].forEach.call(document.querySelectorAll('.sTheme'), function (b) {
      b.onclick = function () { applyTheme(b.getAttribute('data-t')); renderSettings(); };
    });
    $('sHaptic').onclick = function () { st.haptic = (st.haptic === false); this.classList.toggle('on', st.haptic !== false); kvSet('settings', st); if (st.haptic !== false) haptic(25); };
    if ($('sPhotoMan')) $('sPhotoMan').onclick = function () { photoManagePopup(); };
    if ($('sGuide')) $('sGuide').onclick = function () { openGuide(); };
    if ($('sUser')) $('sUser').onclick = function () { go('signup'); };
    if ($('sUserChk')) $('sUserChk').onclick = function () {
      toast('상태 확인 중…');
      guardUser().then(function (st) { renderSettings(); if (st !== 'BLOCKED') toast('승인됨 (ACTIVE)'); });
    };
    if ($('sHelpHead')) $('sHelpHead').onclick = function () { S.setHelpOpen = !S.setHelpOpen; renderSettings(); };
    // 기기 백업 폴더 — 지금 기억하고 있는 폴더 보여주기
    (async function () {
      var el = $('sBkDirNow'); if (!el) return;
      if (!fsaSupported()) { el.textContent = '이 브라우저는 폴더 선택을 지원하지 않아 ZIP 파일로 저장됩니다'; if ($('sBkDir')) { $('sBkDir').style.opacity = '.45'; } return; }
      var h = null; try { h = await kvGet('backupDir'); } catch (e) {}
      if (h && (await dirPerm(h, false)) === 'granted' && (await dirAlive(h))) el.textContent = '지금 저장 폴더 · ' + (h.name || '(이름 없음)');
      else el.textContent = '아직 고르지 않았습니다 · 백업할 때 폴더 선택창이 뜹니다';
    })();
    $('sBkDir').onclick = async function () {
      if (!fsaSupported()) { toast('이 브라우저는 폴더 선택을 지원하지 않습니다'); return; }
      try {
        var h = await getBackupDir(true);
        toast('백업 폴더 · ' + (h.name || '선택됨'));
        renderSettings();
      } catch (e) { toast('폴더 선택이 취소되었습니다'); }
    };
    $('sBkDirClear').onclick = async function () {
      try { await kvSet('backupDir', null); } catch (e) {}
      toast('백업 폴더 선택을 해제했습니다');
      renderSettings();
    };
    $('sReset').onclick = async function () {
      if (!(await askConfirm('모든 로컬 데이터를 삭제할까요?\n되돌릴 수 없습니다.', { title: '초기화', danger: true, ok: '모두 삭제' }))) return;
      indexedDB.deleteDatabase(DB_NAME);
      setTimeout(function () { location.reload(); }, 300);
    };
  }


  /* ==========================================================
   * 사용 가이드 — 첫 실행 시 뜨는 안내 팝업 (실제 앱 화면 캡처)
   *   · 이미지: guide/*.jpg (가이드를 열 때만 불러오고, 한 번 본 뒤에는 오프라인에서도 보임)
   *   · 첫 실행에 자동으로 뜨고, 마지막 장의 '다음부터 이 안내를 보지 않기'로 끕니다
   *   · 설정 맨 아래 '사용 가이드 다시 보기'로 언제든 다시 열 수 있습니다
   * ========================================================== */
  // 강조 상자 좌표 — 화면(412x892) 기준 백분율
  // 강조 상자 좌표 — 가이드 그림(412×892 화면) 기준 백분율. 그림을 다시 찍으면 t/gcap.js 가 다시 뽑아 준다.
  var GBOX = {
    hFolder:  { x: 33.1, y: 51.2, w: 20.7, h: 3.9 },
    hNew:     { x: 53.8, y: 51.2, w: 20.7, h: 3.9 },
    hLoad:    { x: 74.5, y: 51.2, w: 22.8, h: 3.9 },
    bkCard:   { x: 2.7, y: 15.1, w: 94.7, h: 7.4 },
    cGenBar:  { x: 1.5, y: 6.7, w: 97.0, h: 4.3 },
    cCard:    { x: 2.2, y: 11.2, w: 95.6, h: 10 },
    cPills:   { x: 1.5, y: 26.5, w: 97.0, h: 5.5 },
    cInput:   { x: 1.5, y: 31.3, w: 97.0, h: 19.2 },
    cMap:     { x: 77.7, y: 0.6, w: 20.1, h: 3.9 },
    cQuick:   { x: 1.5, y: 54.7, w: 97.0, h: 6.1 },
    cMapWrap: { x: 2.7, y: 11.4, w: 94.7, h: 31.4 },
    tEGrip:   { x: 5.6, y: 9.2, w: 11.2, h: 5.8 },
    tEBar:    { x: 95.1, y: 0,   w: 4.9,  h: 94.2 },
    geView:   { x: 16.6, y: 2.1, w: 80.7, h: 4.1 },
    geTrait:  { x: 73.2, y: 7.4, w: 24.1, h: 4.3 },
    geBulk:   { x: 74.5, y: 27.7, w: 22.8, h: 4.3 },
    wTLoad:   { x: 50.2, y: 65.9, w: 46.6, h: 5.6 },
    anTabs:   { x: 2.7, y: 8,   w: 94.7, h: 4.9 },
    anScope:  { x: 16.0, y: 13.3, w: 81.0, h: 4.5 },
    anPills:  { x: 1.5, y: 17.4, w: 97.0, h: 5.9 },
    chType:   { x: 2.7, y: 26.8, w: 94.7, h: 5.2 },
    chWrap:   { x: 2.2, y: 36.5, w: 97.8, h: 39.4 },
    apMode:   { x: 2.7, y: 26.8, w: 94.7, h: 4.7 },
    apDates:  { x: 1.5, y: 22.6, w: 97.0, h: 3.9 },
    apCsv:    { x: 80.7, y: 54.8, w: 16.7, h: 4 },
    eProjAll: { x: 3.2, y: 11.8, w: 93.7, h: 6.5 },
    eXlsx:    { x: 3.2, y: 25.4, w: 93.7, h: 6.5 },
    eAllZip:  { x: 3.2, y: 50.4, w: 93.7, h: 6.5 },
    sBkDir:   { x: 6.1, y: 17.9, w: 66.5, h: 5.8 },
    sUrl:     { x: 6.1, y: 48.5, w: 87.9, h: 5.6 },
    sSyncQ:   { x: 6.1, y: 61.6, w: 87.9, h: 7.2 }
  };
  function gc(key, n, side, label) { var b = GBOX[key]; return { x: b.x, y: b.y, w: b.w, h: b.h, n: n, side: side || 'left', label: label || '' }; }

  function guideSlides() {
    return [
      { img: '01-home', chap: '시작', title: '반갑습니다. Crop Memo Pro 사용 가이드 입니다.',
        body: '인터넷이 없는 필드에서도 야장을 기록·분석하고, 연결되면 시트·드라이브로 자동 전송됩니다.',
        note: '화면을 좌우로 밀거나 아래 다음·이전 버튼으로 넘깁니다. 설치 직후에는 둘러보기용 예시 과제가 하나 들어 있습니다. 필요 없으면 지우고 새로 만드세요. 홈 제목 아래 버전정보는 앱을 고친 날짜와 시각입니다.' },

      { img: '01-home', chap: '과제 만들기', title: '새 폴더 · 새 과제 · 불러오기',
        body: '<b>①</b> <b>새 폴더</b> — 과제를 묶어 둘 모음 폴더를 먼저 만듭니다<br><b>②</b> <b>+ 새 과제</b> — 3단계로 새 과제를 만듭니다<br><b>③</b> <b>불러오기</b> — 기기에 백업해 둔 과제를 되살립니다',
        note: '과제를 0.65초 꾹 눌러 다른 과제나 폴더 위로 끌어다 놓으면 모음 폴더로 묶입니다. 불러오기는 백업 ZIP · 과제/모음 폴더 · CSV · Excel 야장(.xlsx)을 받습니다. 과제 카드 오른쪽에는 그 과제의 마지막 조사일이 보입니다.',
        calls: [gc('hFolder', 1, 'left'), gc('hNew', 2, 'left'), gc('hLoad', 3, 'right')] },

      { img: '03-wizard1', chap: '과제 생성 3단계 · 1 / 3', title: '① 과제 정보',
        body: '작물을 고르고 <b>과제명</b>과 <b>라벨 접두어</b>를 입력합니다. 목록에 없는 작물은 <b>+ 작물 추가</b>로 만들 수 있습니다.' },

      { img: '04-wizard2', chap: '과제 생성 3단계 · 2 / 3', title: '② 세대 · 라벨',
        body: 'F1~F9 세대를 <b>여러 개 한꺼번에</b> 고를 수 있습니다. 조합·계통 수, 계통당 개체 수, RCBD 반복 배치를 여기서 정합니다.' },

      { img: '05-wizard3', chap: '과제 생성 3단계 · 3 / 3', title: '③ 형질세트',
        body: '작물별 기본 형질이 미리 들어 있습니다. <b>필요 없는 항목은 스위치를 끄고</b>, 없는 형질은 <b>+ 형질 추가</b>로 넣으세요.',
        note: '형질세트는 과제 하나에 하나입니다. 세대가 여러 개여도 모든 세대가 같은 형질로 조사합니다.',
        calls: [gc('wTLoad', 1, 'right')] },

      { img: '07-traitload', chap: '형질세트', title: '형질 불러오기',
        body: '이미 만든 과제의 <b>형질세트를 그대로 가져옵니다.</b> 매번 같은 조사 항목을 다시 만들 필요가 없습니다.' },

      { img: '06-bulkpreview', chap: '라벨 등록', title: '엑셀 · CSV로 라벨 한 번에',
        body: '엑셀·CSV·PDF·종이 표 사진을 넣으면 <b>라벨번호 · 품종명 · 세대 · 반복 · 개체수</b>를 읽어 미리보기로 보여줍니다. 확인한 뒤 등록하면 계통이 한 번에 채워집니다.',
        note: '같은 라벨번호를 반복 1·2·3 으로 세 줄 적으면 반복 배치가 그대로 만들어집니다. 라벨번호와 품종명은 세 줄 모두 같게 씁니다.' },

      { img: '08-genedit', chap: '과제 수정', title: '모든 세대를 한 표에서',
        body: '<b>①</b> <b>세대 보기</b> — <b>전체</b>면 과제의 모든 세대를 한 표로, 세대를 고르면 그 세대만<br><b>②</b> <b>형질 편집</b> — 형질세트는 모든 세대 공통입니다<br><b>③</b> <b>일괄등록</b> — 엑셀·CSV로 계통 한 번에',
        note: '표의 세대 칸을 고치면 저장할 때 그 세대로 옮겨지고(없는 세대면 새로 만듭니다) 조사값·선발 표시도 함께 따라갑니다. 필드 / 구역 아래 경종 개요에서 파종일 · 정식일을 넣으면 Excel 야장 위쪽에 함께 기록됩니다.',
        calls: [gc('geView', 1, 'left'), gc('geTrait', 2, 'right'), gc('geBulk', 3, 'right')] },

      { img: '09-collect', chap: '야장 수집', title: '조사 화면 읽는 법',
        body: '<b>①</b> <b>라벨번호 n / N</b> — 과제의 모든 세대를 한 줄로 이어서 셉니다<br><b>②</b> 지금 조사 중인 라벨번호·개체 (별을 누르면 개체·라벨번호 선발)<br><b>③</b> 형질 탭 — 눌러서 전환<br><b>④</b> <b>필드맵</b> — 필드 배치도 열기',
        note: '세대가 여러 개여도 다음 라벨번호를 계속 누르면 F1 끝에서 F3 처음으로 이어집니다. 세대가 바뀌면 같은 이름의 형질을 찾아 그대로 이어서 조사합니다.',
        calls: [gc('cGenBar', 1, 'left'), gc('cCard', 2), gc('cPills', 3), gc('cMap', 4, 'right')] },

      { img: '09-collect', chap: '야장 수집', title: '값 입력과 화면 넘기기',
        body: '등급·항목 칸은 <b>화면 오른쪽에 모여</b> 있어 한 손으로 들고 엄지로 누르기 좋습니다. 값은 <b>누르는 즉시 기기에 저장</b>됩니다.<br>화면을 <b>좌우로 밀면 개체</b>, <b>위아래로 밀면 라벨번호</b>가 넘어갑니다.',
        swipe: true,
        calls: [gc('cInput', 1, 'left')] },

      { img: '11-traitedit', chap: '야장 수집', title: '형질 수정 · 추가',
        body: '<b>①</b> <b>왼쪽 손잡이(점 여섯 개)를 눌러 끌면</b> 형질 순서가 바뀝니다 (▲▼ 버튼으로도 됩니다)<br><b>②</b> 화면을 넘길 때는 <b>오른쪽 끝 띠</b>를 끕니다',
        note: '손잡이 말고 다른 곳은 아무리 눌러도 순서가 바뀌지 않으니 이름·척도 칸은 마음 놓고 누르세요. 항목·척도 이름을 바꾸면 이미 적어 둔 조사값도 새 이름으로 함께 바뀝니다.',
        calls: [gc('tEGrip', 1, 'right'), gc('tEBar', 2, 'left')] },

      { img: '09-collect', chap: '기록 도구', title: '사진 · 그리기 · 음성',
        body: '조사 화면 아래 세 버튼입니다. 개체에 <b>사진</b>을 붙이고, 그 위에 <b>표시를 그리고</b>, 손이 바쁠 땐 <b>음성</b>으로 비고를 남깁니다.',
        note: "사진은 '과제명_라벨번호_개체번호_형질_일자'로 기록되며, 기본은 원본 화질로 저장됩니다(설정에서 변경).",
        calls: [gc('cQuick', 1)] },

      { img: '13-map', chap: '필드맵', title: '필드 배치도 보기',
        body: '필드 배치를 그대로 봅니다. <b>큰 별 = 라벨번호 선발</b>, <b>작은 별 = 개체 선발</b>이고 <b>선발만 보기</b>로 걸러 볼 수 있습니다. 칸을 누르면 그 라벨번호로 바로 이동합니다.',
        note: '조합·계통 순번은 과제 전체를 한 줄로 깔아 보여 줍니다. 세대가 바뀌는 칸에는 왼쪽에 초록 선이 그어집니다.',
        calls: [gc('cMapWrap', 1)] },

      { img: '17-analysis', chap: '분석', title: '형질별 통계 · 계통 순위',
        body: '<b>①</b> <b>요약 · 통계</b> · <b>그래프 생성</b> · <b>AUDPC</b> 세 화면<br><b>②</b> <b>분석 대상</b> — 전체 또는 라벨번호를 골라서(일부 선택)<br><b>③</b> <b>형질 탭</b> — 누르면 그 형질의 통계로 바뀝니다',
        note: '개체수·평균·표준편차·범위·CV%, 분산분석 F·p, 유전력 H², Tukey 평균분리(같은 문자면 유의차 없음)까지 한 화면에서 봅니다.',
        calls: [gc('anTabs', 1), gc('anScope', 2), gc('anPills', 3)] },

      { img: '18-chart', chap: '분석', title: '그래프 그리고 내려받기',
        body: '<b>①</b> <b>히스토그램 · 박스플롯 · 산점도</b> 중 고르기<br><b>②</b> 그린 그래프 — 아래 <b>PNG 저장 · SVG 저장</b>으로 바로 내려받습니다',
        note: '논문용 스타일(흰 배경·검은 축)로 그립니다. 격자 분할로 반복별·선발 여부·조사일별로 나눠 볼 수 있고, 아래 그래프 모음에 여러 장을 담아 한 페이지로 붙여 내려받을 수도 있습니다.',
        calls: [gc('chType', 1), gc('chWrap', 2)] },

      { img: '21-audpc', chap: '분석', title: 'AUDPC · 병 진전 곡선 아래 면적',
        body: '<b>①</b> 쓸 <b>조사일을 골라</b> 켜고 끕니다 (2개 이상)<br><b>②</b> <b>개체별</b> · <b>라벨번호 평균</b> 중 기준 고르기<br><b>③</b> <b>CSV</b> 로 내려받기',
        note: '사다리꼴 공식으로 조사일 사이의 실제 일수를 곱해 더합니다. 값이 없거나 숫자가 아닌 날(판독불가)은 건너뛰고 양옆을 잇습니다. 값이 작을수록 저항성이라 값 작은 순으로 정렬할 수 있습니다.',
        calls: [gc('apDates', 1, 'left'), gc('apMode', 2, 'left'), gc('apCsv', 3, 'right')] },

      { img: '14-export', chap: '내보내기', title: '선택 과제 · 전체 과제 내보내기',
        body: '<b>①</b> 지금 보고 있는 과제만 — 파일 한 묶음(CSV·Excel·사진) · CSV만 · 사진만 · 사진 골라서<br><b>②</b> <b>Excel 야장(사용자 조사용)</b> — 형질을 조사일 순서로 가로로 편 표<br><b>③</b> 모든 과제 — 파일 한 묶음 · CSV만 · Excel만 · 사진만',
        note: '파일 이름은 [모음 폴더명_]과제명_야장(통계 분석용)_일자.csv 와 [모음 폴더명_]과제명_야장(사용자 조사용)_일자.xlsx 입니다.',
        calls: [gc('eProjAll', 1), gc('eXlsx', 2), gc('eAllZip', 3)] },

      { img: '15-settings', chap: '설정', title: '백업 · 동기화 · 기기 설정',
        body: '<b>①</b> 기기 백업 폴더를 미리 골라 두면 홈에서 누르는 즉시 저장됩니다<br><b>②</b> Apps Script <b>URL</b>을 넣고 저장하면 온라인일 때 자동 전송됩니다<br><b>③</b> <b>동기화 전송 사진 화질</b> — 보낼 때만 줄입니다(기기 저장본은 그대로)',
        note: '기기에 저장할 사진 화질 · 진동 · 사용 가이드 다시 보기 · 의견 보내기는 아래 <기기 설정>에 있습니다. 앱 업데이트는 앱을 열 때와 다른 앱에 갔다 돌아올 때 저절로 확인합니다.',
        calls: [gc('sBkDir', 1), gc('sUrl', 2), gc('sSyncQ', 3)] },

      { img: '16-backup', chap: '기기 백업', title: '내 기기에 자료 백업 하기',
        body: '홈의 <b>기기 백업</b>을 누르면 백업 폴더를 고른 뒤 바로 저장됩니다. 모든 과제의 야장·라벨목록·Excel·사진이 함께 저장됩니다.',
        note: 'Chrome 에서는 고른 폴더에 그대로 저장되고, 다른 브라우저에서는 ZIP 파일로 내려받습니다. 파일 이름의 날짜는 그 과제의 마지막 조사일이라 조사 내용이 그대로면 같은 파일에 덮어씁니다. 같은 사진은 다시 쓰지 않아 두 번째 백업부터 빠릅니다.',
        calls: [gc('bkCard', 1)] },

      { img: '19-xlsx', doc: true, chap: '받는 파일', title: 'Excel 야장 (사용자 조사용)',
        body: '한 줄이 <b>개체 하나</b>입니다. G열부터 <b>형질(단위, 조사일)</b> 순서로 가로로 펴져 있어 <b>그대로 인쇄해 조사</b>하거나 값을 채워 넣기 좋습니다.',
        note: 'A1 과제 목표 / B1 과제명, A2 경종 개요 / B2 파종일·정식일, 5행 제목 행, 6행부터 값. 그림을 탭하면 크게 볼 수 있습니다.' },

      { img: '20-csv', doc: true, chap: '받는 파일', title: 'CSV 야장 (통계 분석용)',
        body: '한 줄이 <b>개체 하나의 형질 하나</b>인 <b>롱포맷</b>입니다. 엑셀 피벗이나 R·SPSS에 <b>그대로 넣어 분석</b>할 수 있습니다.',
        note: 'UTF-8(BOM)이라 엑셀에서 한글이 깨지지 않습니다. 형질 수집형태 열이 있어 다시 불러올 때 형질 종류가 그대로 살아납니다.' },

      { last: true, chap: '', title: 'Crop Memo Pro!',
        body: '이제 첫 과제를 만들고, 동기화·백업을 해보세요.<br>인터넷이 끊겨도 입력한 값은 기기에 남지만, 안전을 위해 기기 백업을 자주 해주세요.' }
    ];
  }

  function guideCallHTML(c) {
    var box = 'left:' + c.x + '%;top:' + c.y + '%;width:' + c.w + '%;height:' + c.h + '%';
    var h = '<div class="ghl" style="' + box + '"></div>';
    var bl = (c.side === 'right') ? ('left:calc(' + (c.x + c.w) + '% - 4px)') : ('left:calc(' + c.x + '% - 11px)');
    h += '<div class="gbadge" style="' + bl + ';top:calc(' + c.y + '% - 9px)">' + c.n + '</div>';
    if (c.label) {
      var tl = (c.side === 'right') ? ('right:calc(' + (100 - c.x) + '% + 8px)') : ('left:calc(' + (c.x + c.w) + '% + 8px)');
      h += '<div class="gtip" style="' + tl + ';top:calc(' + c.y + '% + ' + (c.h / 2) + '% - 10px)">' + esc(c.label) + '</div>';
    }
    return h;
  }

  function openGuide() {
    S.guide = { i: 0, hide: true, slides: guideSlides() };
    var o = document.getElementById('guideOvl');
    if (!o) { o = document.createElement('div'); o.id = 'guideOvl'; o.className = 'govl'; document.body.appendChild(o); }
    renderGuide();
  }
  function closeGuideZoom() { var z = document.getElementById('gZoom'); if (z) z.remove(); }
  function closeGuide(markSeen) {
    closeGuideZoom();
    var o = document.getElementById('guideOvl'); if (o) o.remove();
    S.guide = null;
    if (markSeen !== false) kvSet('guideSeen', true);
    // 가이드가 끝나면 아직 등록하지 않은 사용자는 등록 화면으로
    if (!S.user || !S.user.email) go('signup');
    else guardUser();
  }
  function renderGuide() {
    var G = S.guide; if (!G) return;
    var o = document.getElementById('guideOvl'); if (!o) return;
    var s = G.slides[G.i], n = G.slides.length;
    var mid = s.last
      ? '<div class="gend"><div class="gendic">' + ico('circle-check', 'var(--on-green)', 40) + '</div>' +
        '<div class="gendttl">준비 완료</div>' +
        '<div class="gendmsg">언제든 <b>설정 → 사용 가이드 다시 보기</b>에서<br>이 안내를 다시 볼 수 있습니다.</div></div>'
      : '<div class="gshot"><div class="gframe' + (s.doc ? ' gdoc' : '') + '" id="gShot"><img src="guide/' + s.img + '.jpg" alt="" draggable="false">' +
        (s.calls || []).map(guideCallHTML).join('') +
        (s.swipe ? '<div class="gswh">◀ 개체 ▶</div><div class="gswv">▲ 라벨번호 ▼</div>' : '') +
        '<div class="gzhint">' + ico('search', 'var(--on-green)', 12) + ' 탭하면 크게</div>' +
        '</div></div>';
    var dots = G.slides.map(function (x, k) { return '<div class="gdot' + (k === G.i ? ' on' : '') + '" data-k="' + k + '"></div>'; }).join('');
    var foot = s.last
      ? '<div class="gfoot">' +
          '<div class="gchk' + (G.hide ? ' on' : '') + '" id="gChk"><div class="gbox">' + (G.hide ? ico('check', 'var(--on-green)', 12) : '') + '</div>다음부터 이 안내를 보지 않기</div>' +
          '<div class="gbtns"><button class="btn gghost" id="gPrev">이전</button><button class="btn primary" id="gDone">시작하기</button></div>' +
        '</div>'
      : '<div class="gfoot"><div class="gdots">' + dots + '</div><div class="gbtns">' +
          (G.i > 0 ? '<button class="btn gghost" id="gPrev">이전</button>' : '') +
          '<button class="btn primary" id="gNext">다음</button></div></div>';

    o.innerHTML = '<div class="gcard">' +
      '<div class="ghead">' + (s.chap ? '<span class="gchip">' + esc(s.chap) + '</span>' : '') +
        '<span class="gstep">' + (G.i + 1) + ' / ' + n + '</span>' +
        '<button class="gx" id="gClose">' + ico('x', 'var(--text-secondary)', 16) + '</button></div>' +
      mid +
      '<div class="gtxt"><div class="gtitle">' + esc(s.title) + '</div><div class="gbody">' + s.body + '</div>' +
        (s.note ? '<div class="gnote">' + ico('info-circle', 'var(--green-d)', 13) + '<span>' + esc(s.note) + '</span></div>' : '') + '</div>' +
      foot + '</div>';

    if ($('gNext')) $('gNext').onclick = function () { guideGo(1); };
    if ($('gPrev')) $('gPrev').onclick = function () { guideGo(-1); };
    if ($('gChk')) $('gChk').onclick = function () { G.hide = !G.hide; renderGuide(); };
    if ($('gDone')) $('gDone').onclick = function () { closeGuide(false); kvSet('guideSeen', !!G.hide); toast(G.hide ? '가이드를 닫았습니다 · 설정에서 다시 볼 수 있어요' : '다음 실행 때 다시 안내합니다'); };
    $('gClose').onclick = function () { closeGuide(true); };
    o.querySelectorAll('.gdot').forEach(function (d) { d.onclick = function () { G.i = +d.getAttribute('data-k'); renderGuide(); }; });
    if ($('gShot')) $('gShot').onclick = function (e) {
      e.stopPropagation();
      if (G.swiped) { G.swiped = false; return; }        // 밀어서 넘긴 것이면 확대하지 않는다
      openGuideZoom('guide/' + s.img + '.jpg', s.title);
    };
    attachGuideSwipe(o.querySelector('.gcard') || o);
  }
  /* 가이드 좌우로 밀어 넘기기
   *   pointerup 만 보던 예전 방식은 휴대폰에서 동작하지 않았다. 손가락을 옆으로 밀면 브라우저가
   *   스크롤로 가로채 pointercancel 로 끝나 버려 pointerup 이 오지 않기 때문이다.
   *   그래서 touch 이벤트로 직접 받고, 가로로 움직인 것이 확실해지면 preventDefault 로 붙잡는다.
   *   (세로로 미는 것은 그대로 두어 글이 긴 장은 계속 스크롤된다)
   */
  function attachGuideSwipe(el) {
    if (!el) return;
    el.style.touchAction = 'pan-y';
    el.addEventListener('dragstart', function (e) { e.preventDefault(); });   // 그림 끌어놓기가 스와이프를 끊지 않게
    var x0 = null, y0 = null, dir = null, t0 = 0;
    function start(x, y) { x0 = x; y0 = y; dir = null; t0 = Date.now(); if (S.guide) S.guide.swiped = false; }
    function move(x, y, e) {
      if (x0 == null) return;
      var dx = x - x0, dy = y - y0;
      if (!dir && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) dir = (Math.abs(dx) > Math.abs(dy)) ? 'h' : 'v';
      if (dir === 'h' && e && e.cancelable) e.preventDefault();
    }
    function end(x, y) {
      if (x0 == null) return;
      var dx = x - x0, dy = y - y0, dt = Date.now() - t0;
      x0 = null;
      if (dir !== 'h' || dt > 900) return;
      if (Math.abs(dx) < 45 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      // 실제로 넘어갔을 때만 뒤따라 오는 클릭(확대)을 막는다 (진동은 guideGo 가 울린다)
      var moved = guideGo(dx < 0 ? 1 : -1);
      if (moved && S.guide) S.guide.swiped = true;
    }
    el.addEventListener('touchstart', function (e) { var t = e.touches[0]; if (t) start(t.clientX, t.clientY); }, { passive: true });
    el.addEventListener('touchmove', function (e) { var t = e.touches[0]; if (t) move(t.clientX, t.clientY, e); }, { passive: false });
    el.addEventListener('touchend', function (e) { var t = e.changedTouches && e.changedTouches[0]; if (t) end(t.clientX, t.clientY); }, { passive: true });
    el.addEventListener('touchcancel', function () { x0 = null; });
    // 마우스(데스크톱)에서도 끌어서 넘길 수 있게
    el.addEventListener('pointerdown', function (e) { if (e.pointerType === 'touch') return; start(e.clientX, e.clientY); });
    el.addEventListener('pointermove', function (e) { if (e.pointerType === 'touch') return; move(e.clientX, e.clientY, null); });
    el.addEventListener('pointerup', function (e) { if (e.pointerType === 'touch') return; end(e.clientX, e.clientY); });
    el.addEventListener('pointercancel', function () { x0 = null; });
  }
  // 가이드 그림 확대해서 보기 — 탭하면 커지고, ＋ / － 로 단계 조절
  var GZ_STEPS = [100, 150, 220, 320, 460];
  function openGuideZoom(src, title) {
    if (document.getElementById('gZoom')) return;
    var z = document.createElement('div');
    z.id = 'gZoom'; z.className = 'gzoom';
    z.innerHTML =
      '<div class="gzbar">' +
        '<span class="gztitle">' + esc(title || '') + '</span>' +
        '<button class="gzbtn" id="gzOut">－</button>' +
        '<span class="gzpct" id="gzPct">100%</span>' +
        '<button class="gzbtn" id="gzIn">＋</button>' +
        '<button class="gzbtn" id="gzClose">' + ico('x', 'var(--on-green)', 17) + '</button>' +
      '</div>' +
      '<div class="gzbody" id="gzBody"><img id="gzImg" src="' + src + '" alt=""></div>';
    document.body.appendChild(z);
    var step = 0, img = $('gzImg'), body = $('gzBody');
    function apply(keepCenter) {
      var before = { x: body.scrollLeft + body.clientWidth / 2, y: body.scrollTop + body.clientHeight / 2, w: img.offsetWidth || 1, h: img.offsetHeight || 1 };
      img.style.width = GZ_STEPS[step] + '%';
      $('gzPct').textContent = GZ_STEPS[step] + '%';
      if (keepCenter) requestAnimationFrame(function () {
        var rx = before.x / before.w, ry = before.y / before.h;
        body.scrollLeft = rx * img.offsetWidth - body.clientWidth / 2;
        body.scrollTop = ry * img.offsetHeight - body.clientHeight / 2;
      });
    }
    apply(false);
    $('gzIn').onclick = function () { if (step < GZ_STEPS.length - 1) { step++; apply(true); } };
    $('gzOut').onclick = function () { if (step > 0) { step--; apply(true); } };
    img.onclick = function () { step = (step + 1) % GZ_STEPS.length; apply(true); };
    $('gzClose').onclick = function () { z.remove(); };
    z.addEventListener('click', function (e) { if (e.target === z || e.target === body) z.remove(); });
  }
  function guideGo(d) {
    var G = S.guide; if (!G) return false;
    var ni = G.i + d;
    if (ni < 0 || ni >= G.slides.length) return false;    // 맨 앞·맨 뒤에서는 그대로
    G.i = ni; haptic(10); renderGuide();
    var c = document.querySelector('#guideOvl .gcard'); if (c) c.scrollTop = 0;
    return true;
  }


  /* ==========================================================
   * 과제 불러오기 — 기기에 저장한 백업에서 과제를 되살린다
   *   받을 수 있는 것: 백업 ZIP · 과제 폴더 · 모음 폴더 · 야장/라벨목록 CSV
   * ========================================================== */

  // ----- ZIP 읽기 (저장 방식 store + deflate) -----
  function u16(a, i) { return a[i] | (a[i + 1] << 8); }
  function u32(a, i) { return (a[i] | (a[i + 1] << 8) | (a[i + 2] << 16) | (a[i + 3] << 24)) >>> 0; }
  async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== 'function') throw new Error('이 브라우저는 압축 해제를 지원하지 않습니다');
    var ds = new DecompressionStream('deflate-raw');
    var buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(buf);
  }
  async function unzipEntries(u8) {
    var eocd = -1;
    for (var i = u8.length - 22; i >= 0 && i > u8.length - 66000; i--) { if (u32(u8, i) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) throw new Error('ZIP 형식이 아닙니다');
    var n = u16(u8, eocd + 10), cOff = u32(u8, eocd + 16), p = cOff, out = [];
    var dec = new TextDecoder('utf-8');
    for (var k = 0; k < n; k++) {
      if (u32(u8, p) !== 0x02014b50) break;
      var method = u16(u8, p + 10), csize = u32(u8, p + 20), usize = u32(u8, p + 24);
      var nlen = u16(u8, p + 28), elen = u16(u8, p + 30), clen = u16(u8, p + 32), lOff = u32(u8, p + 42);
      var name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      p += 46 + nlen + elen + clen;
      if (/\/$/.test(name)) continue;                              // 폴더 항목
      var lnlen = u16(u8, lOff + 26), lelen = u16(u8, lOff + 28);
      var start = lOff + 30 + lnlen + lelen;
      var raw = u8.subarray(start, start + csize);
      out.push({ path: name, name: name.split('/').pop(), method: method, raw: raw, usize: usize });
    }
    var res = [];
    for (var j = 0; j < out.length; j++) {
      var e = out[j], data;
      if (e.method === 0) data = e.raw.slice();
      else if (e.method === 8) data = await inflateRaw(e.raw);
      else continue;
      res.push({ path: e.path, name: e.name, data: data });
    }
    return res;
  }

  // ----- CSV 파싱 -----
  function parseCSV(text) {
    text = String(text || '').replace(/^﻿/, '');
    var rows = [], row = [], cur = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var c = text.charAt(i);
      if (q) {
        if (c === '"') { if (text.charAt(i + 1) === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else if (c !== '\r') cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(function (r) { return r.join('').trim() !== ''; });
  }
  function csvObjects(text) {
    var rows = parseCSV(text);
    if (rows.length < 2) return null;
    var head = rows[0].map(function (h) { return h.trim(); });
    return rows.slice(1).map(function (r) {
      var o = {}; head.forEach(function (h, i) { o[h] = (r[i] == null ? '' : String(r[i]).trim()); }); return o;
    });
  }
  function pick(o) { for (var i = 1; i < arguments.length; i++) { var k = arguments[i]; if (o[k] != null && o[k] !== '') return o[k]; } return ''; }
  function csvKind(text) {
    var first = String(text || '').replace(/^﻿/, '').split(/\r?\n/)[0] || '';
    if (first.indexOf('형질') >= 0 && first.indexOf('값') >= 0) return 'obs';
    if (first.indexOf('라벨번호') >= 0 && (first.indexOf('개체수') >= 0 || first.indexOf('과제명') >= 0)) return 'lines';
    return '';
  }

  // ----- 경로에서 모음/과제 이름 뽑기 -----
  function importWhere(path, fileName) {
    var segs = String(path || fileName).split('/').filter(Boolean);
    segs.pop();                                                        // 파일명 제거
    segs = segs.filter(function (x) { return x !== BK_ROOT && x !== '사진'; });
    if (segs.length >= 2) return { group: segs[segs.length - 2], proj: segs[segs.length - 1] };
    if (segs.length === 1) return { group: '', proj: segs[0] };
    // 평면 파일명: CropMemo_[모음_]과제_(야장|라벨목록|사진)_…
    var m = fileName.match(/^CropMemo_(.+?)_(야장|라벨목록|사진)_/);
    if (m) return { group: '', proj: m[1], flat: true };
    var base = fileName.replace(/\.[^.]+$/, '');
    var m2 = base.match(/^(.+?)_(야장|라벨목록)(\([^)]*\))?_\d{4}-\d{2}-\d{2}$/)   // 야장(사용자 조사용)_일자 …
          || base.match(/^(.+)_(야장|라벨목록)_/);                        // 기기 백업 파일명
    if (m2) return { group: '', proj: m2[1] };
    var m3 = base.match(/^(.+)_[^_]*-[^_]*_\d{4}-\d{2}-\d{2}$/);        // 내보내기 파일명(과제명_처음라벨-마지막라벨_일자)
    if (m3) return { group: '', proj: m3[1] };
    var m4 = base.match(/^(.+)_\d{4}-\d{2}-\d{2}$/);
    return { group: '', proj: m4 ? m4[1] : base };
  }


  /* ==========================================================
   * 엑셀(.xlsx) 불러오기
   *   · 앱이 내보낸 '야장(사용자 조사용).xlsx' — 5행 제목행 + G열부터 형질(단위, 조사일) 가로 표
   *     → 야장 CSV와 같은 롱포맷(한 줄 = 개체 하나의 형질 하나)으로 펴서 읽는다.
   *   · 그 밖의 표 — 첫 줄이 제목행인 라벨목록/야장 표를 그대로 읽는다.
   *   읽기는 이미 들어 있는 xlsx.min.js(SheetJS)를 쓴다. 오프라인에서도 캐시로 동작한다.
   * ========================================================== */
  function xlsxReady() { return new Promise(function (res) { ensureXLSX(res); }); }
  async function xlsxSheetRows(u8) {
    var ok = await xlsxReady();
    if (!ok || typeof XLSX === 'undefined') throw new Error('엑셀을 읽는 기능을 불러오지 못했습니다');
    var wb = XLSX.read(u8, { type: 'array' });
    return (wb.SheetNames || []).map(function (n) {
      var ws = wb.Sheets[n];
      return { name: n, rows: ws ? XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, raw: false, defval: '' }) : [] };
    });
  }
  function cellTxt(v) { return String(v == null ? '' : v).trim(); }
  // 형질 머리글 '과장(mm, 8/8)' · '노균병(1~9, 6/20)' · '과형(8/8)' · '비고' 를 뜯는다
  function xlsxTraitHead(head) {
    var h = cellTxt(head); if (!h) return null;
    var m = h.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    if (!m) return { name: h, unit: '', date: '', kind: '' };
    var name = m[1].trim() || h, inside = m[2], unit = '', date = '';
    var parts = inside.split(',');
    if (parts.length >= 2) { unit = parts[0].trim(); date = parts.slice(1).join(',').trim(); }
    else if (looksLikeDate(inside)) date = inside.trim();
    else unit = inside.trim();
    var meta = xlsxUnitKind(unit);
    return { name: name, unit: meta.unit, date: date, kind: meta.kind };
  }
  function looksLikeDate(v) {
    var t = cellTxt(v);
    return /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(t) || /^\d{1,2}[-/.]\d{1,2}$/.test(t);
  }
  // 단위 자리에 적힌 값으로 형질 종류를 되살린다 (내보낼 때 쓴 규칙의 반대)
  function xlsxUnitKind(unit) {
    var u = cellTxt(unit);
    if (!u) return { unit: '', kind: '' };
    if (u === '%') return { unit: '%', kind: '비율(%)' };
    if (u === '개') return { unit: '개', kind: '카운터' };
    if (/^\d+\s*~\s*\d+$/.test(u)) return { unit: '', kind: '등급' };                       // 1~9
    if (/^[^\s/]{1,6}(\/[^\s/]{1,6}){1,6}$/.test(u)) return { unit: '', kind: '등급' };      // R/IR/S
    return { unit: u, kind: '' };
  }
  // 시트 한 장 → { kind:'obs'|'lines'|'', objs:[…], proj:'' }
  function xlsxSheetToRows(rows) {
    if (!rows || !rows.length) return null;
    // 1) 앱이 만든 야장(사용자 조사용) — 'No.' 로 시작하고 라벨번호·개체가 있는 제목행을 찾는다
    var hr = -1;
    for (var i = 0; i < Math.min(rows.length, 15); i++) {
      var r = rows[i] || [];
      if (cellTxt(r[0]) === 'No.' && r.some(function (c) { return cellTxt(c) === '라벨번호'; })
          && r.some(function (c) { return cellTxt(c) === '개체'; })) { hr = i; break; }
    }
    if (hr >= 0) {
      var head = rows[hr] || [];
      var col = {};
      ['No.', '라벨번호', '품종명/Pedigree', '세대', '반복', '개체'].forEach(function (k) {
        for (var c = 0; c < head.length; c++) if (cellTxt(head[c]) === k) { col[k] = c; break; }
      });
      if (col['라벨번호'] == null) return null;
      var first = Math.max.apply(null, [0].concat(Object.keys(col).map(function (k) { return col[k]; }))) + 1;
      var traits = [];
      for (var c2 = first; c2 < head.length; c2++) {
        var t = xlsxTraitHead(head[c2]); if (t && t.name) traits.push({ c: c2, t: t });
      }
      var objs = [], no = 0, lineMap = {}, lineOrder = [];
      for (var rI = hr + 1; rI < rows.length; rI++) {
        var row = rows[rI] || [], label = cellTxt(row[col['라벨번호']]);
        if (!label) continue;
        var base = {
          '라벨번호': label,
          '품종명/Pedigree': col['품종명/Pedigree'] != null ? cellTxt(row[col['품종명/Pedigree']]) : '',
          '세대': col['세대'] != null ? cellTxt(row[col['세대']]) : '',
          '반복': col['반복'] != null ? cellTxt(row[col['반복']]) : '',
          '개체': col['개체'] != null ? cellTxt(row[col['개체']]) : '1'
        };
        // 값이 비어 있는 개체 줄도 세어 둔다 — 라벨별 개체수를 그대로 살리기 위해
        var lk = base['세대'] + '|' + label + '|' + base['반복'];
        if (!lineMap[lk]) { lineMap[lk] = { '라벨번호': label, '품종명/Pedigree': base['품종명/Pedigree'], '세대': base['세대'], '반복': base['반복'], '개체수': 0 }; lineOrder.push(lk); }
        var ivN = parseInt(base['개체'], 10) || 1;
        if (ivN > lineMap[lk]['개체수']) lineMap[lk]['개체수'] = ivN;
        for (var ti = 0; ti < traits.length; ti++) {
          var v = cellTxt(row[traits[ti].c]); if (v === '') continue;
          var tt = traits[ti].t;
          objs.push({
            'No.': String(++no), '라벨번호': base['라벨번호'], '품종명/Pedigree': base['품종명/Pedigree'],
            '세대': base['세대'], '반복': base['반복'], '개체': base['개체'],
            '조사일': tt.date, '형질': tt.name, '값': v, '단위': tt.unit,
            '형질 수집형태': tt.kind, '조합, 계통 선발': '', '개체 선발': ''
          });
        }
      }
      // A1/A2 머리말에서 과제명 (A1 '과제 목표' 오른쪽 칸)
      var proj = '';
      for (var hi = 0; hi < hr; hi++) {
        var hrow = rows[hi] || [];
        if (cellTxt(hrow[0]) === '과제 목표') { proj = cellTxt(hrow[1]); break; }
      }
      var parts = [];
      if (lineOrder.length) {
        parts.push({ kind: 'lines', proj: proj, objs: lineOrder.map(function (k) { var l = lineMap[k]; l['개체수'] = String(l['개체수'] || 1); return l; }) });
      }
      if (objs.length) parts.push({ kind: 'obs', objs: objs, proj: proj });
      return parts.length ? parts : null;
    }
    // 2) 그 밖의 표 — 첫 줄을 제목행으로 보고 그대로 읽는다 (라벨목록 · 롱포맷 야장)
    var hIdx = -1;
    for (var k2 = 0; k2 < Math.min(rows.length, 10); k2++) {
      var line = (rows[k2] || []).map(cellTxt).join(',');
      if (csvKind(line)) { hIdx = k2; break; }
    }
    if (hIdx < 0) return null;
    var head2 = (rows[hIdx] || []).map(cellTxt);
    var kind2 = csvKind(head2.join(','));
    var out = [];
    for (var r2 = hIdx + 1; r2 < rows.length; r2++) {
      var rr = rows[r2] || [], o = {}, any = false;
      head2.forEach(function (h, ci) { if (!h) return; o[h] = cellTxt(rr[ci]); if (o[h] !== '') any = true; });
      if (any) out.push(o);
    }
    return out.length ? [{ kind: kind2, objs: out, proj: '' }] : null;
  }
  // 엑셀 파일 한 개 → 시트별로 읽은 결과 목록
  async function xlsxImportParts(u8) {
    var sheets = await xlsxSheetRows(u8), parts = [];
    for (var i = 0; i < sheets.length; i++) {
      var got = null;
      try { got = xlsxSheetToRows(sheets[i].rows); } catch (e) { got = null; }
      if (got) got.forEach(function (g2) { g2.sheet = sheets[i].name; parts.push(g2); });
    }
    return parts;
  }

  // ----- 파일들을 과제별로 묶어 불러올 계획을 만든다 -----
  async function buildImportPlan(entries, onStep) {
    var dec = new TextDecoder('utf-8'), byKey = {}, order = [];
    function slot(w) {
      var key = (w.group || '') + '||' + w.proj;
      if (!byKey[key]) { byKey[key] = { group: w.group || '', proj: w.proj, lineRows: null, obsRows: [], photos: [], flat: !!w.flat }; order.push(key); }
      return byKey[key];
    }
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i], nm = e.name || '';
      if (onStep && i % 10 === 0) onStep('파일 읽는 중 ' + (i + 1) + '/' + entries.length, 0.1 + (i / entries.length) * 0.5);
      if (/\.csv$/i.test(nm)) {
        var text = dec.decode(e.data), kind = csvKind(text);
        if (!kind) continue;
        var w = importWhere(e.path, nm), sl = slot(w), objs = csvObjects(text);
        if (!objs) continue;
        if (kind === 'lines') { sl.lineRows = objs; if (objs[0] && objs[0]['과제명']) sl.projFromCsv = objs[0]['과제명']; }
        else sl.obsRows = sl.obsRows.concat(objs);
      } else if (/\.(jpe?g|png)$/i.test(nm)) {
        var w2 = importWhere(e.path, nm), sl2 = slot(w2);
        sl2.photos.push({ name: nm, data: e.data });
      }
    }
    // 엑셀(.xlsx) — CSV 를 먼저 다 읽은 뒤에 본다.
    // 백업 ZIP 에는 같은 과제의 CSV 와 엑셀이 함께 들어 있으므로, 이미 CSV 로 읽은 과제는 건너뛴다.
    var xls = entries.filter(function (x) { return /\.xlsx$/i.test(x.name || ''); });
    for (var xi = 0; xi < xls.length; xi++) {
      var xe = xls[xi];
      if (onStep) onStep('엑셀 읽는 중 ' + (xi + 1) + '/' + xls.length + '\n' + (xe.name || ''), 0.55);
      await bkYield();
      var parts = [];
      try { parts = await xlsxImportParts(xe.data); } catch (err) { parts = []; }
      for (var pj = 0; pj < parts.length; pj++) {
        var pt = parts[pj];
        var wx = importWhere(xe.path, xe.name);
        if (pt.proj) {
          var gx = wx.group;
          // 파일명이 '모음_과제명_야장(…)' 이면 앞부분을 모음 폴더로 되살린다
          if (!gx && wx.proj !== pt.proj && wx.proj.length > pt.proj.length &&
              wx.proj.slice(-(pt.proj.length + 1)) === '_' + pt.proj) gx = wx.proj.slice(0, wx.proj.length - pt.proj.length - 1);
          wx = { group: gx, proj: pt.proj };                            // 엑셀 A1 옆 칸의 과제명을 우선
        }
        var slx = slot(wx);
        if (pt.kind === 'lines') { if (!slx.lineRows) { slx.lineRows = pt.objs; if (pt.objs[0] && pt.objs[0]['과제명']) slx.projFromCsv = pt.objs[0]['과제명']; } }
        else if (pt.kind === 'obs') { if (!slx.obsRows.length) slx.obsRows = pt.objs; }
      }
    }
    // 평면 파일명에서 모음_과제 를 분리 (라벨목록 CSV의 과제명 열이 있으면 그걸로)
    var plan = order.map(function (k) { return byKey[k]; }).filter(function (s) { return s.lineRows || s.obsRows.length || s.photos.length; });
    plan.forEach(function (s) {
      if (s.flat && s.projFromCsv && s.proj !== s.projFromCsv && s.proj.indexOf('_' + s.projFromCsv) > 0) {
        s.group = s.proj.slice(0, s.proj.length - s.projFromCsv.length - 1);
        s.proj = s.projFromCsv;
      } else if (s.projFromCsv) s.proj = s.projFromCsv;
    });
    // 같은 (모음,과제) 끼리 합치기
    var merged = {}, out = [];
    plan.forEach(function (s) {
      var k = s.group + '||' + s.proj;
      if (!merged[k]) { merged[k] = s; out.push(s); return; }
      var m = merged[k];
      if (!m.lineRows) m.lineRows = s.lineRows;
      m.obsRows = m.obsRows.concat(s.obsRows);
      m.photos = m.photos.concat(s.photos);
    });
    out.forEach(function (s) {
      var labels = {};
      (s.lineRows || []).forEach(function (r) { labels[pick(r, '라벨번호')] = 1; });
      s.obsRows.forEach(function (r) { labels[pick(r, '라벨번호')] = 1; });
      delete labels[''];
      var gcp = guessCrop(s.proj) || guessCrop(s.group);
      s.crop = gcp ? gcp.name : '미분류';
      s.nLabels = Object.keys(labels).length;
      s.nObs = s.obsRows.length;
      s.nPhotos = s.photos.length;
    });
    return out.filter(function (s) { return s.nLabels || s.nPhotos; });
  }

  // ----- 과제명에서 작물 알아내기 -----
  //   '26년 고추 탄저병 시험' → 고추 · 기본 작물 6종과 이미 쓰고 있는 작물명 중에서 찾는다
  function cropCandidates() {
    var out = WIZ_CROPS.map(function (c) { return { name: c.name, color: c.color }; });
    S.gens.forEach(function (g) {
      if (g.crop && g.crop !== '미분류' && !out.some(function (o) { return o.name === g.crop; })) out.push({ name: g.crop, color: g.color || 'var(--green)' });
    });
    return out.sort(function (a, b) { return b.name.length - a.name.length; });   // 긴 이름부터 (얼갈이배추 > 배추)
  }
  function guessCrop(text) {
    var txt = String(text || ''); if (!txt) return null;
    var list = cropCandidates(), han = /[가-힣]/;
    for (var i = 0; i < list.length; i++) {
      var c = list[i], k = txt.indexOf(c.name);
      if (k < 0) continue;
      if (c.name.length >= 2) return c;
      // '무' 같은 한 글자 작물은 앞뒤가 한글이면 다른 낱말의 일부로 보고 넘어간다 (무름병 등)
      var prev = k > 0 ? txt.charAt(k - 1) : '', next = txt.charAt(k + c.name.length) || '';
      if (!han.test(prev) && !han.test(next)) return c;
    }
    return null;
  }

  // ----- 계획대로 과제를 만든다 -----
  function inferTraitType(vals, unit) {
    var u = (unit || '').trim();
    if (u === '%') return { type: 'ratio', unit: '%' };
    if (u === '개') return { type: 'counter' };
    var nOk = 0, nDate = 0, n = 0;
    vals.forEach(function (v) {
      v = String(v == null ? '' : v).trim(); if (!v) return;
      n++;
      if (/^-?\d+(\.\d+)?$/.test(v)) nOk++;
      // 21.3 같은 소수를 날짜로 잘못 보지 않도록 구분자는 - / 만 인정한다
      else if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(v) || /^\d{1,2}[-/]\d{1,2}$/.test(v)) nDate++;
    });
    if (!n) return { type: 'text' };
    if (nOk / n > 0.8) return { type: 'numeric', unit: u };     // 수치를 먼저 본다
    if (nDate / n > 0.8) return { type: 'date' };
    return { type: 'text' };
  }
  function uniqName(name) {
    var names = {}; S.gens.forEach(function (g) { names[g.projName] = 1; });
    if (!names[name]) return name;
    var i = 2, n2 = name + ' (불러옴)';
    while (names[n2]) n2 = name + ' (불러옴 ' + (i++) + ')';
    return n2;
  }
  async function applyImportPlan(plan, onStep) {
    var base = Date.now(), madeProj = 0, madeGen = 0, madeObs = 0, madePhoto = 0, newFolders = {};
    for (var pi = 0; pi < plan.length; pi++) {
      var s = plan[pi];
      if (onStep) onStep('과제 만드는 중 ' + (pi + 1) + '/' + plan.length + '\n' + s.proj, 0.6 + (pi / plan.length) * 0.35);
      await bkYield();
      var projName = uniqName(s.proj), projId = 'P' + base + '_' + pi;
      var gc = guessCrop(s.proj) || guessCrop(s.group);            // 과제명 → 없으면 모음 폴더명에서
      var cropName = gc ? gc.name : '미분류', cropColor = gc ? gc.color : 'var(--text-muted)';

      // 1) 형질 — 야장 CSV의 형질명·단위에서
      var traitOrder = [], traitVals = {}, traitUnit = {}, traitDates = {}, traitKind = {};
      s.obsRows.forEach(function (r) {
        var tn = pick(r, '형질'); if (!tn) return;
        if (!traitVals[tn]) { traitVals[tn] = []; traitOrder.push(tn); traitDates[tn] = {}; }
        traitVals[tn].push(pick(r, '값'));
        if (!traitUnit[tn]) traitUnit[tn] = pick(r, '단위');
        if (!traitKind[tn]) traitKind[tn] = traitTypeFromLabel(pick(r, '형질 수집형태', '수집형태', '형질형태'));
        var d = pick(r, '조사일'); if (d) traitDates[tn][d] = 1;
      });
      var traits = traitOrder.map(function (tn, ti) {
        var t = { id: 't' + (ti + 1), name: tn };
        var kind = traitKind[tn];                       // CSV의 '형질 수집형태' 열이 있으면 그대로 따른다
        if (kind) {
          t.type = kind;
          if (kind === 'numeric') { var u = (traitUnit[tn] || '').trim(); if (u) t.unit = u; }
        } else {
          var inf = inferTraitType(traitVals[tn], traitUnit[tn]);   // 없으면 값에서 추정
          t.type = inf.type; if (inf.unit) t.unit = inf.unit;
        }
        // 등급·항목형은 실제로 쓰인 값에서 척도·항목을 되살린다
        if (t.type === 'rating') {
          var nums = {}, txts = {};
          traitVals[tn].forEach(function (v) {
            v = String(v == null ? '' : v).trim(); if (!v || v === UNREADABLE) return;
            if (/^-?\d+(\.\d+)?$/.test(v)) nums[+v] = 1; else txts[v] = 1;
          });
          var nk = Object.keys(nums).map(Number).sort(function (a2, b2) { return a2 - b2; });
          var tk = Object.keys(txts);
          // 쓰인 값만으로는 척도가 비어 보이므로, 흔한 척도에 들어맞으면 그 척도로 되살린다
          function within(arr, allowed) { return arr.length && arr.every(function (v) { return allowed.indexOf(v) >= 0; }); }
          var full19 = [1, 2, 3, 4, 5, 6, 7, 8, 9], odd19 = [1, 3, 5, 7, 9], one5 = [1, 2, 3, 4, 5];
          if (within(nk, odd19)) nk = odd19.slice();
          else if (within(nk, one5)) nk = one5.slice();
          else if (within(nk, full19)) nk = full19.slice();
          t.scale = withUnreadable(nk.length ? nk : (tk.length ? tk : [1, 3, 5, 7, 9]));
        } else if (t.type === 'categorical') {
          var opts = [];
          traitVals[tn].forEach(function (v) { v = String(v == null ? '' : v).trim(); if (v && opts.indexOf(v) < 0) opts.push(v); });
          t.options = opts.length ? opts : ['항목1', '항목2', '항목3'];
        }
        normalizeUnit(t);
        t.series = true;                     // 모든 형질은 조사일별로 저장한다
        return t;
      });
      if (!traits.length) traits = [{ id: 't1', name: '초장', type: 'numeric', unit: 'cm', series: true }];
      var traitIdByName = {}; traits.forEach(function (t) { traitIdByName[t.name] = t.id; });

      // 2) 라벨 — 라벨목록 CSV 우선, 없으면 야장에서 뽑는다
      var lineDefs = [], seen = {};
      function addLine(gen, label, ped, rep, block, zone, indiv, sel) {
        var k = (gen || '') + '|' + label + '|' + (rep || '');
        if (seen[k] || !label) return; seen[k] = 1;
        lineDefs.push({ gen: (gen || 'F#'), label: label, pedigree: ped || '', rep: rep || '', block: block || '', zone: zone || '', indivTotal: Math.max(1, +indiv || 10), selected: sel === 'Y' });
      }
      (s.lineRows || []).forEach(function (r) {
        addLine(pick(r, '세대'), pick(r, '라벨번호'), pick(r, '품종명/Pedigree', '품종명', 'Pedigree'), pick(r, '반복'), pick(r, '블록'), pick(r, '구역'), pick(r, '개체수'), pick(r, '조합, 계통 선발', '계통 선발', '선발'));
      });
      var maxIndiv = {};
      s.obsRows.forEach(function (r) {
        var lb = pick(r, '라벨번호'), gn = pick(r, '세대'), rp = pick(r, '반복');
        addLine(gn, lb, pick(r, '품종명/Pedigree', '품종명'), rp, '', '', 0, pick(r, '조합, 계통 선발'));
        var k = (gn || '') + '|' + lb + '|' + (rp || ''), iv = +pick(r, '개체') || 1;
        if (!maxIndiv[k] || maxIndiv[k] < iv) maxIndiv[k] = iv;
      });
      lineDefs.forEach(function (l) {
        var k = (l.gen || '') + '|' + l.label + '|' + (l.rep || '');
        if (maxIndiv[k] && maxIndiv[k] > l.indivTotal) l.indivTotal = maxIndiv[k];
      });
      if (!lineDefs.length) continue;

      // 3) 세대별로 gen 만들기
      var byGenLabel = {}, genOrder = [];
      lineDefs.forEach(function (l) { var gl = l.gen || 'F#'; if (!byGenLabel[gl]) { byGenLabel[gl] = []; genOrder.push(gl); } byGenLabel[gl].push(l); });
      genOrder.sort(function (a, b) { return byGen(a, b); });
      var dates = {}; s.obsRows.forEach(function (r) { var d = pick(r, '조사일'); if (d) dates[d] = 1; });
      var dlist = Object.keys(dates); if (!dlist.length) dlist = [todayStr()];
      var lineKeyToId = {}, newGens = [];
      genOrder.forEach(function (gl, gi) {
        var gid = 'G' + base + '_' + pi + '_' + gi;
        var lines = byGenLabel[gl].map(function (l, li) {
          var id = 'L' + String(li + 1).padStart(3, '0');
          lineKeyToId[(l.gen || '') + '|' + l.label + '|' + (l.rep || '')] = { gid: gid, id: id };
          return { id: id, label: l.label, pedigree: l.pedigree, rep: l.rep, block: l.block, zone: l.zone, row: Math.floor(li / 10) + 1, col: (li % 10) + 1, indivTotal: l.indivTotal, selected: !!l.selected };
        });
        newGens.push({ id: gid, projId: projId, projName: projName, crop: cropName, color: cropColor, label: gl, prefix: (lines[0] && String(lines[0].label).split('-')[0]) || '', surveyDates: dlist.slice(), traits: JSON.parse(JSON.stringify(traits)), lines: lines });
        madeGen++;
      });
      S.gens = S.gens.concat(newGens);
      madeProj++;

      // 4) 조사값
      var st = os('obs', 'readwrite');
      s.obsRows.forEach(function (r) {
        var lb = pick(r, '라벨번호'), gn = pick(r, '세대'), rp = pick(r, '반복');
        var ref = lineKeyToId[(gn || '') + '|' + lb + '|' + (rp || '')] || lineKeyToId[(gn || 'F#') + '|' + lb + '|' + (rp || '')];
        if (!ref) return;
        var tn = pick(r, '형질'), tid = traitIdByName[tn]; if (!tid) return;
        var t = null; traits.forEach(function (x) { if (x.id === tid) t = x; });
        var iv = +pick(r, '개체') || 1, d = pick(r, '조사일') || dlist[dlist.length - 1];
        var raw = pick(r, '값'); if (raw === '' || raw === '(그림)') return;
        var val = (t && (t.type === 'numeric' || t.type === 'ratio' || t.type === 'counter') && /^-?\d+(\.\d+)?$/.test(raw)) ? +raw : raw;
        var key = ref.gid + ':' + ref.id + ':' + iv + ':' + tid + '@' + d;
        st.put({ k: key, genId: ref.gid, lineId: ref.id, indiv: iv, traitId: tid, value: val, date: d, ser: true, updatedAt: Date.now(), synced: 0, dirty: 1 });
        madeObs++;
        if (pick(r, '개체 선발') === 'Y') S.indivSel[ref.id + ':' + iv] = true;
      });

      // 5) 사진 — 파일명 …_라벨번호_개체번호_형질_일자.jpg
      for (var qi = 0; qi < s.photos.length; qi++) {
        var ph = s.photos[qi], parts = ph.name.replace(/\.[^.]+$/, '').split('_');
        if (parts.length < 4) continue;
        var pTrait = parts[parts.length - 2], pIndiv = +parts[parts.length - 3] || 1, pLabel = parts[parts.length - 4];
        var pdm = String(parts[parts.length - 1] || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        var pTs = pdm ? new Date(+pdm[1], +pdm[2] - 1, +pdm[3], 12, 0).getTime() : Date.now();
        var pDate = pdm ? ((+pdm[2]) + '/' + (+pdm[3])) : '';
        var ref2 = null;
        Object.keys(lineKeyToId).forEach(function (k) { if (!ref2 && k.split('|')[1] === pLabel) ref2 = lineKeyToId[k]; });
        if (!ref2) continue;
        var b64 = '';
        try {
          var chunk = 0x8000, strs = [];
          for (var o = 0; o < ph.data.length; o += chunk) strs.push(String.fromCharCode.apply(null, ph.data.subarray(o, o + chunk)));
          b64 = btoa(strs.join(''));
        } catch (e) { continue; }
        await photoPut({ id: 'IMP' + base + '_' + pi + '_' + qi, genId: ref2.gid, lineId: ref2.id, indiv: pIndiv, traitName: pTrait, orig: 'data:image/jpeg;base64,' + b64, date: pDate, createdAt: pTs });
        madePhoto++;
      }

      // 6) 모음 폴더
      if (s.group) {
        var f = null; folders().forEach(function (x) { if (x.name === s.group) f = x; });
        if (!f) { f = { id: 'F' + base + '_' + pi, name: s.group, ids: [] }; folders().push(f); newFolders[f.id] = 1; }
        if (f.ids.indexOf(projId) < 0) f.ids.push(projId);
      }
    }
    await kvSet('gens', S.gens);
    await kvSet('indivSel', S.indivSel);
    cleanFolders(); await saveFolders();
    await loadVals();
    return { projects: madeProj, gens: madeGen, obs: madeObs, photos: madePhoto };
  }

  // ----- 파일 모으기 -----
  async function entriesFromFileList(fileList, onStep) {
    var out = [];
    for (var i = 0; i < fileList.length; i++) {
      var f = fileList[i];
      if (onStep) onStep('파일 여는 중 ' + (i + 1) + '/' + fileList.length, 0.05);
      var buf = new Uint8Array(await f.arrayBuffer());
      var rel = f.webkitRelativePath || f.name;
      if (/\.zip$/i.test(f.name)) {
        try { out = out.concat(await unzipEntries(buf)); }
        catch (e) { throw new Error(f.name + ' — ' + (e.message || 'ZIP을 열 수 없습니다')); }
      } else out.push({ path: rel, name: f.name, data: buf });
    }
    return out;
  }
  async function entriesFromDir(dir, prefix, out, onStep) {
    out = out || []; prefix = prefix || dir.name || '';
    for await (var [nm, h] of dir.entries()) {
      if (h.kind === 'directory') await entriesFromDir(h, prefix + '/' + nm, out, onStep);
      else {
        var f = await h.getFile();
        if (!/\.(csv|xlsx|jpe?g|png|zip)$/i.test(nm)) continue;
        var buf = new Uint8Array(await f.arrayBuffer());
        if (/\.zip$/i.test(nm)) { try { out.push.apply(out, await unzipEntries(buf)); } catch (e) {} }
        else out.push({ path: prefix + '/' + nm, name: nm, data: buf });
        if (onStep && out.length % 10 === 0) onStep('파일 읽는 중 ' + out.length + '개', 0.1);
      }
    }
    return out;
  }

  // ----- 화면 -----
  function importPopup() {
    var canDir = fsaSupported();
    openOverlay(
      '<div class="ovl-title">' + ico('database-import', 'var(--green-d)', 18) + ' 과제 불러오기</div>' +
      '<div class="ovl-msg">기기에 저장해 둔 백업에서 과제를 되살립니다.<br>' +
        '<b>백업 ZIP · 과제 폴더 · 모음 폴더 · 야장/라벨목록 CSV · Excel 야장</b> 중 하나를 고르세요.</div>' +
      '<div style="margin-top:12px;display:flex;flex-direction:column;gap:8px">' +
        '<button class="btn primary" id="imFile" style="height:50px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('file-upload', 'var(--on-green)', 18) + ' 파일 선택 (ZIP · CSV · Excel)</button>' +
        (canDir ? '<button class="btn" id="imDir" style="height:50px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('folder', 'var(--text-primary)', 18) + ' 폴더 선택 (과제 · 모음 폴더)</button>' : '') +
      '</div>' +
      '<input type="file" id="imInput" accept=".zip,.csv,.xlsx,.jpg,.jpeg,.png" multiple style="display:none">' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:10px;line-height:1.6">불러온 과제는 <b>새 과제로 추가</b>됩니다. 지금 있는 과제는 지워지지 않습니다.</div>' +
      '<div class="ovl-btns"><button class="btn" id="imCancel">취소</button></div>'
    );
    $('imCancel').onclick = closeOverlay;
    $('imFile').onclick = function () { $('imInput').click(); };
    $('imInput').onchange = function () {
      var fl = this.files; if (!fl || !fl.length) return;
      closeOverlay(); runImport(function (onStep) { return entriesFromFileList(fl, onStep); });
    };
    if ($('imDir')) $('imDir').onclick = async function () {
      var dh = null;
      try { dh = await window.showDirectoryPicker({ id: 'cmpro-import', mode: 'read', startIn: 'downloads' }); }
      catch (e) { return; }
      closeOverlay(); runImport(function (onStep) { return entriesFromDir(dh, dh.name, [], onStep); });
    };
  }

  function importProgress(msg) {
    backupProgress(msg, { title: '과제 불러오기', icon: 'database-import', curLabel: '지금 읽는 중',
      foot: '앱을 닫지 마세요 · 다 읽으면 과제 목록에 나타납니다', frac: true, noCells: true, noStop: true });
  }
  function importProgressOld(msg) {
    var o = openOverlay(
      '<div class="ovl-title">' + ico('database-import', 'var(--green-d)', 18) + ' 과제 불러오기</div>' +
      '<div class="ovl-msg" id="bkMsg" style="white-space:pre-line;min-height:38px">' + esc(msg) + '</div>' +
      '<div style="height:8px;border-radius:6px;background:var(--surface-1);overflow:hidden;margin-top:12px"><div id="bkBar" style="height:100%;width:4%;background:var(--green);transition:width .25s"></div></div>'
    );
    o.classList.add('lock');
  }

  async function runImport(collect) {
    importProgress('파일을 읽는 중…');
    await bkYield();
    var entries, plan;
    try {
      entries = await collect(bkStep);
      if (!entries.length) { closeOverlay(); toast('읽을 수 있는 파일이 없습니다'); return; }
      plan = await buildImportPlan(entries, bkStep);
    } catch (e) {
      closeOverlay(); toast('불러오기 실패 · ' + ((e && e.message) || '파일을 읽을 수 없습니다')); return;
    }
    if (!plan.length) { closeOverlay(); toast('과제로 읽을 수 있는 자료가 없습니다 · CSV가 들어 있는지 확인하세요'); return; }
    closeOverlay();
    var rows = plan.slice(0, 6).map(function (s) {
      return '<div style="display:flex;gap:6px;align-items:flex-start;font-size:12px;margin-top:6px">' + ico(s.group ? 'folder' : 'clipboard-list', 'var(--green)', 13) +
        '<div style="flex:1;min-width:0"><div style="font-weight:600;word-break:break-all">' + (s.group ? esc(s.group) + ' / ' : '') + esc(s.proj) + '</div>' +
        '<div style="color:var(--text-muted);font-size:11px">' + esc(s.crop || '미분류') + ' · 라벨 ' + s.nLabels + ' · 조사값 ' + s.nObs + ' · 사진 ' + s.nPhotos + '</div></div></div>';
    }).join('') + (plan.length > 6 ? '<div style="font-size:11px;color:var(--text-muted);margin-top:6px">… 외 ' + (plan.length - 6) + '개</div>' : '');
    openOverlay(
      '<div class="ovl-title">' + ico('database-import', 'var(--green-d)', 18) + ' 불러올 과제 ' + plan.length + '개</div>' +
      '<div style="margin-top:8px;padding:10px 11px;border-radius:10px;background:var(--surface-1);max-height:190px;overflow:auto">' + rows + '</div>' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:10px;line-height:1.6">새 과제로 추가됩니다. 형질은 CSV의 <b>형질 수집형태</b> 열을 그대로 따르고, 그 열이 없는 파일(엑셀 포함)은 값과 단위에서 추정합니다. 등급 척도·항목 목록은 실제로 쓰인 값에서 되살리니 불러온 뒤 <b>과제 수정 → 형질 편집</b>에서 확인해 주세요.</div>' +
      '<div class="ovl-btns"><button class="btn" id="ipCancel">취소</button><button class="btn primary" id="ipOk">불러오기</button></div>'
    );
    $('ipCancel').onclick = closeOverlay;
    $('ipOk').onclick = async function () {
      closeOverlay(); importProgress('과제를 만드는 중…'); await bkYield();
      try {
        var r = await applyImportPlan(plan, bkStep);
        closeOverlay();
        toast('불러오기 완료 · 과제 ' + r.projects + '개 · 조사값 ' + r.obs + '건' + (r.photos ? ' · 사진 ' + r.photos + '장' : ''));
        S.genIdx = 0; await updatePending(); renderHome();
      } catch (e) {
        closeOverlay(); toast('불러오기 실패 · ' + ((e && e.message) || '자료를 만들 수 없습니다'));
      }
    };
  }


  /* ==========================================================
   * 사용자 등록 · 상태 확인
   *   구글 시트(Users 탭)에 이메일·사용자명·상태(ACTIVE/BLOCKED)를 두고,
   *   앱을 열 때 상태를 확인해 차단된 사용자는 화면을 덮어 막는다.
   *   오프라인이거나 서버에 닿지 못하면 '승인'으로 보고 그대로 진행한다.
   * ========================================================== */
  // ↓↓↓ Apps Script(사용자 관리) 웹앱 /exec 주소를 여기에 붙여 넣으세요 ↓↓↓
  var USER_API = 'https://script.google.com/macros/s/AKfycbxAUwpEu5-ngPRq88jf-WPV8D2Kt163kxDQvpTs3AqUAQa6BFuWzK0rpldnJNarEwY/exec';
  // ↑↑↑ 비워 두면 등록만 기기에 저장되고 상태 확인은 건너뜁니다 ↑↑↑

  function userApi() { return (USER_API || (S.settings && S.settings.userUrl) || '').trim(); }
  function postUser(payload) {
    var url = userApi(); if (!url) return Promise.reject(new Error('no-url'));
    return fetchT(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json(); });
  }
  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim()); }

  // ----- 등록 화면 -----
  /* 로그인(사용자 등록) 첫 화면 배경.
     앱을 열 때 index.html 이 골라 둔 것(window.CM_BG)을 그대로 쓴다 — 시작 화면과 같은 그림이다.
     그림을 더 넣으려면 index.html 의 목록에 한 줄 추가하고 login/ 폴더에 파일을 둔다. */
  function loginBgHtml() {
    var b = window.CM_BG || { t: 'img', s: 'login/seed.jpg' };
    return b.t === 'vid'
      ? '<video class="lgbg" src="' + b.s + '" poster="' + b.p + '" autoplay muted loop playsinline preload="auto"></video>'
      : '<img class="lgbg" src="' + b.s + '" alt="">';
  }
  function renderSignup() {
    var v = $('view-signup'), u = S.user || {};
    v.innerHTML =
      '<div class="lgfull">' + loginBgHtml() + '<div class="lgveil"></div>' +
        '<div class="lgbrand">' + brandMark(22) + ' Crop Memo Pro</div>' +
        '<div class="lgwrap">' +
          '<div class="lgcard">' +
            '<div class="lgtitle">사용자 등록</div>' +
            '<div class="lgsub">이메일과 사용자명을 입력하면 바로 시작합니다.<br>최초 한번 등록하면 다음부터 바로 홈 화면입니다.<br>등록 정보는 앱 개선 및 관리 목적으로 사용됩니다.</div>' +
            '<label class="lgl">이메일</label>' +
            '<input class="ein" id="suEmail" type="email" inputmode="email" autocomplete="email" placeholder="name@company.com" value="' + esc(u.email || '') + '">' +
            '<label class="lgl">사용자명</label>' +
            '<input class="ein" id="suName" autocomplete="name" placeholder="예) 홍길동" value="' + esc(u.name || '') + '">' +
            '<div id="suMsg" class="lgmsg"></div>' +
            '<button class="btn primary" id="suOk" style="width:100%;height:52px;font-size:15px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('check', 'var(--on-green)', 19) + ' 등록하고 시작하기</button>' +
          '</div>' +
          '<div class="lgfoot">인터넷이 없어도 등록됩니다. 연결되면 자동으로 서버에 반영됩니다.</div>' +
        '</div>' +
      '</div>';
    var em = $('suEmail'), nm = $('suName');
    $('suOk').onclick = async function () {
      var email = (em.value || '').trim().toLowerCase(), name = (nm.value || '').trim();
      var msg = $('suMsg');
      if (!validEmail(email)) { msg.textContent = '이메일 주소를 확인해 주세요.'; em.focus(); return; }
      if (!name) { msg.textContent = '사용자명을 입력해 주세요.'; nm.focus(); return; }
      msg.style.color = 'var(--text-muted)'; msg.textContent = '등록 중…';
      this.disabled = true;
      var status = 'ACTIVE';
      try {
        var j = await postUser({ action: 'register', email: email, name: name, deviceId: S.settings.deviceId, app: APP_VERSION });
        if (j && j.ok) status = String(j.status || 'ACTIVE').toUpperCase();
      } catch (e) { /* 오프라인·미설정 — 승인으로 보고 진행 */ }
      S.user = { email: email, name: name, status: status, at: Date.now() };
      await kvSet('user', S.user);
      if (status === 'BLOCKED') { showBlocked(); return; }
      toast('등록되었습니다 · ' + name);
      go('home');
    };
    setTimeout(function () { try { (u.email ? nm : em).focus(); } catch (e) {} }, 200);
  }

  // ----- 차단 안내 (화면 전체 덮기) -----
  function showBlocked() {
    if (document.getElementById('blockOvl')) return;
    var o = document.createElement('div');
    o.id = 'blockOvl'; o.className = 'blockovl';
    o.innerHTML =
      '<div class="blockbox">' +
        '<div class="blockic">' + ico('lock', 'var(--on-green)', 34) + '</div>' +
        '<div class="blocktitle">사용이 제한되었습니다</div>' +
        '<div class="blockmsg">이 계정은 현재 <b>차단</b> 상태입니다.<br>연구소 <b>관리자에게 문의 바랍니다.</b></div>' +
        '<button class="btn" id="blkRetry" style="width:100%;height:46px;font-size:14px;margin-top:16px">다시 확인</button>' +
      '</div>';
    document.body.appendChild(o);
    $('blkRetry').onclick = function () {
      var b = $('blkRetry'); b.textContent = '확인 중…';
      checkUserStatus(true).then(function (st) {
        if (st !== 'BLOCKED') { o.remove(); toast('사용이 다시 허용되었습니다'); }
        else { b.textContent = '다시 확인'; toast('아직 차단 상태입니다'); }
      });
    };
  }

  // ----- 상태 확인 -----
  //   ACTIVE / BLOCKED / UNKNOWN(오프라인·미설정·오류 → 승인으로 간주)
  async function checkUserStatus(force) {
    var u = S.user; if (!u || !u.email) return 'NONE';
    if (!navigator.onLine || !userApi()) return u.status || 'ACTIVE';
    try {
      var j = await postUser({ action: 'status', email: u.email, name: u.name, deviceId: S.settings.deviceId, app: APP_VERSION });
      if (j && j.ok) {
        var st = String(j.status || 'ACTIVE').toUpperCase();
        u.status = st; u.at = Date.now(); await kvSet('user', u);
        return st;
      }
    } catch (e) { /* 연결 실패 — 마지막으로 알던 상태 유지 */ }
    return u.status || 'ACTIVE';
  }

  // 앱을 열 때 / 다시 온라인이 될 때 상태를 확인한다
  async function guardUser() {
    var st = await checkUserStatus();
    if (st === 'BLOCKED') showBlocked();
    else { var o = document.getElementById('blockOvl'); if (o) o.remove(); }
    return st;
  }

  // ---------- net ----------
  function onNet() { if (navigator.onLine && S.user && S.user.email) guardUser(); if (S.view === 'home') renderHome(); if (navigator.onLine && S.settings.syncOn !== false && S.settings.syncUrl && S.pending > 0) trySync(true); }

  // ---------- boot ----------
  // ---------- Android 뒤로가기 ----------
  // ---------- 안드로이드 뒤로가기: 항상 앱이 받아서 홈으로 ----------
  function armBack(n) { try { for (var i = 0; i < (n || 1); i++) history.pushState({ cm: 1, t: Date.now() }, ''); } catch (e) {} }
  function setupBack() {
    try { history.replaceState({ cm: 0 }, ''); } catch (e) {}
    armBack(2);
    window.addEventListener('popstate', function () {
      if (S._exiting) return;                 // 종료 중이면 그대로 둔다
      var r = null;
      try { r = onBack(); } catch (e) { r = null; }
      if (r === 'exit') { S._exiting = true; try { history.back(); } catch (e) {} return; }
      armBack(1);                             // 다음 뒤로가기도 앱이 받도록 항상 보충
    });
    // 화면을 옮길 때마다 여유분을 유지
    window.addEventListener('cm-nav', function () { armBack(1); });
    // 브라우저 탭·창을 닫을 때 — 백업 안 된 자료가 있을 때만 확인창이 뜬다
    window.addEventListener('beforeunload', function (e) {
      if (S._exitOk || S._exiting || !((S.bkPending > 0) || (S.retryQ || []).length)) return;
      e.preventDefault(); e.returnValue = '';
    });
  }
  function onBack() {
    /* 0) '닫기' 를 이미 골랐으면 팝업이 떠 있어도 그대로 닫는다.
          예전에는 이 검사가 맨 아래(5번)에 있어서, 안내 팝업이 떠 있으면
          1번에서 팝업만 닫히고 앱은 닫히지 않았다. */
    if (S._exitOk) return 'exit';
    // 0-1) 사용 가이드가 떠 있으면 가이드부터 닫기
    if (document.getElementById('guideOvl')) { closeGuide(true); return 'ok'; }
    // 1) 팝업이 열려 있으면 팝업만 닫기
    if (document.getElementById('ovl')) { closeOverlay(); return 'ok'; }
    // 2) 형질세트 편집 중이면 편집만 종료
    if (S.view === 'collect' && S.traitEdit) {
      var from = S.traitEditFrom; S.traitEdit = false; S.traitEditFrom = null;
      var cg = curGen();
      Promise.resolve(from === 'genedit' ? unifyProjectTraits(projKeyOf(cg), cg) : null)
        .then(function () { return kvSet('gens', S.gens); }).then(function () { return loadVals(); }).then(function () {
          if (from === 'genedit') { S.editIdx = S.genIdx; go('genedit'); } else renderCollect();
        });
      return 'ok';
    }
    // 3) 과제 수정 중이면 저장 여부를 묻고 홈으로
    if (S.view === 'genedit') { askSaveGenEdit(); return 'ok'; }
    // 4) 그 밖의 화면이면 홈으로
    if (S.view !== 'home') { go('home'); return 'ok'; }
    // 5) 홈에서 뒤로가기 → 닫기 전에 기기 백업을 권한다
    exitBackupPopup();
    return 'ok';
  }
  /* 안드로이드 앱(WebView) 안에서 앱 자체를 닫는 길.
     지금 브리지(window.CMNative)에는 speech·saveBegin·toast·info 뿐이고 **종료 기능이 없다.**
     그래서 웹 쪽에서는 앱을 닫을 수 없고, 하드웨어/제스처 뒤로가기만 네이티브를 거쳐 앱을 닫는다.
     앱에 종료 기능이 생기면(exit/finish 등) 여기서 바로 쓰도록 미리 찾아 둔다. */
  function nativeExit() {
    var N = window.CMNative;
    if (!N) return false;
    var names = ['exit', 'exitApp', 'finish', 'finishActivity', 'closeApp', 'quit', 'close'];
    for (var i = 0; i < names.length; i++) {
      if (typeof N[names[i]] === 'function') {
        try { N[names[i]](); return true; } catch (e) {}
      }
    }
    return false;
  }
  /* 앱이 스스로 닫지 못할 때 — 토스트로 한 번 스쳐 지나가게 두지 않고
     '이제 뒤로가기를 누르면 닫힙니다' 를 화면에 띄워 둔다. */
  function exitHintPopup() {
    openOverlay(
      '<div class="ovl-title">' + ico('arrow-back-up', 'var(--green-d)', 18) + ' 뒤로가기를 한 번 누르세요</div>' +
      '<div class="ovl-msg" style="line-height:1.8">저장은 모두 끝났습니다.<br>' +
        '이제 <b>뒤로가기</b>(화면 아래 <b>‹</b> 또는 가장자리에서 쓸어넘기기)를 <b>한 번</b> 누르면 앱이 닫힙니다.</div>' +
      '<div style="margin-top:12px;padding:11px 13px;background:var(--surface-1);border-radius:10px;font-size:11.5px;color:var(--text-muted);line-height:1.65">' +
        ico('alert-triangle', 'var(--text-muted)', 12) + ' 앱이 스스로 닫는 기능은 안드로이드가 막고 있어, 뒤로가기로만 닫을 수 있습니다. 기기에 저장된 자료는 앱을 닫아도 지워지지 않습니다.</div>' +
      '<div class="ovl-btns"><button class="btn primary" id="xhStay">계속 쓰기</button></div>'
    );
    $('xhStay').onclick = function () { S._exitOk = false; closeOverlay(); };
  }
  // 앱을 닫기 전에 뜨는 안내 — 마지막 백업 이후 저장한 자료가 있으면 백업을 권한다
  function exitBackupPopup() {
    if (document.getElementById('ovl')) return;
    var n = S.bkPending || 0, ever = !!S.lastBackup;
    var msg = n
      ? '마지막 백업 이후 기록한 조사값이 <b style="color:var(--amber)">' + n + '건</b> 있습니다.<br>닫기 전에 <b>기기 백업</b>을 해두시면 안전합니다.'
      : (ever ? '마지막 백업 ' + bkWhen(S.lastBackup) + ' 이후 새로 기록된 자료가 없습니다.<br>그대로 닫아도 괜찮습니다.'
              : '아직 기기 백업을 한 적이 없습니다.<br>닫기 전에 <b>기기 백업</b>을 해두시면 안전합니다.');
    openOverlay(
      '<div class="ovl-title">' + ico('device-floppy', 'var(--green-d)', 18) + ' 앱을 닫을까요?</div>' +
      '<div class="ovl-msg" style="line-height:1.7">' + msg + '</div>' +
      '<div style="margin-top:12px;display:flex;flex-direction:column;gap:8px">' +
        '<button class="btn primary" id="xbBackup" style="height:48px;font-size:14.5px;display:flex;align-items:center;justify-content:center;gap:7px">' + ico('device-floppy', 'var(--on-green)', 18) + ' 기기 백업 하기</button>' +
      '</div>' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:9px;line-height:1.6">백업은 다운로드 폴더의 <b>CropMemo</b> 폴더에 저장됩니다. 기기에 저장된 자료는 앱을 닫아도 지워지지 않습니다.</div>' +
      '<div class="ovl-btns"><button class="btn" id="xbStay">이어 조사 하기</button>' +
        '<button class="btn" id="xbClose"' + (n ? ' style="color:var(--danger);border-color:var(--danger-br)"' : '') + '>' + (n ? '그냥 닫기' : '닫기') + '</button></div>'
    );
    $('xbStay').onclick = closeOverlay;
    $('xbBackup').onclick = function () { closeOverlay(); startBackup(); };
    $('xbClose').onclick = function () {
      S._exitOk = true;
      if (window.CM_NATIVE) {
        if (nativeExit()) return;              // 앱이 닫는 길을 내주면 바로 닫는다
        exitHintPopup();                       // 아니면 어떻게 닫는지 화면에 띄워 둔다 (토스트는 1.6초면 사라진다)
        return;                                // 여기서는 시간 제한을 두지 않는다 — 안내가 떠 있는 동안은 유효
      }
      /* 브라우저·홈화면 PWA — 웹페이지는 자기가 열지 않은 탭을 닫을 수 없다(브라우저 보안).
         window.close() 가 먹는 경우(스크립트로 연 창)만 바로 닫힌다.
         닫히지 않았을 때 뜨던 '탭은 앱이 닫을 수 없습니다' 안내 팝업은 **사용자 요청으로 뺐다(26.11.29).**
         다시 넣지 말 것 — 닫으려 할 때마다 한 번 더 눌러야 해서 성가시다.
         history.back() 은 armBack() 으로 쌓아 둔 자리만 되감아 아무 일도 일어나지 않으므로 쓰지 않는다. */
      closeOverlay();
      try { window.close(); } catch (e) {}
      setTimeout(function () {
        if (document.getElementById('view-home') === null) return;   // 이미 닫혔다
        S._exitOk = false; S._exiting = false;                       // 안 닫혔으면 평소대로 되돌린다
      }, 700);
    };
  }
  // 안드로이드 앱(네이티브)의 하드웨어 뒤로가기 → 위 onBack()을 그대로 사용.
  // true면 앱이 처리함, false면 네이티브가 앱을 종료한다.
  window.CM_ON_BACK = function () {
    var r = null;
    try { r = onBack(); } catch (e) { r = null; }
    return r !== 'exit';
  };
  function askSaveGenEdit() {
    if (!S.geDirty) { go('home'); return; }
    openOverlay(
      '<div class="ovl-title">저장하시겠습니까?</div>' +
      '<div class="ovl-msg">과제 수정 내용이 아직 저장되지 않았습니다.</div>' +
      '<div class="ovl-btns"><button class="btn" id="gsNo">아니오</button><button class="btn primary" id="gsYes">예</button></div>'
    );
    $('gsNo').onclick = function () { closeOverlay(); S.geDirty = false; go('home'); toast('저장하지 않고 나감'); };
    $('gsYes').onclick = function () { closeOverlay(); if (S._geSave) S._geSave(); else go('home'); };
  }

  /* 색인을 만드는 동안(버전 3으로 올라가는 첫 실행) 빈 화면으로 멈춘 것처럼 보이지 않게 한다.
     조사값 28만 건에서 약 27초 걸렸다 — 한 번만 든다. */
  function bootBusy(kind) {
    hideSplash(true);                      // 정리 중 안내가 가려지면 안 된다
    var v = document.getElementById('view-home'); if (!v) return;
    S._bootBusy = 1; v.classList.add('on');
    var blocked = (kind === 'blocked');
    v.innerHTML = '<div style="padding:70px 26px;text-align:center">' +
      '<div style="width:64px;height:64px;border-radius:18px;background:var(--green-t);display:flex;align-items:center;justify-content:center;margin:0 auto 18px">' +
        ico(blocked ? 'alert-triangle' : 'database-import', 'var(--green)', 30) + '</div>' +
      '<div style="font-size:16.5px;font-weight:700">' + (blocked ? '다른 탭에서 이 앱이 열려 있습니다' : '저장 구조를 정리하는 중…') + '</div>' +
      '<div style="font-size:12.5px;color:var(--text-muted);margin-top:10px;line-height:1.75">' +
        (blocked ? '다른 탭을 닫으면 이어서 진행됩니다.'
                 : '처음 한 번만 걸립니다. <b>조사한 자료는 그대로 있습니다.</b><br>' +
                   '기록이 많으면 1분 넘게 걸릴 수 있으니 <b>앱을 닫지 마세요.</b><br><br>' +
                   '<span style="font-size:11.5px">끝나고 나면 앱이 훨씬 빨리 열립니다.</span>') +
      '</div></div>';
  }
  /* index.html 과 app.js 가 서로 다른 판이면 — 캐시가 섞인 것이다 — 스스로 고친다.
     caches.match() 가 '모든 캐시' 를 뒤지는 바람에 옛 index.html 과 새 app.js 가 섞여
     화면이 깨진 적이 있다(26.12.11). 그 길은 막았지만, **이미 섞여 버린 기기**는
     스스로 빠져나올 수 없으므로 이 확인이 필요하다.
     · 오프라인이면 건드리지 않는다 — 캐시를 지우면 앱이 아예 안 열린다.
     · 한 번만 고친다(sessionStorage) — 끝없이 새로고침되지 않도록. */
  async function fixMixedBuild() {
    var m = document.querySelector('meta[name="cm-build"]');
    var html = m ? (m.getAttribute('content') || '') : '';
    if (!html || html === APP_VERSION) return false;
    if (!navigator.onLine) return false;
    try { if (sessionStorage.getItem('cmFix') === '1') return false; sessionStorage.setItem('cmFix', '1'); } catch (e) {}
    try { var ks = await caches.keys(); await Promise.all(ks.map(function (k) { return caches.delete(k); })); } catch (e) {}
    location.reload();
    return true;
  }
  /* 여는 화면 닫기 — 실제 여닫는 일은 index.html 의 CM_SPLASH() 가 한다(한 곳에 모아 둠).
       hideSplash()      — 부팅이 끝났다. 열고 1초를 채운 뒤 걷힌다.
       hideSplash(true)  — 지금 당장. 가려지면 안 되는 안내(정리 중·오류)에서 쓴다. */
  function hideSplash(now) { try { if (window.CM_SPLASH) window.CM_SPLASH(now); } catch (e) {} }
  async function boot() {
    try {
      if (await fixMixedBuild()) return;
      DB = await idb(bootBusy);
      wireDB();
      ensurePersist();                     // 기다리지 않는다 — 앱 여는 속도에 영향 없음
      try { await odHandleRedirect(); } catch (e) {}
      var gens = await kvGet('gens'); if (!gens) { gens = seedGens(); await kvSet('gens', gens); }
      var mig = false;
      gens.forEach(function (g) {
        if (!g.projId) { g.projId = 'P_' + (g.projName || '무제'); mig = true; }
        if (g.crop === '불러옴' || g.crop === '불러오기') { g.crop = '미분류'; g.color = 'var(--text-muted)'; mig = true; }
        // 기존 프로젝트의 숫자 등급 척도에 '판독불가' 자동 보강(이미 있으면 유지)
        (g.traits || []).forEach(function (t) {
          if (t.type === 'rating') { var before = (t.scale || []).length; t.scale = withUnreadable(t.scale); if (t.scale.length !== before) mig = true; }
          // 타입 변경 후 남아있던 잘못된 측정단위 정리(수치형 외에는 이전 단위 제거)
          if (normalizeUnit(t)) mig = true;
        });
      });
      gens.forEach(function (g) { (g.traits || []).forEach(function (t) { if (!t.series) { t.series = true; mig = true; } }); });
      S.gens = gens;
      if (mig) await kvSet('gens', gens);
      await migrateSeriesKeys(gens);
      S.settings = await kvGet('settings') || { syncUrl: '', token: '', deviceId: 'dev-' + Math.random().toString(36).slice(2, 8), haptic: true };
      // 사진 화질 단계 이름이 한 칸씩 올라가서, 예전에 골라 둔 값을 같은 화질로 옮긴다
      if (S.settings.photoQv !== 3) {
        // 단계가 '저화질 · 원본' 두 가지로 정리됨 — 예전에 고른 값을 옮긴다
        S.settings.photoQ = (S.settings.photoQ === 'orig') ? 'orig' : (S.settings.photoQ ? 'low' : S.settings.photoQ);
        S.settings.photoQv = 3; await kvSet('settings', S.settings);
      }
      if (!S.settings.deviceId) S.settings.deviceId = 'dev-' + Math.random().toString(36).slice(2, 8);
      S.indivSel = await kvGet('indivSel') || {};
      S.folders = await kvGet('folders') || [];
      if (window.innerWidth >= 900) S.showMap = true;
      S.lastSync = await kvGet('lastSync') || null;
      S.lastBackup = await kvGet('lastBackup') || null;
      if (S.genIdx >= S.gens.length) S.genIdx = 0;
      var g = curGen();
      if (g) { S.date = (g.surveyDates && g.surveyDates[g.surveyDates.length - 1]) || todayStr(); S.trait = (g.traits && g.traits[0]) ? g.traits[0].id : null; }
      await updatePending();               // 색인으로 세므로 금방 끝난다
      document.querySelectorAll('#tabbar .tab').forEach(function (b) { b.onclick = function () { go(b.getAttribute('data-view')); }; });
      window.addEventListener('online', onNet); window.addEventListener('offline', onNet);
      document.addEventListener('pointerdown', function (e) { var t = e.target; if (t && t.closest && t.closest('button,.btn,.key,.pill,.sw,.tab,.mm')) haptic(12); }, { passive: true });
      S.user = await kvGet('user') || null;
      go('home');
      /* 조사값은 홈을 그린 뒤에 뒤에서 올린다.
         IndexedDB 는 같은 저장소의 거래를 줄 세우므로, 먼저 걸면 위의 건수 세기까지 기다리게 된다.
         홈 화면은 값이 없어도 그려지고, 조사·분석으로 들어갈 때 ensureVals() 가 기다려 준다. */
      loadVals();
      setupBack();
      // 첫 실행이면 사용 가이드를 띄우고, 가이드가 끝나면 사용자 등록 화면으로 넘어간다
      if (!(await kvGet('guideSeen'))) setTimeout(openGuide, 450);
      else if (!S.user || !S.user.email) go('signup');
      else guardUser();
      hideSplash();                        // 홈이 다 그려졌다 — 바로 걷는다
      if (navigator.onLine && S.settings.syncOn !== false && S.settings.syncUrl) trySync(true);
      // 하루 한 번 자동 백업 — 조용히 할 수 있을 때만 (폴더를 정해 두었거나 안드로이드 앱)
      checkBackupDir().then(function () {
        if (S.view === 'home') renderHome();
        setTimeout(function () { autoBackupDaily().then(function () { if (S.view === 'home') renderHome(); }); }, 2500);
      });
    } catch (err) { showBootError(err); }
  }
  function showBootError(err) {
    hideSplash(true);
    var v = document.getElementById('view-home'); if (!v) return;
    ['collect', 'export', 'settings', 'new', 'genedit', 'analysis', 'bulk', 'ocr', 'photo', 'draw', 'voice', 'write'].forEach(function (x) { var s = document.getElementById('view-' + x); if (s) s.classList.remove('on'); });
    v.classList.add('on');
    var msg = (err && (err.stack || err.message)) || String(err);
    msg = String(msg).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    v.innerHTML = '<div style="padding:22px 18px"><div style="font-size:16px;font-weight:700;margin-bottom:10px">앱을 시작하지 못했어요</div><div style="font-size:12px;color:var(--amber-ink);background:var(--amber-bg);border-radius:8px;padding:10px;white-space:pre-wrap;word-break:break-word;max-height:200px;overflow:auto">' + msg + '</div>' +
      '<button id="beReload" style="width:100%;height:48px;margin-top:14px;border:0.5px solid var(--border-strong);border-radius:10px;background:var(--surface-2);font-size:15px">새로고침</button>' +
      '<button id="beReset" style="width:100%;height:48px;margin-top:10px;border:0.5px solid var(--danger-br);border-radius:10px;background:var(--surface-2);color:var(--danger);font-size:14px">데이터 초기화 후 재시작</button>' +
      '<div style="font-size:11px;color:var(--text-muted);margin-top:10px;line-height:1.5">먼저 새로고침을 눌러보고, 그래도 안 되면 초기화하세요. 초기화는 이 기기의 로컬 데이터만 지웁니다.</div></div>';
    var r = document.getElementById('beReload'); if (r) r.onclick = function () { location.reload(); };
    var z = document.getElementById('beReset'); if (z) z.onclick = function () { try { indexedDB.deleteDatabase(DB_NAME); } catch (x) {} setTimeout(function () { location.reload(); }, 300); };
  }

  boot();
})();

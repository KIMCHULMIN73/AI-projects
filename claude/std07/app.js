'use strict';

// 주말 장보기 리스트 — 품목은 Supabase의 shopping_items 테이블에 저장한다(REST + publishable 키).
// 처음 열 때 브라우저마다 익명 계정을 만들고(Supabase 익명 로그인), DB의 RLS가 자기 품목만 보여 준다.
// 로그인 세션과 정렬 같은 화면 설정은 이 브라우저의 localStorage에 둔다.
(() => {
  const OLD_KEY = 'std07.shopping.v1';               // 예전(localStorage 전용) 저장 형식 — 처음 열 때 DB로 옮긴다
  const MIGRATED_KEY = 'std07.shopping.v1.migrated'; // 옮긴 뒤 남겨 두는 원본 백업
  const PREFS_KEY = 'std07.prefs.v2';                // { sort, checkedLast }
  const AUTH_KEY = 'std07.auth.v1';                  // 익명 로그인 세션 { access_token, refresh_token, expires_at, user_id }
  const SORTS = ['added', 'name', 'priceAsc', 'priceDesc'];
  const MAX_NAME = 60;
  const MAX_PRICE = 100_000_000;
  const MAX_QTY = 999;
  const UNDO_MS = 6000;

  const cfg = window.STD07_SUPABASE || {};
  const BASE = String(cfg.url || '').replace(/\/+$/, '');
  const TABLE = 'shopping_items';
  const COLS = 'id,name,price,qty,checked'; // user_id는 DB가 기본값(auth.uid())으로 채운다

  const won = new Intl.NumberFormat('ko-KR');
  const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

  const $ = (sel) => document.querySelector(sel);
  const els = {
    form: $('#add-form'),
    name: $('#new-name'),
    price: $('#new-price'),
    qty: $('#new-qty'),
    error: $('#form-error'),
    search: $('#search'),
    sort: $('#sort'),
    checkedLast: $('#checked-last'),
    clearChecked: $('#clear-checked'),
    status: $('#status'),
    statusMsg: $('#status-msg'),
    retry: $('#retry'),
    list: $('#list'),
    empty: $('#empty'),
    noMatch: $('#no-match'),
    summary: $('#summary'),
    toast: $('#toast'),
    toastMsg: $('#toast-msg'),
    toastUndo: $('#toast-undo'),
    who: $('#who'),
  };

  const prefs = loadPrefs();
  let state = { items: [], sort: prefs.sort, checkedLast: prefs.checkedLast };
  let loaded = false;          // DB에서 목록을 한 번이라도 받았는지
  let loadError = '';          // 목록을 못 받았을 때 보여 줄 문구
  let query = '';              // 검색어(저장하지 않음)
  // 알림이 떠 있는 동안 지운 묶음들(지운 순서대로). 묶음 = [{ item, index }].
  // 연달아 지워도 되돌리기 한 번에 전부 되살린다.
  let undoBatches = [];
  let toastTimer = 0;
  let flashId = null;          // 방금 추가한 항목 — 한 번 반짝이게
  let focusAfterRender = null; // { id, action } — 다시 그린 뒤 포커스를 둘 곳(지정하지 않으면 원래 자리)

  // ---------- 값 다듬기 ----------

  // 이름은 앞뒤 공백을 빼고 60자(코드 포인트 기준 — DB의 char_length와 같다)까지.
  // UTF-16 단위로 자르면 이모지가 반쪽으로 잘려 DB가 거부한다.
  function clipName(s) {
    return Array.from(String(s).trim()).slice(0, MAX_NAME).join('').trim();
  }

  function cleanItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = typeof raw.name === 'string' ? clipName(raw.name) : '';
    const id = Number.isInteger(raw.id) && raw.id > 0 ? raw.id : null;
    if (!name || id === null) return null;
    const price = Number.isInteger(raw.price) && raw.price >= 0 && raw.price <= MAX_PRICE ? raw.price : null;
    const qty = Number.isInteger(raw.qty) && raw.qty >= 1 && raw.qty <= MAX_QTY ? raw.qty : 1;
    return { id, name, price, qty, checked: raw.checked === true };
  }

  // ---------- 화면 설정(localStorage) ----------

  function loadPrefs() {
    let raw;
    try {
      raw = JSON.parse(localStorage.getItem(PREFS_KEY));
    } catch {
      raw = null;
    }
    raw = raw && typeof raw === 'object' ? raw : {};
    return { sort: SORTS.includes(raw.sort) ? raw.sort : 'added', checkedLast: raw.checkedLast !== false };
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ sort: state.sort, checkedLast: state.checkedLast }));
    } catch {
      // 설정은 못 남겨도 목록에는 지장이 없다.
    }
  }

  // ---------- 익명 로그인(Supabase Auth REST) ----------

  let session = null;      // 지금 쓰는 세션(localStorage AUTH_KEY와 같은 값)
  let authPromise = null;  // 가입·갱신이 동시에 여러 번 일어나지 않게 하나로 묶는다
  let sessionLost = false; // 갱신이 거절돼 새 익명 계정으로 다시 시작했는지(예전 목록은 다시 볼 수 없다)

  function readSession() {
    try {
      const s = JSON.parse(localStorage.getItem(AUTH_KEY));
      return s && s.access_token && s.refresh_token && s.user_id ? s : null;
    } catch {
      return null;
    }
  }

  function storeSession(d) {
    const s = {
      access_token: d && d.access_token,
      refresh_token: d && d.refresh_token,
      expires_at: (d && d.expires_at) || Math.floor(Date.now() / 1000) + ((d && d.expires_in) || 3600),
      user_id: d && d.user && d.user.id,
    };
    if (!s.access_token || !s.refresh_token || !s.user_id) throw new Error('로그인 응답이 올바르지 않습니다');
    session = s;
    try { localStorage.setItem(AUTH_KEY, JSON.stringify(s)); } catch { /* 저장 못 해도 이번 방문은 쓸 수 있다 */ }
    return s;
  }

  async function authCall(path, body) {
    const res = await fetch(`${BASE}/auth/v1/${path}`, {
      method: 'POST',
      headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    let data = null;
    try { data = await res.json(); } catch { /* 본문 없음 */ }
    if (!res.ok) {
      const err = new Error(`${res.status} ${(data && (data.msg || data.error_description || data.message)) || ''}`.trim());
      err.status = res.status;
      err.code = data && (data.error_code || data.code);
      throw err;
    }
    return data;
  }

  // 쓸 수 있는 access token을 돌려준다. 세션이 없으면 익명 가입, 만료가 가깝거나 failedToken이
  // 거절됐으면 갱신한다. 갱신 토큰은 한 번 쓰면 바뀌므로, 다른 탭이 먼저 갱신했을 수 있어
  // 저장된 값을 다시 읽고 시작한다.
  function getToken(failedToken) {
    if (!authPromise) {
      authPromise = (async () => {
        const stored = readSession();
        if (stored) session = stored;
        const now = Date.now() / 1000;
        if (session && session.access_token !== failedToken && session.expires_at - 60 > now) return session.access_token;
        if (session) {
          try {
            return storeSession(await authCall('token?grant_type=refresh_token', { refresh_token: session.refresh_token })).access_token;
          } catch (err) {
            // 연결 문제·서버 오류면 그대로 실패시킨다(새 계정을 만들면 목록을 잃는다).
            // 갱신 토큰 자체가 거절됐을 때만 새 익명 계정으로 다시 시작한다.
            if (!err.status || err.status >= 500 || err.status === 429) throw err;
            console.warn('[std07] 로그인 세션이 거절되어 새로 시작합니다:', err.message);
            sessionLost = true;
          }
        }
        return storeSession(await authCall('signup', {})).access_token;
      })().finally(() => { authPromise = null; });
    }
    return authPromise;
  }

  function authErrorMessage(err) {
    if (err.code === 'anonymous_provider_disabled') {
      return '익명 로그인이 꺼져 있어 목록을 열 수 없습니다. (관리자: Supabase에서 Anonymous sign-ins를 켜 주세요)';
    }
    if (err.status === 429) return '요청이 너무 많습니다. 잠시 뒤에 다시 시도해 주세요.';
    return '저장소(DB)에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.';
  }

  function renderWho() {
    els.who.textContent = session
      ? `목록은 이 브라우저에 연결돼 있습니다(브라우저 데이터를 지우면 다시 볼 수 없습니다) · ID ${session.user_id.slice(0, 8)}`
      : '';
  }

  // ---------- DB(Supabase REST) ----------

  async function api(method, path, body, prefer, retried = false) {
    const token = await getToken();
    const headers = { apikey: cfg.key, Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer) headers.Prefer = prefer;
    const res = await fetch(`${BASE}/rest/v1/${TABLE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    // 토큰이 만료·폐기됐으면 한 번만 갱신하고 다시 보낸다.
    if (res.status === 401 && !retried) {
      await getToken(token);
      return api(method, path, body, prefer, true);
    }
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).message || ''; } catch { /* 본문 없음 */ }
      throw new Error(`${res.status} ${detail}`.trim());
    }
    return res.status === 204 ? null : res.json();
  }

  const db = {
    list: () => api('GET', `?select=${COLS}&order=id`),
    insert: (rows) => api('POST', `?select=${COLS}`, rows, 'return=representation'),
    // 되돌리기: 지운 항목을 원래 id 그대로 다시 넣는다. 다른 탭에서 이미 되살렸으면 건너뛴다.
    restore: (rows) => api('POST', `?select=${COLS}`, rows, 'resolution=ignore-duplicates,return=representation'),
    update: (id, patch) => api('PATCH', `?id=eq.${id}`, patch, 'return=minimal'),
    remove: (ids) => api('DELETE', `?id=in.(${ids.join(',')})`, undefined, 'return=minimal'),
  };

  // 쓰기는 한 줄로 세워 차례대로 보낸다. 추가가 끝나기 전에 그 항목을 고치거나,
  // 연달아 추가한 품목의 id 순서가 뒤바뀌는 일을 막는다.
  // 화면은 먼저 바꾸고(낙관적 갱신) 실패하면 알린 뒤 DB의 목록으로 다시 맞춘다.
  let queue = Promise.resolve();
  let pending = 0;
  let needsRefresh = false; // 줄이 빈 뒤 DB 목록으로 다시 맞출지(쓰기 실패, 또는 받는 사이 쓰기가 끼어듦)
  let writeSeq = 0;         // 지금까지 시작한 쓰기 수 — 목록을 받는 사이에 쓰기가 끼었는지 가린다

  function write(what, fn) {
    pending++;
    writeSeq++;
    renderStatus();
    const p = queue.then(fn).then(
      (result) => result ?? true,
      (err) => {
        console.warn('[std07] DB 저장 실패:', err.message);
        showToast(`${what} 저장하지 못했습니다. 인터넷 연결을 확인해 주세요.`, false);
        needsRefresh = true;
        return null;
      },
    );
    queue = p.then(async () => {
      pending--;
      if (needsRefresh && pending === 0) {
        needsRefresh = false;
        await refresh();
      }
      renderStatus();
    });
    return p;
  }

  // DB의 목록을 받아 화면에 반영한다. 편집 중이면 그 편집을 마칠 때 다시 그린다(renderSoon).
  async function refresh() {
    const seqAtStart = writeSeq;
    try {
      const rows = await db.list();
      // 받는 사이에 화면을 먼저 바꾼 쓰기가 있었으면 이 목록은 낡았다. 버리고, 쓰기가 끝난 뒤 다시 받는다.
      if (writeSeq !== seqAtStart) {
        needsRefresh = true;
        if (pending === 0) return refresh();
        return;
      }
      const seen = new Set();
      state.items = [];
      for (const r of rows) {
        const it = cleanItem(r);
        if (it && !seen.has(it.id)) { seen.add(it.id); state.items.push(it); }
      }
      loaded = true;
      loadError = '';
    } catch (err) {
      console.warn('[std07] 목록을 받지 못함:', err.message);
      loadError = authErrorMessage(err);
    }
    renderWho();
    renderStatus();
    renderSoon();
  }

  // 예전 버전은 이 브라우저의 localStorage에만 품목을 저장했다. 남아 있으면 DB로 옮기고,
  // 원본은 MIGRATED_KEY로 옮겨 둔다(지우지 않는다). 옮긴 품목 수를 돌려준다.
  async function migrateLocal() {
    const text = localStorage.getItem(OLD_KEY);
    if (text === null) return 0;
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }
    if (raw && typeof raw === 'object' && localStorage.getItem(PREFS_KEY) === null) {
      if (SORTS.includes(raw.sort)) state.sort = raw.sort;
      if (raw.checkedLast === false) state.checkedLast = false;
      savePrefs();
    }
    const items = (raw && Array.isArray(raw.items) ? raw.items : []).map(cleanItem).filter(Boolean);
    items.sort((a, b) => a.id - b.id); // 추가한 순서를 유지하도록 옛 id 순으로 넣는다(새 id는 DB가 매긴다)
    if (items.length) {
      try {
        await db.insert(items.map(({ name, price, qty, checked }) => ({ name, price, qty, checked })));
      } catch (err) {
        console.warn('[std07] 이전 데이터 옮기기 실패:', err.message);
        return -1; // 원본을 그대로 두고 다음에 다시 시도한다
      }
    }
    localStorage.setItem(MIGRATED_KEY, text);
    localStorage.removeItem(OLD_KEY);
    return items.length;
  }

  // ---------- 입력 해석 ----------

  // '3,500', '3500원', '₩3500' 모두 3500. 빈칸은 null(가격 미정), 잘못된 값은 NaN.
  function parsePrice(text) {
    const s = String(text).replace(/[\s,원₩]/g, '');
    if (s === '') return null;
    if (!/^\d+$/.test(s)) return NaN;
    const n = Number(s);
    return n <= MAX_PRICE ? n : NaN;
  }

  function parseQty(text) {
    const s = String(text).trim();
    if (s === '') return 1;
    if (!/^\d+$/.test(s)) return NaN;
    const n = Number(s);
    return n >= 1 && n <= MAX_QTY ? n : NaN;
  }

  // ---------- 정렬·검색 ----------

  function byName(a, b) {
    return collator.compare(a.name, b.name) || a.id - b.id;
  }

  function sortedItems() {
    const dir = state.sort === 'priceDesc' ? -1 : 1;
    const cmp = {
      added: (a, b) => a.id - b.id,
      name: byName,
      // 가격(단가) 순. 가격을 안 적은 항목은 오름·내림 어느 쪽이든 맨 뒤로.
      priceAsc: priceCmp,
      priceDesc: priceCmp,
    }[state.sort];

    function priceCmp(a, b) {
      if (a.price === null && b.price === null) return byName(a, b);
      if (a.price === null) return 1;
      if (b.price === null) return -1;
      return (a.price - b.price) * dir || byName(a, b);
    }

    return [...state.items].sort((a, b) => {
      if (state.checkedLast && a.checked !== b.checked) return a.checked ? 1 : -1;
      return cmp(a, b);
    });
  }

  function matches(item) {
    return !query || item.name.toLocaleLowerCase('ko').includes(query);
  }

  // ---------- 화면 ----------

  // 목록은 통째로 다시 그리므로, 그 전에 목록 안의 포커스 위치를 기억했다가 되돌린다.
  // 이렇게 하지 않으면 Space로 체크하거나 Enter로 편집을 마칠 때마다 포커스가 사라져
  // 키보드로는 이어서 조작할 수 없다.
  function currentFocus() {
    const a = document.activeElement;
    if (!a || !els.list.contains(a) || !a.dataset.action) return null;
    const li = a.closest('.item');
    return { id: Number(li.dataset.id), action: a.dataset.action, index: [...els.list.children].indexOf(li) };
  }

  function restoreFocus(want) {
    if (!want) return;
    let li = els.list.querySelector(`[data-id="${want.id}"]`);
    // 그 항목이 지워졌으면 같은 자리(없으면 마지막)의 항목으로, 목록이 비었으면 입력칸으로.
    if (!li && want.index >= 0 && els.list.children.length) {
      li = els.list.children[Math.min(want.index, els.list.children.length - 1)];
    }
    const target = li && (li.querySelector(`[data-action="${want.action}"]`) || li.querySelector('[data-action]'));
    (target || els.name).focus();
  }

  function render() {
    renderQueued = false;
    const want = focusAfterRender || currentFocus();
    focusAfterRender = null;

    const items = sortedItems().filter(matches);
    els.list.replaceChildren(...items.map(renderItem));
    restoreFocus(want);
    renderMeta();

    if (flashId !== null) {
      const li = els.list.querySelector(`[data-id="${flashId}"]`);
      if (li) {
        li.classList.add('flash');
        li.scrollIntoView({ block: 'nearest' });
      }
      flashId = null;
    }
  }

  // 목록 밖의 표시(빈 목록·검색 결과 없음 안내·정렬·버튼 상태·요약)만 갱신한다.
  function renderMeta() {
    els.empty.hidden = !loaded || state.items.length > 0;
    const noMatch = loaded && state.items.length > 0 && query !== '' && !state.items.some(matches);
    els.noMatch.hidden = !noMatch;
    if (noMatch) els.noMatch.textContent = `'${els.search.value.trim()}'와(과) 맞는 품목이 없습니다.`;
    els.sort.value = state.sort;
    els.checkedLast.checked = state.checkedLast;
    const checkedCount = state.items.filter((it) => it.checked).length;
    els.clearChecked.disabled = checkedCount === 0;

    renderSummary(checkedCount);
  }

  // 불러오는 중·연결 실패·저장 중 표시. 점검 스크립트가 쓰기 완료를 기다리도록 body에도 남긴다.
  function renderStatus() {
    document.body.dataset.pending = String(pending);
    document.body.dataset.loaded = String(loaded);
    let msg = '';
    if (loadError) msg = loadError;
    else if (!loaded) msg = '목록을 불러오는 중…';
    else if (pending > 0) msg = '저장 중…';
    els.status.classList.toggle('bad', !!loadError);
    els.statusMsg.textContent = msg;
    els.retry.hidden = !loadError;
  }

  // 편집칸에서 포커스가 빠져 저장할 때는 목록을 바로 다시 그리지 않는다. 사용자가 다른 항목의
  // 체크박스·버튼을 누르는 중이면 그 버튼이 사라져 클릭이 씹히기 때문이다.
  // 누르던 버튼에서 손을 뗀 뒤(클릭이 처리된 뒤)에 다시 그린다. DB 응답이 늦게 와서
  // 다시 그릴 때도 같은 이유로 이 길을 쓴다.
  let pointerIsDown = false;
  let renderQueued = false;
  document.addEventListener('pointerdown', () => { pointerIsDown = true; }, true);
  const pointerReleased = () => {
    pointerIsDown = false;
    if (renderQueued) setTimeout(flushRender, 0);
  };
  document.addEventListener('pointerup', pointerReleased, true);
  document.addEventListener('pointercancel', pointerReleased, true);

  function renderSoon() {
    renderQueued = true;
    if (!pointerIsDown) setTimeout(flushRender, 0);
  }

  function isEditing() {
    return !!(document.activeElement && document.activeElement.classList.contains('edit-input'));
  }

  function flushRender() {
    if (!renderQueued) return;
    // 그 사이 다른 칸 편집을 시작했으면 건드리지 않는다. 그 편집을 마칠 때 다시 그린다.
    if (isEditing()) {
      renderQueued = false;
      renderMeta();
      return;
    }
    render();
  }

  function renderSummary(checkedCount) {
    const total = state.items.length;
    els.summary.replaceChildren();
    if (total === 0) return;

    const left = state.items.filter((it) => !it.checked);
    const priced = left.filter((it) => it.price !== null);
    const sum = priced.reduce((s, it) => s + it.price * it.qty, 0);

    const strong = (t) => Object.assign(document.createElement('strong'), { textContent: t });
    els.summary.append(
      `${checkedCount}/${total} 담음 · 남은 금액 `,
      strong(`${won.format(sum)}원`),
    );
    const unpriced = left.length - priced.length;
    if (unpriced > 0) els.summary.append(` (가격 미정 ${unpriced}개)`);
  }

  function button(cls, action, text, label) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.dataset.action = action;
    if (text !== undefined) b.textContent = text;
    if (label) b.setAttribute('aria-label', label);
    return b;
  }

  function renderItem(item) {
    const li = document.createElement('li');
    li.className = 'item' + (item.checked ? ' done' : '');
    li.dataset.id = String(item.id);

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'check';
    check.checked = item.checked;
    check.dataset.action = 'toggle';
    check.setAttribute('aria-label', `${item.name} 담음`);

    const name = button('field name', 'edit-name', item.name, `${item.name} — 이름 고치기`);

    const qty = button('field qty', 'edit-qty', `×${item.qty}`, `수량 ${item.qty}개 — 고치기`);

    const price = button('field price', 'edit-price');
    if (item.price === null) {
      price.classList.add('unset');
      price.textContent = '가격 입력';
      price.setAttribute('aria-label', `${item.name} 가격 입력`);
    } else {
      price.textContent = `${won.format(item.price)}원`;
      if (item.qty > 1) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = `합 ${won.format(item.price * item.qty)}원`;
        price.append(sub);
      }
      price.setAttribute('aria-label', `가격 ${won.format(item.price)}원 — 고치기`);
    }

    const del = button('delete', 'delete', '×', `${item.name} 삭제`);

    li.append(check, name, qty, price, del);
    return li;
  }

  // ---------- 항목 조작 ----------

  function findItem(id) {
    return state.items.find((it) => it.id === id);
  }

  function addItem() {
    const name = clipName(els.name.value);
    const price = parsePrice(els.price.value);
    const qty = parseQty(els.qty.value);

    // 목록을 다 받기 전에도 추가할 수 있다. 쓰기 줄은 목록과 상관없고, 받은 목록과 겹치면 findItem이 거른다.
    if (!name) return formError('품목 이름을 적어 주세요.', els.name);
    if (Number.isNaN(price)) return formError('가격은 숫자로 적어 주세요. (예: 3500 또는 3,500)', els.price);
    if (Number.isNaN(qty)) return formError(`수량은 1~${MAX_QTY} 사이로 적어 주세요.`, els.qty);
    formError('');

    // id는 DB가 매기므로 응답이 온 뒤에 목록에 넣는다. 입력칸은 바로 비워 이어서 적을 수 있게 한다.
    const typed = { name: els.name.value, price: els.price.value, qty: els.qty.value };
    write(`'${name}'을(를)`, () => db.insert([{ name, price, qty, checked: false }])).then((rows) => {
      const item = rows && cleanItem(rows[0]);
      if (!item) {
        // 실패하면 입력칸이 비어 있을 때만 적었던 값을 되돌려 놓는다.
        if (!els.name.value) {
          els.name.value = typed.name;
          els.price.value = typed.price;
          els.qty.value = typed.qty;
        }
        return;
      }
      if (!findItem(item.id)) state.items.push(item);
      flashId = item.id;
      renderSoon();
    });
    return true;
  }

  function formError(msg, focusEl) {
    els.error.textContent = msg;
    els.error.hidden = !msg;
    if (focusEl) focusEl.focus();
    return false;
  }

  function updateItem(item, patch) {
    Object.assign(item, patch);
    write(`'${item.name}' 변경을`, () => db.update(item.id, patch));
  }

  function removeItems(ids) {
    const entries = [];
    state.items.forEach((item, index) => {
      if (ids.includes(item.id)) entries.push({ item, index });
    });
    if (entries.length === 0) return;
    state.items = state.items.filter((it) => !ids.includes(it.id));
    if (els.toast.hidden) undoBatches = [];
    undoBatches.push(entries);
    render();
    const gone = entries.map((e) => e.item.id);
    write(entries.length === 1 ? `'${entries[0].item.name}' 삭제를` : `${entries.length}개 삭제를`, () => db.remove(gone));

    const count = undoBatches.reduce((n, b) => n + b.length, 0);
    showToast(count === 1 ? `'${entries[0].item.name}'을(를) 지웠습니다.` : `${count}개를 지웠습니다.`, true);
  }

  function undoRemove() {
    if (undoBatches.length === 0) return;
    // 나중에 지운 묶음부터 거꾸로, 묶음 안에서는 앞쪽부터 원래 자리에 끼워 넣는다.
    // 지울 때 기록한 index는 그 시점 목록 기준이므로 이 순서여야 제자리로 돌아간다.
    // 원래 id 그대로 되살리므로 '추가한 순' 자리도 그대로다.
    let first = null;
    const rows = [];
    for (const batch of [...undoBatches].reverse()) {
      for (const { item, index } of batch) {
        if (findItem(item.id)) continue;
        state.items.splice(Math.min(index, state.items.length), 0, item);
        rows.push({ id: item.id, name: item.name, price: item.price, qty: item.qty, checked: item.checked });
        first = item;
      }
    }
    undoBatches = [];
    hideToast();
    if (first) focusAfterRender = { id: first.id, action: 'edit-name' };
    render();
    if (rows.length) write('되돌리기를', () => db.restore(rows));
  }

  // ---------- 제자리 편집 ----------

  function startEdit(btn, item, field) {
    const input = document.createElement('input');
    input.className = 'edit-input' + (field === 'price' ? ' num' : field === 'qty' ? ' qty' : '');
    if (field === 'name') {
      input.value = item.name;
      input.maxLength = MAX_NAME;
    } else if (field === 'price') {
      input.value = item.price === null ? '' : String(item.price);
      input.inputMode = 'numeric';
      input.placeholder = '원';
    } else {
      input.value = String(item.qty);
      input.inputMode = 'numeric';
    }
    input.setAttribute('aria-label', btn.getAttribute('aria-label') || '');
    // 다시 그린 뒤 이 값을 보고 같은 칸의 버튼으로 포커스를 돌려준다(currentFocus).
    // 목록의 click 위임은 button만 보므로 입력칸에 붙여도 동작이 겹치지 않는다.
    input.dataset.action = `edit-${field}`;

    let done = false;
    // how: 'enter' | 'escape' | 'blur'
    const finish = (how) => {
      if (done) return;
      done = true;
      if (how !== 'escape') {
        const v = input.value;
        if (field === 'name') {
          const name = clipName(v);
          if (name && name !== item.name) updateItem(item, { name });
        } else if (field === 'price') {
          const p = parsePrice(v);
          if (Number.isNaN(p)) showToast('가격은 숫자로 적어 주세요. 바꾸지 않았습니다.', false);
          else if (p !== item.price) updateItem(item, { price: p });
        } else {
          const q = parseQty(v);
          if (Number.isNaN(q)) showToast(`수량은 1~${MAX_QTY} 사이여야 합니다. 바꾸지 않았습니다.`, false);
          else if (q !== item.qty) updateItem(item, { qty: q });
        }
      }
      if (how === 'blur') {
        // 편집칸 자리만 새 버튼으로 바꾸고, 목록 전체(정렬 반영)는 클릭이 끝난 뒤 다시 그린다.
        const fresh = renderItem(item).querySelector(`[data-action="edit-${field}"]`);
        if (input.isConnected) input.replaceWith(fresh);
        renderMeta();
        renderSoon();
      } else {
        render();
      }
    };

    input.addEventListener('keydown', (e) => {
      // 한글 조합 중의 Enter는 글자 확정용이므로 무시한다.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); finish('enter'); }
      else if (e.key === 'Escape') { e.preventDefault(); finish('escape'); }
    });
    input.addEventListener('blur', () => finish('blur'));

    btn.replaceWith(input);
    input.focus();
    input.select();
  }

  // ---------- 알림(되돌리기) ----------

  function showToast(message, withUndo) {
    clearTimeout(toastTimer);
    if (!withUndo) undoBatches = [];
    els.toastMsg.textContent = message;
    els.toastUndo.hidden = !withUndo;
    els.toast.hidden = false;
    toastTimer = setTimeout(() => {
      hideToast();
      undoBatches = [];
    }, UNDO_MS);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    els.toast.hidden = true;
  }

  // ---------- 이벤트 ----------

  // 한글을 조합하던 중 Enter로 제출하면, 입력칸을 비운 뒤 마지막 글자가 되살아나는 브라우저가 있다.
  // 조합이 끝날 때까지 비우기를 미룬다.
  let composing = false;
  let clearAfterCompose = false;
  els.form.addEventListener('compositionstart', () => { composing = true; });
  els.form.addEventListener('compositionend', () => {
    composing = false;
    if (clearAfterCompose) {
      clearAfterCompose = false;
      setTimeout(resetAddForm, 0);
    }
  });

  function resetAddForm() {
    els.name.value = '';
    els.price.value = '';
    els.qty.value = '1';
    els.name.focus();
  }

  els.form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!addItem()) return;
    if (composing) clearAfterCompose = true;
    else resetAddForm();
  });

  els.list.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.action !== 'toggle') return;
    const item = findItem(Number(t.closest('.item').dataset.id));
    if (!item) return;
    updateItem(item, { checked: t.checked });
    render();
  });

  els.list.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const item = findItem(Number(btn.closest('.item').dataset.id));
    if (!item) return;
    switch (btn.dataset.action) {
      case 'delete': removeItems([item.id]); break;
      case 'edit-name': startEdit(btn, item, 'name'); break;
      case 'edit-qty': startEdit(btn, item, 'qty'); break;
      case 'edit-price': startEdit(btn, item, 'price'); break;
    }
  });

  // 검색은 받아 둔 목록을 이름으로 거른다(대소문자 무시). 요약·일괄 삭제는 전체 목록 기준이다.
  els.search.addEventListener('input', () => {
    query = els.search.value.trim().toLocaleLowerCase('ko');
    render();
  });
  els.search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.search.value) {
      els.search.value = '';
      els.search.dispatchEvent(new Event('input'));
    }
  });

  els.sort.addEventListener('change', () => {
    if (SORTS.includes(els.sort.value)) state.sort = els.sort.value;
    savePrefs();
    render();
  });

  els.checkedLast.addEventListener('change', () => {
    state.checkedLast = els.checkedLast.checked;
    savePrefs();
    render();
  });

  els.clearChecked.addEventListener('click', () => {
    const ids = state.items.filter((it) => it.checked).map((it) => it.id);
    removeItems(ids);
    // 다 지우면 이 버튼이 비활성이 되어 포커스를 잃으므로 입력칸으로 옮긴다.
    if (els.clearChecked.disabled && document.activeElement === els.clearChecked) els.name.focus();
  });

  els.toastUndo.addEventListener('click', undoRemove);

  els.retry.addEventListener('click', () => {
    loadError = '';
    renderStatus();
    start();
  });

  // 다른 탭·기기에서 고친 내용은 이 탭으로 돌아올 때 DB에서 다시 받아 따라간다.
  // 편집 중이거나 아직 보내지 않은 변경이 있으면 건너뛴다(덮어쓰지 않게).
  let lastSync = 0;
  function syncIfIdle() {
    if (!loaded || pending > 0 || isEditing() || Date.now() - lastSync < 2000) return;
    lastSync = Date.now();
    refresh();
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncIfIdle(); });
  window.addEventListener('focus', syncIfIdle);

  // 다른 탭에서 정렬 설정을 바꾸면 따라간다. 로그인 세션이 바뀌면(다른 탭이 새로 가입) 목록도 다시 받는다.
  window.addEventListener('storage', (e) => {
    if (e.key === AUTH_KEY) {
      const before = session && session.user_id;
      session = readSession();
      if (session && session.user_id !== before && pending === 0) refresh();
      return;
    }
    if (e.key !== PREFS_KEY) return;
    Object.assign(state, loadPrefs());
    if (!isEditing()) render();
  });

  async function start() {
    if (!cfg.url || !cfg.key) {
      loadError = 'DB 연결 설정(config.js)이 없습니다. config.example.js를 복사해 만들어 주세요.';
      renderStatus();
      return;
    }
    const moved = await migrateLocal();
    lastSync = Date.now();
    await refresh();
    if (sessionLost) showToast('로그인 정보가 만료되어 새 목록으로 시작합니다.', false);
    else if (moved > 0) showToast(`이 브라우저에 저장돼 있던 ${moved}개를 DB로 옮겼습니다.`, false);
    else if (moved < 0) showToast('이 브라우저에 있던 이전 목록을 DB로 옮기지 못했습니다. 다음에 다시 시도합니다.', false);
  }

  renderStatus();
  render();
  start();
})();

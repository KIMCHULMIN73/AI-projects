'use strict';

// 주말 장보기 리스트 — 데이터는 이 브라우저의 localStorage에만 저장된다(서버 없음).
(() => {
  const STORAGE_KEY = 'std07.shopping.v1';
  const SORTS = ['added', 'name', 'priceAsc', 'priceDesc'];
  const MAX_PRICE = 100_000_000;
  const MAX_QTY = 999;
  const UNDO_MS = 6000;

  const won = new Intl.NumberFormat('ko-KR');
  const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

  const $ = (sel) => document.querySelector(sel);
  const els = {
    form: $('#add-form'),
    name: $('#new-name'),
    price: $('#new-price'),
    qty: $('#new-qty'),
    error: $('#form-error'),
    sort: $('#sort'),
    checkedLast: $('#checked-last'),
    clearChecked: $('#clear-checked'),
    list: $('#list'),
    empty: $('#empty'),
    summary: $('#summary'),
    toast: $('#toast'),
    toastMsg: $('#toast-msg'),
    toastUndo: $('#toast-undo'),
  };

  let state = load();
  let undoEntries = null; // [{ item, index }] — 마지막 삭제분
  let toastTimer = 0;
  let flashId = null;     // 방금 추가한 항목 — 한 번 반짝이게

  // ---------- 저장 ----------

  function defaults() {
    return { items: [], sort: 'added', checkedLast: true, nextId: 1 };
  }

  function cleanItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
    const id = Number.isInteger(raw.id) && raw.id > 0 ? raw.id : null;
    if (!name || id === null) return null;
    const price = Number.isInteger(raw.price) && raw.price >= 0 && raw.price <= MAX_PRICE ? raw.price : null;
    const qty = Number.isInteger(raw.qty) && raw.qty >= 1 && raw.qty <= MAX_QTY ? raw.qty : 1;
    return { id, name, price, qty, checked: raw.checked === true };
  }

  function load() {
    let raw;
    try {
      raw = JSON.parse(localStorage.getItem(STORAGE_KEY));
    } catch {
      raw = null;
    }
    if (!raw || !Array.isArray(raw.items)) return defaults();
    const seen = new Set();
    const items = [];
    for (const r of raw.items) {
      const it = cleanItem(r);
      if (it && !seen.has(it.id)) { seen.add(it.id); items.push(it); }
    }
    const maxId = items.reduce((m, it) => Math.max(m, it.id), 0);
    return {
      items,
      sort: SORTS.includes(raw.sort) ? raw.sort : 'added',
      checkedLast: raw.checkedLast !== false,
      nextId: Math.max(Number.isInteger(raw.nextId) ? raw.nextId : 1, maxId + 1),
    };
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      showToast('저장하지 못했습니다. 브라우저 저장 공간을 확인해 주세요.', false);
    }
  }

  function commit() {
    save();
    render();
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

  // ---------- 정렬 ----------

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

  // ---------- 화면 ----------

  function render() {
    const items = sortedItems();
    els.list.replaceChildren(...items.map(renderItem));
    els.empty.hidden = items.length > 0;

    els.sort.value = state.sort;
    els.checkedLast.checked = state.checkedLast;
    const checkedCount = state.items.filter((it) => it.checked).length;
    els.clearChecked.disabled = checkedCount === 0;

    renderSummary(checkedCount);

    if (flashId !== null) {
      const li = els.list.querySelector(`[data-id="${flashId}"]`);
      if (li) {
        li.classList.add('flash');
        li.scrollIntoView({ block: 'nearest' });
      }
      flashId = null;
    }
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
    const name = els.name.value.trim();
    const price = parsePrice(els.price.value);
    const qty = parseQty(els.qty.value);

    if (!name) return formError('품목 이름을 적어 주세요.', els.name);
    if (Number.isNaN(price)) return formError('가격은 숫자로 적어 주세요. (예: 3500 또는 3,500)', els.price);
    if (Number.isNaN(qty)) return formError(`수량은 1~${MAX_QTY} 사이로 적어 주세요.`, els.qty);

    const item = { id: state.nextId++, name: name.slice(0, 60), price, qty, checked: false };
    state.items.push(item);
    flashId = item.id;
    formError('');
    commit();
    return true;
  }

  function formError(msg, focusEl) {
    els.error.textContent = msg;
    els.error.hidden = !msg;
    if (focusEl) focusEl.focus();
    return false;
  }

  function removeItems(ids, message) {
    const entries = [];
    state.items.forEach((item, index) => {
      if (ids.includes(item.id)) entries.push({ item, index });
    });
    if (entries.length === 0) return;
    state.items = state.items.filter((it) => !ids.includes(it.id));
    undoEntries = entries;
    commit();
    showToast(message, true);
  }

  function undoRemove() {
    if (!undoEntries) return;
    // 원래 자리(앞쪽부터)에 다시 끼워 넣는다. 다른 탭에서 이미 되살렸으면 중복을 만들지 않는다.
    for (const { item, index } of undoEntries) {
      if (findItem(item.id)) continue;
      state.items.splice(Math.min(index, state.items.length), 0, item);
      state.nextId = Math.max(state.nextId, item.id + 1);
    }
    undoEntries = null;
    hideToast();
    commit();
  }

  // ---------- 제자리 편집 ----------

  function startEdit(btn, item, field) {
    const input = document.createElement('input');
    input.className = 'edit-input' + (field === 'price' ? ' num' : field === 'qty' ? ' qty' : '');
    if (field === 'name') {
      input.value = item.name;
      input.maxLength = 60;
    } else if (field === 'price') {
      input.value = item.price === null ? '' : String(item.price);
      input.inputMode = 'numeric';
      input.placeholder = '원';
    } else {
      input.value = String(item.qty);
      input.inputMode = 'numeric';
    }
    input.setAttribute('aria-label', btn.getAttribute('aria-label') || '');

    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      if (save) {
        const v = input.value;
        if (field === 'name') {
          const name = v.trim().slice(0, 60);
          if (name) item.name = name;
        } else if (field === 'price') {
          const p = parsePrice(v);
          if (!Number.isNaN(p)) item.price = p;
          else showToast('가격은 숫자로 적어 주세요. 바꾸지 않았습니다.', false);
        } else {
          const q = parseQty(v);
          if (!Number.isNaN(q)) item.qty = q;
          else showToast(`수량은 1~${MAX_QTY} 사이여야 합니다. 바꾸지 않았습니다.`, false);
        }
        commit();
      } else {
        render();
      }
    };

    input.addEventListener('keydown', (e) => {
      // 한글 조합 중의 Enter는 글자 확정용이므로 무시한다.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));

    btn.replaceWith(input);
    input.focus();
    input.select();
  }

  // ---------- 알림(되돌리기) ----------

  function showToast(message, withUndo) {
    clearTimeout(toastTimer);
    if (!withUndo) undoEntries = null;
    els.toastMsg.textContent = message;
    els.toastUndo.hidden = !withUndo;
    els.toast.hidden = false;
    toastTimer = setTimeout(() => {
      hideToast();
      undoEntries = null;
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
    item.checked = t.checked;
    commit();
  });

  els.list.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const item = findItem(Number(btn.closest('.item').dataset.id));
    if (!item) return;
    switch (btn.dataset.action) {
      case 'delete': removeItems([item.id], `'${item.name}'을(를) 지웠습니다.`); break;
      case 'edit-name': startEdit(btn, item, 'name'); break;
      case 'edit-qty': startEdit(btn, item, 'qty'); break;
      case 'edit-price': startEdit(btn, item, 'price'); break;
    }
  });

  els.sort.addEventListener('change', () => {
    if (SORTS.includes(els.sort.value)) state.sort = els.sort.value;
    commit();
  });

  els.checkedLast.addEventListener('change', () => {
    state.checkedLast = els.checkedLast.checked;
    commit();
  });

  els.clearChecked.addEventListener('click', () => {
    const ids = state.items.filter((it) => it.checked).map((it) => it.id);
    removeItems(ids, `체크한 ${ids.length}개를 지웠습니다.`);
  });

  els.toastUndo.addEventListener('click', undoRemove);

  // 다른 탭에서 고치면 이 탭도 따라간다. 편집 중인 칸이 있으면 덮어쓰지 않는다.
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    if (document.activeElement && document.activeElement.classList.contains('edit-input')) return;
    state = load();
    render();
  });

  render();
})();

'use strict';
// RushMeal shop dashboard. Polls every 4 s; all data is rendered with textContent, never innerHTML.

const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid);
  return n;
};
const api = async (path, body) => {
  const res = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401 && !path.endsWith('/login')) location.href = '/shop/login';
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
};

// ---------- login ----------
if ($('#login')) {
  $('#login').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#err').textContent = '';
    const btn = e.submitter;
    btn.disabled = true;
    try {
      await api('/shop/login', { phone: $('#phone').value, password: $('#pw').value });
      location.href = '/shop';
    } catch (err) {
      $('#err').textContent = err.message;
      btn.disabled = false;
    }
  });
}

// ---------- dashboard ----------
if ($('#tab-orders')) {
  const MIN = 60_000;
  const time = (ms) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
  const mmss = (ms) => {
    const s = Math.max(0, Math.round(Math.abs(ms) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  let state = null;
  let skew = 0; // server clock minus this phone's clock
  const now = () => Date.now() + skew;
  const seen = new Set(); // order ids already announced
  let firstLoad = true;

  // ---- alarm: repeats while any order is waiting for the shop ----
  let audio = null;
  let wake = null;
  const tone = (freq, at, len = 0.22) => {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = 'square';
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, audio.currentTime + at);
    g.gain.exponentialRampToValueAtTime(0.5, audio.currentTime + at + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + at + len);
    o.connect(g).connect(audio.destination);
    o.start(audio.currentTime + at);
    o.stop(audio.currentTime + at + len + 0.05);
  };
  const ring = () => {
    if (audio) [0, 0.28, 0.56].forEach((t, i) => tone(i === 1 ? 1320 : 990, t));
    navigator.vibrate?.([300, 120, 300]);
  };
  const needsShop = () => (state?.orders ?? []).filter((o) => o.state === 'paid' || (o.cancel_requested_at && o.state === 'preparing'));
  setInterval(() => { if (needsShop().length) ring(); }, 3000);

  const keepAwake = async () => {
    try { wake = await navigator.wakeLock?.request('screen'); } catch { /* not supported or battery saver */ }
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && wake !== null) keepAwake();
    if (!document.hidden) document.title = 'RushMeal · Orders';
  });
  $('#start-btn').addEventListener('click', () => {
    $('#start').hidden = true; // first, so a browser that blocks sound never leaves the shop stuck here
    try {
      audio = new AudioContext();
      audio.resume().then(() => tone(990, 0), () => {});
    } catch { audio = null; }
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    keepAwake();
  });
  const notify = (o) => {
    document.title = `🔔 New order · ${o.number}`;
    if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
      try { new Notification(`New order ${o.number}`, { body: `₹${o.total} · ${o.items.map((i) => `${i.qty}× ${i.label}`).join(', ')}`, tag: `rm-${o.id}`, renotify: true }); } catch { /* some phones only allow it from a service worker */ }
    }
  };

  // ---- tabs ----
  for (const tab of document.querySelectorAll('[role=tab]')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('[role=tab]')) t.setAttribute('aria-selected', String(t === tab));
      for (const s of ['orders', 'menu', 'slots', 'today']) $(`#tab-${s}`).hidden = tab.dataset.tab !== s;
      if (tab.dataset.tab === 'menu') loadMenu();
      if (tab.dataset.tab === 'slots') loadSlots(), loadRiders();
    });
  }

  // ---- actions ----
  const act = async (o, body, btn) => {
    if (btn) btn.disabled = true;
    try {
      await api(`/shop/api/orders/${o.id}`, body);
      await refresh();
    } catch (err) {
      alert(err.message);
      if (btn) btn.disabled = false;
    }
  };
  const askCancel = (o) => {
    $('#cancel-title').textContent = `Cancel ${o.number}?`;
    $('#reasons').replaceChildren(...state.cancelReasons.map((r, i) =>
      el('label', {}, el('input', { type: 'radio', name: 'reason', value: r, required: true, checked: i === 0 }), r)));
    const d = $('#cancel-dialog');
    d.onclose = () => {
      if (d.returnValue !== 'ok') return;
      const reason = new FormData($('#cancel-form')).get('reason');
      if (reason) act(o, { kind: 'cancel', reason });
    };
    d.returnValue = '';
    d.showModal();
  };
  const askMinutes = (o) => {
    const d = $('#custom-dialog');
    $('#custom-min').value = state.shop.prepMin;
    d.onclose = () => {
      const m = Number($('#custom-min').value);
      if (d.returnValue === 'ok' && m >= 1 && m <= 120) act(o, { kind: 'accept', minutes: m });
    };
    d.returnValue = '';
    d.showModal();
  };

  // ---- order cards ----
  const items = (o) => el('ul', {}, o.items.map((i) => el('li', {}, `${i.qty} × ${i.label}`)));
  const card = (o) => {
    const top = el('div', { class: 'top' },
      el('span', { class: 'num' }, o.number),
      el('span', {}, o.name),
      o.scheduled_for ? el('span', { class: 'tag warn' }, `For ${time(o.scheduled_for)}`) : null,
      o.type === 'delivery' ? el('span', { class: 'tag' }, `🛵 ${o.address}`) : null,
      el('span', { class: 'code', 'aria-label': `Code ${o.code}` }, o.code));
    const body = [top, items(o), el('div', { class: 'small muted' }, `₹${o.total} paid`)];
    const actions = [];
    if (o.state === 'paid') {
      body.push(el('div', { class: 'small' }, el('strong', {}, 'Accept: '), 'tap when it will be ready'));
      for (const m of state.shop.prep_presets) actions.push(el('button', { class: 'primary', onclick: (e) => act(o, { kind: 'accept', minutes: m }, e.currentTarget) }, `${m} min`));
      actions.push(el('button', { onclick: () => askMinutes(o) }, 'Other'));
      actions.push(el('button', { class: 'link wide', onclick: () => askCancel(o) }, "Can't make it (refund)"));
    } else if (o.state === 'preparing' && o.type === 'delivery') {
      body.push(o.ready_at
        ? el('div', {}, el('strong', {}, 'Ready, waiting for the rider'))
        : el('div', {}, 'Ready by ', el('strong', {}, time(o.ready_by)), ' · ', el('span', { class: 'clock', 'data-until': o.ready_by }, '')));
      body.push(riderLine(o));
      if (!o.ready_at) actions.push(el('button', { class: 'primary big', onclick: (e) => act(o, { kind: 'ready' }, e.currentTarget) }, 'Ready for rider ✓'));
      else actions.push(el('button', { class: 'primary big', onclick: (e) => act(o, { kind: 'picked' }, e.currentTarget) }, 'Handed to rider ✓'));
      actions.push(el('button', { class: 'link wide', onclick: () => askCancel(o) }, 'Cancel (refund)'));
    } else if (o.state === 'out_for_delivery') {
      body.push(el('div', {}, el('strong', {}, `On the way${o.rider ? ` with ${o.rider.name}` : ''}`)));
      actions.push(el('button', { class: 'primary', onclick: (e) => confirm(`Has ${o.number} reached the student?`) && act(o, { kind: 'delivered' }, e.currentTarget) }, 'Delivered ✓'));
    } else if (o.state === 'preparing') {
      body.push(el('div', {}, 'Ready by ', el('strong', {}, time(o.ready_by)), ' · ', el('span', { class: 'clock', 'data-until': o.ready_by }, '')));
      if (o.cancel_requested_at) {
        body.push(el('div', { class: 'ask' }, el('strong', {}, 'Student asks to cancel. '), 'Approve to refund them in full, or keep the order.'));
        actions.push(el('button', { class: 'danger-fill', onclick: (e) => act(o, { kind: 'approve_cancel' }, e.currentTarget) }, 'Approve & refund'));
        actions.push(el('button', { onclick: (e) => act(o, { kind: 'reject_cancel' }, e.currentTarget) }, 'Keep order'));
      } else {
        actions.push(el('button', { class: 'primary big', onclick: (e) => act(o, { kind: 'ready' }, e.currentTarget) }, 'Ready ✓'));
        actions.push(el('button', { class: 'link wide', onclick: () => askCancel(o) }, 'Cancel (refund)'));
      }
    } else if (o.state === 'ready') {
      body.push(el('div', {}, 'Ready at ', time(o.ready_at), ' · waiting ', el('span', { class: 'clock', 'data-since': o.ready_at }, '')));
      actions.push(el('button', { class: 'primary big', onclick: (e) => act(o, { kind: 'collected' }, e.currentTarget) }, 'Collected ✓'));
      const noShowAt = o.ready_at + state.noShowAfterMin * MIN;
      actions.push(el('button', {
        class: 'link wide', 'data-noshow': noShowAt, disabled: now() < noShowAt,
        onclick: (e) => confirm(`Mark ${o.number} as not collected? There is no refund.`) && act(o, { kind: 'no_show' }, e.currentTarget),
      }, 'Not collected (no-show)'));
    } else {
      const label = { delivered: `Delivered ${o.collected_at ? time(o.collected_at) : ''}`, collected: `Collected ${o.collected_at ? time(o.collected_at) : ''}`, cancelled: `Cancelled: ${o.cancel_reason ?? ''}`, no_show: 'Not collected' }[o.state] ?? o.state;
      body.push(el('div', { class: `small ${o.state === 'collected' || o.state === 'delivered' ? 'muted' : 'error'}` }, label));
    }
    if (actions.length) body.push(el('div', { class: 'actions' }, actions));
    return el('article', { class: `card order s-${o.state}`, 'data-code': o.code ?? '', 'data-id': o.id }, body);
  };

  // Who is delivering it, and a way to hand it to someone else.
  const riderLine = (o) => {
    const status = o.rider ? `${o.rider.name}${o.rider.taken ? ' ✓' : ' (offered, not taken yet)'}` : 'No rider yet';
    const pick = el('select', { 'aria-label': `Rider for ${o.number}`, onchange: (e) => e.currentTarget.value && act(o, { kind: 'assign', riderId: Number(e.currentTarget.value) }) },
      el('option', { value: '' }, o.rider ? 'Give to…' : 'Assign…'),
      state.riders.filter((r) => r.id !== o.rider?.id).map((r) => el('option', { value: r.id }, r.name)));
    return el('div', { class: `row small ${o.rider?.taken ? '' : 'warn-text'}` }, el('span', {}, `Rider: ${status}`), state.riders.length ? pick : null);
  };

  const render = () => {
    const by = (s) => state.orders.filter((o) => s.includes(o.state));
    const groups = { new: by(['paid']), cooking: by(['preparing', 'accepted']), ready: by(['ready', 'out_for_delivery']), done: by(['collected', 'delivered', 'cancelled', 'no_show']).reverse() };
    $('#ready-title').textContent = state.shop.delivery ? 'Ready & on the way' : 'Ready for pickup';
    $('#slots-tab').textContent = state.shop.delivery ? 'Busy, slots & riders' : 'Busy & slots';
    groups.cooking.sort((a, b) => a.ready_by - b.ready_by);
    for (const [k, list] of Object.entries(groups)) {
      $(`#${k}`).replaceChildren(...list.map(card));
      $(`#n-${k}`).textContent = list.length || '';
    }
    const later = state.later;
    $('#later').textContent = later.length ? `Later today: ${later.length} scheduled (${[...new Set(later.map(time))].join(', ')}). They appear here when it's time to start.` : '';
    const waiting = needsShop().length;
    $('#badge').hidden = !waiting;
    $('#badge').textContent = waiting;
    const s = state.shop;
    $('#shop-name').textContent = s.name;
    $('#start-name').textContent = s.name;
    const paused = s.status !== 'active';
    $('#status-btn').textContent = paused ? 'Paused · tap to open' : s.open ? 'Taking orders' : 'Closed now';
    $('#status-btn').setAttribute('aria-pressed', String(paused));
    $('#t-orders').textContent = state.sales.orders;
    $('#t-total').textContent = `₹${state.sales.total.toLocaleString('en-IN')}`;
    $('#t-cancelled').textContent = state.sales.cancelled;
    $('#t-noshow').textContent = state.sales.noShows;
    $('#me').textContent = `Logged in as ${state.user.name} (${state.user.role})`;
    $('#settings').hidden = state.user.role !== 'owner';
    renderBusy();
    findCode();
    tick();
  };

  // Countdowns, every second, without rebuilding the cards.
  const tick = () => {
    const t = now();
    for (const n of document.querySelectorAll('[data-until]')) {
      const left = Number(n.dataset.until) - t;
      n.textContent = left >= 0 ? `${mmss(left)} left` : `LATE ${mmss(left)}`;
      n.classList.toggle('late', left < 0);
      n.closest('.order')?.classList.toggle('late', left < 0);
    }
    for (const n of document.querySelectorAll('[data-since]')) n.textContent = mmss(t - Number(n.dataset.since));
    for (const b of document.querySelectorAll('[data-noshow]')) b.disabled = t < Number(b.dataset.noshow);
  };
  setInterval(tick, 1000);

  const findCode = () => {
    const q = $('#code').value.trim().toUpperCase();
    let hits = 0;
    for (const c of document.querySelectorAll('#tab-orders .order')) {
      const hit = !!q && c.dataset.code === q;
      hits += hit;
      c.classList.toggle('match', hit);
      c.classList.toggle('dim', !!q && !hit);
    }
    $('#code-result').textContent = !q ? '' : hits ? '✓ Found' : q.length >= 3 ? 'No order with this code' : '';
    $('#code-result').className = `small ${q && !hits && q.length >= 3 ? 'error' : ''}`;
    if (q.length >= 3 && hits) document.querySelector('.order.match')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  $('#code').addEventListener('input', findCode);
  $('#code-form').addEventListener('submit', (e) => e.preventDefault());

  const refresh = async () => {
    try {
      const t0 = Date.now();
      state = await api('/shop/api/state');
      skew = state.now - Math.round((t0 + Date.now()) / 2);
      let fresh = false;
      for (const o of state.orders) {
        if (o.state === 'paid' && !seen.has(o.id)) {
          if (!firstLoad) notify(o), (fresh = true);
          seen.add(o.id);
        }
      }
      if (fresh) ring(); // straight away; the 3 s alarm keeps going until it's accepted
      firstLoad = false;
      $('#conn').textContent = '';
      // Don't yank the page while a dialog is open.
      if (!document.querySelector('dialog[open]')) render();
    } catch (err) {
      $('#conn').textContent = `Offline: ${err.message}`;
    }
  };

  // ---- pause / busy ----
  const saveSettings = async (body) => {
    try {
      const r = await api('/shop/api/settings', body);
      state.shop = r.shop;
      render();
      return true;
    } catch (err) {
      alert(err.message);
      return false;
    }
  };
  $('#status-btn').addEventListener('click', () => {
    const pausing = state.shop.status === 'active';
    if (pausing && !confirm('Pause new orders? Orders already paid still need to be made.')) return;
    saveSettings({ status: pausing ? 'paused' : 'active' });
  });
  const renderBusy = () => {
    $('#busy').replaceChildren(...[0, 10, 20, 30].map((m) =>
      el('button', { 'aria-pressed': String(state.shop.busy_extra_min === m), onclick: () => saveSettings({ busy_extra_min: m }) }, m ? `+${m} min` : 'Normal')));
  };

  // ---- slots ----
  const bar = (s) => {
    const i = el('i');
    i.style.width = `${s.cap ? Math.min(100, (s.used / s.cap) * 100) : 100}%`; // CSSOM, so the strict CSP allows it
    return i;
  };
  const loadSlots = async () => {
    const { slots, defaultCap } = await api('/shop/api/slots');
    $('#slots').replaceChildren(...(slots.length ? slots : []).map((s) => {
      const set = async (capacity) => {
        try { await api('/shop/api/slots', { slot: s.slot, capacity }); loadSlots(); } catch (err) { alert(err.message); }
      };
      return el('div', { class: `slot ${s.used >= s.cap ? 'full' : ''}` },
        el('strong', {}, time(s.slot)),
        el('div', {}, el('div', { class: 'meter', role: 'img', 'aria-label': `${s.used} of ${s.cap} taken` }, bar(s)),
          el('span', { class: 'small muted' }, `${s.used} taken`, s.override ? ' · changed ' : '', s.override ? el('button', { class: 'link small', onclick: () => set(null) }, `reset to ${defaultCap}`) : null)),
        el('div', { class: 'ctl' },
          el('button', { 'aria-label': `One less at ${time(s.slot)}`, disabled: s.cap <= 0, onclick: () => set(s.cap - 1) }, '−'),
          el('span', { class: 'cap' }, `${s.cap}`),
          el('button', { 'aria-label': `One more at ${time(s.slot)}`, disabled: s.cap >= 50, onclick: () => set(s.cap + 1) }, '+')));
    }));
    if (!slots.length) $('#slots').append(el('p', { class: 'muted' }, 'No more open slots today.'));
    const f = $('#settings');
    f.default_prep_min.value = state.shop.default_prep_min;
    f.slot_capacity.value = state.shop.slot_capacity;
    f.prep_presets.value = state.shop.prep_presets.join(', ');
  };
  $('#settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const presets = f.prep_presets.value.split(/[ ,]+/).filter(Boolean).map(Number);
    const ok = await saveSettings({ default_prep_min: Number(f.default_prep_min.value), slot_capacity: Number(f.slot_capacity.value), prep_presets: presets });
    $('#settings-msg').textContent = ok ? 'Saved ✓' : '';
    if (ok) loadSlots();
  });

  // ---- riders (owner, delivery shops) ----
  const loadRiders = async () => {
    const box = $('#riders-card');
    box.hidden = !(state.shop.delivery && state.user.role === 'owner');
    if (box.hidden) return;
    const { riders } = await api('/shop/api/riders');
    $('#riders').replaceChildren(...(riders.length ? riders : []).map((r) => el('div', { class: `item ${r.active ? '' : 'off'}` },
      el('span', {}, el('span', { class: 'name' }, r.name), el('br'), el('span', { class: 'small muted' }, `+${r.phone}`)),
      el('button', { onclick: async () => { try { await api(`/shop/api/riders/${r.id}`, { active: !r.active }); loadRiders(); refresh(); } catch (err) { alert(err.message); } } }, r.active ? 'Remove' : 'Add back'))));
    if (!riders.length) $('#riders').append(el('p', { class: 'muted small' }, 'No riders yet. Delivery orders need at least one.'));
  };
  $('#rider-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await api('/shop/api/riders', { name: f.rname.value, phone: f.rphone.value });
      f.reset();
      loadRiders();
      refresh();
    } catch (err) { alert(err.message); }
  });

  // ---- menu ----
  const loadMenu = async () => {
    const { sections } = await api('/shop/api/menu');
    $('#menu').replaceChildren(...sections.map((s) =>
      el('div', { class: 'card' }, el('h3', {}, s.title), s.items.map((i) => {
        const row = el('div', { class: `item ${i.available ? '' : 'off'}` },
          el('span', {}, el('span', { class: 'name' }, i.name), el('br'), el('span', { class: 'small muted' }, i.price)));
        const sw = el('button', {
          class: 'switch', role: 'switch', 'aria-checked': String(i.available), 'aria-label': `${i.name} available`,
          onclick: async () => {
            const next = sw.getAttribute('aria-checked') !== 'true';
            try {
              await api('/shop/api/menu', { itemId: i.id, available: next });
              sw.setAttribute('aria-checked', String(next));
              row.classList.toggle('off', !next);
            } catch (err) { alert(err.message); }
          },
        });
        row.append(sw);
        return row;
      }))));
  };

  $('#logout').addEventListener('click', async () => { await api('/shop/logout', {}); location.href = '/shop/login'; });

  refresh();
  setInterval(refresh, 4000);
}

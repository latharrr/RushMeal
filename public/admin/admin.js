'use strict';
// RushMeal super admin. All data is rendered with textContent, never innerHTML.

const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'value') n.value = v;
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid);
  return n;
};
const api = async (path, body) => {
  const res = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401 && !path.endsWith('/login')) location.href = '/admin/login';
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
};
// Runs an action from a button; shows errors, re-enables on failure.
const run = async (btn, fn) => {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { alert(err.message); }
  if (btn && btn.isConnected) btn.disabled = false;
};

if ($('#admin-login')) {
  $('#admin-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#err').textContent = '';
    try {
      await api('/admin/login', { password: $('#pw').value, code: $('#code').value });
      location.href = '/admin';
    } catch (err) {
      $('#err').textContent = err.message;
    }
  });
}

if ($('#tab-overview')) {
  const IST = { timeZone: 'Asia/Kolkata' };
  const when = (ms) => (ms ? new Date(ms).toLocaleString('en-IN', { ...IST, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');
  const rs = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  const table = (head, rows) => el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, head.map((h) => el('th', { class: h.startsWith('₹') || h === 'Amount' ? 'num' : '' }, h)))),
    el('tbody', {}, rows)));
  const empty = (text) => el('p', { class: 'muted' }, text);
  let overview = null;

  // ---- tabs ----
  const loaders = {};
  const show = (name) => {
    for (const t of document.querySelectorAll('[role=tab]')) t.setAttribute('aria-selected', String(t.dataset.tab === name));
    for (const t of document.querySelectorAll('[role=tab]')) $(`#tab-${t.dataset.tab}`).hidden = t.dataset.tab !== name;
    loaders[name]?.().catch((err) => alert(err.message));
  };
  for (const t of document.querySelectorAll('[role=tab]')) t.addEventListener('click', () => show(t.dataset.tab));

  // ---- overview + header ----
  loaders.overview = async () => {
    overview = await api('/admin/api/overview');
    const o = overview;
    $('#ordering-btn').textContent = o.orderingPaused ? 'Ordering paused · resume' : 'Ordering on';
    $('#ordering-btn').setAttribute('aria-pressed', String(o.orderingPaused));
    $('#b-refunds').hidden = !o.failedRefunds;
    $('#b-refunds').textContent = o.failedRefunds;
    $('#b-chats').hidden = !o.chats;
    $('#b-chats').textContent = o.chats;
    const total = o.shops.reduce((s, x) => s + x.sales, 0);
    $('#tab-overview').replaceChildren(
      el('div', { class: 'tiles' },
        el('div', { class: 'tile' }, el('span', {}, String(o.shops.reduce((s, x) => s + (x.orders || 0), 0))), 'Orders today'),
        el('div', { class: 'tile' }, el('span', {}, `₹${total.toLocaleString('en-IN')}`), 'Sales today'),
        el('div', { class: 'tile' }, el('span', { class: o.failedRefunds ? 'bad-text' : '' }, String(o.failedRefunds)), 'Failed refunds'),
        el('div', { class: 'tile' }, el('span', { class: o.chats ? 'bad-text' : '' }, String(o.chats)), 'Waiting to talk to a person')),
      el('h2', {}, `Shops · ${o.today}`),
      table(['Shop', 'Status', 'Orders', '₹ Sales', 'Live', 'Not accepted 10+ min'], o.shops.map((s) =>
        el('tr', {}, el('td', {}, s.name), el('td', { class: s.status === 'active' ? '' : 'bad-text' }, s.status),
          el('td', { class: 'num' }, String(s.orders || 0)), el('td', { class: 'num' }, `₹${s.sales}`),
          el('td', { class: 'num' }, String(s.live || 0)), el('td', { class: `num ${s.waiting ? 'bad-text' : ''}` }, String(s.waiting || 0))))),
    );
  };
  $('#ordering-btn').addEventListener('click', (e) => run(e.currentTarget, async () => {
    const pause = !overview.orderingPaused;
    if (pause && !confirm('Pause ALL new orders on RushMeal? Paid orders and shop dashboards keep working.')) return;
    await api('/admin/api/ordering', { paused: pause });
    await loaders.overview();
  }));
  $('#logout').addEventListener('click', async () => { await api('/admin/logout', {}); location.href = '/admin/login'; });

  // ---- orders ----
  const orderRow = (o) => el('tr', { class: 'click', tabindex: '0', onclick: () => openOrder(o.id), onkeydown: (e) => e.key === 'Enter' && openOrder(o.id) },
    el('td', {}, o.number), el('td', {}, o.shop), el('td', {}, o.name), el('td', {}, `+${o.phone}`),
    el('td', {}, o.state), el('td', { class: 'num' }, `₹${o.total}`), el('td', {}, when(o.created_at)));
  loaders.orders = async () => {
    const { orders } = await api(`/admin/api/orders?q=${encodeURIComponent($('#q').value)}`);
    $('#order-list').replaceChildren(orders.length ? table(['Order', 'Shop', 'Name', 'Phone', 'State', 'Amount', 'Placed'], orders.map(orderRow)) : empty('No orders found.'));
  };
  $('#order-search').addEventListener('submit', (e) => { e.preventDefault(); $('#order-detail').replaceChildren(); loaders.orders(); });
  const openOrder = async (id) => {
    const d = await api(`/admin/api/orders/${id}`);
    const o = d.order;
    const actions = [];
    if (['paid', 'accepted', 'preparing'].includes(o.state)) {
      actions.push(el('button', { class: 'danger-fill', onclick: (e) => run(e.currentTarget, async () => {
        const reason = prompt(`Cancel ${o.number} and refund ₹${o.total} in full? Reason (the student sees it):`);
        if (!reason?.trim()) return;
        await api(`/admin/api/orders/${o.id}/cancel`, { reason });
        await openOrder(o.id);
      }) }, 'Cancel & refund'));
    }
    if (o.paid_at && o.state !== 'cancelled' && !d.refunds.some((r) => r.payment_id === o.payment_id)) {
      actions.push(el('button', { onclick: (e) => run(e.currentTarget, async () => {
        const amount = Number(prompt(`Refund how much for ${o.number}? (₹1 to ₹${o.total}, e.g. a missing item)`));
        if (!Number.isInteger(amount) || amount < 1) return;
        const reason = prompt('Reason (the student sees it):');
        if (!reason?.trim()) return;
        const r = await api(`/admin/api/orders/${o.id}/refund`, { amount, reason });
        if (!r.ok) alert('Razorpay refused the refund. It is in the Refunds tab to retry.');
        await openOrder(o.id);
      }) }, 'Refund part or all'));
    }
    $('#order-detail').replaceChildren(el('div', { class: 'card' },
      el('h2', {}, `${o.number} · ${o.shop} · ${o.state}`),
      el('p', {}, `${o.name} · +${o.phone} · ₹${o.total}${o.pickup_code ? ` · code ${o.pickup_code}` : ''}${o.scheduled_for ? ` · for ${when(o.scheduled_for)}` : ''}`),
      el('ul', {}, d.lines.map((l) => el('li', {}, `${l.qty} × ${l.label} = ₹${l.amount}`))),
      o.payment_id ? el('p', { class: 'small muted' }, `Payment ${o.payment_id}${o.gateway_fee_paise ? ` · Razorpay fee ${rs(o.gateway_fee_paise)}` : ''}`) : null,
      d.refunds.length ? el('div', {}, el('h3', {}, 'Refunds'), d.refunds.map((r) => el('p', { class: 'small' }, `${rs(r.amount_paise)} · ${r.status} · ${r.reason}${r.error ? ` · ${r.error}` : ''}`))) : null,
      actions.length ? el('div', { class: 'actions' }, actions) : null,
      el('details', {}, el('summary', {}, 'History'),
        table(['When', 'Event', 'Details'], d.events.map((ev) => el('tr', {}, el('td', {}, when(ev.at)), el('td', {}, ev.type), el('td', { class: 'small' }, ev.data ?? ''))))),
    ));
    $('#order-detail').scrollIntoView({ behavior: 'smooth' });
  };

  // ---- refunds ----
  loaders.refunds = async () => {
    const { refunds } = await api(`/admin/api/refunds?status=${$('#refund-filter').value}`);
    $('#refund-list').replaceChildren(refunds.length ? table(['Order', 'Shop', 'Amount', 'Status', 'Reason', 'When', ''], refunds.map((r) =>
      el('tr', {}, el('td', {}, r.number), el('td', {}, r.shop), el('td', { class: 'num' }, rs(r.amount_paise)),
        el('td', { class: r.status === 'failed' ? 'bad-text' : '' }, r.status), el('td', { class: 'small' }, r.reason, r.error ? el('div', { class: 'error' }, r.error) : null),
        el('td', {}, when(r.updated_at)),
        el('td', {}, r.status === 'failed' ? el('button', { class: 'primary', onclick: (e) => run(e.currentTarget, async () => {
          const res = await api(`/admin/api/refunds/${r.id}/retry`, {});
          if (!res.ok) alert(`Still failing: ${res.refund.error}`);
          await loaders.refunds();
        }) }, 'Retry') : null)))) : empty('Nothing here.'));
  };
  $('#refund-filter').addEventListener('change', () => loaders.refunds());

  // ---- payouts ----
  loaders.payouts = async () => {
    const d = await api(`/admin/api/payouts${$('#upto').value ? `?upto=${$('#upto').value}` : ''}`);
    $('#upto').value = d.upto;
    $('#csv-pending').href = `/admin/api/payouts/pending.csv?upto=${d.upto}`;
    $('#payout-list').replaceChildren(d.pending.length ? table(['Shop', 'Pay to', 'Since', '₹ Sales', '₹ Refunds', '₹ Fees', 'Amount', ''], d.pending.map((p) => {
      const ref = el('input', { placeholder: 'UTR / UPI ref', 'aria-label': `Transfer reference for ${p.name}`, maxlength: '100' });
      const fees = p.parts.platform_fee + p.parts.fee_reversal + p.parts.monthly_fee + p.parts.gateway_fee;
      return el('tr', {}, el('td', {}, p.name), el('td', { class: 'small' }, p.payoutDetails || '—'), el('td', {}, p.since),
        el('td', { class: 'num' }, rs(p.parts.sale)), el('td', { class: 'num' }, rs(p.parts.refund)), el('td', { class: 'num' }, rs(fees + p.parts.adjustment)),
        el('td', { class: `num ${p.amount <= 0 ? 'bad-text' : ''}` }, rs(p.amount)),
        el('td', {}, p.amount > 0 ? el('div', { class: 'row' }, ref, el('button', { class: 'primary', onclick: (e) => run(e.currentTarget, async () => {
          if (!confirm(`Mark ${rs(p.amount)} to ${p.name} as paid, up to ${d.upto}?`)) return;
          await api('/admin/api/payouts', { shopId: p.shopId, upto: d.upto, reference: ref.value });
          await loaders.payouts();
        }) }, 'Mark paid')) : el('span', { class: 'small muted' }, 'Carries to the next payout')));
    })) : empty('Nothing due up to this date.'));
    $('#payout-recent').replaceChildren(d.recent.length ? table(['Shop', 'Up to', 'Amount', 'Reference', 'Paid'], d.recent.map((p) =>
      el('tr', {}, el('td', {}, p.name), el('td', {}, p.upto_date), el('td', { class: 'num' }, rs(p.amount_paise)), el('td', {}, p.reference), el('td', {}, when(p.paid_at))))) : empty('No payouts yet.'));
  };
  $('#payout-form').addEventListener('submit', (e) => { e.preventDefault(); loaders.payouts(); });

  // ---- shops ----
  const field = (label, name, value, attrs = {}) => el('label', { class: attrs.full ? 'full' : '' }, label, el('input', { name, value: value ?? '', ...attrs, full: null }));
  const select = (label, name, value, options) => el('label', {}, label, el('select', { name }, options.map(([v, t]) => el('option', { value: v, selected: v === value }, t))));
  const shopForm = (s = {}) => {
    const f = el('form', { class: 'grid-form' },
      field('Slug (in links, can\'t change)', 'slug', s.slug, { required: true, pattern: '[a-z0-9-]{2,40}', readonly: !!s.slug }),
      field('Name', 'name', s.name, { required: true, maxlength: '60' }),
      field('Owner WhatsApp number', 'owner_phone', s.owner_phone, { required: true, inputmode: 'numeric' }),
      field('Open hours (e.g. 08:00-11:00,12:00-22:00)', 'open_hours', s.open_hours ?? '11:00-23:00', { required: true }),
      field('Usual prep (min)', 'default_prep_min', s.default_prep_min ?? 15, { type: 'number', min: '1', max: '120' }),
      select('Slot length', 'slot_minutes', String(s.slot_minutes ?? 10), [5, 10, 15, 20, 30, 60].map((m) => [String(m), `${m} min`])),
      field('Orders per slot', 'slot_capacity', s.slot_capacity ?? 6, { type: 'number', min: '0', max: '50' }),
      field('Timer buttons (min)', 'prep_presets', (s.prep_presets ?? [5, 10, 15]).join(', ')),
      select('RushMeal fee', 'fee_mode', s.fee_mode ?? 'none', [['none', 'None'], ['percent', '% of each sale'], ['monthly', 'Flat per month']]),
      field('Fee %', 'fee_percent', ((s.fee_percent_bps ?? 0) / 100).toString(), { type: 'number', min: '0', max: '50', step: '0.01' }),
      field('Fee per month (₹)', 'fee_monthly', s.fee_monthly ?? 0, { type: 'number', min: '0' }),
      field('Free until (no fee before)', 'fee_free_until', s.fee_free_until ?? '', { type: 'date' }),
      select('Razorpay fee paid by', 'gateway_fee_payer', s.gateway_fee_payer ?? 'rushmeal', [['rushmeal', 'RushMeal'], ['shop', 'Shop (deducted from payout)']]),
      select('Pickup', 'pickup_enabled', String(s.pickup_enabled ?? 1), [['1', 'On'], ['0', 'Off']]),
      select('Delivery (shop\'s own riders)', 'delivery_enabled', String(s.delivery_enabled ?? 0), [['0', 'Off'], ['1', 'On']]),
      field('Delivery fee (₹, 0 = free)', 'delivery_fee', s.delivery_fee ?? 0, { type: 'number', min: '0', max: '500' }),
      field('Delivers to (shown to students)', 'delivery_area', s.delivery_area, { maxlength: '120' }),
      field('Blocks (comma separated, empty = any)', 'delivery_blocks', (s.delivery_blocks ?? []).join(', '), { full: true }),
      field('Payout UPI / bank details', 'payout_details', s.payout_details, { maxlength: '200', full: true }),
      el('div', { class: 'full row' }, el('button', { class: 'primary' }, s.slug ? 'Save shop' : 'Add shop (starts paused)'), el('span', { class: 'small', role: 'status' })));
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(f));
      const body = {
        slug: v.slug, name: v.name, owner_phone: v.owner_phone, open_hours: v.open_hours,
        default_prep_min: Number(v.default_prep_min), slot_minutes: Number(v.slot_minutes), slot_capacity: Number(v.slot_capacity),
        prep_presets: v.prep_presets.split(/[ ,]+/).filter(Boolean).map(Number), fee_mode: v.fee_mode,
        fee_percent_bps: Math.round(Number(v.fee_percent) * 100), fee_monthly: Number(v.fee_monthly),
        fee_free_until: v.fee_free_until || null, gateway_fee_payer: v.gateway_fee_payer, payout_details: v.payout_details,
        pickup_enabled: v.pickup_enabled === '1', delivery_enabled: v.delivery_enabled === '1', delivery_fee: Number(v.delivery_fee),
        delivery_area: v.delivery_area, delivery_blocks: v.delivery_blocks.split(',').map((x) => x.trim()).filter(Boolean),
      };
      if (!s.slug && !v.fee_free_until) delete body.fee_free_until; // server default: month one free
      run(e.submitter, async () => {
        await api('/admin/api/shops', body);
        f.querySelector('[role=status]').textContent = 'Saved ✓';
        await loaders.shops();
      });
    });
    return f;
  };
  const shopCard = (s) => {
    const status = (to, label, cls = '') => el('button', { class: cls, disabled: s.status === to, onclick: (e) => run(e.currentTarget, async () => {
      if (to === 'killed' && !confirm(`Kill ${s.name}? It disappears for students and every shop login is signed out.`)) return;
      const r = await api(`/admin/api/shops/${s.id}/status`, { status: to });
      if (r.liveOrders) alert(`${s.name} still has ${r.liveOrders} paid order(s) in progress. Cancel them from Orders if the shop can't make them.`);
      await loaders.shops();
    }) }, label);
    const menuText = el('textarea', { class: 'mono', 'aria-label': `Menu for ${s.name}`, placeholder: 'Paste JSON ({"menu": {"category": [{"name": "...", "price": 100}]}}) or CSV (category,name,price — sized price as regular=150;family=250)' });
    const fmt = el('select', { 'aria-label': 'Menu format' }, el('option', { value: 'json' }, 'JSON'), el('option', { value: 'csv' }, 'CSV'));
    const user = el('form', { class: 'grid-form' },
      field('Phone', 'phone', '', { required: true, inputmode: 'numeric' }), field('Name', 'name', '', { required: true }),
      select('Role', 'role', 'owner', [['owner', 'Owner'], ['staff', 'Staff']]),
      field('Password (10+ chars; tell them in person)', 'password', '', { required: true, minlength: '10', type: 'password', autocomplete: 'new-password' }),
      el('div', {}, el('button', { class: 'primary' }, 'Save login')));
    user.addEventListener('submit', (e) => { e.preventDefault(); run(e.submitter, async () => {
      await api(`/admin/api/shops/${s.id}/users`, Object.fromEntries(new FormData(user)));
      await loaders.shops();
    }); });
    const adj = el('form', { class: 'row wrap' },
      el('input', { name: 'amount', type: 'number', placeholder: '₹ (+ pay more, − deduct)', 'aria-label': 'Adjustment in rupees', required: true }),
      el('input', { name: 'note', placeholder: 'Why', 'aria-label': 'Reason', required: true }),
      el('button', {}, 'Add to ledger'));
    adj.addEventListener('submit', (e) => { e.preventDefault(); run(e.submitter, async () => {
      const v = Object.fromEntries(new FormData(adj));
      await api(`/admin/api/shops/${s.id}/adjust`, { amount: Number(v.amount), note: v.note });
      adj.reset();
      alert('Added. It shows in the next payout.');
    }); });
    return el('div', { class: 'card' },
      el('div', { class: 'row wrap' }, el('h3', {}, s.name), el('span', { class: `tag ${s.status === 'active' ? '' : 'bad'}` }, s.status), el('span', { class: 'small muted' }, `${s.slug} · ${s.items} items · +${s.owner_phone}${s.delivery_enabled ? ` · delivery, ${s.riders} rider(s)` : ''}`)),
      el('div', { class: 'actions' }, status('active', 'Activate', 'primary'), status('paused', 'Pause'), status('killed', 'Kill switch', 'danger-line')),
      el('details', {}, el('summary', {}, 'Settings & fees'), shopForm(s)),
      el('details', {}, el('summary', {}, `Logins (${s.users.length})`),
        s.users.length ? table(['Phone', 'Name', 'Role', ''], s.users.map((u) => el('tr', {}, el('td', {}, `+${u.phone}`), el('td', {}, u.name), el('td', {}, u.role),
          el('td', {}, el('button', { onclick: (e) => run(e.currentTarget, async () => { await api(`/admin/api/users/${u.id}/active`, { active: !u.active }); await loaders.shops(); }) }, u.active ? 'Disable' : 'Enable'))))) : null,
        user),
      el('details', {}, el('summary', {}, 'Import menu (replaces it)'), el('div', { class: 'grid-form' }, el('div', { class: 'full' }, menuText),
        fmt, el('button', { class: 'primary', onclick: (e) => run(e.currentTarget, async () => {
          const r = await api(`/admin/api/shops/${s.id}/menu`, { format: fmt.value, text: menuText.value });
          alert(`Imported ${r.items} items. Sold-out flags were kept for items that still exist.`);
          await loaders.shops();
        }) }, 'Import'))),
      el('details', {}, el('summary', {}, 'Ledger adjustment'), adj));
  };
  loaders.shops = async () => {
    const { shops } = await api('/admin/api/shops');
    if (!$('#new-shop').childElementCount) $('#new-shop').append(shopForm());
    $('#shop-list').replaceChildren(...shops.map(shopCard));
  };

  // ---- chats ----
  loaders.chats = async () => {
    const { chats } = await api('/admin/api/chats');
    $('#chat-list').replaceChildren(...(chats.length ? chats.map((c) => {
      const box = el('textarea', { rows: '2', maxlength: '1000', 'aria-label': `Reply to ${c.name ?? c.phone}`, placeholder: c.canReply ? 'Reply on WhatsApp as RushMeal' : 'Outside the 24 h window: WhatsApp won\'t deliver' });
      return el('div', { class: 'card' },
        el('div', { class: 'row wrap' }, el('h3', {}, c.name ?? 'Student'), el('span', {}, `+${c.phone}`), el('span', { class: 'small muted' }, `bot quiet until ${when(c.until)}`)),
        c.orders.length ? el('p', { class: 'small muted' }, c.orders.map((o) => `${o.number} ${o.shop} ${o.state} ₹${o.total}`).join(' · ')) : null,
        el('div', { class: 'msgs' }, c.messages.map((m) => el('div', { class: `msg ${m.dir}` }, m.text, el('div', { class: 'small muted' }, when(m.at))))),
        box,
        el('div', { class: 'actions' },
          el('button', { class: 'primary', disabled: !c.canReply, onclick: (e) => run(e.currentTarget, async () => {
            if (!box.value.trim()) return;
            await api(`/admin/api/chats/${c.phone}/send`, { text: box.value });
            await loaders.chats();
          }) }, 'Send'),
          el('button', { onclick: (e) => run(e.currentTarget, async () => { await api(`/admin/api/chats/${c.phone}/close`, {}); await loaders.chats(); }) }, 'Hand back to the bot')));
    }) : [empty('Nobody is waiting.')]));
  };

  // ---- audit ----
  loaders.audit = async () => {
    const { entries } = await api('/admin/api/audit');
    $('#audit-list').replaceChildren(table(['When', 'Who', 'Action', 'Target', 'Details'], entries.map((a) =>
      el('tr', {}, el('td', {}, when(a.at)), el('td', {}, a.actor), el('td', {}, a.action), el('td', {}, a.target ?? ''), el('td', { class: 'small' }, a.data ?? '')))));
  };

  show('overview');
  // Keep the header badges fresh without re-rendering whatever tab is open.
  setInterval(() => { if (!$('#tab-overview').hidden) loaders.overview(); else api('/admin/api/overview').then((o) => { overview = o; $('#b-refunds').hidden = !o.failedRefunds; $('#b-refunds').textContent = o.failedRefunds; $('#b-chats').hidden = !o.chats; $('#b-chats').textContent = o.chats; }).catch(() => {}); }, 15000);
}

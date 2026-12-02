'use strict';
// Student orders page. The signed token is the last part of the URL. textContent only.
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
const token = location.pathname.split('/').pop();
const base = `/s/api/${encodeURIComponent(token)}`;
const time = (ms) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const day = (ms) => new Date(ms).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const call = async (path, body) => {
  const res = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
  return data;
};
let skew = 0;
let data = null;

// Progress for the order's kind: pickup or delivery.
const STEPS = {
  pickup: [['paid', 'Paid'], ['preparing', 'Cooking'], ['ready', 'Ready'], ['collected', 'Collected']],
  delivery: [['paid', 'Paid'], ['preparing', 'Cooking'], ['out_for_delivery', 'On the way'], ['delivered', 'Delivered']],
};
const ORDER = ['awaiting_payment', 'paid', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'collected', 'delivered'];
const steps = (o) => {
  const at = ORDER.indexOf(o.state);
  return el('ol', { class: 'steps', 'aria-label': `Status: ${o.label}` }, STEPS[o.type].map(([s, label]) =>
    el('li', { class: ORDER.indexOf(s) <= at ? 'done' : '' }, label)));
};

const act = async (o, body, btn, confirmText) => {
  if (confirmText && !confirm(confirmText)) return;
  if (btn) btn.disabled = true;
  try {
    await call(`${base}/orders/${o.id}`, body);
    if (body.action === 'again') alert('Your items are back in your cart. Check WhatsApp to finish the order.');
    if (body.action === 'report') alert("Thanks. Someone from RushMeal will reply on WhatsApp.");
  } catch (err) {
    alert(err.message);
  }
  load();
};

const card = (o) => {
  const live = !['collected', 'delivered', 'cancelled', 'expired', 'no_show'].includes(o.state);
  const body = [
    el('div', { class: 'top' }, el('span', { class: 'num' }, o.number), el('span', {}, o.shop), o.code && live ? el('span', { class: 'code', 'aria-label': `Pickup code ${o.code}` }, o.code) : null),
    o.address ? el('div', { class: 'small' }, `🛵 ${o.address}`) : null,
    el('ul', {}, o.items.map((i) => el('li', {}, `${i.qty} × ${i.label}`, el('span', { class: 'muted' }, ` ₹${i.amount}`)))),
    el('div', { class: 'small muted' }, o.deliveryFee ? `Delivery ₹${o.deliveryFee} · ` : '', `Total ₹${o.total} · ${day(o.createdAt)}`),
  ];
  if (['paid', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'collected', 'delivered'].includes(o.state)) body.push(steps(o));
  const status = {
    awaiting_payment: 'Waiting for payment',
    expired: 'Payment link expired. Nothing was charged.',
    paid: o.scheduledFor ? `Paid. To be ready at ${time(o.scheduledFor)}; waiting for the shop to accept.` : 'Paid. Waiting for the shop to accept.',
    preparing: o.type !== 'delivery' ? `Cooking. Ready about ${time(o.readyBy)}.`
      : o.readyAt ? 'Ready. The rider is picking it up.' : `Cooking. Ready about ${time(o.readyBy)}, then a rider brings it.`,
    ready: `Ready since ${time(o.readyAt)}. Show code ${o.code} at the counter.`,
    out_for_delivery: 'On the way to you.',
    collected: `Collected ${o.doneAt ? time(o.doneAt) : ''}`,
    delivered: `Delivered ${o.doneAt ? time(o.doneAt) : ''}`,
    cancelled: `Cancelled${o.cancelReason ? `: ${o.cancelReason}` : ''}`,
    no_show: 'Not collected within 30 minutes of being ready (no refund).',
  }[o.state] ?? o.label;
  body.push(el('p', { class: o.state === 'cancelled' ? 'error' : '' }, el('strong', {}, status),
    o.state === 'preparing' && !o.readyAt ? [' · ', el('span', { class: 'clock', 'data-until': o.readyBy })] : null));
  if (o.cancelRequested) body.push(el('p', { class: 'ask small' }, 'You asked the shop to cancel. You will hear back on WhatsApp.'));
  for (const r of o.refunds) body.push(el('p', { class: 'small' }, `Refund ₹${r.amount}: ${r.status === 'processed' ? 'done' : r.status === 'delayed' ? 'delayed, RushMeal is retrying' : 'started, 5-7 working days'}`));

  const actions = [];
  if (o.payUrl) actions.push(el('a', { class: 'button primary', href: o.payUrl, rel: 'noopener' }, `Pay ₹${o.total}`));
  if (o.canCancel) actions.push(el('button', { class: 'link', onclick: (e) => act(o, { action: 'cancel' }, e.currentTarget, `Cancel ${o.number}?${o.state === 'paid' ? ' You get a full refund.' : ''}`) }, 'Cancel order'));
  if (o.canAskCancel) actions.push(el('button', { class: 'link', onclick: (e) => act(o, { action: 'ask_cancel' }, e.currentTarget, `The shop has started on ${o.number}. Ask them to cancel it? If they agree you get a full refund.`) }, 'Ask shop to cancel'));
  if (!live) actions.push(el('button', { onclick: (e) => act(o, { action: 'again' }, e.currentTarget) }, 'Order again'));
  if (actions.length) body.push(el('div', { class: 'actions' }, actions));
  if (o.canReport) {
    const ta = el('textarea', { rows: '2', maxlength: '500', 'aria-label': `What was wrong with ${o.number}`, placeholder: 'What was wrong or missing?' });
    body.push(el('details', {}, el('summary', {}, 'Something wrong or missing?'),
      el('div', { class: 'msg-form' }, ta, el('button', { onclick: (e) => ta.value.trim() && act(o, { action: 'report', text: ta.value }, e.currentTarget) }, 'Send to RushMeal'))));
  }
  return el('article', { class: `card order ${live ? 's-live' : ''}`, id: o.number }, body);
};

const tick = () => {
  const t = Date.now() + skew;
  for (const n of document.querySelectorAll('[data-until]')) {
    const left = Math.round((Number(n.dataset.until) - t) / 60000);
    n.textContent = left > 0 ? `about ${left} min` : 'any minute now';
  }
};
setInterval(tick, 15000);

const load = async () => {
  try {
    data = await call(base);
    skew = data.now - Date.now();
    $('#hello').textContent = data.name ? `Hi ${data.name.split(' ')[0]}. This page updates by itself.` : 'This page updates by itself.';
    if (data.whatsapp) Object.assign($('#wa'), { hidden: false, href: `https://wa.me/${data.whatsapp}` });
    $('#orders').replaceChildren(...(data.orders.length ? data.orders.map(card) : [el('p', { class: 'muted' }, 'No orders yet. Say hi to RushMeal on WhatsApp to order.')]));
    tick();
    $('#conn').textContent = '';
    const target = location.hash && document.getElementById(location.hash.slice(1));
    if (target && !load.scrolled) target.scrollIntoView({ block: 'start' }), target.classList.add('match'), (load.scrolled = true);
  } catch (err) {
    if (err.status === 401) $('#orders').replaceChildren(el('p', { class: 'error' }, err.message));
    else $('#conn').textContent = 'Offline, retrying…';
  }
};

// ---- shops ----
const loadShops = async () => {
  const { shops } = await call(`${base}/shops`);
  $('#menu').replaceChildren();
  $('#shops').replaceChildren(...shops.map((s) => el('button', { class: 'card shop-card', onclick: () => loadMenu(s) },
    el('strong', {}, s.name),
    el('span', { class: `small ${s.taking ? 'ok-text' : 'muted'}` }, s.taking ? `Open · ready in ~${s.prepMin} min` : `Closed now · hours ${s.hours}`),
    el('span', { class: 'small muted' }, [s.pickup ? 'Pickup' : null, s.delivery ? `Delivery ${s.deliveryFee ? `₹${s.deliveryFee}` : 'free'}${s.area ? ` (${s.area})` : ''}` : null].filter(Boolean).join(' · ')))));
};
const loadMenu = async (s) => {
  const m = await call(`${base}/shops/${s.id}`);
  $('#shops').replaceChildren(el('button', { class: 'link', onclick: loadShops }, '← All shops'));
  $('#menu').replaceChildren(el('h2', {}, m.name),
    data?.whatsapp ? el('p', {}, el('a', { class: 'button primary', href: `https://wa.me/${data.whatsapp}?text=${encodeURIComponent(m.name)}` }, 'Order on WhatsApp')) : el('p', { class: 'muted small' }, 'To order, message RushMeal on WhatsApp.'),
    ...m.sections.map((sec) => el('div', { class: 'card' }, el('h3', {}, sec.title), sec.items.map((i) =>
      el('div', { class: `item ${i.available ? '' : 'off'}` }, el('span', { class: 'name' }, i.name), el('span', { class: 'small muted' }, i.available ? i.price : 'Sold out'))))));
};

for (const tab of document.querySelectorAll('[role=tab]')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('[role=tab]')) t.setAttribute('aria-selected', String(t === tab));
    $('#tab-orders').hidden = tab.dataset.tab !== 'orders';
    $('#tab-shops').hidden = tab.dataset.tab !== 'shops';
    if (tab.dataset.tab === 'shops') loadShops().catch((err) => alert(err.message));
  });
}
load();
setInterval(() => { if (!$('#tab-orders').hidden && !document.querySelector('textarea:focus')) load(); }, 10000);

'use strict';
// Rider deliveries page. The signed token is the last part of the URL. textContent only.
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
const base = `/rider/api/${encodeURIComponent(token)}`;
const time = (ms) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });

const act = async (d, verb, btn) => {
  if (verb === 'decline' && !confirm(`Pass ${d.number} to another rider?`)) return;
  if (verb === 'delivered' && !confirm(`Delivered ${d.number} to ${d.student ?? 'the student'}?`)) return;
  btn.disabled = true;
  try {
    const res = await fetch(`${base}/${d.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ verb }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  } catch (err) {
    alert(err.message);
  }
  load();
};

const card = (d) => {
  const actions = [];
  if (!d.taken) {
    actions.push(el('button', { class: 'primary', onclick: (e) => act(d, 'take', e.currentTarget) }, 'Take it'));
    actions.push(el('button', { onclick: (e) => act(d, 'decline', e.currentTarget) }, "Can't take it"));
  } else if (d.state === 'preparing') {
    actions.push(el('button', { class: 'primary big', onclick: (e) => act(d, 'picked', e.currentTarget) }, 'Picked up'));
  } else if (d.state === 'out_for_delivery') {
    actions.push(el('button', { class: 'primary big', onclick: (e) => act(d, 'delivered', e.currentTarget) }, 'Delivered ✓'));
  }
  return el('article', { class: `card order ${d.taken ? '' : 's-paid'}` },
    el('div', { class: 'top' }, el('span', { class: 'num' }, d.number), el('strong', {}, d.address)),
    el('div', {}, d.items),
    el('div', { class: 'small muted' }, `₹${d.total} paid online · collect nothing`),
    d.state === 'preparing' ? el('div', {}, d.readyAt ? el('strong', {}, 'Food is ready: pick it up') : `Ready about ${time(d.readyBy)}`) : null,
    d.state === 'out_for_delivery' ? el('div', {}, el('strong', {}, 'On the way')) : null,
    d.phone ? el('div', {}, `${d.student} · `, el('a', { href: `tel:+${d.phone}` }, `Call +${d.phone}`)) : null,
    actions.length ? el('div', { class: 'actions' }, actions) : null);
};

const load = async () => {
  try {
    const res = await fetch(base, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) {
      $('#list').replaceChildren(el('p', { class: 'error' }, data.error || 'This link no longer works.'));
      return;
    }
    $('#shop-name').textContent = `${data.shop} deliveries`;
    $('#hello').textContent = `Hi ${data.rider}. This page updates by itself.`;
    const open = data.deliveries.filter((d) => d.state !== 'delivered');
    const done = data.deliveries.filter((d) => d.state === 'delivered');
    $('#list').replaceChildren(...open.map(card));
    $('#done').replaceChildren(...done.map((d) => el('p', { class: 'small' }, `${d.number} · ${d.address}`)));
    $('#n-done').textContent = done.length || '';
    $('#conn').textContent = '';
  } catch {
    $('#conn').textContent = 'Offline, retrying…';
  }
};
load();
setInterval(load, 10000);

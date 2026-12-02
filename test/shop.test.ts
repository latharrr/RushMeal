// Milestone 3: shop login, dashboard API, owner WhatsApp buttons, reminders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { upsertShopUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { buildApp } from '../src/server.ts';
import { checkScheduled } from '../src/slots.ts';
import { timersOnce } from '../src/timers.ts';
import { touchStudent } from '../src/db.ts';
import { OWNER, PHONE, TEST_ENV, harness, ist, orderNow } from './helpers.ts';

const MIN = 60_000;
const PW = 'correct horse 42';

function dash(h: ReturnType<typeof harness>) {
  const app = buildApp(loadConfig(TEST_ENV), h.ctx);
  const login = async (phone: string, password = PW, ip = '10.0.0.1') => {
    const res = await app.inject({ method: 'POST', url: '/shop/login', payload: { phone, password }, remoteAddress: ip });
    const cookie = String(res.headers['set-cookie'] ?? '').match(/rm_shop=([^;]+)/)?.[1];
    return { res, cookie };
  };
  const as = (cookie: string | undefined) => ({
    get: (url: string) => app.inject({ method: 'GET', url, headers: { cookie: `rm_shop=${cookie}` } }),
    post: (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: { cookie: `rm_shop=${cookie}` } }),
  });
  return { app, login, as };
}
const addUser = (h: ReturnType<typeof harness>, shopId: number, phone: string, role: 'owner' | 'staff' = 'owner') =>
  upsertShopUser(h.db, { shopId, phone, name: role === 'owner' ? 'Ravi' : 'Sunil', role, password: PW });

test('login: phone + password, sessions end on logout, reset and kill switch', async () => {
  const h = harness();
  const { login, as, app } = dash(h);
  addUser(h, 1, '9811111111');
  assert.throws(() => addUser(h, 1, '98'), /phone/i);
  assert.throws(() => upsertShopUser(h.db, { shopId: 1, phone: '9811111112', name: 'X', role: 'staff', password: 'short' }), /at least/);

  assert.equal((await login('9811111111', 'wrong password')).res.statusCode, 401);
  assert.equal((await login('9800000000')).res.statusCode, 401); // unknown phone: same answer
  const { res, cookie } = await login('+91 98111 11111'); // typed with spaces and +91
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['set-cookie']), /HttpOnly; Secure; SameSite=Strict/);
  assert.equal((await as(cookie).get('/shop/api/state')).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/shop/api/state' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/shop' })).statusCode, 302);
  assert.equal((await as(cookie).get('/shop')).statusCode, 200);

  // Only a hash of the token is stored.
  const stored = h.db.prepare('SELECT token_hash FROM sessions').all() as { token_hash: string }[];
  assert.ok(stored.length === 1 && stored[0].token_hash !== cookie);

  await as(cookie).post('/shop/logout', {});
  assert.equal((await as(cookie).get('/shop/api/state')).statusCode, 401);

  const again = (await login('9811111111')).cookie;
  addUser(h, 1, '9811111111'); // password reset
  assert.equal((await as(again).get('/shop/api/state')).statusCode, 401);

  const third = (await login('9811111111')).cookie;
  h.db.prepare("UPDATE shops SET status = 'killed' WHERE id = 1").run();
  assert.equal((await as(third).get('/shop/api/state')).statusCode, 401);
  assert.equal((await login('9811111111')).res.statusCode, 401);
});

test('login is throttled after 5 wrong passwords for a phone', async () => {
  const h = harness();
  const { login } = dash(h);
  addUser(h, 1, '9811111111');
  for (let i = 0; i < 5; i++) assert.equal((await login('9811111111', 'nope nope nope')).res.statusCode, 401);
  assert.equal((await login('9811111111')).res.statusCode, 429); // even the right password waits
});

test('dashboard: only its own shop, no student phone numbers, scheduled orders appear at start time', async () => {
  const h = harness();
  const { login, as } = dash(h);
  addUser(h, 1, '9811111111');
  addUser(h, 2, '9822222222');
  const pizza = (await login('9811111111')).cookie;
  const chai = (await login('9822222222')).cookie;

  const o = await orderNow(h);
  await h.pay(o.id);
  let res = await as(pizza).get('/shop/api/state');
  const body = res.json();
  assert.deepEqual(body.orders.map((x: any) => x.number), [o.number]);
  assert.ok(!res.body.includes(PHONE.slice(2)), 'no student phone in the dashboard');
  assert.ok(!res.body.includes('pay_'), 'no payment ids');
  assert.equal(body.sales.total, 250);
  assert.equal((await as(chai).get('/shop/api/state')).json().orders.length, 0);

  // Another shop can't touch it.
  res = await as(chai).post(`/shop/api/orders/${o.id}`, { kind: 'accept', minutes: 10 });
  assert.equal(res.statusCode, 404);
  assert.equal((await as(pizza).post(`/shop/api/orders/${o.id}`, { kind: 'accept', minutes: 999 })).statusCode, 400);
  assert.equal((await as(pizza).post(`/shop/api/orders/${o.id}`, { kind: 'teleport' })).statusCode, 400);
  res = await as(pizza).post(`/shop/api/orders/${o.id}`, { kind: 'accept', minutes: 10 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().order.state, 'preparing');
  assert.equal((await as(pizza).post(`/shop/api/orders/${o.id}`, { kind: 'collected' })).statusCode, 409); // must be ready first

  // A 1:30 PM order is hidden until 1:00 PM (30 min = 20 prep + 10).
  await h.say('hi');
  await h.tap('s:1');
  await h.tap('i:drinks.cold_coffee');
  await h.tap('checkout');
  await h.tap('when:later');
  await h.say('1:30 pm');
  await h.tap('confirm');
  const later = h.lastOrder();
  await h.pay(later.id);
  let st = (await as(pizza).get('/shop/api/state')).json();
  assert.ok(!st.orders.some((x: any) => x.id === later.id));
  assert.deepEqual(st.later, [ist('13:30')]);
  h.now = ist('13:00');
  st = (await as(pizza).get('/shop/api/state')).json();
  assert.ok(st.orders.some((x: any) => x.id === later.id));
});

test('settings: staff can pause and set busy, only the owner changes capacity; kill switch stays', async () => {
  const h = harness();
  const { login, as } = dash(h);
  addUser(h, 2, '9822222222', 'staff');
  addUser(h, 1, '9811111111', 'owner');
  const staff = as((await login('9822222222')).cookie);
  const owner = as((await login('9811111111')).cookie);

  assert.equal((await staff.post('/shop/api/settings', { status: 'paused', busy_extra_min: 10 })).statusCode, 200);
  assert.equal(h.shop('demo-chai').status, 'paused');
  assert.equal(h.shop('demo-chai').busy_extra_min, 10);
  assert.equal((await staff.post('/shop/api/settings', { slot_capacity: 50 })).statusCode, 403);
  assert.equal((await staff.post('/shop/api/settings', { status: 'killed' })).statusCode, 400);
  assert.equal((await staff.post('/shop/api/settings', { owner_phone: '91999' })).statusCode, 400);

  const r = await owner.post('/shop/api/settings', { slot_capacity: 3, default_prep_min: 25, prep_presets: [20, 10, 20, 30] });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().shop.prep_presets, [10, 20, 30]);
  assert.equal(h.shop('demo-pizza').slot_capacity, 3);

  h.db.prepare("UPDATE shops SET status = 'killed' WHERE id = 1").run();
  await owner.post('/shop/api/settings', { status: 'active' }); // session is gone anyway
  assert.equal(h.shop('demo-pizza').status, 'killed');
});

test('slots: per-slot capacity from the dashboard; sold-out toggles', async () => {
  const h = harness(); // 12:50
  const { login, as } = dash(h);
  addUser(h, 1, '9811111111');
  const owner = as((await login('9811111111')).cookie);

  const { slots } = (await owner.get('/shop/api/slots')).json();
  assert.equal(slots[0].slot, ist('12:50'));
  assert.equal(slots[0].cap, 6);
  assert.equal((await owner.post('/shop/api/slots', { slot: ist('13:30'), capacity: 0 })).statusCode, 200);
  assert.equal(checkScheduled(h.db, h.shop('demo-pizza'), ist('13:30'), h.now), 'full');
  assert.equal((await owner.post('/shop/api/slots', { slot: ist('12:30'), capacity: 3 })).statusCode, 400); // passed
  assert.equal((await owner.post('/shop/api/slots', { slot: ist('13:35'), capacity: 3 })).statusCode, 400); // not a slot start
  assert.equal((await owner.post('/shop/api/slots', { slot: ist('13:30'), capacity: null })).statusCode, 200);
  assert.equal(checkScheduled(h.db, h.shop('demo-pizza'), ist('13:30'), h.now), 'ok');

  const menu = (await owner.get('/shop/api/menu')).json();
  assert.equal(menu.sections[0].items[0].available, true);
  assert.equal((await owner.post('/shop/api/menu', { itemId: 'sides.garlic_bread', available: false })).statusCode, 200);
  assert.equal((await owner.post('/shop/api/menu', { itemId: 'chai.masala_chai', available: false })).statusCode, 404); // another shop's item
  const m = await h.say('hi').then(() => h.tap('s:1')).then(() => h.tap('n:sides:0'));
  assert.ok(!m.ids.includes('i:sides.garlic_bread'));
});

test('owner WhatsApp buttons: accept, ready, collected; only from the owner number', async () => {
  const h = harness();
  touchStudent(h.db, OWNER, h.now); // owner wrote recently: interactive buttons allowed
  const o = await orderNow(h);
  await h.pay(o.id);
  const alert = h.to(OWNER).at(-1)!;
  assert.equal(alert.kind, 'buttons');
  assert.deepEqual(alert.ids, [`act:${o.id}:accept:15`, `act:${o.id}:accept:20`, `act:${o.id}:cancel`]); // presets closest to 20 min prep
  assert.match(alert.body, /^New order RM\d+ ₹250, now\nAsha: 1× Margherita \(Family\)\nCode [A-Z0-9]{3}$/);

  let m = await h.ownerTap(`act:${o.id}:accept:15`, PHONE); // a student can't press it
  assert.match(m.body, /isn't for this number/);
  assert.equal(h.order(o.id).state, 'paid');

  m = await h.ownerTap(`act:${o.id}:accept:15`);
  assert.equal(h.order(o.id).state, 'preparing');
  assert.equal(h.order(o.id).ready_by, ist('13:05'));
  assert.match(m.body, /^Accepted RM\d+ ready by 1:05 PM/);
  assert.deepEqual(m.ids, [`act:${o.id}:ready`, `act:${o.id}:cancel`]);
  assert.match(h.to(PHONE).at(-1)!.body, /Ready in about 15 min \(1:05 PM\)\. I'll tell you when to leave/);

  m = await h.ownerTap(`act:${o.id}:accept:15`); // double tap
  assert.match(m.body, /can't be accepted/);
  m = await h.ownerTap(`act:${o.id}:ready`);
  assert.deepEqual(m.ids, [`act:${o.id}:collected`]);
  assert.match(h.to(PHONE).at(-1)!.body, /is ready/);
  await h.ownerTap(`act:${o.id}:collected`);
  assert.equal(h.order(o.id).state, 'collected');
});

test('owner WhatsApp: cancel asks for a reason, then refunds; cancel requests get approve/keep buttons', async () => {
  const h = harness();
  touchStudent(h.db, OWNER, h.now);
  const o = await orderNow(h);
  await h.pay(o.id);
  let m = await h.ownerTap(`act:${o.id}:cancel`);
  assert.equal(m.kind, 'list');
  assert.equal(m.ids[0], `act:${o.id}:cancel:0`);
  assert.equal(h.order(o.id).state, 'paid');
  await h.ownerTap(`act:${o.id}:cancel:0`);
  assert.equal(h.order(o.id).state, 'cancelled');
  assert.equal(h.order(o.id).cancel_reason, 'Item not available');
  assert.deepEqual(h.refunds, [{ paymentId: `pay_${o.id}`, amountPaise: 25000 }]);

  const o2 = await orderNow(h);
  await h.pay(o2.id);
  await h.ownerTap(`act:${o2.id}:accept:20`);
  await h.tap(`askcancel:${o2.id}`);
  m = h.to(OWNER).at(-1)!;
  assert.deepEqual(m.ids, [`act:${o2.id}:approve`, `act:${o2.id}:reject`]);
  await h.ownerTap(`act:${o2.id}:reject`);
  assert.equal(h.order(o2.id).state, 'preparing');
  assert.match(h.to(PHONE).at(-1)!.body, /can't be cancelled/);
});

test('owner outside 24 h: order template with quick-reply payloads, routed back through the webhook', async () => {
  const h = harness();
  h.ctx.alerts.orderTemplate = 'shop_new_order';
  const o = await orderNow(h);
  await h.pay(o.id);
  const alert = h.to(OWNER).at(-1)!;
  assert.equal(alert.kind, 'template');
  assert.match(alert.body, /^shop_new_order:RM\d+\|₹250\|1:10 PM$/);
  assert.deepEqual(alert.ids, [`act:${o.id}:accept:20`, `act:${o.id}:show`]);

  // The quick reply comes back as a "button" message through the signed webhook.
  const app = buildApp(loadConfig(TEST_ENV), h.ctx);
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '123' }, messages: [{ id: 'wamid.1', from: OWNER, type: 'button', button: { payload: `act:${o.id}:accept:20` } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', 'appsecret').update(body).digest('hex')}`;
  await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.order(o.id).state, 'preparing');
});

test('reminders: not accepted, time to start, leave now, running late, uncollected; each once', async () => {
  const h = harness(); // 12:50
  const ownerMsgs = () => h.to(OWNER).length;
  const o = await orderNow(h);
  await h.pay(o.id);
  const tick = async (at: string) => {
    h.now = ist(at);
    await timersOnce(h.ctx);
  };
  let n = ownerMsgs();
  await tick('12:54');
  assert.equal(ownerMsgs(), n);
  await tick('12:55');
  assert.match(h.to(OWNER).at(-1)!.body, /Not accepted yet: RM\d+/);
  await tick('12:56');
  assert.equal(ownerMsgs(), n + 1);

  // Accepted at 12:56 for 20 min (ready 1:16): leave at 1:06, late after 1:16.
  touchStudent(h.db, PHONE, h.now);
  await h.ownerTap(`act:${o.id}:accept:20`);
  const said = () => h.to(PHONE).length;
  let s = said();
  await tick('13:05');
  assert.equal(said(), s);
  await tick('13:06');
  assert.match(h.to(PHONE).at(-1)!.body, /Time to head to Demo Pizza Oven 🚶 Order \*RM\d+\* will be ready at 1:16 PM/);
  await tick('13:07');
  assert.equal(said(), s + 1);

  n = ownerMsgs();
  await tick('13:17');
  assert.match(h.to(OWNER).at(-1)!.body, /Running late: RM\d+ ready by 1:16 PM/);
  assert.deepEqual(h.to(OWNER).at(-1)!.ids, [`act:${o.id}:ready`, `act:${o.id}:cancel`]);
  await tick('13:18');
  assert.equal(ownerMsgs(), n + 1);

  await h.ownerTap(`act:${o.id}:ready`); // ready at 13:18
  s = said();
  await tick('13:32');
  assert.equal(said(), s);
  await tick('13:33');
  assert.match(h.to(PHONE).at(-1)!.body, /waiting at Demo Pizza Oven\. Show code/);
  await tick('13:40');
  assert.equal(said(), s + 1);
});

test('reminders: a short timer tells the student to come now; scheduled orders nudge the shop at start time', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  await h.ownerTap(`act:${o.id}:accept:10`);
  assert.match(h.to(PHONE).at(-1)!.body, /Ready in about 10 min \(1:00 PM\)\. Start heading over now\./);
  const s = h.to(PHONE).length;
  h.now = ist('12:55');
  await timersOnce(h.ctx);
  assert.equal(h.to(PHONE).length, s); // no second "leave now"

  // Scheduled 1:30 PM pizza: heads-up at payment, buttons at 1:00 PM.
  await h.say('hi');
  await h.tap('s:1');
  await h.tap('i:drinks.cold_coffee');
  await h.tap('checkout');
  await h.tap('when:later');
  await h.say('1:30 pm');
  await h.tap('confirm');
  const later = h.lastOrder();
  await h.pay(later.id);
  assert.match(h.to(OWNER).at(-1)!.body, /Scheduled order RM\d+ ₹\d+ for 1:30 PM[\s\S]*remind you to start at 1:00 PM/);
  h.now = ist('12:59');
  await timersOnce(h.ctx);
  assert.doesNotMatch(h.to(OWNER).at(-1)!.body, /Time to start/);
  h.now = ist('13:00');
  await timersOnce(h.ctx);
  assert.match(h.to(OWNER).at(-1)!.body, /Time to start RM\d+ ₹\d+, for 1:30 PM/);
});

test('ready message uses the order_ready template when the student is outside 24 h', async () => {
  const h = harness();
  h.ctx.alerts.readyTemplate = 'order_ready';
  const o = await orderNow(h);
  await h.pay(o.id);
  await h.ownerTap(`act:${o.id}:accept:15`);
  h.now += 25 * 60 * MIN; // student went quiet for a day
  await h.ownerTap(`act:${o.id}:ready`);
  const m = h.to(PHONE).at(-1)!;
  assert.equal(m.kind, 'template');
  assert.equal(m.body, `order_ready:${o.number}|${h.order(o.id).pickup_code}`);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { buildApp, sweepOnce } from '../src/server.ts';
import { applyShopAction } from '../src/shop-actions.ts';
import { refundPayment, refundsFor } from '../src/refunds.ts';
import { setAvailable } from '../src/shops.ts';
import { ADMIN, PHONE, harness, ist, orderNow, parsed } from './helpers.ts';

const env = {
  WA_TOKEN: 't', WA_PHONE_NUMBER_ID: '123', WA_APP_SECRET: 'appsecret', WA_VERIFY_TOKEN: 'verify', ADMIN_PHONE: ADMIN,
  RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'whsec', ANTHROPIC_API_KEY: 'k',
};
const sign = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex');
const OWNER = '910000000001'; // demo pizza owner
const MIN = 60_000;

function server(h: ReturnType<typeof harness>) {
  const app = buildApp(loadConfig(env), h.ctx);
  const razorpay = (event: string, payload: object, eventId: string) => {
    const body = JSON.stringify({ event, payload });
    return app.inject({ method: 'POST', url: '/webhooks/razorpay', payload: body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign('whsec', body), 'x-razorpay-event-id': eventId } });
  };
  const paid = (linkId: string, paise: number, eventId = 'evt_1', paymentId = 'pay_1') =>
    razorpay('payment_link.paid', { payment_link: { entity: { id: linkId, amount_paid: paise } }, payment: { entity: { id: paymentId, amount: paise } } }, eventId);
  return { app, razorpay, paid };
}

test('config refuses mismatched Razorpay keys and missing env', () => {
  assert.throws(() => loadConfig({ ...env, RAZORPAY_KEY_ID: 'rzp_live_x' }), /rzp_test_/);
  assert.throws(() => loadConfig({ ...env, PAYMENTS_LIVE: 'true' }), /rzp_live_/);
  assert.throws(() => loadConfig({ ...env, ADMIN_PHONE: '' }), /ADMIN_PHONE/);
});

test('full lifecycle: hi → shop → menu → pay (signed webhook) → accept → ready → collected', async () => {
  const h = harness();
  const { paid } = server(h);
  let m = await h.say('hi');
  assert.equal(m.kind, 'list');
  assert.deepEqual(m.ids, ['s:1', 's:2', 's:3']);
  m = await h.tap('s:1');
  assert.deepEqual(m.ids, ['n:pizza:0', 'n:sides:0', 'n:drinks:0']);
  m = await h.tap('n:pizza:0');
  assert.ok(m.ids.includes('i:pizza.margherita'));
  m = await h.tap('i:pizza.margherita');
  assert.deepEqual(m.ids, ['sz:regular', 'sz:family']);
  m = await h.tap('sz:family');
  assert.match(m.body, /1 × Margherita \(Family\) = ₹250/);
  m = await h.tap('checkout');
  assert.match(m.body, /What name/);
  m = await h.say('Asha Verma');
  assert.deepEqual(m.ids, ['when:now', 'when:later', 'edit']);
  m = await h.tap('when:now');
  assert.match(m.body, /Demo Pizza Oven · Pickup\nReady in ~20 min\nName: Asha Verma[\s\S]*Total: ₹250/);
  m = await h.tap('confirm');
  assert.match(m.body, /Pay \*₹250\*.*\nhttps:\/\/rzp\.io\/l\/1/);
  assert.equal(h.links[0].amountPaise, 25000);
  const o = h.lastOrder();
  assert.equal(o.state, 'awaiting_payment');
  assert.equal(o.slot_start, ist('13:10')); // 12:50 + 20 min prep

  // While unpaid the student stays on the payment step.
  m = await h.say('2 more pizzas');
  assert.match(m.body, /waiting for payment of \*₹250\*/);

  assert.equal((await paid(o.payment_link_id!, 25000)).statusCode, 200);
  const p = h.order(o.id);
  assert.equal(p.state, 'paid');
  await new Promise((r) => setImmediate(r)); // afterPayment runs after the ack
  const toStudent = h.to(PHONE);
  assert.match(toStudent.at(-1)!.body, new RegExp(`Payment received ✅[\\s\\S]*pickup code is \\*${p.pickup_code}\\*`));
  const alert = h.to(OWNER).at(-1)!;
  assert.equal(alert.kind, 'template'); // owner outside the 24h window: template carries it
  assert.match(alert.body, /New order RM\d+ ₹250, now Asha: 1× Margherita \(Family\) Code [A-Z0-9]{3}/);
  assert.ok(!alert.body.includes(PHONE)); // shops never see student numbers

  // A replayed webhook changes nothing.
  const count = h.sent.length;
  await paid(o.payment_link_id!, 25000);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.sent.length, count);

  h.now += 2 * MIN;
  let r = await applyShopAction(h.ctx, 1, o.id, { kind: 'accept', minutes: 10 }, 'shop');
  assert.ok(r.ok && r.order.state === 'preparing');
  assert.match(h.sent.at(-1)!.body, /accepted \*RM\d+\* 👍 Ready in about 10 min \(1:02 PM\)/);
  r = await applyShopAction(h.ctx, 1, o.id, { kind: 'ready' }, 'shop');
  assert.match(h.sent.at(-1)!.body, new RegExp(`Show code \\*${p.pickup_code}\\*`));
  r = await applyShopAction(h.ctx, 1, o.id, { kind: 'collected' }, 'shop');
  assert.ok(r.ok && r.order.state === 'collected');
  assert.match(h.sent.at(-1)!.body, /within 2 hours/);
  assert.equal(h.refunds.length, 0);
});

test('webhooks: bad signatures are refused, other numbers ignored, Meta retries handled once', async () => {
  const h = harness();
  const { app, razorpay } = server(h);
  assert.equal((await app.inject({ url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=42' })).body, '42');
  assert.equal((await app.inject({ url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42' })).statusCode, 403);
  const msg = (phoneNumberId: string, id: string) =>
    JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, messages: [{ from: PHONE, id, type: 'text', text: { body: 'hi' } }] } }] }] });
  const post = (body: string, sig = `sha256=${sign('appsecret', body)}`) =>
    app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
  assert.equal((await post(msg('123', 'w1'), `sha256=${sign('wrong', msg('123', 'w1'))}`)).statusCode, 401);
  await post(msg('999', 'w0')); // the receptionist's number: not ours
  await post(msg('123', 'w1'));
  await post(msg('123', 'w1'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.sent.length, 1);
  const body = JSON.stringify({ event: 'payment_link.paid', payload: {} });
  const bad = await app.inject({ method: 'POST', url: '/webhooks/razorpay', payload: body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign('nope', body), 'x-razorpay-event-id': 'e' } });
  assert.equal(bad.statusCode, 401);
  assert.equal((await razorpay('payment_link.paid', { payment_link: { entity: { id: 'plink_unknown', amount_paid: 100 } } }, 'e9')).statusCode, 200);
});

test('student cancel before the shop accepts: instant, full refund', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  const m = await h.tap(`cancelorder:${o.id}`);
  assert.equal(h.order(o.id).state, 'cancelled');
  assert.deepEqual(h.refunds, [{ paymentId: `pay_${o.id}`, amountPaise: 25000 }]);
  assert.match(h.to(PHONE).at(-1)!.body, /full refund of ₹250 has started\. It reaches your account in 5-7 working days/);
  assert.match(h.to(OWNER).at(-1)!.body, /cancelled by the student before you accepted/);
  assert.ok(m);
  // Tapping cancel again never refunds twice.
  await h.tap(`cancelorder:${o.id}`);
  assert.equal(h.refunds.length, 1);
});

test('unpaid cancel: nothing charged, link cancelled, slot freed', async () => {
  const h = harness();
  const o = await orderNow(h);
  const m = await h.tap(`cancelorder:${o.id}`);
  assert.match(m.body, /cancelled\. Nothing was charged/);
  assert.deepEqual(h.cancelledLinks, [o.payment_link_id]);
  assert.equal(h.refunds.length, 0);
});

test('after accept, cancel is a request: shop rejects (order stands) or approves (refund)', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  await applyShopAction(h.ctx, 1, o.id, { kind: 'accept', minutes: 15 }, 'shop');
  let m = await h.say('cancel');
  assert.deepEqual(m.ids, [`cancelorder:${o.id}`, 'keep']);
  m = await h.tap(`cancelorder:${o.id}`);
  assert.deepEqual(m.ids, [`askcancel:${o.id}`, 'keep']);
  m = await h.tap(`askcancel:${o.id}`);
  assert.match(m.body, /Until then, the order stands/);
  assert.match(h.to(OWNER).at(-1)!.body, /Student asks to cancel/);
  assert.equal(h.order(o.id).state, 'preparing');

  let r = await applyShopAction(h.ctx, 1, o.id, { kind: 'reject_cancel' }, 'shop');
  assert.ok(r.ok);
  assert.match(h.to(PHONE).at(-1)!.body, /can't be cancelled\. Your order stands/);
  assert.equal(h.refunds.length, 0);

  await h.tap(`askcancel:${o.id}`);
  r = await applyShopAction(h.ctx, 1, o.id, { kind: 'approve_cancel' }, 'shop');
  assert.ok(r.ok && r.order.state === 'cancelled');
  assert.equal(h.refunds.length, 1);
});

test('shop cancels for an out-of-stock item: refund, then "Order again" refills without it', async () => {
  const h = harness();
  await h.say('hi');
  await h.tap('s:1');
  await h.tap('i:pizza.margherita');
  await h.tap('sz:regular');
  await h.tap('i:sides.garlic_bread');
  await h.tap('checkout');
  await h.say('Asha');
  await h.tap('when:now');
  await h.tap('confirm');
  const o = h.lastOrder();
  await h.pay(o.id);
  setAvailable(h.db, 1, 'sides.garlic_bread', false);
  const r = await applyShopAction(h.ctx, 1, o.id, { kind: 'cancel', reason: 'Item not available' }, 'shop');
  assert.ok(r.ok);
  const m = h.to(PHONE).at(-1)!;
  assert.match(m.body, /cancelled: Item not available\. Your full refund of ₹240/);
  assert.deepEqual(m.ids, [`again:${o.id}`, 'shops']);
  const again = await h.tap(`again:${o.id}`);
  assert.match(again.body, /Not available now: Garlic Bread[\s\S]*1 × Margherita \(Regular\) = ₹150/);
});

test('no-show: only 30 min after ready, and never refunded', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  await applyShopAction(h.ctx, 1, o.id, { kind: 'accept', minutes: 5 }, 'shop');
  await applyShopAction(h.ctx, 1, o.id, { kind: 'ready' }, 'shop');
  h.now += 29 * MIN;
  let r = await applyShopAction(h.ctx, 1, o.id, { kind: 'no_show' }, 'shop');
  assert.ok(!r.ok && r.code === 409);
  h.now += 1 * MIN;
  r = await applyShopAction(h.ctx, 1, o.id, { kind: 'no_show' }, 'shop');
  assert.ok(r.ok && r.order.state === 'no_show');
  assert.equal(h.refunds.length, 0);
  assert.match(h.to(PHONE).at(-1)!.body, /no-shows are not refunded/);
});

test('a shop can only act on its own orders, and only in order', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  assert.deepEqual(await applyShopAction(h.ctx, 2, o.id, { kind: 'accept', minutes: 10 }, 'shop'), { ok: false, code: 404, error: 'No such order' });
  assert.equal((await applyShopAction(h.ctx, 1, o.id, { kind: 'ready' }, 'shop')).ok, false);
  assert.equal((await applyShopAction(h.ctx, 1, o.id, { kind: 'accept', minutes: 0 }, 'shop')).ok, false);
  assert.equal((await applyShopAction(h.ctx, 1, o.id, { kind: 'cancel', reason: ' ' }, 'shop')).ok, false);
});

test('money that is not owed goes back: paid twice and paid after cancel', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id, 'e1', 'pay_a');
  await h.pay(o.id, 'e2', 'pay_b'); // second payment of the same link
  assert.deepEqual(h.refunds, [{ paymentId: 'pay_b', amountPaise: 25000 }]);
  assert.match(h.to(PHONE).at(-1)!.body, /extra payment of ₹250[\s\S]*refunded in full/);

  const o2 = await orderNow(h, { phone: '919800000002' });
  await h.tap(`cancelorder:${o2.id}`, '919800000002');
  await h.pay(o2.id, 'e3', 'pay_c');
  assert.equal(h.refunds.at(-1)!.paymentId, 'pay_c');
});

test('a failed refund is kept as failed for the admin queue and never sent twice', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  h.failRefund = true;
  await h.tap(`cancelorder:${o.id}`);
  const [r] = refundsFor(h.db, o.id);
  assert.equal(r.status, 'failed');
  h.failRefund = false;
  const again = await refundPayment(h.ctx, o, `pay_${o.id}`, 25000, 'retry', 'admin');
  assert.equal(again.id, r.id);
  assert.equal(h.refunds.length, 0); // retry button arrives with the admin refund queue
});

test('expired link → "New payment link" starts a fresh order from the same items', async () => {
  const h = harness();
  const o = await orderNow(h);
  h.linkState.set(o.payment_link_id!, { id: o.payment_link_id!, url: '', status: 'expired' });
  h.now += 22 * MIN;
  await sweepOnce(h.ctx, { error: () => {} });
  assert.equal(h.order(o.id).state, 'expired');
  const m = h.to(PHONE).at(-1)!;
  assert.deepEqual(m.ids, [`newlink:${o.id}`, `cancelorder:${o.id}`]);
  const again = await h.tap(`newlink:${o.id}`);
  assert.match(again.body, /Margherita \(Family\)/);
  assert.equal(h.order(o.id).state, 'cancelled');
  await h.tap('checkout');
  await h.tap('when:now');
  await h.tap('confirm');
  const fresh = h.lastOrder();
  assert.notEqual(fresh.id, o.id);
  assert.equal(fresh.slot_start, ist('13:30')); // 13:12 + 20 min, re-checked
});

test('sweeper marks a paid link paid when the webhook was lost', async () => {
  const h = harness();
  const o = await orderNow(h);
  h.linkState.set(o.payment_link_id!, { id: o.payment_link_id!, url: '', status: 'paid', amountPaidPaise: 25000, paymentId: 'pay_x' });
  h.now += 22 * MIN;
  await sweepOnce(h.ctx, { error: () => {} });
  assert.equal(h.order(o.id).state, 'paid');
  assert.ok(h.order(o.id).pickup_code);
});

test('schedule for later: typed times are checked, the shop sees it at the right time', async () => {
  const h = harness(); // 12:50, pizza prep 20 min
  await h.say('hi');
  await h.tap('s:1');
  await h.tap('i:drinks.cold_coffee');
  await h.tap('checkout');
  await h.say('Asha');
  let m = await h.tap('when:later');
  assert.equal(m.kind, 'list');
  assert.equal(m.ids[0], `slot:${ist('13:20')}`);
  assert.equal(m.ids.at(-1), 'slots:1');
  m = await h.say('1 pm');
  assert.match(m.body, /earliest ready time is 1:20 PM/);
  m = await h.say('1:25 pm');
  assert.match(m.body, /Ready at \*1:30 PM\*/); // rounded up to the next slot
  await h.tap('confirm');
  const o = h.lastOrder();
  assert.equal(o.scheduled_for, ist('13:30'));
  assert.equal(o.visible_at, ist('13:00')); // 13:30 - (20 prep + 10)
  await h.pay(o.id);
  assert.match(h.to(PHONE).at(-1)!.body, /to be ready at \*1:30 PM\*/);
  // Accepting early never promises earlier than the chosen time.
  const r = await applyShopAction(h.ctx, 1, o.id, { kind: 'accept', minutes: 5 }, 'shop');
  assert.ok(r.ok && r.order.ready_by === ist('13:30'));
});

test('a full slot is refused with other times offered', async () => {
  const h = harness();
  h.db.prepare("UPDATE shops SET slot_capacity = 1 WHERE slug = 'demo-pizza'").run();
  await orderNow(h, { phone: '919800000001' });
  await h.say('hi');
  await h.tap('s:1');
  await h.tap('i:drinks.cold_coffee');
  await h.tap('checkout');
  const m = await h.say('Ravi');
  assert.equal(m.kind, 'list');
  assert.match(m.body, /full for the next few minutes/);
  assert.equal(m.ids[0], `slot:${ist('13:20')}`);
});

test('closed and paused shops', async () => {
  const h = harness(ist('11:30')); // paratha closed 11:00-12:00
  await h.say('hi');
  let m = await h.tap('s:3');
  assert.match(m.body, /closed now, you can order for later today/);
  await h.tap('i:parathas.aloo_paratha');
  await h.tap('checkout');
  m = await h.say('Asha');
  assert.match(m.body, /closed right now/);
  assert.equal(m.ids[0], `slot:${ist('12:00')}`);
  h.db.prepare("UPDATE shops SET status = 'paused' WHERE slug = 'demo-chai'").run();
  m = await h.tap('s:2');
  assert.match(m.body, /isn't taking orders right now/);
});

test('free text: invented items and money talk from the model are dropped', async () => {
  const h = harness();
  await h.say('hi');
  await h.tap('s:1');
  h.nlu = parsed({
    ops: [
      { action: 'add', item_id: 'pizza.margherita', size: 'family', choice: null, qty: 2 },
      { action: 'add', item_id: 'pizza.dragon_special', size: null, choice: null, qty: 1 },
    ],
    clarify: 'That will be ₹99 only!',
  });
  const m = await h.say('2 margherita family and a dragon special');
  assert.match(m.body, /Added 2 × Margherita \(Family\)/);
  assert.match(m.body, /Total: ₹500/);
  assert.ok(!m.body.includes('99'));
  assert.ok(!m.body.toLowerCase().includes('dragon'));
});

test('same as last time, in one tap', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  await applyShopAction(h.ctx, 1, o.id, { kind: 'accept', minutes: 5 }, 'shop');
  await applyShopAction(h.ctx, 1, o.id, { kind: 'ready' }, 'shop');
  await applyShopAction(h.ctx, 1, o.id, { kind: 'collected' }, 'shop');
  await h.tap('shops');
  let m = await h.tap('s:1');
  assert.deepEqual(m.ids, ['repeat', 'menu']);
  assert.match(m.body, /Last time: 1× Margherita \(Family\)/);
  m = await h.tap('repeat');
  assert.match(m.body, /1 × Margherita \(Family\) = ₹250/);
  m = await h.tap('checkout'); // name remembered
  assert.deepEqual(m.ids, ['when:now', 'when:later', 'edit']);
});

test('talk to a person: admin alerted, bot goes quiet until asked back', async () => {
  const h = harness();
  await h.say('hi');
  await h.tap('s:1');
  await h.say('talk to a person');
  assert.match(h.to(ADMIN).at(-1)!.body, /wants to talk to a person/);
  const before = h.sent.length;
  await h.say('my pizza is cold');
  assert.equal(h.sent.length, before);
  const m = await h.say('menu');
  assert.equal(m.kind, 'list');
});

test('status shows active orders with their code', async () => {
  const h = harness();
  const o = await orderNow(h);
  await h.pay(o.id);
  const m = await h.say('status');
  assert.match(m.body, new RegExp(`\\*${o.number}\\* at Demo Pizza Oven: paid, waiting for the shop\\. Code \\*${h.order(o.id).pickup_code}\\*`));
});

// Standard Checkout: the signed /pay link, signature check, and the order.paid webhook.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { signLink } from '../src/links.ts';
import { buildApp } from '../src/server.ts';
import { PHONE, TEST_ENV, harness, orderNow } from './helpers.ts';

const SECRET = TEST_ENV.LINK_SECRET;
const hmac = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('hex');

function site(h: ReturnType<typeof harness>) {
  const app = buildApp(loadConfig({ ...TEST_ENV }), h.ctx);
  const token = (id: number) => signLink(SECRET, 'pay', id, h.now, 20 * 60_000);
  return { app, token, get: (url: string) => app.inject({ method: 'GET', url }), post: (url: string, payload: object) => app.inject({ method: 'POST', url, payload }) };
}
const sig = (orderId: string, payId: string) => hmac(TEST_ENV.RAZORPAY_KEY_SECRET, `${orderId}|${payId}`);

test('the pay page gives Checkout what it needs, and only for a payable order with a good link', async () => {
  const h = harness();
  const { get, token } = site(h);
  const o = await orderNow(h);
  const cur = h.order(o.id);
  const d = (await get(`/pay/api/${token(o.id)}`)).json();
  assert.equal(d.status, 'pay');
  assert.equal(d.orderId, cur.payment_link_id);
  assert.equal(d.amountPaise, 25000);
  assert.equal(d.contact, `+${PHONE}`);
  assert.equal(d.keyId, TEST_ENV.RAZORPAY_KEY_ID);
  assert.equal((await get(`/pay/api/${token(o.id).replace('.', 'x.')}`)).statusCode, 401);
  assert.equal((await get(`/pay/api/${signLink(SECRET, 'student', o.id, h.now)}`)).statusCode, 401); // other kinds of link don't work
  h.now += 30 * 60_000;
  assert.equal((await get(`/pay/api/${token(o.id)}`)).json().status, 'closed'); // order's own link time ran out
});

test('a valid Razorpay signature pays the order once; a bad one, or another order\'s payment, does not', async () => {
  const h = harness();
  const { post, get, token } = site(h);
  const a = await orderNow(h);
  const aLink = h.order(a.id).payment_link_id!;
  const bad = await post(`/pay/api/${token(a.id)}/verify`, { razorpay_order_id: aLink, razorpay_payment_id: 'pay_x', razorpay_signature: 'nope' });
  assert.equal(bad.statusCode, 400);
  assert.equal(h.order(a.id).state, 'awaiting_payment');

  const good = { razorpay_order_id: aLink, razorpay_payment_id: 'pay_a1', razorpay_signature: sig(aLink, 'pay_a1') };
  const res = await post(`/pay/api/${token(a.id)}/verify`, good);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().outcome, 'paid');
  assert.equal(h.order(a.id).state, 'paid');
  assert.equal(h.order(a.id).payment_id, 'pay_a1');
  assert.ok(h.order(a.id).pickup_code);
  assert.equal((await get(`/pay/api/${token(a.id)}`)).json().status, 'paid');
  // the same payment again changes nothing
  assert.equal((await post(`/pay/api/${token(a.id)}/verify`, good)).json().outcome, 'duplicate_event');

  // a signed payment for ANOTHER order cannot pay this one
  const b = await orderNow(h, { phone: '919800000222' });
  const aOrderPayForB = await post(`/pay/api/${token(b.id)}/verify`, { razorpay_order_id: aLink, razorpay_payment_id: 'pay_a2', razorpay_signature: sig(aLink, 'pay_a2') });
  assert.equal(aOrderPayForB.statusCode, 400);
  assert.equal(h.order(b.id).state, 'awaiting_payment');
});

test('the order.paid webhook pays the order, and the checkout callback after it is not paid twice', async () => {
  const h = harness();
  const { app, post, token } = site(h);
  const o = await orderNow(h);
  const link = h.order(o.id).payment_link_id!;
  const payload = { event: 'order.paid', payload: { order: { entity: { id: link, amount_paid: 25000 } }, payment: { entity: { id: 'pay_w1', amount: 25000, fee: 590, order_id: link } } } };
  const raw = JSON.stringify(payload);
  const res = await app.inject({ method: 'POST', url: '/webhooks/razorpay', payload: raw, headers: { 'content-type': 'application/json', 'x-razorpay-event-id': 'evt_w1', 'x-razorpay-signature': hmac(TEST_ENV.RAZORPAY_WEBHOOK_SECRET, raw) } });
  assert.equal(res.statusCode, 200);
  assert.equal(h.order(o.id).state, 'paid');
  assert.equal(h.order(o.id).payment_id, 'pay_w1');
  const again = await post(`/pay/api/${token(o.id)}/verify`, { razorpay_order_id: link, razorpay_payment_id: 'pay_w1', razorpay_signature: sig(link, 'pay_w1') });
  assert.equal(again.json().outcome, 'already_paid');
  assert.equal(h.refunds.length, 0);
});

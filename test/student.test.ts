// Milestone 6: the student site behind signed WhatsApp links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';
import { signLink } from '../src/links.ts';
import { buildApp } from '../src/server.ts';
import { applyShopAction } from '../src/shop-actions.ts';
import { setAvailable } from '../src/shops.ts';
import { ADMIN, PHONE, TEST_ENV, harness, ist, orderNow } from './helpers.ts';

const SECRET = TEST_ENV.LINK_SECRET;
const OTHER = '919800000111';

function site(h: ReturnType<typeof harness>) {
  const app = buildApp(loadConfig({ ...TEST_ENV, WA_PUBLIC_NUMBER: '+91 90000 11111' }), h.ctx);
  const token = (phone = PHONE) => signLink(SECRET, 'student', phone, h.now);
  const get = (url: string) => app.inject({ method: 'GET', url });
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
  return { app, token, get, post };
}
const linkIn = (body: string) => body.match(/https:\/\/app\.test\/s\/([^\s#]+)/)?.[1];

test('the paid message and "status" carry a working link to the student\'s own orders', async () => {
  const h = harness();
  const { get } = site(h);
  const o = await orderNow(h);
  await h.pay(o.id);
  const paidMsg = h.to(PHONE).at(-1)!.body;
  assert.match(paidMsg, new RegExp(`Track it live: https://app\\.test/s/\\S+#${o.number}`));
  const res = await get(`/s/api/${linkIn(paidMsg)}`);
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.whatsapp, '919000011111');
  assert.equal(body.orders[0].number, o.number);
  assert.equal(body.orders[0].code, h.order(o.id).pickup_code);
  assert.ok(body.orders[0].canCancel);

  const m = await h.tap('status');
  assert.match(m.body, /All your orders, live: https:\/\/app\.test\/s\//);
});

test('only your own orders; forged, expired and rider links are refused', async () => {
  const h = harness();
  const { get, post, token } = site(h);
  const mine = await orderNow(h);
  await h.pay(mine.id);
  const theirs = await orderNow(h, { phone: OTHER });
  await h.pay(theirs.id);

  const list = (await get(`/s/api/${token()}`)).json().orders.map((x: any) => x.number);
  assert.deepEqual(list, [mine.number]);
  assert.equal((await post(`/s/api/${token()}/orders/${theirs.id}`, { action: 'cancel' })).statusCode, 404);
  assert.equal(h.order(theirs.id).state, 'paid');

  const t = token();
  assert.equal((await get(`/s/api/${t.replace(PHONE, OTHER)}`)).statusCode, 401); // swap the phone: signature breaks
  assert.equal((await get(`/s/api/${signLink(SECRET, 'rider', PHONE, h.now)}`)).statusCode, 401);
  assert.equal((await get(`/s/api/${signLink('another-secret-another-secret-0000', 'student', PHONE, h.now)}`)).statusCode, 401);
  h.now += 25 * 60 * 60_000;
  assert.equal((await get(`/s/api/${t}`)).statusCode, 401);
  const page = await get(`/s/${t}`);
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
});

test('cancel from the page follows the chat rules: refund before accept, a request after', async () => {
  const h = harness();
  const { post, token } = site(h);
  const o = await orderNow(h);
  await h.pay(o.id);
  let res = await post(`/s/api/${token()}/orders/${o.id}`, { action: 'cancel' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().order.state, 'cancelled');
  assert.deepEqual(h.refunds, [{ paymentId: `pay_${o.id}`, amountPaise: 25000 }]);
  assert.equal(res.json().order.refunds[0].status, 'sent');

  const o2 = await orderNow(h);
  await h.pay(o2.id);
  await applyShopAction(h.ctx, 1, o2.id, { kind: 'accept', minutes: 15 }, 'shop');
  assert.equal((await post(`/s/api/${token()}/orders/${o2.id}`, { action: 'cancel' })).statusCode, 409);
  res = await post(`/s/api/${token()}/orders/${o2.id}`, { action: 'ask_cancel' });
  assert.equal(res.json().order.cancelRequested, true);
  assert.equal(h.order(o2.id).state, 'preparing'); // the shop decides
  assert.equal((await post(`/s/api/${token()}/orders/${o2.id}`, { action: 'ask_cancel' })).statusCode, 409);
  assert.equal((await post(`/s/api/${token()}/orders/${o2.id}`, { action: 'eat' })).statusCode, 400);
});

test('report a problem: only within 2 hours of collection; it reaches the admin chat inbox', async () => {
  const h = harness();
  const { post, get, token } = site(h);
  const o = await orderNow(h);
  await h.pay(o.id);
  assert.equal((await post(`/s/api/${token()}/orders/${o.id}`, { action: 'report', text: 'cold' })).statusCode, 409); // not collected yet
  await applyShopAction(h.ctx, 1, o.id, { kind: 'accept', minutes: 15 }, 'shop');
  await applyShopAction(h.ctx, 1, o.id, { kind: 'ready' }, 'shop');
  await applyShopAction(h.ctx, 1, o.id, { kind: 'collected' }, 'shop');
  assert.equal((await get(`/s/api/${token()}`)).json().orders[0].canReport, true);
  assert.equal((await post(`/s/api/${token()}/orders/${o.id}`, { action: 'report', text: ' ' })).statusCode, 400);
  assert.equal((await post(`/s/api/${token()}/orders/${o.id}`, { action: 'report', text: 'Garlic bread missing' })).statusCode, 200);
  assert.match(h.to(ADMIN).at(-1)!.body, /Problem reported on RM\d+ \(Demo Pizza Oven\): Garlic bread missing/);
  const chat = h.db.prepare('SELECT text FROM chat_messages WHERE phone = ?').all(PHONE) as { text: string }[];
  assert.deepEqual(chat.map((c) => c.text), [`Problem with ${o.number}: Garlic bread missing`]);

  h.now += 121 * 60_000;
  const late = token();
  assert.equal((await get(`/s/api/${late}`)).json().orders[0].canReport, false);
  assert.equal((await post(`/s/api/${late}/orders/${o.id}`, { action: 'report', text: 'also cold' })).statusCode, 409);
});

test('order again from the page refills the WhatsApp cart; shops and menus show sold-out items', async () => {
  const h = harness();
  const { post, get, token } = site(h);
  const o = await orderNow(h);
  await h.pay(o.id);
  await applyShopAction(h.ctx, 1, o.id, { kind: 'cancel', reason: 'Shop is closing' }, 'shop');
  assert.equal((await post(`/s/api/${token()}/orders/${o.id}`, { action: 'again' })).statusCode, 200);
  assert.match(h.to(PHONE).at(-1)!.body, /1 × Margherita \(Family\) = ₹250/);

  const shops = (await get(`/s/api/${token()}/shops`)).json().shops;
  assert.deepEqual(shops.map((s: any) => s.name), ['Demo Pizza Oven', 'Demo Chai Point', 'Demo Paratha House']);
  assert.equal(shops[0].taking, true);
  h.now = ist('16:00'); // Paratha House is closed 15:00-19:00
  assert.equal((await get(`/s/api/${token()}/shops`)).json().shops[2].taking, false);
  setAvailable(h.db, 1, 'sides.garlic_bread', false);
  const menu = (await get(`/s/api/${token()}/shops/1`)).json();
  const bread = menu.sections.flatMap((s: any) => s.items).find((i: any) => i.name === 'Garlic Bread');
  assert.equal(bread.available, false);
  h.db.prepare("UPDATE shops SET status = 'killed' WHERE id = 3").run();
  assert.equal((await get(`/s/api/${token()}/shops/3`)).statusCode, 404);
});

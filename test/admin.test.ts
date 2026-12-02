// Milestone 4: admin login, ledger and payouts, refunds queue, shop onboarding, kill switch, chats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, hashPassword, totp, upsertShopUser, validTotp } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { touchStudent } from '../src/db.ts';
import { markPaid, pendingPayouts, toCsv } from '../src/ledger.ts';
import { buildApp } from '../src/server.ts';
import { applyShopAction } from '../src/shop-actions.ts';
import { listShops } from '../src/shops.ts';
import { PHONE, TEST_ENV, harness, ist, orderNow } from './helpers.ts';

const PW = 'admin password 2026';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const HASH = hashPassword(PW);
const MIN = 60_000;

function admin(h: ReturnType<typeof harness>, extra: Record<string, string> = { ADMIN_PASSWORD_HASH: HASH, ADMIN_TOTP_SECRET: SECRET }) {
  const app = buildApp(loadConfig({ ...TEST_ENV, ...extra }), h.ctx);
  let cookie = '';
  const login = async (password = PW, code = totp(SECRET, h.now), ip = '10.0.0.9') => {
    const res = await app.inject({ method: 'POST', url: '/admin/login', payload: { password, code }, remoteAddress: ip });
    cookie = String(res.headers['set-cookie'] ?? '').match(/rm_admin=([^;]+)/)?.[1] ?? cookie;
    return res;
  };
  const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie: `rm_admin=${cookie}` } });
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: { cookie: `rm_admin=${cookie}` } });
  return { app, login, get, post };
}
const ledger = (h: ReturnType<typeof harness>) =>
  h.db.prepare('SELECT kind, amount_paise p, entry_date d, payout_id FROM ledger_entries ORDER BY id').all() as { kind: string; p: number; d: string; payout_id: number | null }[];

test('TOTP matches RFC 6238 and allows one step of clock drift', () => {
  const rfc = Buffer.from('12345678901234567890').toString('base64'); // sanity: decode works on the RFC key
  assert.equal(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ').toString('base64'), rfc);
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000), '287082');
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1_111_111_109_000), '081804');
  const now = ist('12:00');
  assert.ok(validTotp(SECRET, totp(SECRET, now - 30_000), now));
  assert.ok(!validTotp(SECRET, totp(SECRET, now - 90_000), now));
  assert.ok(!validTotp(SECRET, 'abcdef', now));
});

test('admin login: password + code, throttled, separate from shop logins; live payments need 2-step', async () => {
  const h = harness();
  assert.equal((await admin(h, {}).login()).statusCode, 503); // not set up
  const a = admin(h);
  assert.equal((await a.login(PW, '000000')).statusCode, 401);
  assert.equal((await a.get('/admin/api/overview')).statusCode, 401);
  assert.equal((await a.login()).statusCode, 200);
  assert.equal((await a.get('/admin/api/overview')).statusCode, 200);
  assert.equal((await a.get('/shop/api/state')).statusCode, 401); // admin cookie is not a shop session

  // A shop session can't open admin.
  upsertShopUser(h.db, { shopId: 1, phone: '9811111111', name: 'R', role: 'owner', password: 'shop password 1' });
  const shop = await a.app.inject({ method: 'POST', url: '/shop/login', payload: { phone: '9811111111', password: 'shop password 1' } });
  const shopCookie = String(shop.headers['set-cookie']).match(/rm_shop=([^;]+)/)![1];
  assert.equal((await a.app.inject({ method: 'GET', url: '/admin/api/overview', headers: { cookie: `rm_admin=${shopCookie}` } })).statusCode, 401);

  const b = admin(h);
  for (let i = 0; i < 5; i++) await b.login('nope', '000000', '10.0.0.7');
  assert.equal((await b.login(PW, totp(SECRET, h.now), '10.0.0.7')).statusCode, 429);
  assert.throws(() => loadConfig({ ...TEST_ENV, PAYMENTS_LIVE: 'true', RAZORPAY_KEY_ID: 'rzp_live_x', ADMIN_PASSWORD_HASH: HASH }), /ADMIN_TOTP_SECRET/);
});

test('ledger: sales, percent fee after the free month, Razorpay fee when the shop pays it, refunds', async () => {
  const h = harness(); // 2026-12-02 12:50
  h.db.prepare("UPDATE shops SET fee_mode = 'percent', fee_percent_bps = 500, fee_free_until = '2026-12-02', gateway_fee_payer = 'shop' WHERE id = 1").run();
  const o = await orderNow(h);
  await h.pay(o.id);
  assert.deepEqual(ledger(h).map((e) => [e.kind, e.p]), [['sale', 25000], ['platform_fee', -1250], ['gateway_fee', -590]]);

  // Shop cancels: full refund gives back the 5% fee, Razorpay keeps its fee.
  await applyShopAction(h.ctx, 1, o.id, { kind: 'cancel', reason: 'Item not available' }, 'shop');
  assert.deepEqual(ledger(h).slice(3).map((e) => [e.kind, e.p]), [['refund', -25000], ['fee_reversal', 1250]]);

  // An extra payment refunded automatically is never in the shop's ledger.
  const o2 = await orderNow(h);
  await h.pay(o2.id);
  const before = ledger(h).length;
  await h.pay(o2.id, 'evt_again', 'pay_extra');
  assert.equal(h.refunds.at(-1)!.paymentId, 'pay_extra');
  assert.equal(ledger(h).length, before);

  // Free month: no RushMeal fee at all.
  h.db.prepare("UPDATE shops SET fee_free_until = '2027-01-01', gateway_fee_payer = 'rushmeal' WHERE id = 1").run();
  const o3 = await orderNow(h);
  await h.pay(o3.id);
  assert.deepEqual(ledger(h).slice(before).map((e) => e.kind), ['sale']);
});

test('ledger: a monthly fee is charged once, on the first sale of each month', async () => {
  const h = harness();
  h.db.prepare("UPDATE shops SET fee_mode = 'monthly', fee_monthly = 999, fee_free_until = NULL WHERE id = 1").run();
  for (let i = 0; i < 2; i++) {
    const o = await orderNow(h);
    await h.pay(o.id);
  }
  h.now = ist('12:50', '2027-01-04');
  const o = await orderNow(h);
  await h.pay(o.id);
  assert.deepEqual(ledger(h).filter((e) => e.kind === 'monthly_fee').map((e) => [e.p, e.d]), [[-99900, '2026-12-02'], [-99900, '2027-01-04']]);
});

test('payouts: only finished days, by transfer reference; late refunds roll into the next payout; CSV', async () => {
  const h = harness();
  const a = admin(h);
  const o = await orderNow(h);
  await h.pay(o.id);
  const o2 = await orderNow(h);
  await h.pay(o2.id);
  assert.match(markPaid(h.db, 1, '2026-12-02', 'UTR1', 'admin', h.now) as string, /days that are over/);

  h.now = ist('10:00', '2026-12-03');
  await a.login();
  let r = await a.get('/admin/api/payouts');
  assert.equal(r.json().upto, '2026-12-02');
  assert.deepEqual(r.json().pending.map((p: any) => [p.name, p.amount]), [['Demo Pizza Oven', 50000]]);
  assert.equal((await a.post('/admin/api/payouts', { shopId: 1, upto: '2026-12-02', reference: ' ' })).statusCode, 409);
  r = await a.post('/admin/api/payouts', { shopId: 1, upto: '2026-12-02', reference: 'UTR123' });
  assert.equal(r.json().payout.amount_paise, 50000);
  assert.equal((await a.post('/admin/api/payouts', { shopId: 1, upto: '2026-12-02', reference: 'UTR123' })).statusCode, 409); // nothing left

  // A refund today on yesterday's order comes off the next payout; a negative balance can't be "paid".
  touchStudent(h.db, PHONE, h.now);
  r = await a.post(`/admin/api/orders/${o.id}/refund`, { amount: 100, reason: 'Garlic bread missing' });
  assert.equal(r.statusCode, 200);
  assert.match(h.to(PHONE).at(-1)!.body, /refunded ₹100 for \*RM\d+\* \(Garlic bread missing\)\. It reaches your account in 5-7 working days/);
  assert.equal((await a.post(`/admin/api/orders/${o.id}/refund`, { amount: 50, reason: 'again' })).statusCode, 409);
  h.now = ist('10:00', '2026-12-04');
  assert.deepEqual(pendingPayouts(h.db, '2026-12-03').map((p) => p.amount), [-10000]);
  assert.match(markPaid(h.db, 1, '2026-12-03', 'UTR9', 'admin', h.now) as string, /owes RushMeal/);
  await a.login(); // admin sessions last 12 h

  const csv = (await a.get('/admin/api/payouts/pending.csv?upto=2026-12-03')).body;
  assert.match(csv, /^shop,slug,payout_details/);
  assert.match(csv, /Demo Pizza Oven,demo-pizza,,2026-12-03,2026-12-03,0\.00,-100\.00,0\.00,0\.00,0\.00,-100\.00/);
  assert.match((await a.get('/admin/api/payouts/history.csv')).body, /UTR123/);
  assert.match((await a.get('/admin/api/ledger.csv?from=2026-12-01&to=2026-12-31')).body, /2026-12-03,Demo Pizza Oven,RM\d+,refund,-100\.00/);
  assert.equal(toCsv([['=HYPERLINK("x")', 'a,b', -5, '-100.00', '-1+cmd']]), `"'=HYPERLINK(""x"")","a,b",-5,-100.00,'-1+cmd\r\n`);
});

test('refunds queue: retry asks Razorpay first, so a refund that went through is never sent twice', async () => {
  const h = harness();
  const a = admin(h);
  await a.login();
  const o = await orderNow(h);
  await h.pay(o.id);
  h.failRefund = true;
  await applyShopAction(h.ctx, 1, o.id, { kind: 'cancel', reason: 'Shop is closing' }, 'shop');
  let list = (await a.get('/admin/api/refunds')).json().refunds;
  assert.equal(list.length, 1);
  assert.equal((await a.get('/admin/api/overview')).json().failedRefunds, 1);
  assert.equal(ledger(h).filter((e) => e.kind === 'refund').length, 0); // not owed back by the shop until it goes through

  // Razorpay actually processed it despite the error: retry adopts that refund instead of a new one.
  h.refunds.push({ paymentId: `pay_${o.id}`, amountPaise: 25000 });
  h.failRefund = false;
  let r = await a.post(`/admin/api/refunds/${list[0].id}/retry`, {});
  assert.equal(r.json().refund.status, 'processed');
  assert.equal(h.refunds.length, 1);
  assert.equal(ledger(h).filter((e) => e.kind === 'refund').length, 1);

  // A genuinely failed one is sent again on retry.
  const o2 = await orderNow(h);
  await h.pay(o2.id);
  h.failRefund = true;
  await applyShopAction(h.ctx, 1, o2.id, { kind: 'cancel', reason: 'Shop is closing' }, 'shop');
  h.failRefund = false;
  list = (await a.get('/admin/api/refunds?status=failed')).json().refunds;
  r = await a.post(`/admin/api/refunds/${list[0].id}/retry`, {});
  assert.equal(r.json().refund.status, 'sent');
  assert.equal(h.refunds.length, 2);
  r = await a.post(`/admin/api/refunds/${list[0].id}/retry`, {}); // double click
  assert.equal(h.refunds.length, 2);
});

test('shop onboarding: create paused with a free month, CSV menu, logins, activate, kill switch; all audited', async () => {
  const h = harness();
  const a = admin(h);
  await a.login();
  let r = await a.post('/admin/api/shops', { slug: 'Bad Slug', name: 'X', owner_phone: '98' });
  assert.equal(r.statusCode, 400);
  r = await a.post('/admin/api/shops', { slug: 'momo-hut', name: 'Momo Hut', owner_phone: '98765 00000', open_hours: '10:00-22:00', fee_mode: 'percent', fee_percent_bps: 300 });
  assert.equal(r.statusCode, 200);
  const shop = r.json().shop;
  assert.equal(shop.status, 'paused');
  assert.equal(shop.owner_phone, '919876500000');
  assert.equal(shop.fee_free_until, '2027-01-01');
  assert.equal((await a.post(`/admin/api/shops/${shop.id}/status`, { status: 'active' })).statusCode, 409); // no menu yet

  assert.equal((await a.post(`/admin/api/shops/${shop.id}/menu`, { format: 'csv', text: 'category,name,price\nMomos,Veg Momos,abc' })).statusCode, 400);
  r = await a.post(`/admin/api/shops/${shop.id}/menu`, { format: 'csv', text: 'category,name,price\nMomos,Veg Momos,80\nMomos,"Paneer Momos, Fried",regular=100;large=140\nDrinks,Lemon Soda,40' });
  assert.equal(r.json().items, 3);
  r = await a.post(`/admin/api/shops/${shop.id}/users`, { phone: '9876500000', name: 'Tenzin', role: 'owner', password: 'momo password 1' });
  assert.equal(r.statusCode, 200);
  upsertShopUser(h.db, { shopId: 1, phone: '9811111111', name: 'R', role: 'owner', password: 'shop password 1' });
  assert.equal((await a.post(`/admin/api/shops/${shop.id}/users`, { phone: '9811111111', name: 'R', role: 'staff', password: 'shop password 1' })).statusCode, 409);
  assert.equal((await a.post(`/admin/api/shops/${shop.id}/status`, { status: 'active' })).statusCode, 200);
  assert.ok(listShops(h.db).some((s) => s.slug === 'momo-hut'));

  const login = await a.app.inject({ method: 'POST', url: '/shop/login', payload: { phone: '9876500000', password: 'momo password 1' } });
  const cookie = String(login.headers['set-cookie']).match(/rm_shop=([^;]+)/)![1];
  r = await a.post(`/admin/api/shops/${shop.id}/status`, { status: 'killed' });
  assert.equal(r.statusCode, 200);
  assert.ok(!listShops(h.db).some((s) => s.slug === 'momo-hut'));
  await a.post(`/admin/api/shops/${shop.id}/status`, { status: 'active' }); // un-kill: old sessions stay dead
  assert.equal((await a.app.inject({ method: 'GET', url: '/shop/api/state', headers: { cookie: `rm_shop=${cookie}` } })).statusCode, 401);

  const actions = (await a.get('/admin/api/audit')).json().entries.map((e: any) => e.action);
  for (const x of ['login', 'shop_created', 'menu_imported', 'shop_user_saved', 'shop_active', 'shop_killed']) assert.ok(actions.includes(x), x);
  assert.ok(!JSON.stringify((await a.get('/admin/api/audit')).json()).includes('momo password'), 'no passwords in the audit log');
});

test('pause all ordering: new orders stop, existing orders still answer', async () => {
  const h = harness();
  const a = admin(h);
  await a.login();
  const o = await orderNow(h);
  await h.pay(o.id);
  await a.post('/admin/api/ordering', { paused: true });
  let m = await h.say('hi');
  assert.match(m.body, /isn't taking new orders right now/);
  m = await h.tap('status');
  assert.match(m.body, new RegExp(o.number));
  await a.post('/admin/api/ordering', { paused: false });
  m = await h.say('hi');
  assert.doesNotMatch(m.body, /isn't taking new orders/);
});

test('chats: what the student writes reaches the admin, who replies as RushMeal and hands back to the bot', async () => {
  const h = harness();
  const a = admin(h);
  await a.login();
  await h.say('hi');
  await h.tap('human');
  await h.say('my order came cold');
  let chats = (await a.get('/admin/api/chats')).json().chats;
  assert.equal(chats.length, 1);
  assert.deepEqual(chats[0].messages.map((x: any) => x.text), ['(asked to talk to a person)', 'my order came cold']);
  assert.equal((await a.post(`/admin/api/chats/${PHONE}/send`, { text: 'Sorry! Refunding you now.' })).statusCode, 200);
  assert.deepEqual(h.sent.at(-1), { to: PHONE, kind: 'text', body: 'Sorry! Refunding you now.', ids: [] });
  await a.post(`/admin/api/chats/${PHONE}/close`, {});
  assert.equal((await a.get('/admin/api/chats')).json().chats.length, 0);
  assert.equal((await h.say('hi')).kind, 'list'); // bot is back

  h.now += 25 * 60 * MIN;
  await a.login();
  assert.equal((await a.post(`/admin/api/chats/${PHONE}/send`, { text: 'hello?' })).statusCode, 409);
});

// Milestone 5: delivery shops and riders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBlock, parseRoom } from '../src/bot.ts';
import { upsertShopUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { touchStudent } from '../src/db.ts';
import { signLink, verifyLink } from '../src/links.ts';
import { getDelivery, handleRiderReply, saveRider } from '../src/riders.ts';
import { buildApp } from '../src/server.ts';
import { applyShopAction } from '../src/shop-actions.ts';
import { timersOnce } from '../src/timers.ts';
import { OWNER, PHONE, TEST_ENV, harness, ist } from './helpers.ts';

const CHAI_OWNER = '910000000002';
const RAJU = '919811100001';
const MANI = '919811100002';
const SECRET = TEST_ENV.LINK_SECRET;

// Demo Chai Point as a delivery shop (₹10, two hostel blocks) with two riders.
function deliveryHarness() {
  const h = harness();
  h.db.prepare(`UPDATE shops SET delivery_enabled = 1, delivery_fee = 10, delivery_area = 'Boys hostels BH1-BH2', delivery_blocks = '["BH1","BH2"]' WHERE slug = 'demo-chai'`).run();
  const raju = saveRider(h.db, 2, 'Raju Kumar', RAJU);
  const mani = saveRider(h.db, 2, 'Mani', MANI);
  if (typeof raju === 'string' || typeof mani === 'string') throw new Error('rider');
  const riderTap = async (id: string, phone: string) => {
    touchStudent(h.db, phone, h.now);
    await handleRiderReply(h.ctx, phone, id);
    return h.sent.at(-1)!;
  };
  // hi → chai → masala chai → checkout → (name) → delivery → BH2 → 512 → now → confirm → pay
  const order = async (opts: { sameAddress?: boolean } = {}) => {
    await h.say('hi');
    await h.tap('s:2');
    await h.tap('i:chai.masala_chai');
    let m = await h.tap('checkout');
    if (m.body.includes('What name')) m = await h.say('Asha Verma');
    m = await h.tap('mode:delivery');
    if (opts.sameAddress) {
      assert.match(m.body, /Deliver to Block BH2, Room 512\?/);
      await h.tap('addr:same');
    } else {
      await h.tap('block:BH2');
      await h.say('512');
    }
    await h.tap('when:now');
    await h.tap('confirm');
    const o = h.lastOrder();
    await h.pay(o.id);
    return h.order(o.id);
  };
  return { h, raju, mani, riderTap, order };
}

test('block and room parsing', () => {
  assert.equal(parseBlock(['BH1', 'BH2'], 'bh2'), 'BH2');
  assert.equal(parseBlock(['BH1', 'BH2'], 'Block BH 1'), 'BH1');
  assert.equal(parseBlock(['BH1'], 'GH3'), null);
  assert.equal(parseBlock([], '25'), '25');
  assert.equal(parseBlock([], 'my room is 5'), null);
  assert.equal(parseRoom('512'), 512);
  assert.equal(parseRoom('Room 1012'), 1012);
  assert.equal(parseRoom('5a'), null);
  assert.equal(parseRoom('0'), null);
});

test('delivery order: student picks delivery and a room, pays the fee; rider takes, picks up, delivers', async () => {
  const { h, raju, riderTap, order } = deliveryHarness();
  await h.say('hi');
  await h.tap('s:2');
  await h.tap('i:chai.masala_chai');
  await h.tap('checkout');
  let m = await h.say('Asha Verma');
  assert.deepEqual(m.ids, ['mode:pickup', 'mode:delivery', 'edit']);
  assert.match(m.body, /Boys hostels BH1-BH2/);
  m = await h.tap('mode:delivery');
  assert.deepEqual(m.ids, ['block:BH1', 'block:BH2']);
  m = await h.say('GH9');
  assert.match(m.body, /doesn't deliver there/);
  await h.tap('block:BH2');
  m = await h.say('room five');
  assert.match(m.body, /just your room number/);
  m = await h.say('512');
  assert.deepEqual(m.ids, ['when:now', 'when:later', 'edit']);
  m = await h.tap('when:now');
  assert.match(m.body, /Demo Chai Point · Delivery to Block BH2, Room 512\nReady in ~5 min, then delivered[\s\S]*Delivery = ₹10\n\*Total: ₹30\*/);
  await h.tap('confirm');
  const o = h.lastOrder();
  assert.equal(h.links.at(-1)!.amountPaise, 3000);
  assert.deepEqual([o.type, o.block, o.room, o.subtotal, o.delivery_fee, o.total], ['delivery', 'BH2', 512, 20, 10, 30]);
  await h.pay(o.id);
  assert.match(h.to(CHAI_OWNER).at(-1)!.body, /Delivery to Block BH2, Room 512/);

  // Shop accepts: the least busy rider (Raju, first) is offered it, without the student's number yet.
  await applyShopAction(h.ctx, 2, o.id, { kind: 'accept', minutes: 10 }, 'shop');
  assert.match(h.to(PHONE).at(-1)!.body, /then a rider brings it to Block BH2, Room 512/);
  let ping = h.to(RAJU).at(-1)!;
  assert.match(ping.body, /New delivery RM\d+ from Demo Chai Point to Block BH2, Room 512/);
  assert.ok(!ping.body.includes(PHONE), 'no student number before the rider takes it');
  assert.match(ping.body, /Your deliveries: https:\/\/app\.test\/rider\/\d+\.\d+\./);

  m = await riderTap(`rd:${o.id}:take`, RAJU);
  assert.match(m.body, new RegExp(`Student: Asha, \\+${PHONE}`));
  assert.deepEqual(m.ids, [`rd:${o.id}:picked`]);
  assert.match((await riderTap(`rd:${o.id}:picked`, MANI)).body, /isn't assigned to this number/); // other rider
  assert.equal(h.order(o.id).state, 'preparing');

  // Shop marks it ready: the rider is told to come.
  await applyShopAction(h.ctx, 2, o.id, { kind: 'ready' }, 'shop');
  assert.equal(h.order(o.id).state, 'preparing');
  assert.match(h.to(RAJU).at(-1)!.body, /Food is ready: pick it up now/);

  m = await riderTap(`rd:${o.id}:picked`, RAJU);
  assert.equal(h.order(o.id).state, 'out_for_delivery');
  assert.match(h.to(PHONE).at(-1)!.body, /on the way to Block BH2, Room 512 with Raju 🛵/);
  await riderTap(`rd:${o.id}:delivered`, RAJU);
  assert.equal(h.order(o.id).state, 'delivered');
  assert.match(h.to(PHONE).at(-1)!.body, /Delivered ✅[\s\S]*within 2 hours/);
  assert.ok(getDelivery(h.db, o.id)!.delivered_at);
  assert.equal(raju.name, 'Raju Kumar');
  // The shop is owed the delivery fee too.
  assert.equal((h.db.prepare("SELECT amount_paise p FROM ledger_entries WHERE kind = 'sale' AND order_id = ?").get(o.id) as { p: number }).p, 3000);

  // Next time the room is remembered.
  const again = await order({ sameAddress: true });
  assert.deepEqual([again.block, again.room], ['BH2', 512]);
});

test('riders: passing on a delivery moves it on; nobody left tells the shop; the shop can assign', async () => {
  const { h, mani, riderTap, order } = deliveryHarness();
  touchStudent(h.db, CHAI_OWNER, h.now);
  const o = await order();
  await applyShopAction(h.ctx, 2, o.id, { kind: 'accept', minutes: 10 }, 'shop');
  let m = await riderTap(`rd:${o.id}:decline`, RAJU);
  assert.match(m.body, /has been passed on/);
  assert.match(h.to(MANI).at(-1)!.body, /New delivery/);
  await riderTap(`rd:${o.id}:decline`, MANI);
  assert.match(h.to(CHAI_OWNER).at(-1)!.body, /No rider available for delivery RM\d+ \(Block BH2, Room 512\)/);
  assert.equal(getDelivery(h.db, o.id)!.rider_id, null);

  // The shop hands it to Mani anyway.
  const r = await applyShopAction(h.ctx, 2, o.id, { kind: 'assign', riderId: mani.id }, 'shop');
  assert.ok(r.ok);
  assert.match(h.to(MANI).at(-1)!.body, /New delivery/);
  assert.equal((await applyShopAction(h.ctx, 1, o.id, { kind: 'assign', riderId: mani.id }, 'shop')).ok, false); // other shop

  // Reassigning tells the old rider to stand down.
  await applyShopAction(h.ctx, 2, o.id, { kind: 'assign', riderId: 1 }, 'shop');
  assert.match(h.to(MANI).at(-1)!.body, /given to another rider/);
  m = await riderTap(`rd:${o.id}:take`, MANI);
  assert.match(m.body, /isn't assigned to this number/);
});

test('delivery cancels: student only before the shop accepts; a shop cancel stops the rider', async () => {
  const { h, riderTap, order } = deliveryHarness();
  const o = await order();
  await applyShopAction(h.ctx, 2, o.id, { kind: 'accept', minutes: 10 }, 'shop');
  let m = await h.tap(`cancelorder:${o.id}`);
  assert.match(m.body, /delivery orders can't be cancelled now/);
  m = await h.tap(`askcancel:${o.id}`);
  assert.match(m.body, /can't be cancelled/);
  assert.equal(h.order(o.id).cancel_requested_at, null);

  await riderTap(`rd:${o.id}:take`, RAJU);
  await applyShopAction(h.ctx, 2, o.id, { kind: 'cancel', reason: 'Item not available' }, 'shop');
  assert.equal(h.order(o.id).state, 'cancelled');
  assert.match(h.to(RAJU).at(-1)!.body, /was cancelled\. Don't deliver it\./);
  assert.equal(h.refunds.at(-1)!.amountPaise, 3000);

  const o2 = await order();
  await h.tap(`cancelorder:${o2.id}`); // before accept: instant, refunded
  assert.equal(h.order(o2.id).state, 'cancelled');
});

test('rider reminders: 3 min, then the shop at 6 min; a ready delivery is not "running late"', async () => {
  const { h, order } = deliveryHarness();
  const o = await order();
  await applyShopAction(h.ctx, 2, o.id, { kind: 'accept', minutes: 10 }, 'shop'); // 12:50, ready 1:00
  const raju = () => h.to(RAJU).length;
  const shopMsgs = () => h.to(CHAI_OWNER).length;
  let n = raju();
  h.now = ist('12:53');
  await timersOnce(h.ctx);
  assert.equal(raju(), n + 1);
  assert.match(h.to(RAJU).at(-1)!.body, /^rm_alert:Reminder: RM\d+/); // rider outside 24 h: alert template
  const s = shopMsgs();
  h.now = ist('12:56');
  await timersOnce(h.ctx);
  assert.match(h.to(CHAI_OWNER).at(-1)!.body, /Raju Kumar hasn't taken delivery RM\d+/);
  h.now = ist('12:58');
  await timersOnce(h.ctx);
  assert.equal(shopMsgs(), s + 1);
  assert.equal(raju(), n + 1);

  // Marked ready on time, then the rider is slow: no "running late" to the shop.
  await applyShopAction(h.ctx, 2, o.id, { kind: 'ready' }, 'shop');
  n = shopMsgs();
  h.now = ist('13:05');
  await timersOnce(h.ctx);
  assert.ok(!h.to(CHAI_OWNER).slice(n).some((x) => /Running late/.test(x.body)));
});

test('rider page: signed link, no phone before taking, actions, expired or forged links refused', async () => {
  const { h, raju, mani, order } = deliveryHarness();
  const app = buildApp(loadConfig(TEST_ENV), h.ctx);
  const o = await order();
  await applyShopAction(h.ctx, 2, o.id, { kind: 'accept', minutes: 10 }, 'shop');
  const token = signLink(SECRET, 'rider', raju.id, h.now);
  assert.equal(verifyLink(SECRET, 'rider', token, h.now), String(raju.id));
  assert.equal(verifyLink(SECRET, 'student', token, h.now), null); // a rider link is not a student link

  const get = (t: string) => app.inject({ method: 'GET', url: `/rider/api/${t}` });
  const post = (t: string, verb: string, id = o.id) => app.inject({ method: 'POST', url: `/rider/api/${t}/${id}`, payload: { verb } });
  assert.equal((await app.inject({ method: 'GET', url: `/rider/${token}` })).headers['referrer-policy'], 'no-referrer');
  let res = await get(token);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().deliveries[0].phone, undefined);
  assert.equal((await post(token, 'take')).statusCode, 200);
  res = await get(token);
  assert.equal(res.json().deliveries[0].phone, PHONE);

  const forged = token.replace(/^\d+/, String(mani.id));
  assert.equal((await get(forged)).statusCode, 401);
  const maniToken = signLink(SECRET, 'rider', mani.id, h.now);
  assert.equal((await post(maniToken, 'picked')).statusCode, 404); // not Mani's delivery
  assert.equal((await post(token, 'fly')).statusCode, 400);
  assert.equal((await post(token, 'picked')).statusCode, 200);
  assert.equal(h.order(o.id).state, 'out_for_delivery');

  h.now += 25 * 60 * 60_000;
  assert.equal((await get(token)).statusCode, 401);
  h.db.prepare('UPDATE riders SET active = 0 WHERE id = ?').run(raju.id);
  assert.equal((await get(signLink(SECRET, 'rider', raju.id, h.now))).statusCode, 401); // removed rider
});

test('shop dashboard: delivery cards show room and rider (no phone); owner manages riders; shop can hand over and deliver', async () => {
  const { h, order } = deliveryHarness();
  const app = buildApp(loadConfig(TEST_ENV), h.ctx);
  upsertShopUser(h.db, { shopId: 2, phone: '9822222222', name: 'Sunil', role: 'owner', password: 'chai password 1' });
  upsertShopUser(h.db, { shopId: 2, phone: '9822222223', name: 'Staff', role: 'staff', password: 'chai password 2' });
  const login = async (phone: string, password: string) =>
    String((await app.inject({ method: 'POST', url: '/shop/login', payload: { phone, password } })).headers['set-cookie']).match(/rm_shop=([^;]+)/)![1];
  const owner = await login('9822222222', 'chai password 1');
  const staff = await login('9822222223', 'chai password 2');
  const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie: `rm_shop=${cookie}` } });

  const o = await order();
  await call(owner, 'POST', `/shop/api/orders/${o.id}`, { kind: 'accept', minutes: 10 });
  let res = await call(owner, 'GET', '/shop/api/state');
  const card = res.json().orders.find((x: any) => x.id === o.id);
  assert.equal(card.address, 'Block BH2, Room 512');
  assert.deepEqual(card.rider, { id: 1, name: 'Raju Kumar', taken: false, picked: false });
  assert.ok(!res.body.includes(PHONE.slice(2)) && !res.body.includes(RAJU.slice(2)), 'no student or rider numbers in state');
  assert.equal(res.json().riders.length, 2);

  assert.equal((await call(staff, 'POST', '/shop/api/riders', { name: 'Ravi', phone: '9811100003' })).statusCode, 403);
  assert.equal((await call(owner, 'POST', '/shop/api/riders', { name: 'Ravi', phone: '98' })).statusCode, 400);
  assert.equal((await call(owner, 'POST', '/shop/api/riders', { name: 'Ravi', phone: '9811100003' })).statusCode, 200);
  assert.equal((await call(owner, 'POST', '/shop/api/riders/2', { active: false })).statusCode, 200);
  assert.deepEqual((await call(owner, 'GET', '/shop/api/state')).json().riders.map((r: any) => r.name), ['Raju Kumar', 'Ravi']);

  // Rider without WhatsApp: the shop marks the handover and the delivery.
  assert.equal((await call(owner, 'POST', `/shop/api/orders/${o.id}`, { kind: 'collected' })).statusCode, 409);
  await call(owner, 'POST', `/shop/api/orders/${o.id}`, { kind: 'ready' });
  assert.equal((await call(owner, 'POST', `/shop/api/orders/${o.id}`, { kind: 'picked' })).statusCode, 200);
  assert.equal(h.order(o.id).state, 'out_for_delivery');
  assert.equal((await call(owner, 'POST', `/shop/api/orders/${o.id}`, { kind: 'delivered' })).statusCode, 200);
  assert.equal(h.order(o.id).state, 'delivered');
});

test('delivery-only shop skips the pickup question; pickup shops never ask', async () => {
  const { h } = deliveryHarness();
  h.db.prepare("UPDATE shops SET pickup_enabled = 0 WHERE slug = 'demo-chai'").run();
  await h.say('hi');
  await h.tap('s:2');
  await h.tap('i:chai.masala_chai');
  await h.tap('checkout');
  const m = await h.say('Asha');
  assert.match(m.body, /delivers to Boys hostels BH1-BH2\. Which block/);

  const h2 = harness();
  await h2.say('hi');
  await h2.tap('s:1');
  await h2.tap('i:drinks.cold_coffee');
  await h2.tap('checkout');
  assert.deepEqual((await h2.say('Asha')).ids, ['when:now', 'when:later', 'edit']);
  assert.equal(OWNER, '910000000001');
});

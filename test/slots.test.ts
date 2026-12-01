import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createOrder, transition } from '../src/orders.ts';
import { seed } from '../src/seed.ts';
import { checkScheduled, hasRoom, nowSlot, openSlots, setSlotCap, slotUsed } from '../src/slots.ts';
import type { Shop } from '../src/shops.ts';
import { fmtTime, istDate, parseTime, slotAtOrAfter, slotOf } from '../src/time.ts';
import { ist } from './helpers.ts';

function setup() {
  const db = openDb(':memory:');
  seed(db);
  const shop = (slug: string) => db.prepare('SELECT * FROM shops WHERE slug = ?').get(slug) as Shop;
  const place = (s: Shop, slot: number, phone = '91999') =>
    createOrder(db, {
      shopId: s.id, phone, name: 'X', scheduledFor: slot, slotStart: slot, visibleAt: slot, serviceDate: istDate(slot), now: ist('12:00'),
      lines: [{ item_id: 'chai.masala_chai', label: 'Masala Chai', size: null, choice: null, qty: 1, unit: 20, amount: 20 }], subtotal: 20, total: 20,
    });
  return { db, shop, place };
}

test('slots align to the IST clock', () => {
  assert.equal(slotOf(ist('13:07'), 10), ist('13:00'));
  assert.equal(slotOf(ist('13:16'), 15), ist('13:15'));
  assert.equal(slotOf(ist('13:59'), 20), ist('13:40'));
  assert.equal(slotAtOrAfter(ist('13:00'), 10), ist('13:00'));
  assert.equal(slotAtOrAfter(ist('13:01'), 10), ist('13:10'));
  assert.equal(fmtTime(ist('13:05')), '1:05 PM');
  assert.equal(fmtTime(ist('00:30')), '12:30 AM');
  assert.equal(istDate(ist('23:59')), '2026-12-02');
});

test('typed times', () => {
  const now = ist('12:10');
  assert.equal(parseTime('1', now), ist('13:00'));
  assert.equal(parseTime('1pm', now), ist('13:00'));
  assert.equal(parseTime('1:30 PM', now), ist('13:30'));
  assert.equal(parseTime('1.30', now), ist('13:30'));
  assert.equal(parseTime('13:00', now), ist('13:00'));
  assert.equal(parseTime('at 2 baje', now), ist('14:00'));
  assert.equal(parseTime('12:30', now), ist('12:30'));
  assert.equal(parseTime('11 am', now), ist('11:00')); // in the past: the slot check refuses it
  assert.equal(parseTime('1:75', now), null);
  assert.equal(parseTime('13pm', now), null);
  assert.equal(parseTime('two margherita', now), null);
});

test('capacity: the 7th order in a 6-order slot is refused, and a cancel frees a place', () => {
  const { db, shop, place } = setup();
  const chai = shop('demo-chai');
  const slot = ist('13:30');
  const orders = Array.from({ length: 6 }, (_, i) => place(chai, slot, `9100${i}`));
  assert.ok(orders.every(Boolean));
  assert.equal(slotUsed(db, chai.id, slot), 6);
  assert.equal(place(chai, slot), null);
  assert.equal(checkScheduled(db, chai, slot, ist('12:50')), 'full');
  transition(db, orders[0]!.id, 'cancelled', 'test');
  assert.ok(hasRoom(db, chai, slot));
  assert.ok(place(chai, slot));
});

test('expired payment releases the slot', () => {
  const { db, shop, place } = setup();
  const chai = shop('demo-chai');
  setSlotCap(db, chai.id, ist('14:00'), 1);
  const o = place(chai, ist('14:00'))!;
  assert.equal(place(chai, ist('14:00')), null);
  transition(db, o.id, 'expired', 'test');
  assert.ok(place(chai, ist('14:00')));
});

test('per-slot override beats the shop default; 0 closes a slot', () => {
  const { db, shop } = setup();
  const chai = shop('demo-chai');
  setSlotCap(db, chai.id, ist('13:30'), 0);
  assert.equal(checkScheduled(db, chai, ist('13:30'), ist('12:50')), 'full');
  assert.ok(!openSlots(db, chai, ist('12:50')).includes(ist('13:30')));
  setSlotCap(db, chai.id, ist('13:30'), null);
  assert.equal(checkScheduled(db, chai, ist('13:30'), ist('12:50')), 'ok');
});

test('scheduled time rules: prep + 10 min ahead, same day, open hours, aligned', () => {
  const { db, shop } = setup();
  const pizza = shop('demo-pizza'); // prep 20 min, 11:00-23:00
  const now = ist('12:50');
  assert.equal(checkScheduled(db, pizza, ist('13:10'), now), 'too_soon');
  assert.equal(checkScheduled(db, pizza, ist('13:20'), now), 'ok');
  assert.equal(checkScheduled(db, pizza, ist('13:25'), now), 'bad');
  assert.equal(checkScheduled(db, pizza, ist('13:20', '2026-12-03'), now), 'other_day');
  assert.equal(checkScheduled(db, shop('demo-paratha'), ist('16:00'), now), 'closed'); // closed 15:00-19:00
  const slots = openSlots(db, pizza, now);
  assert.equal(slots[0], ist('13:20'));
  assert.equal(slots.at(-1), ist('22:50'));
});

test('busy minutes push both "now" and the earliest scheduled time', () => {
  const { db, shop } = setup();
  db.prepare("UPDATE shops SET busy_extra_min = 10 WHERE slug = 'demo-pizza'").run();
  const pizza = shop('demo-pizza');
  assert.equal(nowSlot(db, pizza, ist('12:50'))!.readyAt, ist('13:20'));
  assert.equal(openSlots(db, pizza, ist('12:50'))[0], ist('13:30'));
});

test('paused or closed shops have no "now" slot', () => {
  const { db, shop } = setup();
  assert.equal(nowSlot(db, shop('demo-paratha'), ist('11:30')), null);
  db.prepare("UPDATE shops SET status = 'paused' WHERE slug = 'demo-chai'").run();
  assert.equal(nowSlot(db, shop('demo-chai'), ist('12:50')), null);
  assert.equal(checkScheduled(db, shop('demo-chai'), ist('14:00'), ist('12:50')), 'paused');
});

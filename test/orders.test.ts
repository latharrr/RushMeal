import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { applyPaymentEvent, attachPaymentLink, canMove, createOrder, newPickupCode, transition, CODE_ALPHABET, STATES } from '../src/orders.ts';
import { seed } from '../src/seed.ts';
import { istDate } from '../src/time.ts';
import { ist } from './helpers.ts';

function setup() {
  const db = openDb(':memory:');
  seed(db);
  const make = (shopId = 1, slot = ist('13:30')) =>
    createOrder(db, {
      shopId, phone: '919876543210', name: 'Asha', scheduledFor: null, slotStart: slot, visibleAt: slot, serviceDate: istDate(slot), now: ist('12:50'),
      lines: [{ item_id: 'pizza.margherita', label: 'Margherita (Family)', size: 'family', choice: null, qty: 2, unit: 250, amount: 500 }],
      subtotal: 500, total: 500,
    })!;
  const linked = (o = make(), id = `plink_${o.id}`) => attachPaymentLink(db, o.id, { id, url: 'u', amountPaise: 50000, expiresAt: 0 })!;
  return { db, make, linked };
}

test('state transitions follow the rules', () => {
  const pickup = (state: (typeof STATES)[number]) => ({ state, type: 'pickup' as const });
  assert.ok(canMove(pickup('awaiting_payment'), 'paid'));
  assert.ok(!canMove(pickup('placed'), 'paid')); // never paid without a link
  assert.ok(!canMove(pickup('paid'), 'ready')); // must be accepted first
  assert.ok(canMove(pickup('paid'), 'accepted'));
  assert.ok(canMove(pickup('ready'), 'collected'));
  assert.ok(!canMove(pickup('ready'), 'cancelled')); // food is made
  assert.ok(!canMove(pickup('preparing'), 'out_for_delivery'));
  assert.ok(!canMove({ state: 'ready', type: 'delivery' }, 'collected'));
  for (const s of ['collected', 'delivered', 'cancelled', 'no_show'] as const) {
    assert.ok(STATES.every((to) => !canMove(pickup(s), to)), `${s} is final`);
  }
});

test('transition is guarded: a stale move does nothing', () => {
  const { db, linked } = setup();
  const o = linked();
  assert.equal(transition(db, o.id, 'ready', 'shop'), null);
  assert.equal(transition(db, o.id, 'cancelled', 'student')!.state, 'cancelled');
  assert.equal(transition(db, o.id, 'cancelled', 'student'), null);
});

test('order numbers and totals', () => {
  const { db, make } = setup();
  const o = make();
  assert.equal(o.number, `RM${1000 + o.id}`);
  assert.throws(() =>
    createOrder(db, {
      shopId: 1, phone: '91', name: 'A', scheduledFor: null, slotStart: ist('13:30'), visibleAt: 0, serviceDate: '2026-12-02', now: 0,
      lines: [{ item_id: 'x', label: 'x', size: null, choice: null, qty: 1, unit: 10, amount: 10 }], subtotal: 99, total: 99,
    }),
  );
});

test('a payment link must be for the exact order total', () => {
  const { db, make } = setup();
  assert.equal(attachPaymentLink(db, make().id, { id: 'p', url: 'u', amountPaise: 100, expiresAt: 0 }), null);
});

test('paid only from a matching event, once; it assigns a pickup code', () => {
  const { db, linked } = setup();
  const o = linked();
  const ev = { eventId: 'e1', type: 'payment_link.paid', linkId: o.payment_link_id!, paymentId: 'pay_1', amountPaidPaise: 50000 };
  assert.equal(applyPaymentEvent(db, { ...ev, eventId: 'e0', amountPaidPaise: 49999 }).outcome, 'amount_mismatch');
  const r = applyPaymentEvent(db, ev);
  assert.equal(r.outcome, 'paid');
  assert.match(r.order!.pickup_code!, new RegExp(`^[${CODE_ALPHABET}]{3}$`));
  assert.equal(applyPaymentEvent(db, ev).outcome, 'duplicate_event');
  assert.equal(applyPaymentEvent(db, { ...ev, eventId: 'e2' }).outcome, 'already_paid');
  assert.equal(applyPaymentEvent(db, { ...ev, eventId: 'e3', paymentId: 'pay_2' }).outcome, 'paid_twice');
  assert.equal(applyPaymentEvent(db, { ...ev, eventId: 'e4', linkId: 'plink_nope' }).outcome, 'unknown_link');
});

test('payment after cancel is flagged, not accepted', () => {
  const { db, linked } = setup();
  const o = linked();
  transition(db, o.id, 'cancelled', 'student');
  const r = applyPaymentEvent(db, { eventId: 'e', type: 'payment_link.paid', linkId: o.payment_link_id!, paymentId: 'p', amountPaidPaise: 50000 });
  assert.equal(r.outcome, 'paid_after_cancel');
  assert.equal(r.order!.state, 'cancelled');
});

test('a late payment on an expired link still counts', () => {
  const { db, linked } = setup();
  const o = linked();
  assert.equal(applyPaymentEvent(db, { eventId: 'x', type: 'payment_link.expired', linkId: o.payment_link_id! }).outcome, 'expired');
  const r = applyPaymentEvent(db, { eventId: 'y', type: 'payment_link.paid', linkId: o.payment_link_id!, paymentId: 'p', amountPaidPaise: 50000 });
  assert.equal(r.outcome, 'paid');
});

test('pickup codes: unique per shop per day, unambiguous characters, survive collisions', () => {
  const { db } = setup();
  const codes = new Set<string>();
  const ins = db.prepare("INSERT INTO orders (shop_id, phone, name, state, slot_start, visible_at, service_date, subtotal, total, pickup_code, created_at, updated_at) VALUES (1, 'p', 'n', 'paid', 0, 0, '2026-12-02', 1, 1, ?, 0, 0)");
  for (let i = 0; i < 300; i++) {
    const c = newPickupCode(db, 1, '2026-12-02');
    assert.ok(!/[0O1IL2Z5S6G8BQ]/.test(c));
    codes.add(c);
    ins.run(c);
  }
  assert.equal(codes.size, 300);
  // A rigged generator that keeps landing on a taken code moves on instead of reusing it.
  let n = 0;
  const first = [...codes][0];
  const rigged = (len: number) => (n++ < 30 ? CODE_ALPHABET.indexOf(first[(n - 1) % 3]) : (n * 7) % len);
  const c = newPickupCode(db, 1, '2026-12-02', rigged);
  assert.ok(!codes.has(c));
  // The DB itself refuses a duplicate for the same shop and day, but allows it elsewhere.
  assert.throws(() => ins.run(first));
  db.prepare("INSERT INTO orders (shop_id, phone, name, state, slot_start, visible_at, service_date, subtotal, total, pickup_code, created_at, updated_at) VALUES (2, 'p', 'n', 'paid', 0, 0, '2026-12-02', 1, 1, ?, 0, 0)").run(first);
});

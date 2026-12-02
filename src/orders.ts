import { randomInt } from 'node:crypto';
import type { DB } from './db.ts';
import { claimEvent } from './db.ts';
import { recordSale } from './ledger.ts';
import { getShop } from './shops.ts';
import { hasRoom } from './slots.ts';

export const STATES = [
  'placed', 'awaiting_payment', 'paid', 'accepted', 'preparing', 'ready', 'collected',
  'out_for_delivery', 'delivered', 'cancelled', 'expired', 'no_show',
] as const;
export type State = (typeof STATES)[number];

const NEXT: Record<State, State[]> = {
  placed: ['awaiting_payment', 'expired', 'cancelled'],
  awaiting_payment: ['paid', 'expired', 'cancelled'],
  expired: ['paid', 'cancelled'], // a late webhook can still mark a real payment; a retry is a fresh order
  paid: ['accepted', 'cancelled'],
  accepted: ['preparing', 'cancelled'],
  preparing: ['ready', 'out_for_delivery', 'cancelled'],
  ready: ['collected', 'no_show'],
  out_for_delivery: ['delivered', 'cancelled'],
  collected: [],
  delivered: [],
  cancelled: [],
  no_show: [],
};

export const UNPAID: State[] = ['placed', 'awaiting_payment', 'expired'];
export const DONE: State[] = ['collected', 'delivered', 'cancelled', 'no_show'];

export interface Order {
  id: number;
  number: string;
  shop_id: number;
  phone: string;
  name: string;
  type: 'pickup' | 'delivery';
  block: string | null;
  room: number | null;
  state: State;
  scheduled_for: number | null;
  slot_start: number;
  visible_at: number;
  service_date: string;
  ready_by: number | null;
  pickup_code: string | null;
  subtotal: number;
  delivery_fee: number;
  total: number;
  payment_link_id: string | null;
  payment_link_url: string | null;
  expires_at: number | null;
  paid_at: number | null;
  payment_id: string | null;
  gateway_fee_paise: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  collected_at: number | null;
  cancel_reason: string | null;
  cancel_requested_at: number | null;
  accept_nudged_at: number | null;
  leave_sent_at: number | null;
  overdue_alerted_at: number | null;
  uncollected_sent_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface OrderLine {
  item_id: string;
  label: string;
  size: string | null;
  choice: string | null;
  qty: number;
  unit: number;
  amount: number;
}

export function canMove(order: Pick<Order, 'state' | 'type'>, to: State): boolean {
  if (!NEXT[order.state]?.includes(to)) return false;
  if ((to === 'ready' || to === 'collected' || to === 'no_show') && order.type !== 'pickup') return false;
  if ((to === 'out_for_delivery' || to === 'delivered') && order.type !== 'delivery') return false;
  return true;
}

export const STATE_LABEL: Record<State, string> = {
  placed: 'placed', awaiting_payment: 'waiting for payment', paid: 'paid, waiting for the shop', accepted: 'accepted',
  preparing: 'being prepared', ready: 'ready for pickup', collected: 'collected', out_for_delivery: 'out for delivery',
  delivered: 'delivered', cancelled: 'cancelled', expired: 'payment expired', no_show: 'not collected',
};

export const getOrder = (db: DB, id: number) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Order | undefined;
export const getOrderByNumber = (db: DB, number: string) => db.prepare('SELECT * FROM orders WHERE number = ?').get(number) as Order | undefined;
export const orderLines = (db: DB, orderId: number) =>
  db.prepare('SELECT item_id, label, size, choice, qty, unit, amount FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as OrderLine[];

export const activeOrders = (db: DB, phone: string) =>
  db.prepare(`SELECT * FROM orders WHERE phone = ? AND state NOT IN ('collected','delivered','cancelled','no_show') ORDER BY id DESC LIMIT 5`).all(phone) as Order[];

// Last order at this shop that was actually paid, for "same as last time".
export const lastPaidOrder = (db: DB, phone: string, shopId: number) =>
  db.prepare('SELECT * FROM orders WHERE phone = ? AND shop_id = ? AND paid_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(phone, shopId) as Order | undefined;

export const logEvent = (db: DB, orderId: number, type: string, data?: unknown) =>
  db.prepare('INSERT INTO order_events (order_id, type, data, at) VALUES (?, ?, ?, ?)').run(orderId, type, data === undefined ? null : JSON.stringify(data), Date.now());

export interface NewOrder {
  type?: 'pickup' | 'delivery';
  block?: string | null;
  room?: number | null;
  deliveryFee?: number;
  shopId: number;
  phone: string;
  name: string;
  scheduledFor: number | null;
  slotStart: number;
  visibleAt: number;
  serviceDate: string;
  lines: OrderLine[];
  subtotal: number;
  total: number;
  now: number;
}

// Creates the order and takes its slot in one transaction. Null when the slot is already full.
export function createOrder(db: DB, o: NewOrder): Order | null {
  return db.transaction(() => {
    const shop = getShop(db, o.shopId);
    if (!shop || !hasRoom(db, shop, o.slotStart)) return null;
    const fee = o.deliveryFee ?? 0;
    if (o.lines.reduce((s, l) => s + l.amount, 0) !== o.subtotal || o.subtotal + fee !== o.total) throw new Error('order totals do not add up');
    if (o.type === 'delivery' && (!o.block || !o.room)) throw new Error('delivery needs a block and room');
    const { lastInsertRowid } = db
      .prepare(`INSERT INTO orders (shop_id, phone, name, type, block, room, state, scheduled_for, slot_start, visible_at, service_date, subtotal, delivery_fee, total, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'placed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(o.shopId, o.phone, o.name, o.type ?? 'pickup', o.block ?? null, o.room ?? null, o.scheduledFor, o.slotStart, o.visibleAt, o.serviceDate, o.subtotal, fee, o.total, o.now, o.now);
    const id = Number(lastInsertRowid);
    db.prepare('UPDATE orders SET number = ? WHERE id = ?').run(`RM${1000 + id}`, id);
    const ins = db.prepare('INSERT INTO order_items (order_id, item_id, label, size, choice, qty, unit, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const l of o.lines) ins.run(id, l.item_id, l.label, l.size, l.choice, l.qty, l.unit, l.amount);
    logEvent(db, id, 'placed', { total: o.total });
    return getOrder(db, id)!;
  })();
}

// Atomic guarded move: returns the updated order, or null if the move is not allowed.
export function transition(db: DB, id: number, to: State, by: string, patch: Partial<Order> = {}): Order | null {
  return db.transaction(() => {
    const cur = getOrder(db, id);
    if (!cur || !canMove(cur, to)) return null;
    const fields = { ...patch, state: to, updated_at: Date.now() };
    const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
    const res = db.prepare(`UPDATE orders SET ${sets} WHERE id = @id AND state = @from`).run({ ...fields, id, from: cur.state });
    if (res.changes !== 1) return null;
    logEvent(db, id, to, { by, from: cur.state, ...patch });
    return getOrder(db, id)!;
  })();
}

// Pickup codes: 3 characters with look-alikes removed (no 0/O, 1/I/L, 2/Z, 5/S, 6/G, 8/B, Q),
// unique per shop per day. 22^3 = 10,648 codes a day per shop; a 4th character only if that runs low.
export const CODE_ALPHABET = 'ACDEFHJKMNPRTUVWXY3479';
export function newPickupCode(db: DB, shopId: number, serviceDate: string, pick: (n: number) => number = randomInt): string {
  const taken = db.prepare('SELECT 1 FROM orders WHERE shop_id = ? AND service_date = ? AND pickup_code = ?');
  for (let i = 0; i < 60; i++) {
    const len = i < 40 ? 3 : 4;
    const code = Array.from({ length: len }, () => CODE_ALPHABET[pick(CODE_ALPHABET.length)]).join('');
    if (!taken.get(shopId, serviceDate, code)) return code;
  }
  throw new Error('no free pickup code');
}

// Records a new payment link as the order's current one. From placed this moves the order to
// awaiting_payment; from awaiting_payment it swaps the link (a retry), and the older link still counts
// if it gets paid. Null if the order can't take a link.
export function attachPaymentLink(db: DB, orderId: number, link: { id: string; url: string; amountPaise: number; expiresAt: number }): Order | null {
  return db.transaction(() => {
    const cur = getOrder(db, orderId);
    if (!cur || link.amountPaise !== cur.total * 100) return null;
    const patch = { payment_link_id: link.id, payment_link_url: link.url, expires_at: link.expiresAt };
    let order: Order | null;
    if (cur.state === 'awaiting_payment') {
      db.prepare("UPDATE orders SET payment_link_id = @payment_link_id, payment_link_url = @payment_link_url, expires_at = @expires_at, updated_at = @now WHERE id = @id AND state = 'awaiting_payment'")
        .run({ ...patch, now: Date.now(), id: orderId });
      logEvent(db, orderId, 'payment_link', { id: link.id });
      order = getOrder(db, orderId)!;
    } else order = transition(db, orderId, 'awaiting_payment', 'system', patch);
    if (order) db.prepare('INSERT INTO payment_links (id, order_id, amount_paise, created_at) VALUES (?, ?, ?, ?)').run(link.id, orderId, link.amountPaise, Date.now());
    return order;
  })();
}

export const paymentAttempts = (db: DB, orderId: number) =>
  (db.prepare('SELECT COUNT(*) n FROM payment_links WHERE order_id = ?').get(orderId) as { n: number }).n;

export type PaymentOutcome = 'paid' | 'expired' | 'failed' | 'duplicate_event' | 'already_paid' | 'paid_twice' | 'paid_after_cancel' | 'amount_mismatch' | 'unknown_link' | 'ignored';

export interface PaymentEvent {
  eventId: string;
  type: 'payment_link.paid' | 'payment_link.expired' | 'payment.failed' | string;
  linkId: string;
  paymentId?: string | null;
  amountPaidPaise?: number | null;
  source?: 'razorpay' | 'sweep';
  feePaise?: number | null; // Razorpay's fee + tax, from the payment entity
  at?: number;
}

// Runs once per event id (Razorpay webhook or the sweeper). Only a verified payment for the exact
// amount moves an order to paid; that is also when it gets its pickup code.
export function applyPaymentEvent(db: DB, ev: PaymentEvent): { outcome: PaymentOutcome; order: Order | null } {
  return db.transaction(() => {
    if (!claimEvent(db, ev.source ?? 'razorpay', ev.eventId)) return { outcome: 'duplicate_event' as const, order: null };
    const link = db.prepare('SELECT * FROM payment_links WHERE id = ?').get(ev.linkId) as { order_id: number; amount_paise: number } | undefined;
    if (!link) return { outcome: 'unknown_link' as const, order: null };
    const order = getOrder(db, link.order_id)!;
    const current = order.payment_link_id === ev.linkId;

    if (ev.type === 'payment_link.expired') {
      if (!current || order.state !== 'awaiting_payment') return { outcome: 'ignored' as const, order };
      return { outcome: 'expired' as const, order: transition(db, order.id, 'expired', ev.source ?? 'razorpay') };
    }
    if (ev.type === 'payment.failed') {
      if (!current || order.state !== 'awaiting_payment') return { outcome: 'ignored' as const, order };
      logEvent(db, order.id, 'payment_failed', { link: ev.linkId });
      return { outcome: 'failed' as const, order };
    }
    if (ev.type !== 'payment_link.paid') return { outcome: 'ignored' as const, order };

    if (ev.amountPaidPaise !== link.amount_paise) {
      logEvent(db, order.id, 'amount_mismatch', ev);
      return { outcome: 'amount_mismatch' as const, order };
    }
    if (order.paid_at) {
      if (order.payment_id === ev.paymentId) return { outcome: 'already_paid' as const, order };
      logEvent(db, order.id, 'paid_twice', ev); // paid an old and a new link: the second payment is refunded
      return { outcome: 'paid_twice' as const, order };
    }
    if (order.state === 'cancelled') {
      logEvent(db, order.id, 'paid_after_cancel', ev);
      return { outcome: 'paid_after_cancel' as const, order };
    }
    // An old link paid after a new one was issued still counts: money arrived for this exact amount.
    // A late payment on an expired order is accepted even if its slot refilled (one over cap beats refusing money).
    const at = ev.at ?? Date.now();
    const paid = transition(db, order.id, 'paid', ev.source ?? 'razorpay', {
      paid_at: at,
      payment_id: ev.paymentId ?? null,
      gateway_fee_paise: Number.isInteger(ev.feePaise) ? ev.feePaise : null,
      pickup_code: newPickupCode(db, order.shop_id, order.service_date),
      ...(current ? {} : { payment_link_id: ev.linkId }),
    });
    if (paid) recordSale(db, paid, at);
    return paid ? { outcome: 'paid' as const, order: paid } : { outcome: 'ignored' as const, order };
  })();
}

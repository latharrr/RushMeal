import type { DB } from './db.ts';
import { recordRefund } from './ledger.ts';
import { getOrder, logEvent, type Order } from './orders.ts';
import type { Payments } from './razorpay.ts';

export interface Refund {
  id: number;
  order_id: number;
  payment_id: string;
  amount_paise: number;
  reason: string;
  status: 'queued' | 'sent' | 'processed' | 'failed';
  razorpay_refund_id: string | null;
  requested_by: string;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export const refundsFor = (db: DB, orderId: number) => db.prepare('SELECT * FROM refunds WHERE order_id = ? ORDER BY id').all(orderId) as Refund[];

// Refund of one Razorpay payment (full, or part of it for a missing item). The row is written before
// calling Razorpay and payment_id is UNIQUE, so a repeat call (double tap, retry, webhook replay) never
// refunds twice. shortcut: one refund per payment; a second partial refund on the same order needs a
// refund_no column. A failed call stays as 'failed' for the admin refund queue.
export async function refundPayment(
  ctx: { db: DB; payments: Payments; now?: () => number },
  order: Pick<Order, 'id' | 'number'>,
  paymentId: string,
  amountPaise: number,
  reason: string,
  by: string,
): Promise<Refund> {
  const { db } = ctx;
  const now = Date.now();
  const inserted = db
    .prepare(`INSERT OR IGNORE INTO refunds (order_id, payment_id, amount_paise, reason, status, requested_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`)
    .run(order.id, paymentId, amountPaise, reason, by, now, now).changes === 1;
  const row = () => db.prepare('SELECT * FROM refunds WHERE payment_id = ?').get(paymentId) as Refund;
  if (!inserted) return row();
  logEvent(db, order.id, 'refund_requested', { amountPaise, reason, by });
  return send(ctx, row(), () => ctx.payments.refund(paymentId, amountPaise, { order: order.number, reason: reason.slice(0, 200) }));
}

async function send(ctx: { db: DB; now?: () => number }, r: Refund, call: () => Promise<{ id: string; status: string }>): Promise<Refund> {
  const { db } = ctx;
  try {
    const res = await call();
    db.prepare('UPDATE refunds SET status = ?, razorpay_refund_id = ?, error = NULL, updated_at = ? WHERE id = ?')
      .run(res.status === 'processed' ? 'processed' : 'sent', res.id, Date.now(), r.id);
    recordRefund(db, getOrder(db, r.order_id)!, r, ctx.now?.() ?? Date.now());
  } catch (err) {
    db.prepare("UPDATE refunds SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(String((err as Error).message).slice(0, 300), Date.now(), r.id);
    logEvent(db, r.order_id, 'refund_failed', { error: String(err) });
  }
  return db.prepare('SELECT * FROM refunds WHERE id = ?').get(r.id) as Refund;
}

// Admin retry of a failed refund. Razorpay is asked first whether a refund for this payment already
// exists (a timeout can hide a refund that went through), so a retry never pays twice.
export async function retryRefund(ctx: { db: DB; payments: Payments; now?: () => number }, refundId: number, by: string): Promise<Refund | null> {
  const { db } = ctx;
  const r = db.prepare('SELECT * FROM refunds WHERE id = ?').get(refundId) as Refund | undefined;
  if (!r) return null;
  if (db.prepare("UPDATE refunds SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'failed'").run(Date.now(), r.id).changes !== 1) return r;
  logEvent(db, r.order_id, 'refund_retry', { by });
  const order = getOrder(db, r.order_id)!;
  return send(ctx, r, async () => {
    const done = (await ctx.payments.listRefunds(r.payment_id)).find((x) => x.status !== 'failed');
    return done ?? ctx.payments.refund(r.payment_id, r.amount_paise, { order: order.number, reason: r.reason.slice(0, 200) });
  });
}

// refund.processed / refund.failed webhooks.
export function applyRefundEvent(db: DB, refundId: string, status: 'processed' | 'failed'): Refund | null {
  const r = db.prepare('SELECT * FROM refunds WHERE razorpay_refund_id = ?').get(refundId) as Refund | undefined;
  if (!r) return null;
  db.prepare('UPDATE refunds SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), r.id);
  logEvent(db, r.order_id, `refund_${status}`, { refundId });
  return { ...r, status };
}

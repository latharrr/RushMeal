import type { DB } from './db.ts';
import { logEvent, type Order } from './orders.ts';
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

// Full refund of one Razorpay payment. The row is written before calling Razorpay and payment_id is
// UNIQUE, so a repeat call (double tap, retry, webhook replay) never refunds twice. A failed call
// stays as 'failed' for the admin refund queue.
export async function refundPayment(
  ctx: { db: DB; payments: Payments },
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
  try {
    const r = await ctx.payments.refund(paymentId, amountPaise, { order: order.number, reason: reason.slice(0, 200) });
    db.prepare("UPDATE refunds SET status = ?, razorpay_refund_id = ?, updated_at = ? WHERE payment_id = ?")
      .run(r.status === 'processed' ? 'processed' : 'sent', r.id, Date.now(), paymentId);
  } catch (err) {
    db.prepare("UPDATE refunds SET status = 'failed', error = ?, updated_at = ? WHERE payment_id = ?").run(String((err as Error).message).slice(0, 300), Date.now(), paymentId);
    logEvent(db, order.id, 'refund_failed', { error: String(err) });
  }
  return row();
}

// refund.processed / refund.failed webhooks.
export function applyRefundEvent(db: DB, refundId: string, status: 'processed' | 'failed'): Refund | null {
  const r = db.prepare('SELECT * FROM refunds WHERE razorpay_refund_id = ?').get(refundId) as Refund | undefined;
  if (!r) return null;
  db.prepare('UPDATE refunds SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), r.id);
  logEvent(db, r.order_id, `refund_${status}`, { refundId });
  return { ...r, status };
}

// Reminders, run every 30 s. Each one is claimed by stamping its column first, so a reminder goes out
// once even if two ticks overlap or the process restarts.
import { alertShop, alertShopOrder, clock, tellStudent, type Ctx } from './notify.ts';
import { getRider, pingRider } from './riders.ts';
import type { Order } from './orders.ts';
import { getShop } from './shops.ts';
import { MIN, fmtTime } from './time.ts';

export const ACCEPT_NUDGE_MIN = 5; // a "now" order still not accepted
export const LEAVE_BEFORE_MIN = 10; // tell the student to leave this long before ready_by
export const UNCOLLECTED_AFTER_MIN = 15; // remind the student this long after ready
export const RIDER_REMIND_MIN = 3; // rider hasn't tapped "Take it"
export const RIDER_ESCALATE_MIN = 6; // ...then the shop is told

export async function timersOnce(ctx: Ctx, log: { error: (o: object, msg: string) => void } = console) {
  const now = clock(ctx);
  const due = (sql: string, ...args: unknown[]) => ctx.db.prepare(`SELECT * FROM orders WHERE ${sql} ORDER BY id LIMIT 200`).all(...args) as Order[];
  const claim = (col: string, id: number) => ctx.db.prepare(`UPDATE orders SET ${col} = ? WHERE id = ? AND ${col} IS NULL`).run(now, id).changes === 1;
  const run = async (o: Order, col: string, send: () => Promise<unknown>) => {
    if (!claim(col, o.id)) return;
    try {
      await send();
    } catch (err) {
      log.error({ err, order: o.id }, `${col} reminder failed`);
    }
  };

  // Shop hasn't accepted: a scheduled order once its start time comes, a "now" order after 5 minutes.
  for (const o of due("state = 'paid' AND accept_nudged_at IS NULL AND visible_at + CASE WHEN visible_at > created_at THEN 0 ELSE ? END <= ?", ACCEPT_NUDGE_MIN * MIN, now)) {
    await run(o, 'accept_nudged_at', () => alertShopOrder(ctx, o, o.visible_at > o.created_at ? 'Time to start' : 'Not accepted yet:'));
  }
  // Student: time to walk over.
  for (const o of due("state = 'preparing' AND type = 'pickup' AND leave_sent_at IS NULL AND ready_by - ? <= ?", LEAVE_BEFORE_MIN * MIN, now)) {
    await run(o, 'leave_sent_at', () =>
      tellStudent(ctx, o, `Time to head to ${getShop(ctx.db, o.shop_id)!.name} 🚶 Order *${o.number}* will be ready at ${fmtTime(o.ready_by!)}. Your code is *${o.pickup_code}*.`));
  }
  // Shop: past the promised time and not marked ready. The dashboard card also turns red.
  for (const o of due("state = 'preparing' AND overdue_alerted_at IS NULL AND ready_at IS NULL AND ready_by < ?", now)) {
    await run(o, 'overdue_alerted_at', () => alertShopOrder(ctx, o, 'Running late:'));
  }
  // Rider offered a delivery but hasn't taken it: remind them, then tell the shop.
  const offered = (col: string, min: number) =>
    ctx.db.prepare(`SELECT o.*, d.rider_id FROM deliveries d JOIN orders o ON o.id = d.order_id
      WHERE d.rider_id IS NOT NULL AND d.taken_at IS NULL AND d.${col} IS NULL AND d.assigned_at <= ? AND o.state = 'preparing' LIMIT 200`).all(now - min * MIN) as (Order & { rider_id: number })[];
  const claimDelivery = (col: string, id: number) => ctx.db.prepare(`UPDATE deliveries SET ${col} = ? WHERE order_id = ? AND ${col} IS NULL`).run(now, id).changes === 1;
  for (const o of offered('reminded_at', RIDER_REMIND_MIN)) {
    if (claimDelivery('reminded_at', o.id)) await pingRider(ctx, o, 'Reminder:').catch((err) => log.error({ err, order: o.id }, 'rider reminder failed'));
  }
  for (const o of offered('owner_alerted_at', RIDER_ESCALATE_MIN)) {
    if (!claimDelivery('owner_alerted_at', o.id)) continue;
    const name = getRider(ctx.db, o.rider_id)?.name ?? 'The rider';
    await alertShop(ctx, getShop(ctx.db, o.shop_id)!, `${name} hasn't taken delivery ${o.number} (offered ${RIDER_ESCALATE_MIN} min ago). Give it to another rider on your dashboard.`)
      .catch((err) => log.error({ err, order: o.id }, 'rider escalation failed'));
  }
  // Student: food is waiting.
  for (const o of due("state = 'ready' AND uncollected_sent_at IS NULL AND ready_at + ? <= ?", UNCOLLECTED_AFTER_MIN * MIN, now)) {
    await run(o, 'uncollected_sent_at', () =>
      tellStudent(ctx, o, `Your order *${o.number}* is waiting at ${getShop(ctx.db, o.shop_id)!.name}. Show code *${o.pickup_code}* at the counter. Orders not collected within 30 minutes of being ready are closed without a refund.`));
  }
}

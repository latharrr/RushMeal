// Shop actions on an order. The shop dashboard and the owner's WhatsApp buttons both call
// applyShopAction, so the rules, refunds and student messages are identical everywhere.
import { alertShop, alertShopOrder, clock, itemsLine, studentUpdate, tellStudent, type Ctx } from './notify.ts';
import { getOrder, logEvent, transition, STATE_LABEL, type Order } from './orders.ts';
import { refundPayment } from './refunds.ts';
import { getShop } from './shops.ts';
import { MIN } from './time.ts';
import { LEAVE_BEFORE_MIN } from './timers.ts';
import { assignRider, markDelivered, markPicked, pingRider, tellRiderCancelled } from './riders.ts';

export const NO_SHOW_AFTER_MIN = 30;
export const CANCEL_REASONS = ['Item not available', 'Shop is closing', 'Too busy right now', 'Student asked to cancel'];

export type ShopAction =
  | { kind: 'accept'; minutes: number }
  | { kind: 'ready' }
  | { kind: 'collected' }
  | { kind: 'no_show' }
  | { kind: 'cancel'; reason: string }
  | { kind: 'approve_cancel' }
  | { kind: 'reject_cancel' }
  | { kind: 'picked' } // delivery: handed to the rider
  | { kind: 'delivered' }
  | { kind: 'assign'; riderId: number };

export type ActionResult = { ok: true; order: Order } | { ok: false; code: 400 | 404 | 409; error: string };

const fail = (code: 400 | 404 | 409, error: string): ActionResult => ({ ok: false, code, error });

export async function applyShopAction(ctx: Ctx, shopId: number, orderId: number, a: ShopAction, by: string): Promise<ActionResult> {
  const o = getOrder(ctx.db, orderId);
  if (!o || o.shop_id !== shopId) return fail(404, 'No such order'); // a shop only ever sees its own orders
  const now = clock(ctx);
  const stale = (what: string) => fail(409, `${o.number} is ${STATE_LABEL[o.state]}, so it can't be ${what}`);

  switch (a.kind) {
    case 'accept': {
      if (!Number.isInteger(a.minutes) || a.minutes < 1 || a.minutes > 120) return fail(400, 'Ready time must be 1 to 120 minutes');
      // A scheduled order is never promised earlier than the time the student chose.
      const readyBy = Math.max(now + a.minutes * MIN, o.scheduled_for ?? 0);
      const done = ctx.db.transaction(() => {
        if (!transition(ctx.db, o.id, 'accepted', by, { accepted_at: now })) return null;
        // Food due within the leave-now window: the accept message itself tells the student to come.
        const leaveNow = o.type === 'pickup' && readyBy - now <= LEAVE_BEFORE_MIN * MIN ? now : null;
        return transition(ctx.db, o.id, 'preparing', by, { ready_by: readyBy, cancel_requested_at: null, leave_sent_at: leaveNow });
      })();
      if (!done) return stale('accepted');
      await studentUpdate(ctx, done);
      if (done.type === 'delivery') await assignRider(ctx, done);
      return { ok: true, order: done };
    }
    case 'ready': {
      if (o.type === 'delivery') {
        // Delivery food waits for the rider; the order moves on when it's picked up.
        if (ctx.db.prepare("UPDATE orders SET ready_at = ?, updated_at = ? WHERE id = ? AND state = 'preparing' AND ready_at IS NULL").run(now, now, o.id).changes !== 1) return stale('marked ready');
        logEvent(ctx.db, o.id, 'ready_for_rider', { by });
        const after = getOrder(ctx.db, o.id)!;
        await pingRider(ctx, after, 'Ready:');
        return { ok: true, order: after };
      }
      const done = transition(ctx.db, o.id, 'ready', by, { ready_at: now });
      if (!done) return stale('marked ready');
      await studentUpdate(ctx, done);
      return { ok: true, order: done };
    }
    case 'collected': {
      const done = transition(ctx.db, o.id, 'collected', by, { collected_at: now });
      if (!done) return stale('marked collected');
      await studentUpdate(ctx, done);
      return { ok: true, order: done };
    }
    case 'no_show': {
      if (o.state === 'ready' && now - (o.ready_at ?? now) < NO_SHOW_AFTER_MIN * MIN) {
        return fail(409, `Wait until ${NO_SHOW_AFTER_MIN} min after ready before marking a no-show`);
      }
      const done = transition(ctx.db, o.id, 'no_show', by); // no refund: the food was made
      if (!done) return stale('marked a no-show');
      await studentUpdate(ctx, done);
      return { ok: true, order: done };
    }
    case 'cancel': {
      const reason = a.reason.trim().slice(0, 200);
      if (!reason) return fail(400, 'A reason is needed to cancel');
      if (!['paid', 'accepted', 'preparing'].includes(o.state)) return stale('cancelled');
      return cancelPaid(ctx, o, reason, by);
    }
    case 'approve_cancel': {
      if (!o.cancel_requested_at) return fail(409, `${o.number} has no cancel request`);
      if (!['accepted', 'preparing'].includes(o.state)) return stale('cancelled');
      return cancelPaid(ctx, o, 'Cancelled at your request', by);
    }
    case 'picked':
      return markPicked(ctx, o, by);
    case 'delivered':
      return markDelivered(ctx, o, by);
    case 'assign': {
      if (o.type !== 'delivery' || o.state !== 'preparing') return fail(409, `${o.number} isn't waiting for a rider`);
      const rider = await assignRider(ctx, o, a.riderId);
      return rider ? { ok: true, order: getOrder(ctx.db, o.id)! } : fail(404, 'No such active rider');
    }
    case 'reject_cancel': {
      if (!o.cancel_requested_at) return fail(409, `${o.number} has no cancel request`);
      ctx.db.prepare('UPDATE orders SET cancel_requested_at = NULL, updated_at = ? WHERE id = ?').run(now, o.id);
      logEvent(ctx.db, o.id, 'cancel_rejected', { by });
      const after = getOrder(ctx.db, o.id)!;
      await tellStudent(ctx, after, `${getShop(ctx.db, o.shop_id)!.name} has already started on *${o.number}*, so it can't be cancelled. Your order stands.`);
      return { ok: true, order: after };
    }
  }
}

// Cancel a paid order and refund it in full (shop cancel, out of stock, approved student request,
// student cancel before accept). Refund failures land in the admin queue; the cancel still stands.
export async function cancelPaid(ctx: Ctx, o: Order, reason: string, by: string): Promise<ActionResult> {
  const done = transition(ctx.db, o.id, 'cancelled', by, { cancel_reason: reason });
  if (!done) return fail(409, `${o.number} is ${STATE_LABEL[o.state]} and can't be cancelled now`);
  if (done.paid_at && done.payment_id) await refundPayment(ctx, done, done.payment_id, done.total * 100, reason, by);
  await studentUpdate(ctx, done);
  if (done.type === 'delivery') await tellRiderCancelled(ctx, done);
  if (by.startsWith('student')) await alertShop(ctx, getShop(ctx.db, o.shop_id)!, `Order ${o.number} was cancelled by the student before you accepted it (${itemsLine(ctx, o)}).`);
  return { ok: true, order: done };
}

const HEADLINE: Partial<Record<string, string>> = { accept: 'Accepted', ready: 'Marked ready:', collected: 'Collected:', picked: 'Handed over:', delivered: 'Delivered:', cancel: 'Cancelled:', approve: 'Cancelled:', reject: 'Kept' };

// A tap on an owner's WhatsApp button: "act:<orderId>:<verb>[:<arg>]". Honoured only from the order's
// shop owner number, then it goes through the same applyShopAction as the dashboard.
export async function handleOwnerReply(ctx: Ctx, phone: string, id: string) {
  const [, orderId, verb, arg] = id.split(':');
  const o = getOrder(ctx.db, Number(orderId));
  const shop = o && getShop(ctx.db, o.shop_id);
  if (!o || !shop || shop.owner_phone !== phone || shop.status === 'killed') return ctx.wa.sendText(phone, "That button isn't for this number.");
  const by = 'owner-wa';
  const act = (a: ShopAction) => applyShopAction(ctx, shop.id, o.id, a, by);
  let r: ActionResult;
  switch (verb) {
    case 'show':
      return alertShopOrder(ctx, o, 'Order');
    case 'accept':
      r = await act({ kind: 'accept', minutes: Number(arg) });
      break;
    case 'ready':
    case 'collected':
    case 'picked':
    case 'delivered':
      r = await act({ kind: verb });
      break;
    case 'cancel':
      if (arg === undefined) {
        return ctx.wa.sendList(phone, `Cancel ${o.number}? The student gets a full refund. Pick the reason they'll see:`, 'Pick reason', [
          { title: 'Reason', rows: CANCEL_REASONS.map((title, i) => ({ id: `act:${o.id}:cancel:${i}`, title })) },
        ]);
      }
      r = await act({ kind: 'cancel', reason: CANCEL_REASONS[Number(arg)] ?? '' });
      break;
    case 'approve':
      r = await act({ kind: 'approve_cancel' });
      break;
    case 'reject':
      r = await act({ kind: 'reject_cancel' });
      break;
    default:
      return ctx.wa.sendText(phone, `I didn't understand that button. Manage orders on your dashboard${ctx.appUrl ? `: ${ctx.appUrl}/shop` : '.'}`);
  }
  if (!r.ok) return ctx.wa.sendText(phone, r.error);
  return alertShopOrder(ctx, r.order, HEADLINE[verb] ?? 'Order');
}

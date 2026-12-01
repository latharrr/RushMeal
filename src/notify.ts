import type { DB } from './db.ts';
import { getSession, lastInboundAt, saveSession } from './db.ts';
import type { Nlu } from './nlu.ts';
import { logEvent, orderLines, type Order, type PaymentEvent, type PaymentOutcome } from './orders.ts';
import type { Payments } from './razorpay.ts';
import { refundPayment } from './refunds.ts';
import { getShop, type Shop } from './shops.ts';
import { MIN, fmtTime } from './time.ts';
import { inWindow, type Option, type WhatsApp } from './whatsapp.ts';

export interface Ctx {
  db: DB;
  wa: WhatsApp;
  payments: Payments;
  nlu: Nlu;
  alerts: { adminPhone: string; template: string | null; templateLang: string };
  linkMinutes: number;
  now?: () => number;
}

export const clock = (ctx: Pick<Ctx, 'now'>) => ctx.now?.() ?? Date.now();
export const firstName = (name: string) => name.split(' ')[0];
export const REFUND_TIME = 'It reaches your account in 5-7 working days.';
const rupees = (paise: number) => `₹${(paise / 100).toFixed(paise % 100 ? 2 : 0)}`;

// Message to a student about their order. Free-form messages only go inside the 24 h window; outside it
// we log and skip (ready/refund templates arrive with the shop dashboard milestone).
export async function tellStudent(ctx: Ctx, o: Order, text: string, buttons: Option[] = []) {
  if (!inWindow(lastInboundAt(ctx.db, o.phone), clock(ctx))) return logEvent(ctx.db, o.id, 'notify_skipped', { why: 'outside 24h window' });
  try {
    if (buttons.length) await ctx.wa.sendButtons(o.phone, text, buttons);
    else await ctx.wa.sendText(o.phone, text);
  } catch (err) {
    logEvent(ctx.db, o.id, 'notify_failed', { error: String(err) });
  }
}

// Alert to a shop owner or the admin: plain text inside their 24 h window, else the approved template.
export async function alertPhone(ctx: Ctx, phone: string, text: string) {
  const { template, templateLang } = ctx.alerts;
  try {
    if (inWindow(lastInboundAt(ctx.db, phone), clock(ctx))) await ctx.wa.sendText(phone, text);
    else if (template) await ctx.wa.sendTemplate(phone, template, templateLang, [text.replace(/\s+/g, ' ').slice(0, 900)]);
    else console.warn('alert not sent: recipient outside the 24h window and ALERT_TEMPLATE is not set');
  } catch (err) {
    console.error('alert failed:', (err as Error).message); // no phone numbers in logs
  }
}
export const alertAdmin = (ctx: Ctx, text: string) => alertPhone(ctx, ctx.alerts.adminPhone, `RushMeal admin: ${text}`);
export const alertShop = (ctx: Ctx, shop: Shop, text: string) => alertPhone(ctx, shop.owner_phone, text);

export const whenLabel = (o: Pick<Order, 'scheduled_for'>) => (o.scheduled_for ? `for ${fmtTime(o.scheduled_for)}` : 'now');

export const itemsLine = (ctx: Pick<Ctx, 'db'>, o: Order) => orderLines(ctx.db, o.id).map((l) => `${l.qty}× ${l.label}`).join(', ');

// The student's message for the order's current state.
export async function studentUpdate(ctx: Ctx, o: Order) {
  const shop = getShop(ctx.db, o.shop_id)!;
  const n = `*${o.number}*`;
  switch (o.state) {
    case 'paid':
      return tellStudent(
        ctx, o,
        `Payment received ✅ Order ${n} is with ${shop.name}${o.scheduled_for ? `, to be ready at *${fmtTime(o.scheduled_for)}*` : ''}. Waiting for the shop to accept.\nYour pickup code is *${o.pickup_code}*.`,
        [{ id: `cancelorder:${o.id}`, title: 'Cancel order' }],
      );
    case 'preparing': {
      const mins = Math.max(1, Math.round(((o.ready_by ?? 0) - clock(ctx)) / MIN));
      return tellStudent(ctx, o, `${shop.name} accepted ${n} 👍 Ready in about ${mins} min (${fmtTime(o.ready_by!)}).`);
    }
    case 'ready':
      return tellStudent(ctx, o, `Order ${n} is ready at ${shop.name} 🎉\nShow code *${o.pickup_code}* at the counter.`);
    case 'collected':
      return tellStudent(ctx, o, `Collected. Enjoy your food! Anything wrong or missing? Tell us here within 2 hours.`);
    case 'no_show':
      return tellStudent(ctx, o, `Order ${n} wasn't collected within 30 minutes of being ready, so the shop has closed it. As per our policy, no-shows are not refunded.`);
    case 'cancelled':
      return tellStudent(
        ctx, o,
        `Order ${n} was cancelled${o.cancel_reason ? `: ${o.cancel_reason}` : ''}.${o.paid_at ? ` Your full refund of ₹${o.total} has started. ${REFUND_TIME}` : ' Nothing was charged.'}`,
        [{ id: `again:${o.id}`, title: 'Order again' }, { id: 'shops', title: 'See shops' }],
      );
    case 'expired':
      return tellStudent(ctx, o, `The payment link for ${n} expired. Nothing was charged.`, [
        { id: `newlink:${o.id}`, title: 'New payment link' },
        { id: `cancelorder:${o.id}`, title: 'Cancel order' },
      ]);
  }
}

export async function afterPayment(ctx: Ctx, outcome: PaymentOutcome, o: Order | null, ev: PaymentEvent) {
  if (!o) return;
  if (outcome === 'paid') {
    const s = getSession<any>(ctx.db, o.phone, null);
    if (s?.orderId === o.id) saveSession(ctx.db, o.phone, { ...s, step: 'ordering', orderId: null });
    await studentUpdate(ctx, o);
    const shop = getShop(ctx.db, o.shop_id)!;
    await alertShop(ctx, shop, `New order ${o.number} ₹${o.total}, ${whenLabel(o)}\n${firstName(o.name)}: ${itemsLine(ctx, o)}\nCode ${o.pickup_code}`);
  } else if (outcome === 'expired') {
    await studentUpdate(ctx, o);
  } else if (outcome === 'failed') {
    await tellStudent(ctx, o, `Payment for *${o.number}* didn't go through. Nothing was charged. You can open the link again:\n${o.payment_link_url}`, [
      { id: `cancelorder:${o.id}`, title: 'Cancel order' },
    ]);
  } else if ((outcome === 'paid_twice' || outcome === 'paid_after_cancel') && ev.paymentId && ev.amountPaidPaise) {
    // Money that isn't owed for any order goes straight back.
    const reason = outcome === 'paid_twice' ? 'Paid twice for the same order' : 'Paid after the order was cancelled';
    const r = await refundPayment(ctx, o, ev.paymentId, ev.amountPaidPaise, reason, 'system');
    await tellStudent(ctx, o, `We got an extra payment of ${rupees(ev.amountPaidPaise)} for *${o.number}* (${reason.toLowerCase()}). It's being refunded in full. ${REFUND_TIME}`);
    if (r.status === 'failed') await alertAdmin(ctx, `Auto refund failed for ${o.number} (${reason}). Check the refunds queue.`);
  } else if (outcome === 'amount_mismatch') {
    await alertAdmin(ctx, `Payment amount mismatch on ${o.number}. Check Razorpay; a refund may be needed.`);
  }
}

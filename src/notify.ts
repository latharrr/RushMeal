import type { DB } from './db.ts';
import { getSession, lastInboundAt, saveSession } from './db.ts';
import type { Nlu } from './nlu.ts';
import { logEvent, orderLines, STATE_LABEL, type Order, type PaymentEvent, type PaymentOutcome } from './orders.ts';
import type { Payments } from './razorpay.ts';
import { refundPayment } from './refunds.ts';
import { getShop, prepMinutes, type Shop } from './shops.ts';
import { MIN, fmtTime } from './time.ts';
import { inWindow, sendChoices, type Option, type WhatsApp } from './whatsapp.ts';
import { signLink } from './links.ts';

export interface Ctx {
  db: DB;
  wa: WhatsApp;
  payments: Payments;
  nlu: Nlu;
  alerts: {
    adminPhone: string;
    template: string | null;
    templateLang: string;
    orderTemplate?: string | null;
    readyTemplate?: string | null;
    riderTemplate?: string | null;
  };
  linkMinutes: number;
  appUrl?: string;
  linkSecret?: string;
  now?: () => number;
}

export const clock = (ctx: Pick<Ctx, 'now'>) => ctx.now?.() ?? Date.now();
export const firstName = (name: string) => name.split(' ')[0];
export const REFUND_TIME = 'It reaches your account in 5-7 working days.';
const rupees = (paise: number) => `₹${(paise / 100).toFixed(paise % 100 ? 2 : 0)}`;

// Message to a student about their order. Free-form messages only go inside the 24 h window; outside it
// an approved template goes if one fits, else we log and skip.
export async function tellStudent(ctx: Ctx, o: Order, text: string, buttons: Option[] = [], template?: { name: string; params: string[] } | null) {
  const open = inWindow(lastInboundAt(ctx.db, o.phone), clock(ctx));
  if (!open && !template) return logEvent(ctx.db, o.id, 'notify_skipped', { why: 'outside 24h window' });
  try {
    if (!open) await ctx.wa.sendTemplate(o.phone, template!.name, ctx.alerts.templateLang, template!.params);
    else if (buttons.length) await ctx.wa.sendButtons(o.phone, text, buttons);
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

// The student's own orders page (24 h signed link), or null when links aren't configured.
export const studentLink = (ctx: Ctx, phone: string, anchor?: string) =>
  ctx.appUrl && ctx.linkSecret ? `${ctx.appUrl}/s/${signLink(ctx.linkSecret, 'student', phone, clock(ctx))}${anchor ? `#${anchor}` : ''}` : null;

export const whenLabel = (o: Pick<Order, 'scheduled_for'>) => (o.scheduled_for ? `for ${fmtTime(o.scheduled_for)}` : 'now');

export const itemsLine = (ctx: Pick<Ctx, 'db'>, o: Order) => orderLines(ctx.db, o.id).map((l) => `${l.qty}× ${l.label}`).join(', ');

// The two timer presets closest to the shop's usual prep time, for one-tap accept on WhatsApp.
export const acceptPresets = (shop: Shop) =>
  (JSON.parse(shop.prep_presets) as number[]).sort((a, b) => Math.abs(a - prepMinutes(shop)) - Math.abs(b - prepMinutes(shop))).slice(0, 2).sort((a, b) => a - b);

// What the shop owner sees on WhatsApp for an order, with the buttons that fit its state. Never the student's phone.
export function ownerCard(ctx: Ctx, o: Order, headline: string): { text: string; buttons: Option[] } {
  const shop = getShop(ctx.db, o.shop_id)!;
  const who = `${firstName(o.name)}: ${itemsLine(ctx, o)}`;
  const act = (verb: string, title: string) => ({ id: `act:${o.id}:${verb}`, title });
  switch (o.state) {
    case 'paid':
      return {
        text: `${headline} ${o.number} ₹${o.total}, ${whenLabel(o)}${o.type === 'delivery' ? `\nDelivery to Block ${o.block}, Room ${o.room}` : ''}\n${who}\nCode ${o.pickup_code}`,
        buttons: [...acceptPresets(shop).map((m) => act(`accept:${m}`, `Accept ${m} min`)), act('cancel', "Can't do it")],
      };
    case 'preparing':
      if (o.type === 'delivery' && o.ready_at) {
        const rider = ctx.db.prepare('SELECT r.name, d.taken_at FROM deliveries d JOIN riders r ON r.id = d.rider_id WHERE d.order_id = ?').get(o.id) as { name: string; taken_at: number | null } | undefined;
        return { text: `${headline} ${o.number} is ready, waiting for ${rider ? `${rider.name}${rider.taken_at ? '' : " (hasn't taken it yet)"}` : 'a rider (none assigned)'}.\n${who}`, buttons: [act('picked', 'Handed to rider')] };
      }
      return o.cancel_requested_at
        ? { text: `${headline} ${o.number}: the student asks to cancel. Approve to refund them in full.\n${who}`, buttons: [act('approve', 'Approve cancel'), act('reject', 'Keep order')] }
        : { text: `${headline} ${o.number} ready by ${fmtTime(o.ready_by!)}\n${who}\nCode ${o.pickup_code}`, buttons: [act('ready', 'Mark ready'), act('cancel', "Can't do it")] };
    case 'out_for_delivery':
      return { text: `${headline} ${o.number} is on the way to Block ${o.block}, Room ${o.room}.`, buttons: [act('delivered', 'Delivered')] };
    case 'ready':
      return { text: `${headline} ${o.number} is ready. Code ${o.pickup_code}\n${who}`, buttons: [act('collected', 'Collected')] };
    default:
      return { text: `${headline} ${o.number} is ${STATE_LABEL[o.state]}.`, buttons: [] };
  }
}

// Order alert to the shop owner: buttons inside the 24 h window; outside it the shop_new_order template
// (its quick replies come back as act: ids) or the generic alert template.
export async function alertShopOrder(ctx: Ctx, o: Order, headline: string) {
  const shop = getShop(ctx.db, o.shop_id)!;
  const phone = shop.owner_phone;
  const card = ownerCard(ctx, o, headline);
  try {
    if (inWindow(lastInboundAt(ctx.db, phone), clock(ctx))) {
      return await (card.buttons.length ? sendChoices(ctx.wa, phone, card.text, card.buttons) : ctx.wa.sendText(phone, card.text));
    }
    if (o.state === 'paid' && ctx.alerts.orderTemplate) {
      const readyAt = o.scheduled_for ?? clock(ctx) + prepMinutes(shop) * MIN;
      return await ctx.wa.sendTemplate(phone, ctx.alerts.orderTemplate, ctx.alerts.templateLang, [o.number, `₹${o.total}`, fmtTime(readyAt)], [
        `act:${o.id}:accept:${prepMinutes(shop)}`,
        `act:${o.id}:show`,
      ]);
    }
  } catch (err) {
    console.error('shop alert failed:', (err as Error).message);
    return;
  }
  return alertPhone(ctx, phone, card.text);
}

// The student's message for the order's current state.
export async function studentUpdate(ctx: Ctx, o: Order) {
  const shop = getShop(ctx.db, o.shop_id)!;
  const n = `*${o.number}*`;
  switch (o.state) {
    case 'paid': {
      const link = studentLink(ctx, o.phone, o.number);
      return tellStudent(
        ctx, o,
        `Payment received ✅ Order ${n} is with ${shop.name}${o.scheduled_for ? `, to be ready at *${fmtTime(o.scheduled_for)}*` : ''}. Waiting for the shop to accept.\nYour pickup code is *${o.pickup_code}*.${link ? `\nTrack it live: ${link}` : ''}`,
        [{ id: `cancelorder:${o.id}`, title: 'Cancel order' }],
      );
    }
    case 'preparing': {
      const mins = Math.max(1, Math.round(((o.ready_by ?? 0) - clock(ctx)) / MIN));
      if (o.type === 'delivery') {
        return tellStudent(ctx, o, `${shop.name} accepted ${n} 👍 Ready in about ${mins} min (${fmtTime(o.ready_by!)}), then a rider brings it to Block ${o.block}, Room ${o.room}.`);
      }
      // leave_sent_at is already set when the food is due within the leave-now window.
      return tellStudent(ctx, o, `${shop.name} accepted ${n} 👍 Ready in about ${mins} min (${fmtTime(o.ready_by!)}).${o.leave_sent_at ? ' Start heading over now.' : " I'll tell you when to leave."}`);
    }
    case 'ready':
      return tellStudent(
        ctx, o, `Order ${n} is ready at ${shop.name} 🎉\nShow code *${o.pickup_code}* at the counter.`, [],
        ctx.alerts.readyTemplate ? { name: ctx.alerts.readyTemplate, params: [o.number, o.pickup_code!] } : null,
      );
    case 'out_for_delivery': {
      const rider = ctx.db.prepare('SELECT r.name FROM deliveries d JOIN riders r ON r.id = d.rider_id WHERE d.order_id = ?').get(o.id) as { name: string } | undefined;
      return tellStudent(ctx, o, `Order ${n} is on the way to Block ${o.block}, Room ${o.room}${rider ? ` with ${firstName(rider.name)}` : ''} 🛵`);
    }
    case 'delivered':
      return tellStudent(ctx, o, `Delivered ✅ Enjoy your food! Anything wrong or missing? Tell us here within 2 hours.`);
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
    if (o.visible_at > clock(ctx)) {
      // Scheduled for later: a heads-up now, the accept buttons when it's time to start (timers worker).
      await alertShop(ctx, getShop(ctx.db, o.shop_id)!, `Scheduled order ${o.number} ₹${o.total} for ${fmtTime(o.scheduled_for!)}\n${firstName(o.name)}: ${itemsLine(ctx, o)}\nI'll remind you to start at ${fmtTime(o.visible_at)}.`);
    } else await alertShopOrder(ctx, o, 'New order');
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

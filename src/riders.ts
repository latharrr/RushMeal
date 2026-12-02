// Delivery shops: each shop's own riders. When the shop accepts a delivery order the least busy rider
// is offered it (Take it / Can't take it), then marks Picked up and Delivered: by WhatsApp buttons,
// the signed "my deliveries" page, or the shop on their behalf. Riders see an order's student name and
// phone only after taking it, and only for that order.
import { normPhone } from './auth.ts';
import { lastInboundAt, type DB } from './db.ts';
import { signLink } from './links.ts';
import { alertPhone, alertShop, clock, firstName, itemsLine, studentUpdate, type Ctx } from './notify.ts';
import { getOrder, logEvent, transition, type Order } from './orders.ts';
import { getShop } from './shops.ts';
import { fmtTime } from './time.ts';
import { inWindow, type Option } from './whatsapp.ts';

export interface Rider { id: number; shop_id: number; name: string; phone: string; active: number }
export interface Delivery {
  order_id: number;
  rider_id: number | null;
  declined: string; // JSON array of rider ids
  assigned_at: number | null;
  reminded_at: number | null;
  owner_alerted_at: number | null;
  taken_at: number | null;
  picked_at: number | null;
  delivered_at: number | null;
}
export type RiderVerb = 'take' | 'decline' | 'picked' | 'delivered';
type Result = { ok: true; order: Order } | { ok: false; code: 400 | 404 | 409; error: string };

export const getRider = (db: DB, id: number) => db.prepare('SELECT * FROM riders WHERE id = ?').get(id) as Rider | undefined;
export const ridersOf = (db: DB, shopId: number) => db.prepare('SELECT * FROM riders WHERE shop_id = ? ORDER BY active DESC, name').all(shopId) as Rider[];
export const getDelivery = (db: DB, orderId: number) => db.prepare('SELECT * FROM deliveries WHERE order_id = ?').get(orderId) as Delivery | undefined;
export const addressOf = (o: Pick<Order, 'block' | 'room'>) => `Block ${o.block}, Room ${o.room}`;

export function saveRider(db: DB, shopId: number, name: string, phone: string): Rider | string {
  const p = normPhone(phone);
  if (!/^\d{11,15}$/.test(p)) return 'Phone: a 10-digit Indian number or with country code';
  if (!/^[\p{L} .'-]{1,40}$/u.test(name.trim())) return 'Name: letters only, up to 40';
  db.prepare(`INSERT INTO riders (shop_id, name, phone, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(shop_id, phone) DO UPDATE SET name = excluded.name, active = 1`).run(shopId, name.trim(), p, Date.now());
  return db.prepare('SELECT * FROM riders WHERE shop_id = ? AND phone = ?').get(shopId, p) as Rider;
}
export const setRiderActive = (db: DB, shopId: number, riderId: number, active: boolean) =>
  db.prepare('UPDATE riders SET active = ? WHERE id = ? AND shop_id = ?').run(active ? 1 : 0, riderId, shopId).changes === 1;

export const riderLink = (ctx: Ctx, riderId: number) =>
  ctx.appUrl && ctx.linkSecret ? `${ctx.appUrl}/rider/${signLink(ctx.linkSecret, 'rider', riderId, clock(ctx))}` : null;

// Offer the order to a rider: the one the shop picked, else the active rider with the fewest open
// deliveries who hasn't passed on it. No rider: the shop is told to sort it out.
export async function assignRider(ctx: Ctx, o: Order, pick?: number): Promise<Rider | null> {
  const { db } = ctx;
  db.prepare('INSERT OR IGNORE INTO deliveries (order_id) VALUES (?)').run(o.id);
  const declined = JSON.parse(getDelivery(db, o.id)!.declined) as number[];
  const rider = (pick
    ? db.prepare('SELECT * FROM riders WHERE id = ? AND shop_id = ? AND active = 1').get(pick, o.shop_id)
    : db.prepare(`SELECT r.* FROM riders r WHERE r.shop_id = ? AND r.active = 1 AND r.id NOT IN (SELECT value FROM json_each(?))
        ORDER BY (SELECT COUNT(*) FROM deliveries d JOIN orders x ON x.id = d.order_id
                  WHERE d.rider_id = r.id AND x.state IN ('preparing','out_for_delivery')), r.id LIMIT 1`).get(o.shop_id, JSON.stringify(declined))) as Rider | undefined;
  const previous = getDelivery(db, o.id)!.rider_id;
  db.prepare('UPDATE deliveries SET rider_id = ?, assigned_at = ?, reminded_at = NULL, owner_alerted_at = NULL, taken_at = NULL WHERE order_id = ?')
    .run(rider?.id ?? null, rider ? clock(ctx) : null, o.id);
  if (previous && previous !== rider?.id) {
    const old = getRider(db, previous);
    if (old) await alertPhone(ctx, old.phone, `${o.number} has been given to another rider. You don't need to deliver it.`);
  }
  if (!rider) {
    logEvent(db, o.id, 'no_rider');
    await alertShop(ctx, getShop(db, o.shop_id)!, `No rider available for delivery ${o.number} (${addressOf(o)}). Assign one on your dashboard, or deliver it yourselves.`);
    return null;
  }
  logEvent(db, o.id, 'rider_assigned', { rider: rider.id });
  await pingRider(ctx, o, 'New delivery');
  return rider;
}

// What the rider sees, with the buttons that fit where the delivery is.
export function riderCard(ctx: Ctx, o: Order, headline: string): { text: string; buttons: Option[] } {
  const d = getDelivery(ctx.db, o.id)!;
  const shop = getShop(ctx.db, o.shop_id)!;
  const act = (verb: RiderVerb, title: string) => ({ id: `rd:${o.id}:${verb}`, title });
  const link = d.rider_id ? riderLink(ctx, d.rider_id) : null;
  const lines = [`${headline} ${o.number} from ${shop.name} to ${addressOf(o)}`, itemsLine(ctx, o), 'Paid online: collect nothing.'];
  if (d.taken_at) lines.push(`Student: ${firstName(o.name)}, +${o.phone}`);
  if (o.state === 'preparing') lines.push(o.ready_at ? 'Food is ready: pick it up now.' : `Ready about ${fmtTime(o.ready_by!)}.`);
  if (link) lines.push(`Your deliveries: ${link}`);
  const buttons = !d.taken_at
    ? [act('take', 'Take it'), act('decline', "Can't take it")]
    : o.state === 'preparing' ? [act('picked', 'Picked up')] : o.state === 'out_for_delivery' ? [act('delivered', 'Delivered')] : [];
  return { text: lines.join('\n'), buttons };
}

export async function pingRider(ctx: Ctx, o: Order, headline: string) {
  const d = getDelivery(ctx.db, o.id);
  const rider = d?.rider_id ? getRider(ctx.db, d.rider_id) : undefined;
  if (!rider) return;
  const card = riderCard(ctx, o, headline);
  try {
    if (inWindow(lastInboundAt(ctx.db, rider.phone), clock(ctx))) {
      return await (card.buttons.length ? ctx.wa.sendButtons(rider.phone, card.text, card.buttons) : ctx.wa.sendText(rider.phone, card.text));
    }
    if (!d!.taken_at && ctx.alerts.riderTemplate) {
      return await ctx.wa.sendTemplate(rider.phone, ctx.alerts.riderTemplate, ctx.alerts.templateLang, [o.number, getShop(ctx.db, o.shop_id)!.name, addressOf(o)], [
        `rd:${o.id}:take`,
        `rd:${o.id}:decline`,
      ]);
    }
  } catch (err) {
    console.error('rider alert failed:', (err as Error).message);
    return;
  }
  return alertPhone(ctx, rider.phone, card.text);
}

// Food left the shop / reached the student. Used by riders and by the shop on their behalf.
export async function markPicked(ctx: Ctx, o: Order, by: string): Promise<Result> {
  if (o.type !== 'delivery') return { ok: false, code: 409, error: `${o.number} is a pickup order` };
  const now = clock(ctx);
  const done = transition(ctx.db, o.id, 'out_for_delivery', by, { ready_at: o.ready_at ?? now });
  if (!done) return { ok: false, code: 409, error: `${o.number} can't be marked picked up now` };
  ctx.db.prepare('UPDATE deliveries SET picked_at = ?, taken_at = COALESCE(taken_at, ?) WHERE order_id = ?').run(now, now, o.id);
  await studentUpdate(ctx, done);
  return { ok: true, order: done };
}
export async function markDelivered(ctx: Ctx, o: Order, by: string): Promise<Result> {
  const now = clock(ctx);
  const done = transition(ctx.db, o.id, 'delivered', by, { collected_at: now });
  if (!done) return { ok: false, code: 409, error: `${o.number} can't be marked delivered now` };
  ctx.db.prepare('UPDATE deliveries SET delivered_at = ? WHERE order_id = ?').run(now, o.id);
  await studentUpdate(ctx, done);
  return { ok: true, order: done };
}

// A rider acting on one of their deliveries (WhatsApp button or rider page).
export async function applyRiderAction(ctx: Ctx, riderId: number, orderId: number, verb: RiderVerb): Promise<Result> {
  const o = getOrder(ctx.db, orderId);
  const d = o && getDelivery(ctx.db, o.id);
  if (!o || !d || d.rider_id !== riderId) return { ok: false, code: 404, error: "That delivery isn't yours (it may have gone to another rider)" };
  const by = `rider:${riderId}`;
  switch (verb) {
    case 'take':
      ctx.db.prepare('UPDATE deliveries SET taken_at = ? WHERE order_id = ? AND taken_at IS NULL').run(clock(ctx), o.id);
      logEvent(ctx.db, o.id, 'rider_took', { rider: riderId });
      return { ok: true, order: o };
    case 'decline': {
      if (d.picked_at) return { ok: false, code: 409, error: `You've already picked up ${o.number}` };
      const declined = [...new Set([...(JSON.parse(d.declined) as number[]), riderId])];
      ctx.db.prepare('UPDATE deliveries SET declined = ?, rider_id = NULL WHERE order_id = ?').run(JSON.stringify(declined), o.id);
      logEvent(ctx.db, o.id, 'rider_declined', { rider: riderId });
      await assignRider(ctx, o);
      return { ok: true, order: o };
    }
    case 'picked':
      return markPicked(ctx, o, by);
    case 'delivered':
      return markDelivered(ctx, o, by);
    default:
      return { ok: false, code: 400, error: 'Unknown action' };
  }
}

const RIDER_HEADLINE: Record<RiderVerb, string> = { take: 'Yours:', decline: '', picked: 'On the way:', delivered: 'Delivered:' };

// "rd:<orderId>:<verb>" taps, honoured only from the assigned rider's own number.
export async function handleRiderReply(ctx: Ctx, phone: string, id: string) {
  const [, orderId, verb] = id.split(':');
  const d = getDelivery(ctx.db, Number(orderId));
  const rider = d?.rider_id ? getRider(ctx.db, d.rider_id) : undefined;
  if (!rider || rider.phone !== phone || !rider.active) return ctx.wa.sendText(phone, "That delivery isn't assigned to this number any more.");
  const r = await applyRiderAction(ctx, rider.id, Number(orderId), verb as RiderVerb);
  if (!r.ok) return ctx.wa.sendText(phone, r.error);
  if (verb === 'decline') return ctx.wa.sendText(phone, `Okay, ${r.order.number} has been passed on.`);
  const card = riderCard(ctx, getOrder(ctx.db, r.order.id)!, RIDER_HEADLINE[verb as RiderVerb]);
  return card.buttons.length ? ctx.wa.sendButtons(phone, card.text, card.buttons) : ctx.wa.sendText(phone, card.text);
}

// A delivery order was cancelled: its rider must not set off.
export async function tellRiderCancelled(ctx: Ctx, o: Order) {
  const d = getDelivery(ctx.db, o.id);
  const rider = d?.rider_id ? getRider(ctx.db, d.rider_id) : undefined;
  if (rider) await alertPhone(ctx, rider.phone, `${o.number} was cancelled. Don't deliver it${d!.picked_at ? '; take it back to the shop' : ''}.`);
}

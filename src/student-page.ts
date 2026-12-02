// Student site: a signed 24 h link from WhatsApp opens that student's own orders (live status, pickup
// code, pay, cancel, report a problem) and the shops' menus. No login. Cancels and "order again" go
// through the same chat handler as WhatsApp taps, on the same per-phone queue, so the rules can't drift.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { handleInbound } from './bot.ts';
import { getSession, logChat, studentName, saveSession } from './db.ts';
import { verifyLink } from './links.ts';
import { priceLabel } from './menu.ts';
import { alertAdmin, clock, type Ctx } from './notify.ts';
import { getOrder, orderLines, STATE_LABEL, type Order } from './orders.ts';
import { refundsFor } from './refunds.ts';
import { getShop, listShops, openAt, prepMinutes, shopMenu, soldOut } from './shops.ts';
import { MIN } from './time.ts';

const file = (f: string) => readFileSync(new URL(`../public/student/${f}`, import.meta.url), 'utf8');
const files = { index: file('index.html'), js: file('student.js') };
export const REPORT_WINDOW_MIN = 120; // wrong or missing items: tell us within 2 hours

type Enqueue = (phone: string, job: () => Promise<void>) => Promise<void>;

export function registerStudentPage(app: FastifyInstance, ctx: Ctx, enqueue: Enqueue, waNumber: string) {
  const phoneOf = (req: FastifyRequest) => (ctx.linkSecret ? verifyLink(ctx.linkSecret, 'student', (req.params as { token: string }).token, clock(ctx)) : null);
  const deny = (reply: FastifyReply) =>
    reply.code(401).header('cache-control', 'no-store').send({ error: 'This link has expired. Send "my orders" to RushMeal on WhatsApp for a new one.' });

  app.get('/s/:token', (_req, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'")
      .header('referrer-policy', 'no-referrer') // the token is in the URL
      .header('x-robots-tag', 'noindex')
      .send(files.index));
  app.get('/student.js', (_req, reply) => reply.type('text/javascript; charset=utf-8').send(files.js));

  app.get('/s/api/:token', async (req, reply) => {
    const phone = phoneOf(req);
    if (!phone) return deny(reply);
    const now = clock(ctx);
    const rows = ctx.db.prepare("SELECT * FROM orders WHERE phone = ? AND state != 'placed' ORDER BY id DESC LIMIT 20").all(phone) as Order[];
    reply.header('cache-control', 'no-store');
    return { name: studentName(ctx.db, phone), whatsapp: waNumber || null, now, orders: rows.map((o) => orderView(ctx, o, now)) };
  });

  app.post('/s/api/:token/orders/:id', async (req, reply) => {
    const phone = phoneOf(req);
    if (!phone) return deny(reply);
    const o = getOrder(ctx.db, Number((req.params as { id: string }).id));
    if (!o || o.phone !== phone) return reply.code(404).send({ error: 'No such order' });
    const { action, text } = (req.body ?? {}) as { action?: unknown; text?: unknown };
    const v = orderView(ctx, o, clock(ctx));
    const tap = (id: string) => enqueue(phone, () => handleInbound(ctx, phone, { kind: 'reply', id }));
    switch (action) {
      case 'cancel':
        if (!v.canCancel) return reply.code(409).send({ error: `${o.number} can't be cancelled now` });
        await tap(`cancelorder:${o.id}`);
        break;
      case 'ask_cancel':
        if (!v.canAskCancel) return reply.code(409).send({ error: `${o.number} can't be cancelled now` });
        await tap(`askcancel:${o.id}`);
        break;
      case 'again':
        await tap(`again:${o.id}`);
        break;
      case 'report': {
        if (!v.canReport) return reply.code(409).send({ error: `Problems can be reported up to ${REPORT_WINDOW_MIN / 60} hours after you got the food` });
        const what = typeof text === 'string' ? text.trim().slice(0, 500) : '';
        if (!what) return reply.code(400).send({ error: 'Tell us what was wrong or missing' });
        await enqueue(phone, async () => {
          const now = clock(ctx);
          logChat(ctx.db, phone, 'in', `Problem with ${o.number}: ${what}`, now);
          const s = getSession<{ humanUntil?: number | null }>(ctx.db, phone, {});
          saveSession(ctx.db, phone, { ...s, humanUntil: now + 30 * MIN }); // a person picks this up in the admin chats
          await alertAdmin(ctx, `Problem reported on ${o.number} (${getShop(ctx.db, o.shop_id)!.name}): ${what}`);
        });
        break;
      }
      default:
        return reply.code(400).send({ error: 'Bad request' });
    }
    return { ok: true, order: orderView(ctx, getOrder(ctx.db, o.id)!, clock(ctx)) };
  });

  // Shops and menus, read-only. Ordering itself happens in WhatsApp.
  app.get('/s/api/:token/shops', async (req, reply) => {
    if (!phoneOf(req)) return deny(reply);
    const now = clock(ctx);
    return {
      shops: listShops(ctx.db).map((s) => ({
        id: s.id, name: s.name, hours: s.open_hours, taking: s.status === 'active' && openAt(s, now), prepMin: prepMinutes(s),
        pickup: !!s.pickup_enabled, delivery: !!s.delivery_enabled, deliveryFee: s.delivery_fee, area: s.delivery_area,
      })),
    };
  });
  app.get('/s/api/:token/shops/:id', async (req, reply) => {
    if (!phoneOf(req)) return deny(reply);
    const shop = getShop(ctx.db, Number((req.params as { id: string }).id));
    if (!shop || shop.status === 'killed') return reply.code(404).send({ error: 'No such shop' });
    const off = soldOut(ctx.db, shop.id);
    return {
      name: shop.name,
      sections: [...shopMenu(ctx.db, shop).nodes.values()].filter((n) => n.items.length).map((n) => ({
        title: n.title,
        items: n.items.map((i) => ({ name: i.name, price: priceLabel(i), available: !off.has(i.id) })),
      })),
    };
  });
}

// One order as its student sees it, with what they can do now.
function orderView(ctx: Ctx, o: Order, now: number) {
  const shop = getShop(ctx.db, o.shop_id)!;
  const pickup = o.type === 'pickup';
  return {
    id: o.id,
    number: o.number,
    shop: shop.name,
    state: o.state,
    label: STATE_LABEL[o.state],
    type: o.type,
    address: pickup ? null : `Block ${o.block}, Room ${o.room}`,
    items: orderLines(ctx.db, o.id).map((l) => ({ qty: l.qty, label: l.label, amount: l.amount })),
    subtotal: o.subtotal,
    deliveryFee: o.delivery_fee,
    total: o.total,
    code: o.paid_at ? o.pickup_code : null,
    scheduledFor: o.scheduled_for,
    readyBy: o.ready_by,
    readyAt: o.ready_at,
    doneAt: o.collected_at,
    createdAt: o.created_at,
    cancelReason: o.cancel_reason,
    payUrl: o.state === 'awaiting_payment' && (o.expires_at ?? 0) > now ? o.payment_link_url : null,
    // A failed refund is retried by RushMeal; to the student it's just delayed.
    // A failed refund is retried by RushMeal; to the student it's just delayed.
    refunds: refundsFor(ctx.db, o.id).map((r) => ({ amount: r.amount_paise / 100, status: r.status === 'failed' ? 'delayed' : r.status })),
    canCancel: ['placed', 'awaiting_payment', 'expired', 'paid'].includes(o.state),
    canAskCancel: pickup && ['accepted', 'preparing'].includes(o.state) && !o.cancel_requested_at,
    cancelRequested: !!o.cancel_requested_at && ['accepted', 'preparing'].includes(o.state),
    canReport: ['collected', 'delivered'].includes(o.state) && !!o.collected_at && now - o.collected_at <= REPORT_WINDOW_MIN * MIN,
  };
}

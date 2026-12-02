// Rider "my deliveries" page: opened from the signed link in each WhatsApp ping. No login: the
// token names the rider and expires in 24 h. Same actions as the WhatsApp buttons.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { verifyLink } from './links.ts';
import { clock, firstName, itemsLine, type Ctx } from './notify.ts';
import type { Order } from './orders.ts';
import { addressOf, applyRiderAction, getDelivery, getRider, type RiderVerb } from './riders.ts';
import { getShop } from './shops.ts';
import { istDate } from './time.ts';

const file = (f: string) => readFileSync(new URL(`../public/rider/${f}`, import.meta.url), 'utf8');
const files = { index: file('index.html'), js: file('rider.js') };
const VERBS: RiderVerb[] = ['take', 'decline', 'picked', 'delivered'];

export function registerRiderPage(app: FastifyInstance, ctx: Ctx) {
  const riderOf = (req: FastifyRequest) => {
    const id = ctx.linkSecret ? verifyLink(ctx.linkSecret, 'rider', (req.params as { token: string }).token, clock(ctx)) : null;
    const rider = id ? getRider(ctx.db, Number(id)) : undefined;
    const shop = rider && getShop(ctx.db, rider.shop_id);
    return rider?.active && shop && shop.status !== 'killed' ? { rider, shop } : null;
  };
  const deny = (reply: FastifyReply) => reply.code(401).header('cache-control', 'no-store').send({ error: 'This link has expired. Open the newest link RushMeal sent you on WhatsApp.' });

  app.get('/rider/:token', (_req, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'")
      .header('referrer-policy', 'no-referrer') // the token is in the URL: never leak it to another site
      .header('x-robots-tag', 'noindex')
      .send(files.index));
  app.get('/rider.js', (_req, reply) => reply.type('text/javascript; charset=utf-8').send(files.js));

  app.get('/rider/api/:token', async (req, reply) => {
    const me = riderOf(req);
    if (!me) return deny(reply);
    const today = istDate(clock(ctx));
    const rows = ctx.db.prepare(`SELECT o.* FROM orders o JOIN deliveries d ON d.order_id = o.id WHERE d.rider_id = ?
      AND (o.state IN ('preparing','out_for_delivery') OR (o.state = 'delivered' AND o.service_date = ?)) ORDER BY o.ready_by`).all(me.rider.id, today) as Order[];
    reply.header('cache-control', 'no-store');
    return {
      rider: firstName(me.rider.name),
      shop: me.shop.name,
      deliveries: rows.map((o) => {
        const d = getDelivery(ctx.db, o.id)!;
        return {
          id: o.id, number: o.number, state: o.state, address: addressOf(o), items: itemsLine(ctx, o), total: o.total,
          readyBy: o.ready_by, readyAt: o.ready_at, taken: !!d.taken_at, picked: !!d.picked_at,
          // The student's name and number only once this rider has taken the delivery.
          ...(d.taken_at ? { student: firstName(o.name), phone: o.phone } : {}),
        };
      }),
    };
  });
  app.post('/rider/api/:token/:orderId', async (req, reply) => {
    const me = riderOf(req);
    if (!me) return deny(reply);
    const verb = (req.body as { verb?: unknown })?.verb as RiderVerb;
    if (!VERBS.includes(verb)) return reply.code(400).send({ error: 'Bad request' });
    const r = await applyRiderAction(ctx, me.rider.id, Number((req.params as { orderId: string }).orderId), verb);
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { ok: true };
  });
}

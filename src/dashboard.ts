// Shop dashboard: login, live orders, actions, sold-out, busy/pause and slot capacity.
// Every query is scoped to the logged-in user's shop; students' phone numbers are never sent to it.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { SESSION_MS, loginShop, loginThrottle, logout, normPhone, shopSession } from './auth.ts';
import { priceLabel } from './menu.ts';
import { audit } from './db.ts';
import { clock, type Ctx } from './notify.ts';
import { orderLines, type Order } from './orders.ts';
import { CANCEL_REASONS, NO_SHOW_AFTER_MIN, applyShopAction } from './shop-actions.ts';
import { getShop, openAt, prepMinutes, setAvailable, shopMenu, soldOut, type Shop } from './shops.ts';
import { getDelivery, getRider, ridersOf, saveRider, setRiderActive } from './riders.ts';
import { setSlotCap, slotCapacity, slotUsed } from './slots.ts';
import { MIN, dayEnd, istDate, slotOf } from './time.ts';

const file = (f: string) => readFileSync(new URL(`../public/shop/${f}`, import.meta.url), 'utf8');
const files = { login: file('login.html'), index: file('index.html'), js: file('app.js'), css: file('app.css') };
const COOKIE = 'rm_shop';
const PAID_ACTIVE = ['paid', 'accepted', 'preparing', 'ready', 'out_for_delivery'];

const cookieOf = (req: FastifyRequest) => req.headers.cookie?.match(/(?:^|;\s*)rm_shop=([^;]+)/)?.[1];
const setCookie = (reply: FastifyReply, value: string, maxAgeS: number) =>
  reply.header('set-cookie', `${COOKIE}=${value}; Path=/shop; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeS}`);

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const ActionBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('accept'), minutes: int(1, 120) }),
  z.object({ kind: z.enum(['ready', 'collected', 'no_show', 'approve_cancel', 'reject_cancel', 'picked', 'delivered']) }),
  z.object({ kind: z.literal('assign'), riderId: z.number().int().positive() }),
  z.object({ kind: z.literal('cancel'), reason: z.string().trim().min(1).max(200) }),
]);
const SettingsBody = z.strictObject({
  status: z.enum(['active', 'paused']).optional(),
  busy_extra_min: int(0, 120).optional(),
  default_prep_min: int(1, 120).optional(),
  slot_capacity: int(0, 50).optional(),
  prep_presets: z.array(int(1, 120)).min(1).max(4).optional(),
});
const OWNER_ONLY = ['default_prep_min', 'slot_capacity', 'prep_presets'];

export function registerDashboard(app: FastifyInstance, ctx: Ctx) {
  const throttle = loginThrottle();
  const html = (reply: FastifyReply, body: string) =>
    reply
      .type('text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'")
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .send(body);
  const me = (req: FastifyRequest) => shopSession(ctx.db, cookieOf(req), clock(ctx));

  // Pages
  app.get('/shop/login', (_req, reply) => html(reply, files.login));
  app.get('/shop', (req, reply) => (me(req) ? html(reply, files.index) : reply.redirect('/shop/login')));
  app.get('/shop/app.js', (_req, reply) => reply.type('text/javascript; charset=utf-8').header('x-content-type-options', 'nosniff').send(files.js));
  app.get('/shop/app.css', (_req, reply) => reply.type('text/css; charset=utf-8').send(files.css));

  app.post('/shop/login', async (req, reply) => {
    const { phone, password } = (req.body ?? {}) as { phone?: unknown; password?: unknown };
    if (typeof phone !== 'string' || typeof password !== 'string' || phone.length > 20 || password.length > 200) {
      return reply.code(400).send({ error: 'Enter your phone number and password' });
    }
    const p = normPhone(phone);
    if (throttle.blocked(p, req.ip)) return reply.code(429).send({ error: 'Too many tries. Wait 15 minutes, or ask RushMeal to reset your password.' });
    const token = loginShop(ctx.db, p, password, clock(ctx));
    if (!token) {
      throttle.fail(p, req.ip);
      return reply.code(401).send({ error: 'Wrong phone number or password' });
    }
    throttle.clear(p);
    return setCookie(reply, token, SESSION_MS / 1000).send({ ok: true });
  });
  app.post('/shop/logout', async (req, reply) => {
    const token = cookieOf(req);
    if (token) logout(ctx.db, token);
    return setCookie(reply, '', 0).send({ ok: true });
  });

  // API: everything below needs a session and only ever touches that session's shop.
  app.register(async (api) => {
    api.decorateRequest('shopUser', null);
    api.addHook('onRequest', async (req, reply) => {
      const s = me(req);
      if (!s) return reply.code(401).header('cache-control', 'no-store').send({ error: 'Please log in again' });
      (req as any).shopUser = s;
      reply.header('cache-control', 'no-store');
    });
    const who = (req: FastifyRequest) => (req as any).shopUser as NonNullable<ReturnType<typeof me>>;

    api.get('/state', async (req) => {
      const { user, shop } = who(req);
      const now = clock(ctx);
      const today = istDate(now);
      const rows = ctx.db.prepare(`SELECT * FROM orders WHERE shop_id = ? AND paid_at IS NOT NULL
        AND (state IN (${PAID_ACTIVE.map(() => '?').join(',')}) OR service_date = ?) ORDER BY id`).all(shop.id, ...PAID_ACTIVE, today) as Order[];
      const visible = rows.filter((o) => !PAID_ACTIVE.includes(o.state) || o.visible_at <= now);
      const todays = rows.filter((o) => o.service_date === today);
      const kept = todays.filter((o) => o.state !== 'cancelled');
      return {
        now,
        user: { name: user.name, role: user.role },
        shop: shopInfo(shop, now),
        orders: visible.map((o) => orderView(ctx, o)),
        later: rows.filter((o) => PAID_ACTIVE.includes(o.state) && o.visible_at > now).map((o) => o.scheduled_for ?? o.slot_start).sort(),
        sales: {
          orders: kept.length,
          total: kept.reduce((s, o) => s + o.total, 0),
          cancelled: todays.length - kept.length,
          noShows: todays.filter((o) => o.state === 'no_show').length,
        },
        riders: shop.delivery_enabled ? ridersOf(ctx.db, shop.id).filter((r) => r.active).map((r) => ({ id: r.id, name: r.name })) : [],
        noShowAfterMin: NO_SHOW_AFTER_MIN,
        cancelReasons: CANCEL_REASONS,
      };
    });

    api.post('/orders/:id', async (req, reply) => {
      const { user, shop } = who(req);
      const body = ActionBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Bad request' });
      const r = await applyShopAction(ctx, shop.id, Number((req.params as { id: string }).id), body.data, `shop:${user.id}`);
      if (!r.ok) return reply.code(r.code).send({ error: r.error });
      return { ok: true, order: orderView(ctx, r.order) };
    });

    // Riders: the owner adds and removes them; their numbers are shown only here.
    api.get('/riders', async (req) => ({ riders: ridersOf(ctx.db, who(req).shop.id) }));
    api.post('/riders', async (req, reply) => {
      const { user, shop } = who(req);
      if (user.role !== 'owner') return reply.code(403).send({ error: 'Only the owner can change riders' });
      const { name, phone } = (req.body ?? {}) as { name?: unknown; phone?: unknown };
      if (typeof name !== 'string' || typeof phone !== 'string') return reply.code(400).send({ error: 'Name and phone are needed' });
      const r = saveRider(ctx.db, shop.id, name, phone);
      if (typeof r === 'string') return reply.code(400).send({ error: r });
      audit(ctx.db, `shop:${user.id}`, 'rider_saved', shop.id, { rider: r.id });
      return { ok: true, rider: r };
    });
    api.post('/riders/:id', async (req, reply) => {
      const { user, shop } = who(req);
      if (user.role !== 'owner') return reply.code(403).send({ error: 'Only the owner can change riders' });
      const active = (req.body as { active?: unknown })?.active === true;
      if (!setRiderActive(ctx.db, shop.id, Number((req.params as { id: string }).id), active)) return reply.code(404).send({ error: 'No such rider' });
      audit(ctx.db, `shop:${user.id}`, active ? 'rider_enabled' : 'rider_disabled', shop.id, { rider: Number((req.params as { id: string }).id) });
      return { ok: true };
    });

    api.get('/menu', async (req) => {
      const { shop } = who(req);
      const menu = shopMenu(ctx.db, shop);
      const off = soldOut(ctx.db, shop.id);
      return {
        sections: [...menu.nodes.values()].filter((n) => n.items.length).map((n) => ({
          title: n.title,
          items: n.items.map((i) => ({ id: i.id, name: i.name, price: priceLabel(i), available: !off.has(i.id) })),
        })),
      };
    });
    api.post('/menu', async (req, reply) => {
      const { user, shop } = who(req);
      const { itemId, available } = (req.body ?? {}) as { itemId?: unknown; available?: unknown };
      if (typeof itemId !== 'string' || typeof available !== 'boolean') return reply.code(400).send({ error: 'Bad request' });
      if (!setAvailable(ctx.db, shop.id, itemId, available)) return reply.code(404).send({ error: 'No such item' });
      audit(ctx.db, `shop:${user.id}`, available ? 'item_on' : 'item_sold_out', shop.id, { itemId });
      return { ok: true };
    });

    // The next 4 hours of today's open slots, with how full each one is.
    api.get('/slots', async (req) => {
      const { shop } = who(req);
      const now = clock(ctx);
      const step = shop.slot_minutes * MIN;
      const slots = [];
      for (let s = slotOf(now, shop.slot_minutes); s < Math.min(dayEnd(now), now + 4 * 60 * MIN); s += step) {
        if (!openAt(shop, s)) continue;
        const override = ctx.db.prepare('SELECT 1 FROM slot_caps WHERE shop_id = ? AND slot_start = ?').get(shop.id, s);
        slots.push({ slot: s, used: slotUsed(ctx.db, shop.id, s), cap: slotCapacity(ctx.db, shop, s), override: !!override });
      }
      return { slots, defaultCap: shop.slot_capacity };
    });
    api.post('/slots', async (req, reply) => {
      const { user, shop } = who(req);
      const now = clock(ctx);
      const { slot, capacity } = (req.body ?? {}) as { slot?: unknown; capacity?: unknown };
      const okCap = capacity === null || (Number.isInteger(capacity) && (capacity as number) >= 0 && (capacity as number) <= 50);
      if (!Number.isInteger(slot) || !okCap) return reply.code(400).send({ error: 'Bad request' });
      const s = slot as number;
      if (slotOf(s, shop.slot_minutes) !== s || istDate(s) !== istDate(now) || s < slotOf(now, shop.slot_minutes)) {
        return reply.code(400).send({ error: 'Pick a slot from today that has not passed' });
      }
      setSlotCap(ctx.db, shop.id, s, capacity as number | null);
      audit(ctx.db, `shop:${user.id}`, 'slot_capacity', shop.id, { slot: s, capacity });
      return { ok: true, cap: slotCapacity(ctx.db, shop, s), used: slotUsed(ctx.db, shop.id, s) };
    });

    api.post('/settings', async (req, reply) => {
      const { user, shop } = who(req);
      const body = SettingsBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Bad settings' });
      const changes: Record<string, unknown> = { ...body.data };
      if (user.role !== 'owner' && Object.keys(changes).some((k) => OWNER_ONLY.includes(k))) {
        return reply.code(403).send({ error: 'Only the owner can change prep time and capacity' });
      }
      if (changes.prep_presets) changes.prep_presets = JSON.stringify([...new Set(changes.prep_presets as number[])].sort((a, b) => a - b));
      const cols = Object.keys(changes);
      // status != 'killed': a shop can pause itself, never undo RushMeal's kill switch.
      if (cols.length) audit(ctx.db, `shop:${user.id}`, 'shop_settings', shop.id, body.data);
      if (cols.length) ctx.db.prepare(`UPDATE shops SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id AND status != 'killed'`).run({ ...changes, id: shop.id });
      return { ok: true, shop: shopInfo(getShop(ctx.db, shop.id)!, clock(ctx)) };
    });
  }, { prefix: '/shop/api' });
}

const shopInfo = (shop: Shop, now: number) => ({
  name: shop.name,
  status: shop.status,
  open: openAt(shop, now),
  prepMin: prepMinutes(shop),
  default_prep_min: shop.default_prep_min,
  busy_extra_min: shop.busy_extra_min,
  slot_minutes: shop.slot_minutes,
  slot_capacity: shop.slot_capacity,
  prep_presets: JSON.parse(shop.prep_presets) as number[],
  delivery: !!shop.delivery_enabled,
});

// What the shop sees of an order: no phone number, no payment ids. Delivery orders add where and who.
const orderView = (ctx: Ctx, o: Order) => ({
  type: o.type,
  ...(o.type === 'delivery' ? { address: `Block ${o.block}, Room ${o.room}`, rider: riderView(ctx, o.id) } : {}),
  id: o.id,
  number: o.number,
  state: o.state,
  name: o.name,
  items: orderLines(ctx.db, o.id).map((l) => ({ qty: l.qty, label: l.label })),
  total: o.total,
  code: o.pickup_code,
  scheduled_for: o.scheduled_for,
  paid_at: o.paid_at,
  visible_at: o.visible_at,
  ready_by: o.ready_by,
  ready_at: o.ready_at,
  collected_at: o.collected_at,
  cancel_requested_at: o.cancel_requested_at,
  cancel_reason: o.cancel_reason,
});

function riderView(ctx: Ctx, orderId: number) {
  const d = getDelivery(ctx.db, orderId);
  const r = d?.rider_id ? getRider(ctx.db, d.rider_id) : undefined;
  return r ? { id: r.id, name: r.name, taken: !!d!.taken_at, picked: !!d!.picked_at } : null;
}

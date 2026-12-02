// Super admin at /admin: overview, orders and refunds, payouts + CSV, shops (onboarding, menus, logins,
// fees, kill switch), talk-to-a-person chats and the audit log. Every write is audited.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ADMIN_SESSION_MS, adminSession, endSessions, loginAdmin, loginThrottle, logout, normPhone, upsertShopUser } from './auth.ts';
import type { Config } from './config.ts';
import { audit, getSession, lastInboundAt, logChat, orderingPaused, saveSession, setOrderingPaused } from './db.ts';
import { markPaid, pendingPayouts, recordAdjustment, rupees, toCsv, type Payout } from './ledger.ts';
import { buildMenu, menuFromCsv } from './menu.ts';
import { REFUND_TIME, clock, tellStudent, type Ctx } from './notify.ts';
import { getOrder, getOrderByNumber, orderLines, type Order } from './orders.ts';
import { refundPayment, refundsFor, retryRefund, type Refund } from './refunds.ts';
import { cancelPaid } from './shop-actions.ts';
import { getShop, importMenu, upsertShop, type Shop } from './shops.ts';
import { MIN, istDate } from './time.ts';
import { inWindow } from './whatsapp.ts';

const file = (f: string) => readFileSync(new URL(`../public/admin/${f}`, import.meta.url), 'utf8');
const files = { login: file('login.html'), index: file('index.html'), js: file('admin.js') };
const COOKIE = 'rm_admin';
const ACTOR = 'admin';
const DAY = 24 * 60 * MIN;

const cookieOf = (req: FastifyRequest) => req.headers.cookie?.match(/(?:^|;\s*)rm_admin=([^;]+)/)?.[1];
const setCookie = (reply: FastifyReply, value: string, maxAgeS: number) =>
  reply.header('set-cookie', `${COOKIE}=${value}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeS}`);

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ShopBody = z.strictObject({
  slug: z.string().regex(/^[a-z0-9-]{2,40}$/, 'Slug: 2-40 lowercase letters, digits or dashes'),
  name: z.string().trim().min(2).max(60),
  owner_phone: z.string().max(20),
  open_hours: z.string().max(120).optional(),
  default_prep_min: int(1, 120).optional(),
  slot_minutes: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(20), z.literal(30), z.literal(60)]).optional(),
  slot_capacity: int(0, 50).optional(),
  prep_presets: z.array(int(1, 120)).min(1).max(4).optional(),
  fee_mode: z.enum(['none', 'percent', 'monthly']).optional(),
  fee_percent_bps: int(0, 5000).optional(),
  fee_monthly: int(0, 100_000).optional(),
  fee_free_until: date.nullable().optional(),
  gateway_fee_payer: z.enum(['rushmeal', 'shop']).optional(),
  payout_details: z.string().max(200).optional(),
  sort: int(0, 1000).optional(),
  pickup_enabled: z.boolean().optional(),
  delivery_enabled: z.boolean().optional(),
  delivery_fee: int(0, 500).optional(),
  delivery_area: z.string().max(120).optional(),
  delivery_blocks: z.array(z.string().trim().regex(/^[A-Za-z0-9 -]{1,8}$/)).max(60).optional(),
});

export function registerAdmin(app: FastifyInstance, cfg: Config['admin'], ctx: Ctx) {
  const throttle = loginThrottle({ phone: 5, ip: 5 }, MIN); // 5 tries a minute
  const html = (reply: FastifyReply, body: string) =>
    reply
      .type('text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'")
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .send(body);
  const authed = (req: FastifyRequest) => adminSession(ctx.db, cookieOf(req), clock(ctx));

  app.get('/admin/login', (_req, reply) => html(reply, files.login));
  app.get('/admin', (req, reply) => (authed(req) ? html(reply, files.index) : reply.redirect('/admin/login')));
  app.get('/admin/admin.js', (_req, reply) => reply.type('text/javascript; charset=utf-8').header('x-content-type-options', 'nosniff').send(files.js));

  app.post('/admin/login', async (req, reply) => {
    const { password, code } = (req.body ?? {}) as { password?: unknown; code?: unknown };
    if (typeof password !== 'string' || password.length > 200) return reply.code(400).send({ error: 'Enter the password' });
    if (!cfg.passwordHash) return reply.code(503).send({ error: 'Admin login is not set up (ADMIN_PASSWORD_HASH)' });
    if (throttle.blocked('admin', req.ip)) return reply.code(429).send({ error: 'Too many tries. Wait a minute.' });
    const token = loginAdmin(ctx.db, cfg, password, typeof code === 'string' ? code.trim() : '', clock(ctx));
    if (!token) {
      throttle.fail('admin', req.ip);
      audit(ctx.db, ACTOR, 'login_failed', null, { ip: req.ip });
      return reply.code(401).send({ error: cfg.totpSecret ? 'Wrong password or code' : 'Wrong password' });
    }
    audit(ctx.db, ACTOR, 'login', null, { ip: req.ip });
    return setCookie(reply, token, ADMIN_SESSION_MS / 1000).send({ ok: true, totp: !!cfg.totpSecret });
  });
  app.post('/admin/logout', async (req, reply) => {
    const token = cookieOf(req);
    if (token) logout(ctx.db, token);
    return setCookie(reply, '', 0).send({ ok: true });
  });

  app.register(async (api) => {
    api.addHook('onRequest', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (!authed(req)) return reply.code(401).send({ error: 'Please log in again' });
    });
    const now = () => clock(ctx);
    const bad = (reply: FastifyReply, error: string, code = 400) => reply.code(code).send({ error });
    const orderOr404 = (req: FastifyRequest) => getOrder(ctx.db, Number((req.params as { id: string }).id));

    // ---- overview ----
    api.get('/overview', async () => {
      const t = now();
      const today = istDate(t);
      const shops = ctx.db.prepare(`SELECT s.id, s.name, s.status,
          SUM(o.paid_at IS NOT NULL AND o.service_date = ? AND o.state != 'cancelled') orders,
          COALESCE(SUM(CASE WHEN o.paid_at IS NOT NULL AND o.service_date = ? AND o.state != 'cancelled' THEN o.total END), 0) sales,
          SUM(o.state IN ('paid','preparing','ready')) live,
          SUM(o.state = 'paid' AND o.visible_at < ?) waiting
        FROM shops s LEFT JOIN orders o ON o.shop_id = s.id GROUP BY s.id ORDER BY s.sort, s.name`).all(today, today, t - 10 * MIN);
      return {
        today,
        orderingPaused: orderingPaused(ctx.db),
        shops,
        failedRefunds: (ctx.db.prepare("SELECT COUNT(*) n FROM refunds WHERE status = 'failed'").get() as { n: number }).n,
        chats: openChats(ctx, t).length,
      };
    });
    api.post('/ordering', async (req) => {
      const paused = (req.body as { paused?: unknown })?.paused === true;
      setOrderingPaused(ctx.db, paused);
      audit(ctx.db, ACTOR, paused ? 'ordering_paused' : 'ordering_resumed', null);
      return { ok: true, paused };
    });

    // ---- orders ----
    api.get('/orders', async (req) => {
      const q = String((req.query as { q?: string }).q ?? '').trim();
      let rows: Order[];
      if (/^rm\d+$/i.test(q)) rows = [getOrderByNumber(ctx.db, q.toUpperCase())].filter(Boolean) as Order[];
      else if (/^\+?\d[\d\s]{6,}$/.test(q)) rows = ctx.db.prepare('SELECT * FROM orders WHERE phone = ? ORDER BY id DESC LIMIT 50').all(normPhone(q)) as Order[];
      else rows = ctx.db.prepare("SELECT * FROM orders WHERE state NOT IN ('placed') ORDER BY id DESC LIMIT 60").all() as Order[];
      return { orders: rows.map((o) => ({ ...o, shop: getShop(ctx.db, o.shop_id)?.name })) };
    });
    api.get('/orders/:id', async (req, reply) => {
      const o = orderOr404(req);
      if (!o) return bad(reply, 'No such order', 404);
      return {
        order: { ...o, shop: getShop(ctx.db, o.shop_id)?.name },
        lines: orderLines(ctx.db, o.id),
        refunds: refundsFor(ctx.db, o.id),
        events: ctx.db.prepare('SELECT type, data, at FROM order_events WHERE order_id = ? ORDER BY id').all(o.id),
      };
    });
    api.post('/orders/:id/cancel', async (req, reply) => {
      const o = orderOr404(req);
      const reason = String((req.body as { reason?: unknown })?.reason ?? '').trim().slice(0, 200);
      if (!o) return bad(reply, 'No such order', 404);
      if (!reason) return bad(reply, 'A reason is needed; the student sees it');
      if (!['paid', 'accepted', 'preparing'].includes(o.state)) return bad(reply, `Can't cancel an order that is ${o.state}. Use a refund instead.`, 409);
      const r = await cancelPaid(ctx, o, reason, ACTOR);
      if (!r.ok) return bad(reply, r.error, r.code);
      audit(ctx.db, ACTOR, 'order_cancel', o.number, { reason });
      return { ok: true };
    });
    // Refund without changing the order's state: a missing or wrong item, or a goodwill refund.
    api.post('/orders/:id/refund', async (req, reply) => {
      const o = orderOr404(req);
      const { amount, reason } = (req.body ?? {}) as { amount?: unknown; reason?: unknown };
      if (!o) return bad(reply, 'No such order', 404);
      if (!o.paid_at || !o.payment_id) return bad(reply, 'This order was never paid', 409);
      if (o.state === 'cancelled') return bad(reply, 'Cancelled orders are refunded automatically', 409);
      if (!Number.isInteger(amount) || (amount as number) < 1 || (amount as number) > o.total) return bad(reply, `Amount must be ₹1 to ₹${o.total}`);
      const why = String(reason ?? '').trim().slice(0, 200);
      if (!why) return bad(reply, 'A reason is needed; the student sees it');
      if (refundsFor(ctx.db, o.id).some((r) => r.payment_id === o.payment_id)) return bad(reply, 'This payment already has a refund', 409);
      const r = await refundPayment(ctx, o, o.payment_id, (amount as number) * 100, why, ACTOR);
      audit(ctx.db, ACTOR, 'order_refund', o.number, { amount, reason: why, status: r.status });
      if (r.status !== 'failed') await tellStudent(ctx, o, `We've refunded ₹${amount} for *${o.number}* (${why}). ${REFUND_TIME}`);
      return { ok: r.status !== 'failed', refund: r };
    });

    // ---- refunds ----
    api.get('/refunds', async (req) => {
      const status = String((req.query as { status?: string }).status ?? 'failed');
      const rows = (status === 'all'
        ? ctx.db.prepare('SELECT * FROM refunds ORDER BY id DESC LIMIT 100').all()
        : ctx.db.prepare('SELECT * FROM refunds WHERE status = ? ORDER BY id DESC LIMIT 100').all(status)) as Refund[];
      return { refunds: rows.map((r) => ({ ...r, number: getOrder(ctx.db, r.order_id)?.number, shop: getShop(ctx.db, getOrder(ctx.db, r.order_id)!.shop_id)?.name })) };
    });
    api.post('/refunds/:id/retry', async (req, reply) => {
      const r = await retryRefund(ctx, Number((req.params as { id: string }).id), ACTOR);
      if (!r) return bad(reply, 'No such refund', 404);
      audit(ctx.db, ACTOR, 'refund_retry', r.id, { status: r.status });
      return { ok: r.status !== 'failed', refund: r };
    });

    // ---- payouts ----
    const yesterday = () => istDate(now() - DAY);
    const uptoOf = (req: FastifyRequest) => {
      const u = String((req.query as { upto?: string }).upto ?? '');
      return /^\d{4}-\d{2}-\d{2}$/.test(u) ? u : yesterday();
    };
    api.get('/payouts', async (req) => {
      const upto = uptoOf(req);
      return {
        upto,
        pending: pendingPayouts(ctx.db, upto).map((p) => ({ shopId: p.shopId, name: p.shop.name, payoutDetails: p.shop.payout_details, since: p.since, amount: p.amount, parts: p.parts })),
        recent: (ctx.db.prepare('SELECT * FROM payouts ORDER BY id DESC LIMIT 50').all() as Payout[]).map((p) => ({ ...p, name: getShop(ctx.db, p.shop_id)?.name })),
      };
    });
    api.post('/payouts', async (req, reply) => {
      const { shopId, upto, reference } = (req.body ?? {}) as { shopId?: unknown; upto?: unknown; reference?: unknown };
      if (!Number.isInteger(shopId) || typeof upto !== 'string' || typeof reference !== 'string') return bad(reply, 'Bad request');
      const p = markPaid(ctx.db, shopId as number, upto, reference, ACTOR, now());
      if (typeof p === 'string') return bad(reply, p, 409);
      audit(ctx.db, ACTOR, 'payout_paid', shopId as number, { upto, amount_paise: p.amount_paise, reference: p.reference });
      return { ok: true, payout: p };
    });
    api.post('/shops/:id/adjust', async (req, reply) => {
      const shop = getShop(ctx.db, Number((req.params as { id: string }).id));
      const { amount, note } = (req.body ?? {}) as { amount?: unknown; note?: unknown };
      if (!shop) return bad(reply, 'No such shop', 404);
      if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount as number) > 1_000_000) return bad(reply, 'Amount in rupees: positive pays the shop more, negative deducts');
      if (typeof note !== 'string' || !note.trim()) return bad(reply, 'Say why');
      recordAdjustment(ctx.db, shop.id, (amount as number) * 100, note.trim().slice(0, 200), ACTOR, now());
      audit(ctx.db, ACTOR, 'ledger_adjustment', shop.id, { amount, note });
      return { ok: true };
    });
    const csv = (reply: FastifyReply, name: string, rows: (string | number | null)[][]) =>
      reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${name}"`).send(toCsv(rows));
    api.get('/payouts/pending.csv', async (req, reply) => {
      const upto = uptoOf(req);
      const rows = pendingPayouts(ctx.db, upto);
      return csv(reply, `rushmeal-payouts-due-${upto}.csv`, [
        ['shop', 'slug', 'payout_details', 'from', 'to', 'sales', 'refunds', 'rushmeal_fee', 'gateway_fee', 'adjustments', 'amount_due'],
        ...rows.map((p) => [
          p.shop.name, p.shop.slug, p.shop.payout_details, p.since, upto, rupees(p.parts.sale), rupees(p.parts.refund),
          rupees(p.parts.platform_fee + p.parts.fee_reversal + p.parts.monthly_fee), rupees(p.parts.gateway_fee), rupees(p.parts.adjustment), rupees(p.amount),
        ]),
      ]);
    });
    api.get('/payouts/history.csv', async (req, reply) => {
      const { from = '2000-01-01', to = '2999-12-31' } = req.query as { from?: string; to?: string };
      const rows = ctx.db.prepare('SELECT * FROM payouts WHERE upto_date BETWEEN ? AND ? ORDER BY id').all(from, to) as Payout[];
      return csv(reply, `rushmeal-payouts-paid-${from}-${to}.csv`, [
        ['payout_id', 'shop', 'up_to', 'amount', 'reference', 'paid_at_ist'],
        ...rows.map((p) => [p.id, getShop(ctx.db, p.shop_id)?.name ?? '', p.upto_date, rupees(p.amount_paise), p.reference, `${istDate(p.paid_at)}`]),
      ]);
    });
    api.get('/ledger.csv', async (req, reply) => {
      const { from = istDate(now() - 30 * DAY), to = istDate(now()) } = req.query as { from?: string; to?: string };
      const rows = ctx.db.prepare(`SELECT l.*, s.name shop, o.number FROM ledger_entries l JOIN shops s ON s.id = l.shop_id
        LEFT JOIN orders o ON o.id = l.order_id WHERE l.entry_date BETWEEN ? AND ? ORDER BY l.id`).all(from, to) as any[];
      return csv(reply, `rushmeal-ledger-${from}-${to}.csv`, [
        ['date', 'shop', 'order', 'kind', 'amount', 'note', 'payout_id'],
        ...rows.map((r) => [r.entry_date, r.shop, r.number ?? '', r.kind, rupees(r.amount_paise), r.note ?? '', r.payout_id]),
      ]);
    });

    // ---- shops ----
    api.get('/shops', async () => ({
      shops: (ctx.db.prepare('SELECT * FROM shops ORDER BY sort, name').all() as Shop[]).map((s) => ({
        ...s,
        prep_presets: JSON.parse(s.prep_presets),
        delivery_blocks: JSON.parse(s.delivery_blocks),
        riders: (ctx.db.prepare('SELECT COUNT(*) n FROM riders WHERE shop_id = ? AND active = 1').get(s.id) as { n: number }).n,
        items: (ctx.db.prepare('SELECT COUNT(*) n FROM menu_items WHERE shop_id = ?').get(s.id) as { n: number }).n,
        users: ctx.db.prepare('SELECT id, phone, name, role, active FROM shop_users WHERE shop_id = ? ORDER BY id').all(s.id),
      })),
    }));
    api.post('/shops', async (req, reply) => {
      const body = ShopBody.safeParse(req.body);
      if (!body.success) return bad(reply, body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
      const b = body.data;
      const owner = normPhone(b.owner_phone);
      if (!/^\d{11,15}$/.test(owner)) return bad(reply, 'Owner phone: a 10-digit Indian number or with country code');
      const isNew = !ctx.db.prepare('SELECT 1 FROM shops WHERE slug = ?').get(b.slug);
      if (b.pickup_enabled === false && b.delivery_enabled === false) return bad(reply, 'Turn on pickup, delivery or both');
      try {
        const shop = upsertShop(ctx.db, {
          ...b,
          owner_phone: owner,
          prep_presets: b.prep_presets ? JSON.stringify([...new Set(b.prep_presets)].sort((x, y) => x - y)) : undefined,
          // Month one free for new shops, unless set.
          fee_free_until: b.fee_free_until !== undefined ? b.fee_free_until : isNew ? istDate(now() + 30 * DAY) : undefined,
          status: isNew ? 'paused' : undefined, // a new shop goes live only when the admin activates it
          pickup_enabled: b.pickup_enabled === undefined ? undefined : Number(b.pickup_enabled),
          delivery_enabled: b.delivery_enabled === undefined ? undefined : Number(b.delivery_enabled),
          delivery_blocks: b.delivery_blocks ? JSON.stringify(b.delivery_blocks.map((x) => x.toUpperCase())) : undefined,
        });
        audit(ctx.db, ACTOR, isNew ? 'shop_created' : 'shop_updated', shop.id, b);
        return { ok: true, shop };
      } catch (err) {
        return bad(reply, (err as Error).message);
      }
    });
    api.post('/shops/:id/status', async (req, reply) => {
      const shop = getShop(ctx.db, Number((req.params as { id: string }).id));
      const status = (req.body as { status?: unknown })?.status;
      if (!shop) return bad(reply, 'No such shop', 404);
      if (status !== 'active' && status !== 'paused' && status !== 'killed') return bad(reply, 'Bad status');
      if (status === 'active' && !(ctx.db.prepare('SELECT 1 FROM menu_items WHERE shop_id = ?').get(shop.id))) return bad(reply, 'Import a menu first', 409);
      ctx.db.prepare('UPDATE shops SET status = ? WHERE id = ?').run(status, shop.id);
      // Kill switch: hidden from students, can't log in, every device logged out now.
      if (status === 'killed') ctx.db.prepare("DELETE FROM sessions WHERE role = 'shop' AND user_id IN (SELECT id FROM shop_users WHERE shop_id = ?)").run(shop.id);
      audit(ctx.db, ACTOR, `shop_${status}`, shop.id);
      const live = (ctx.db.prepare("SELECT COUNT(*) n FROM orders WHERE shop_id = ? AND state IN ('paid','preparing','ready')").get(shop.id) as { n: number }).n;
      return { ok: true, liveOrders: live };
    });
    api.post('/shops/:id/menu', async (req, reply) => {
      const shop = getShop(ctx.db, Number((req.params as { id: string }).id));
      const { format, text } = (req.body ?? {}) as { format?: unknown; text?: unknown };
      if (!shop) return bad(reply, 'No such shop', 404);
      if (typeof text !== 'string' || !text.trim() || text.length > 500_000) return bad(reply, 'Paste the menu');
      try {
        const raw = format === 'csv' ? menuFromCsv(text) : JSON.parse(text);
        buildMenu(raw); // validate before touching the live menu
        const n = importMenu(ctx.db, shop.id, raw);
        audit(ctx.db, ACTOR, 'menu_imported', shop.id, { items: n, format });
        return { ok: true, items: n };
      } catch (err) {
        return bad(reply, `Menu not imported: ${(err as Error).message}`);
      }
    });
    api.post('/shops/:id/users', async (req, reply) => {
      const shop = getShop(ctx.db, Number((req.params as { id: string }).id));
      const { phone, name, role, password } = (req.body ?? {}) as Record<string, unknown>;
      if (!shop) return bad(reply, 'No such shop', 404);
      if (typeof phone !== 'string' || typeof name !== 'string' || !name.trim() || (role !== 'owner' && role !== 'staff') || typeof password !== 'string') {
        return bad(reply, 'Phone, name, role and password are needed');
      }
      const other = ctx.db.prepare('SELECT shop_id FROM shop_users WHERE phone = ?').get(normPhone(phone)) as { shop_id: number } | undefined;
      if (other && other.shop_id !== shop.id) return bad(reply, 'That phone already logs in to another shop', 409);
      try {
        const u = upsertShopUser(ctx.db, { shopId: shop.id, phone, name, role, password });
        audit(ctx.db, ACTOR, 'shop_user_saved', shop.id, { user: u.id, role }); // never the password
        return { ok: true };
      } catch (err) {
        return bad(reply, (err as Error).message);
      }
    });
    api.post('/users/:id/active', async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const active = (req.body as { active?: unknown })?.active === true;
      if (ctx.db.prepare('UPDATE shop_users SET active = ? WHERE id = ?').run(active ? 1 : 0, id).changes !== 1) return bad(reply, 'No such user', 404);
      if (!active) endSessions(ctx.db, 'shop', id);
      audit(ctx.db, ACTOR, active ? 'shop_user_enabled' : 'shop_user_disabled', id);
      return { ok: true };
    });

    // ---- talk-to-a-person chats ----
    api.get('/chats', async () => {
      const t = now();
      return {
        chats: openChats(ctx, t).map((c) => ({
          ...c,
          canReply: inWindow(lastInboundAt(ctx.db, c.phone), t),
          messages: ctx.db.prepare('SELECT dir, text, at FROM chat_messages WHERE phone = ? ORDER BY id DESC LIMIT 30').all(c.phone).reverse(),
          orders: (ctx.db.prepare('SELECT id, number, state, total, shop_id FROM orders WHERE phone = ? ORDER BY id DESC LIMIT 3').all(c.phone) as Order[]).map((o) => ({ ...o, shop: getShop(ctx.db, o.shop_id)?.name })),
        })),
      };
    });
    api.post('/chats/:phone/send', async (req, reply) => {
      const phone = (req.params as { phone: string }).phone;
      const text = String((req.body as { text?: unknown })?.text ?? '').trim();
      if (!/^\d{8,15}$/.test(phone)) return bad(reply, 'Bad phone');
      if (!text || text.length > 1000) return bad(reply, 'Message must be 1 to 1000 characters');
      if (!inWindow(lastInboundAt(ctx.db, phone), now())) return bad(reply, "The student hasn't written in 24 hours, so WhatsApp won't deliver a free message.", 409);
      try {
        await ctx.wa.sendText(phone, text);
      } catch (err) {
        return bad(reply, `WhatsApp refused it: ${(err as Error).message}`, 502);
      }
      logChat(ctx.db, phone, 'out', text, now());
      const s = getSession<{ humanUntil?: number | null }>(ctx.db, phone, {});
      saveSession(ctx.db, phone, { ...s, humanUntil: now() + 30 * MIN }); // keep the bot quiet while talking
      audit(ctx.db, ACTOR, 'chat_reply', phone);
      return { ok: true };
    });
    api.post('/chats/:phone/close', async (req) => {
      const phone = (req.params as { phone: string }).phone;
      const s = getSession<{ humanUntil?: number | null }>(ctx.db, phone, {});
      saveSession(ctx.db, phone, { ...s, humanUntil: null });
      audit(ctx.db, ACTOR, 'chat_closed', phone);
      return { ok: true };
    });

    api.get('/audit', async () => ({ entries: ctx.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all() }));
  }, { prefix: '/admin/api' });
}

// Students the bot is staying quiet for, newest first.
function openChats(ctx: Ctx, now: number) {
  return (ctx.db.prepare("SELECT phone, name, session FROM students WHERE json_extract(session, '$.humanUntil') > ?").all(now) as { phone: string; name: string | null; session: string }[])
    .map((r) => ({ phone: r.phone, name: r.name, until: JSON.parse(r.session).humanUntil as number }))
    .sort((a, b) => b.until - a.until);
}

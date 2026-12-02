import Fastify, { type FastifyInstance } from 'fastify';
import { handleInbound, type Inbound } from './bot.ts';
import { loadConfig, type Config } from './config.ts';
import { registerAdmin } from './admin.ts';
import { registerDashboard } from './dashboard.ts';
import { claimEvent, openDb, touchStudent } from './db.ts';
import { createNlu } from './nlu.ts';
import { afterPayment, type Ctx } from './notify.ts';
import { applyPaymentEvent, logEvent, transition } from './orders.ts';
import { createRazorpay } from './razorpay.ts';
import { applyRefundEvent } from './refunds.ts';
import { handleRiderReply } from './riders.ts';
import { registerRiderPage } from './rider-page.ts';
import { registerPayPage } from './pay-page.ts';
import { registerStudentPage } from './student-page.ts';
import { registerHomePage } from './home-page.ts';
import { handleOwnerReply } from './shop-actions.ts';
import { timersOnce } from './timers.ts';
import { validMetaSignature, validRazorpaySignature } from './signature.ts';
import { createWhatsApp } from './whatsapp.ts';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export const redactUrl = (url: string) => url.split('?')[0].replace(/^\/(s|rider|pay)\/(api\/)?[^/]+/, '/$1/$2[link]');

export function buildApp(cfg: Config, ctx: Ctx): FastifyInstance {
  const app = Fastify({
    // Query strings are dropped from logs (the Meta handshake carries the verify token there), and so are
    // the signed tokens in student and rider links.
    logger: { level: process.env.LOG_LEVEL ?? 'info', serializers: { req: (req) => ({ method: req.method, url: redactUrl(req.url), ip: req.ip }) } },
    bodyLimit: 1_000_000,
    trustProxy: cfg.trustProxy,
  });

  // Keep the raw bytes: both webhook signatures are computed over them.
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    try {
      done(null, (body as Buffer).length ? JSON.parse(body.toString('utf8')) : {});
    } catch {
      done(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }), undefined);
    }
  });

  app.get('/health', async () => {
    ctx.db.prepare('SELECT 1').get(); // throws (500) if the DB is gone
    return { ok: true };
  });

  // ---- WhatsApp Cloud API webhook ----
  app.get('/webhooks/whatsapp', async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === cfg.wa.verifyToken) return reply.type('text/plain').send(q['hub.challenge']);
    return reply.code(403).send('forbidden');
  });

  const queues = new Map<string, Promise<void>>(); // one message at a time per student
  const enqueue = (phone: string, job: () => Promise<void>): Promise<void> => {
    const next: Promise<void> = (queues.get(phone) ?? Promise.resolve())
      .then(job)
      .catch((err) => app.log.error({ err }, 'inbound failed'))
      .finally(() => queues.get(phone) === next && queues.delete(phone));
    queues.set(phone, next);
    return next;
  };

  app.post('/webhooks/whatsapp', async (req, reply) => {
    if (!validMetaSignature(cfg.wa.appSecret, req.rawBody ?? '', req.headers['x-hub-signature-256'] as string)) {
      return reply.code(401).send('bad signature');
    }
    const body = req.body as any;
    for (const entry of body?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        const value = change?.value;
        if (value?.metadata?.phone_number_id !== cfg.wa.phoneNumberId) continue; // another number's traffic: never ours
        for (const st of value.statuses ?? []) {
          if (st?.status === 'failed') app.log.warn({ errors: st.errors?.map((e: any) => ({ code: e.code, title: e.title })) }, 'whatsapp delivery failed');
        }
        for (const m of value.messages ?? []) {
          const phone = String(m?.from ?? '');
          if (!/^\d{8,15}$/.test(phone) || typeof m.id !== 'string') continue;
          if (!claimEvent(ctx.db, 'meta', m.id)) continue; // Meta retries deliveries
          touchStudent(ctx.db, phone);
          const msg: Inbound =
            m.type === 'text' && typeof m.text?.body === 'string'
              ? { kind: 'text', text: m.text.body }
              : m.type === 'interactive' && (m.interactive?.button_reply?.id || m.interactive?.list_reply?.id)
                ? { kind: 'reply', id: String(m.interactive.button_reply?.id ?? m.interactive.list_reply.id).slice(0, 200) }
                : m.type === 'button' && typeof m.button?.payload === 'string'
                  ? { kind: 'reply', id: m.button.payload.slice(0, 200) }
                  : { kind: 'other' };
          // Owner taps on order buttons; anything else from any number is the student flow.
          if (msg.kind === 'reply' && msg.id.startsWith('act:')) enqueue(phone, () => handleOwnerReply(ctx, phone, msg.id).then(() => {}));
          else if (msg.kind === 'reply' && msg.id.startsWith('rd:')) enqueue(phone, () => handleRiderReply(ctx, phone, msg.id).then(() => {}));
          else enqueue(phone, () => handleInbound(ctx, phone, msg));
        }
      }
    }
    return reply.send('ok'); // ack fast; Meta retries anything slower than a few seconds
  });

  // ---- Razorpay webhook ----
  app.post('/webhooks/razorpay', async (req, reply) => {
    if (!validRazorpaySignature(cfg.razorpay.webhookSecret, req.rawBody ?? '', req.headers['x-razorpay-signature'] as string)) {
      return reply.code(401).send('bad signature');
    }
    const eventId = req.headers['x-razorpay-event-id'];
    const body = req.body as any;
    if (typeof eventId !== 'string') return reply.send('ignored');

    const refund = body?.payload?.refund?.entity;
    if ((body?.event === 'refund.processed' || body?.event === 'refund.failed') && refund?.id) {
      if (claimEvent(ctx.db, 'razorpay', eventId)) applyRefundEvent(ctx.db, String(refund.id), body.event === 'refund.processed' ? 'processed' : 'failed');
      return reply.send('ok');
    }

    // Standard Checkout orders: order.paid carries the order, payment.failed only the payment (with its order_id).
    const pay = body?.payload?.payment?.entity;
    const link = body?.payload?.payment_link?.entity ?? body?.payload?.order?.entity ?? (pay?.order_id ? { id: pay.order_id } : null);
    if (!link?.id) return reply.send('ignored');
    const type = body.event === 'order.paid' ? 'payment_link.paid' : String(body.event);
    if (type !== 'payment_link.paid' && type !== 'payment_link.expired' && type !== 'payment.failed') return reply.send('ignored');
    const ev = {
      eventId,
      type,
      linkId: String(link.id),
      paymentId: body?.payload?.payment?.entity?.id ?? null,
      amountPaidPaise: Number(link.amount_paid ?? body?.payload?.payment?.entity?.amount),
      feePaise: Number.isInteger(body?.payload?.payment?.entity?.fee) ? body.payload.payment.entity.fee : null,
    };
    const res = applyPaymentEvent(ctx.db, ev);
    app.log.info({ eventId, event: body.event, outcome: res.outcome, order: res.order?.number }, 'razorpay event');
    afterPayment(ctx, res.outcome, res.order, ev).catch((err) => app.log.error({ err }, 'after payment failed'));
    return reply.send('ok');
  });

  registerDashboard(app, ctx);
  registerAdmin(app, cfg.admin, ctx);
  registerRiderPage(app, ctx);
  registerPayPage(app, ctx, cfg.razorpay, cfg.wa.publicNumber);
  registerStudentPage(app, ctx, enqueue, cfg.wa.publicNumber); // student site shares the chat's per-phone queue
  registerHomePage(app); // public landing + policy pages at the site root
  return app;
}

// Every minute: ask Razorpay about links past expiry (a lost webhook must not lose a payment), and
// release orders whose link was never created.
export async function sweepOnce(ctx: Ctx, log: Pick<FastifyInstance['log'], 'error'>) {
  const now = ctx.now?.() ?? Date.now();
  const stuck = ctx.db.prepare("SELECT id FROM orders WHERE state = 'placed' AND created_at < ?").all(now - ctx.linkMinutes * 60_000) as { id: number }[];
  for (const o of stuck) if (transition(ctx.db, o.id, 'expired', 'sweep')) logEvent(ctx.db, o.id, 'no_link_expired');

  const due = ctx.db.prepare("SELECT id, payment_link_id ref FROM orders WHERE state = 'awaiting_payment' AND expires_at < ?").all(now - 60_000) as { id: number; ref: string }[];
  for (const o of due) {
    try {
      const link = await ctx.payments.fetchLink(o.ref);
      let ev: Parameters<typeof applyPaymentEvent>[1] | null = null;
      if (link.status === 'paid') ev = { eventId: `sweep:${link.id}:paid`, type: 'payment_link.paid', linkId: link.id, paymentId: link.paymentId, amountPaidPaise: link.amountPaidPaise, source: 'sweep' };
      else if (link.status === 'expired' || link.status === 'cancelled') ev = { eventId: `sweep:${link.id}:${link.status}`, type: 'payment_link.expired', linkId: link.id, source: 'sweep' };
      if (!ev) continue;
      const res = applyPaymentEvent(ctx.db, ev);
      await afterPayment(ctx, res.outcome, res.order, ev);
    } catch (err) {
      log.error({ err, order: o.id }, 'sweep failed');
    }
  }
}

if (import.meta.main) {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const ctx: Ctx = {
    db,
    wa: createWhatsApp(cfg.wa),
    payments: createRazorpay(cfg.razorpay),
    nlu: createNlu(cfg.claudeModel),
    alerts: cfg.alerts,
    linkMinutes: cfg.razorpay.linkMinutes,
    appUrl: cfg.appUrl,
    linkSecret: cfg.linkSecret,
  };
  const app = buildApp(cfg, ctx);
  const sweep = setInterval(() => void sweepOnce(ctx, app.log), 60_000);
  const timers = setInterval(() => void timersOnce(ctx, app.log).catch((err) => app.log.error({ err }, 'timers failed')), 30_000);
  // systemd restart/deploy: stop taking requests, let in-flight ones finish, then close the DB cleanly.
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, async () => {
      clearInterval(sweep);
      clearInterval(timers);
      await app.close();
      db.close();
      process.exit(0);
    });
  }
  await app.listen({ port: cfg.port, host: cfg.host });
  app.log.info(`RushMeal payments ${cfg.razorpay.live ? 'LIVE' : 'TEST'} mode`);
}

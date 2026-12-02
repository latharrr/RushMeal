// Pay page: the signed link RushMeal sends on WhatsApp opens a small page that starts Razorpay Standard Checkout
// for that order. Checkout opens the phone's UPI apps directly. The browser's answer is only trusted after the
// server checks Razorpay's signature (HMAC of "order_id|payment_id" with the key secret); the webhook and the
// sweeper confirm the same payment independently, and an event id is applied once.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyLink } from './links.ts';
import { clock, afterPayment, type Ctx } from './notify.ts';
import { applyPaymentEvent, getOrder } from './orders.ts';
import { getShop } from './shops.ts';

const file = (f: string) => readFileSync(new URL(`../public/pay/${f}`, import.meta.url), 'utf8');
const files = { index: file('index.html'), js: file('pay.js') };

export function validCheckoutSignature(keySecret: string, orderId: string, paymentId: string, signature: string): boolean {
  const want = Buffer.from(createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex'));
  const got = Buffer.from(String(signature ?? ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

export function registerPayPage(app: FastifyInstance, ctx: Ctx, rz: { keyId: string; keySecret: string; live: boolean }, waNumber: string) {
  const idOf = (req: FastifyRequest) => (ctx.linkSecret ? verifyLink(ctx.linkSecret, 'pay', (req.params as { token: string }).token, clock(ctx)) : null);
  const deny = (reply: FastifyReply) =>
    reply.code(401).header('cache-control', 'no-store').send({ error: 'This payment link has expired. Send "my orders" to RushMeal on WhatsApp for a new one.' });

  app.get('/pay/:token', (_req, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .header('referrer-policy', 'no-referrer') // the token is in the URL
      .header('x-robots-tag', 'noindex')
      .header('cache-control', 'no-store')
      .send(files.index));
  app.get('/pay.js', (_req, reply) => reply.type('text/javascript; charset=utf-8').send(files.js));

  // What the page needs to open Checkout, or why it can't.
  app.get('/pay/api/:token', async (req, reply) => {
    const id = idOf(req);
    if (!id) return deny(reply);
    const o = getOrder(ctx.db, Number(id));
    reply.header('cache-control', 'no-store');
    if (!o) return reply.code(404).send({ error: 'No such order' });
    const shop = getShop(ctx.db, o.shop_id);
    const base = { number: o.number, shop: shop?.name ?? 'RushMeal', total: o.total, whatsapp: waNumber || null };
    if (o.paid_at) return { ...base, status: 'paid' };
    if (o.state !== 'awaiting_payment' || !o.payment_link_id || (o.expires_at ?? 0) <= clock(ctx)) {
      return { ...base, status: o.state === 'cancelled' ? 'cancelled' : 'closed' };
    }
    return {
      ...base, status: 'pay', keyId: rz.keyId, orderId: o.payment_link_id, amountPaise: o.total * 100,
      name: o.name, contact: `+${o.phone}`, description: `RushMeal ${o.number} · ${shop?.name ?? ''}`.trim(), live: rz.live,
    };
  });

  // Checkout's success callback. Valid signature = Razorpay says this payment belongs to this order.
  app.post('/pay/api/:token/verify', async (req, reply) => {
    const id = idOf(req);
    if (!id) return deny(reply);
    const o = getOrder(ctx.db, Number(id));
    if (!o) return reply.code(404).send({ error: 'No such order' });
    const { razorpay_order_id: rzOrder, razorpay_payment_id: rzPay, razorpay_signature: sig } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof rzOrder !== 'string' || typeof rzPay !== 'string' || typeof sig !== 'string' || !validCheckoutSignature(rz.keySecret, rzOrder, rzPay, sig)) {
      return reply.code(400).send({ error: 'Payment could not be verified' });
    }
    const link = ctx.db.prepare('SELECT order_id, amount_paise FROM payment_links WHERE id = ?').get(rzOrder) as { order_id: number; amount_paise: number } | undefined;
    if (!link || link.order_id !== o.id) return reply.code(400).send({ error: 'Payment could not be verified' });
    const ev = { eventId: `checkout:${rzPay}`, type: 'payment_link.paid', linkId: rzOrder, paymentId: rzPay, amountPaidPaise: link.amount_paise };
    const res = applyPaymentEvent(ctx.db, ev);
    app.log.info({ outcome: res.outcome, order: res.order?.number }, 'checkout verified');
    afterPayment(ctx, res.outcome, res.order, ev).catch((err) => app.log.error({ err }, 'after payment failed'));
    reply.header('cache-control', 'no-store');
    return { ok: true, outcome: res.outcome, number: o.number };
  });
}

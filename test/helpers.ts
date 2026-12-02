// Fake WhatsApp + fake Razorpay around a real in-memory DB with the demo shops.
import { handleInbound, type Inbound } from '../src/bot.ts';
import { openDb, touchStudent } from '../src/db.ts';
import type { Parsed } from '../src/nlu.ts';
import { afterPayment, type Ctx } from '../src/notify.ts';
import { applyPaymentEvent, getOrder, type Order } from '../src/orders.ts';
import type { PaymentLink, Payments } from '../src/razorpay.ts';
import { seed } from '../src/seed.ts';
import { handleOwnerReply } from '../src/shop-actions.ts';
import type { Shop } from '../src/shops.ts';
import type { WhatsApp } from '../src/whatsapp.ts';

export const PHONE = '919876543210';
export const OWNER = '910000000001'; // demo pizza owner
export const ADMIN = '919999999999';
export const TEST_ENV = {
  WA_TOKEN: 't', WA_PHONE_NUMBER_ID: '123', WA_APP_SECRET: 'appsecret', WA_VERIFY_TOKEN: 'verify', ADMIN_PHONE: ADMIN,
  RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'whsec', ANTHROPIC_API_KEY: 'k',
  LINK_SECRET: 'test-link-secret-test-link-secret-0123',
};
export const ist = (hhmm: string, date = '2026-12-02') => new Date(`${date}T${hhmm}:00+05:30`).getTime();

export interface Sent { to: string; kind: string; body: string; ids: string[] }

export function harness(start = ist('12:50')) {
  const db = openDb(':memory:');
  seed(db);
  const sent: Sent[] = [];
  const wa: WhatsApp = {
    sendText: async (to, body) => void sent.push({ to, kind: 'text', body, ids: [] }),
    sendButtons: async (to, body, b) => void sent.push({ to, kind: 'buttons', body, ids: b.map((x) => x.id) }),
    sendList: async (to, body, _b, sections) => void sent.push({ to, kind: 'list', body, ids: sections.flatMap((s) => s.rows.map((r) => r.id)) }),
    sendTemplate: async (to, name, _l, p, payloads = []) => void sent.push({ to, kind: 'template', body: `${name}:${p.join('|')}`, ids: payloads }),
  };
  const links: Parameters<Payments['createLink']>[0][] = [];
  const linkState = new Map<string, PaymentLink>();
  const cancelledLinks: string[] = [];
  const refunds: { paymentId: string; amountPaise: number }[] = [];
  const h = {
    db, sent, links, linkState, cancelledLinks, refunds,
    now: start,
    nlu: null as Parsed | null,
    failRefund: false,
    ctx: null as unknown as Ctx,
    shop: (slug: string) => db.prepare('SELECT * FROM shops WHERE slug = ?').get(slug) as Shop,
    order: (id: number) => getOrder(db, id)!,
    lastOrder: () => db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 1').get() as Order,
    to: (phone: string) => sent.filter((m) => m.to === phone),
    say: async (m: Inbound | string, phone = PHONE) => {
      touchStudent(db, phone, h.now);
      await handleInbound(h.ctx, phone, typeof m === 'string' ? { kind: 'text', text: m } : m);
      return sent.at(-1)!;
    },
    tap: (id: string, phone = PHONE) => h.say({ kind: 'reply', id }, phone),
    // An owner tapping an order button on WhatsApp (as the webhook routes it).
    ownerTap: async (id: string, phone = OWNER) => {
      touchStudent(db, phone, h.now);
      await handleOwnerReply(h.ctx, phone, id);
      return sent.at(-1)!;
    },
    // Pays the order's current link the way the Razorpay webhook would.
    pay: async (orderId: number, eventId = `evt_${orderId}`, paymentId = `pay_${orderId}`) => {
      const o = getOrder(db, orderId)!;
      const ev = { eventId, type: 'payment_link.paid', linkId: o.payment_link_id!, paymentId, amountPaidPaise: o.total * 100, at: h.now, feePaise: Math.round(o.total * 2.36) };
      const res = applyPaymentEvent(db, ev);
      await afterPayment(h.ctx, res.outcome, res.order, ev);
      return res;
    },
  };
  const payments: Payments = {
    createLink: async (i) => {
      links.push(i);
      return { id: `plink_${links.length}`, url: `https://rzp.io/l/${links.length}`, status: 'created' };
    },
    fetchLink: async (id) => linkState.get(id) ?? { id, url: '', status: 'created' },
    cancelLink: async (id) => (cancelledLinks.push(id), { id, url: '', status: 'cancelled' }),
    refund: async (paymentId, amountPaise) => {
      if (h.failRefund) throw new Error('Razorpay 500: down');
      refunds.push({ paymentId, amountPaise });
      return { id: `rfnd_${refunds.length}`, status: 'pending' };
    },
    listRefunds: async (paymentId) => refunds.map((r, i) => ({ ...r, i })).filter((r) => r.paymentId === paymentId).map((r) => ({ id: `rfnd_${r.i + 1}`, status: 'processed', amountPaise: r.amountPaise })),
  };
  h.ctx = {
    db, wa, payments,
    nlu: async () => h.nlu,
    alerts: { adminPhone: ADMIN, template: 'rm_alert', templateLang: 'en' },
    linkMinutes: 20,
    appUrl: 'https://app.test',
    linkSecret: 'test-link-secret-test-link-secret-0123',
    now: () => h.now,
  };
  return h;
}

export const parsed = (p: Partial<Parsed>): Parsed => ({ intent: 'cart', ops: [], item_ids: [], clarify: null, reply: null, hinglish: false, ...p });

// hi → shop → one item (with size if given) → checkout → name → now → confirm. Returns the new order.
export async function orderNow(h: ReturnType<typeof harness>, opts: { phone?: string; shop?: string; item?: string; size?: string } = {}) {
  const phone = opts.phone ?? PHONE;
  await h.say('hi', phone);
  await h.tap(`s:${h.shop(opts.shop ?? 'demo-pizza').id}`, phone);
  await h.tap(`i:${opts.item ?? 'pizza.margherita'}`, phone);
  if (opts.size ?? (opts.item ? null : 'family')) await h.tap(`sz:${opts.size ?? 'family'}`, phone);
  let m = await h.tap('checkout', phone);
  if (m.body.includes('What name')) m = await h.say('Asha Verma', phone);
  await h.tap('when:now', phone);
  await h.tap('confirm', phone);
  return h.lastOrder();
}

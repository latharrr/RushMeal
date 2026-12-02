// Load test: 200 students order from 3 shops within 5 minutes, end to end over real HTTP:
// signed WhatsApp webhooks in, fake WhatsApp/Razorpay out (no network), signed Razorpay "paid" webhooks,
// and each shop owner accepting on WhatsApp. Time runs SPEED× faster than the wall clock.
//   npm run loadtest                  # 200 orders, 5 simulated minutes in 30 s
//   STUDENTS=400 SPEED=1 npm run loadtest
// Then checks: everyone finished, no slot over capacity, one sale per paid order, one "paid" message each.
import { createHmac } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { buildApp } from '../src/server.ts';
import { slotCapacity } from '../src/slots.ts';
import { getShop } from '../src/shops.ts';
import { timersOnce } from '../src/timers.ts';
import { TEST_ENV, harness, ist } from '../test/helpers.ts';

const STUDENTS = Number(process.env.STUDENTS ?? 200);
const SPEED = Number(process.env.SPEED ?? 10);
const WINDOW_MS = 5 * 60_000; // simulated
const start = ist('12:00');

process.env.LOG_LEVEL ??= 'warn';
const h = harness(start);
const t0 = performance.now();
h.ctx.now = () => Math.round(start + (performance.now() - t0) * SPEED);
const app = buildApp(loadConfig(TEST_ENV), h.ctx);
const base = await app.listen({ port: 0, host: '127.0.0.1' });
const timers = setInterval(() => void timersOnce(h.ctx, app.log), 30_000 / SPEED);

const sign = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex');
const ackMs: number[] = [];
const replyMs: number[] = [];
let msgSeq = 0;
async function post(path: string, body: string, headers: Record<string, string>) {
  const t = performance.now();
  const res = await fetch(base + path, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
  ackMs.push(performance.now() - t);
  if (res.status !== 200) throw new Error(`${path} ${res.status}`);
}
const whatsapp = (from: string, m: { text: string } | { reply: string }) => {
  const id = `wamid.${++msgSeq}`;
  const message = 'text' in m
    ? { from, id, type: 'text', text: { body: m.text } }
    : { from, id, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: m.reply, title: '' } } };
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: TEST_ENV.WA_PHONE_NUMBER_ID }, messages: [message] } }] }] });
  return post('/webhooks/whatsapp', body, { 'x-hub-signature-256': `sha256=${sign(TEST_ENV.WA_APP_SECRET, body)}` });
};
const razorpayPaid = (linkId: string, paise: number, paymentId: string) => {
  const body = JSON.stringify({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: linkId, amount_paid: paise } }, payment: { entity: { id: paymentId, amount: paise, fee: Math.round(paise * 0.0236) } } } });
  return post('/webhooks/razorpay', body, { 'x-razorpay-signature': sign(TEST_ENV.RAZORPAY_WEBHOOK_SECRET, body), 'x-razorpay-event-id': `evt_${paymentId}` });
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => T | undefined | null | false, ms = 15_000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}
// Send one message and wait for the bot's answer (the last message once the queue goes quiet).
async function send(phone: string, m: Parameters<typeof whatsapp>[1]) {
  const before = h.to(phone).length;
  const t = performance.now();
  await whatsapp(phone, m);
  await until('a reply', () => h.to(phone).length > before);
  replyMs.push(performance.now() - t);
  let n = h.to(phone).length;
  do { n = h.to(phone).length; await sleep(15); } while (h.to(phone).length !== n);
  return h.to(phone).at(-1)!;
}

// Tap through whatever the bot offers, like a student who always takes the first sensible option.
const PREFER = ['confirm', 'when:now', 'slot:', 'checkout', 'sz:', 'i:', 'n:'];
const outcome = { paid: 0, accepted: 0, noTimes: 0, failed: [] as string[] };
async function student(i: number) {
  const phone = `91700${String(i).padStart(7, '0')}`;
  const shopId = (i % 3) + 1;
  let m = await send(phone, { text: 'hi' });
  m = await send(phone, { reply: `s:${shopId}` });
  let added = false;
  for (let step = 0; step < 15; step++) {
    if (/no pickup times left/.test(m.body)) return void outcome.noTimes++;
    if (/rzp\.io/.test(m.body)) break;
    if (/What name/.test(m.body)) { m = await send(phone, { text: `Student ${'abcdefghij'[i % 10]}${'klmnopqrst'[Math.floor(i / 10) % 10]}` }); continue; }
    const ids = m.ids.filter((id) => !(added && (id.startsWith('i:') || id.startsWith('n:'))));
    const pick = PREFER.map((p) => ids.find((id) => id === p || (p.endsWith(':') && id.startsWith(p)))).find(Boolean);
    if (!pick) throw new Error(`stuck at: ${m.body.slice(0, 80)} [${m.ids.join(' ')}]`);
    if (pick.startsWith('i:')) added = true;
    m = await send(phone, { reply: pick });
  }
  const o = h.db.prepare("SELECT id, number, total, payment_link_id FROM orders WHERE phone = ? AND state = 'awaiting_payment'").get(phone) as { id: number; number: string; total: number; payment_link_id: string };
  if (!o) throw new Error(`no order after: ${m.body.slice(0, 80)}`);
  await sleep(Math.random() * 1000); // paying takes a moment
  await razorpayPaid(o.payment_link_id, o.total * 100, `pay_${o.id}`);
  await until('paid message', () => h.to(phone).some((x) => x.body.includes(`Order *${o.number}* is with`)));
  outcome.paid++;
  const shop = getShop(h.db, shopId)!;
  await whatsapp(shop.owner_phone, { reply: `act:${o.id}:accept:15` });
  await until('accepted', () => (h.db.prepare('SELECT state FROM orders WHERE id = ?').get(o.id) as { state: string }).state === 'preparing');
  outcome.accepted++;
}

console.log(`${STUDENTS} students, 3 shops, ${WINDOW_MS / 60_000} simulated min at ${SPEED}× (${(WINDOW_MS / SPEED / 1000).toFixed(0)} s real)…`);
await Promise.all(Array.from({ length: STUDENTS }, async (_, i) => {
  await sleep((Math.random() * WINDOW_MS) / SPEED);
  try { await student(i); } catch (err) { outcome.failed.push(`student ${i}: ${(err as Error).message}`); }
}));
clearInterval(timers);
const wall = (performance.now() - t0) / 1000;

// Invariants.
const problems: string[] = [...outcome.failed];
const slots = h.db.prepare("SELECT shop_id, slot_start, COUNT(*) n FROM orders WHERE state NOT IN ('cancelled','expired') GROUP BY 1, 2").all() as { shop_id: number; slot_start: number; n: number }[];
for (const s of slots) if (s.n > slotCapacity(h.db, getShop(h.db, s.shop_id)!, s.slot_start)) problems.push(`shop ${s.shop_id} slot ${new Date(s.slot_start).toISOString()} has ${s.n} orders`);
const paid = h.db.prepare('SELECT id, number, phone FROM orders WHERE paid_at IS NOT NULL').all() as { id: number; number: string; phone: string }[];
const sales = h.db.prepare("SELECT order_id, COUNT(*) n FROM ledger_entries WHERE kind = 'sale' GROUP BY 1").all() as { order_id: number; n: number }[];
if (sales.length !== paid.length || sales.some((s) => s.n !== 1)) problems.push(`ledger: ${sales.length} sale rows for ${paid.length} paid orders`);
for (const o of paid) {
  const n = h.to(o.phone).filter((x) => x.body.includes(`Order *${o.number}* is with`)).length;
  if (n !== 1) problems.push(`${o.number}: ${n} paid messages`);
}
const codes = h.db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT shop_id || pickup_code) d FROM orders WHERE pickup_code IS NOT NULL').get() as { n: number; d: number };
if (codes.n !== codes.d) problems.push('duplicate pickup codes');

const pct = (xs: number[], p: number) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]?.toFixed(1);
const perShop = h.db.prepare('SELECT shop_id, COUNT(*) n, COUNT(DISTINCT slot_start) slots FROM orders WHERE paid_at IS NOT NULL GROUP BY 1').all();
console.log(JSON.stringify({
  wallSeconds: +wall.toFixed(1),
  paid: outcome.paid, accepted: outcome.accepted, noTimesLeft: outcome.noTimes, failed: outcome.failed.length,
  perShop,
  webhookAckMs: { p50: pct(ackMs, 0.5), p95: pct(ackMs, 0.95), max: pct(ackMs, 1) },
  botReplyMs: { p50: pct(replyMs, 0.5), p95: pct(replyMs, 0.95), max: pct(replyMs, 1) },
  requests: ackMs.length,
}, null, 2));
await app.close();
if (problems.length) {
  console.error(`FAILED:\n${problems.slice(0, 20).join('\n')}`);
  process.exit(1);
}
console.log('OK: no slot over capacity, one sale and one paid message per order, pickup codes unique.');

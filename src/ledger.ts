// What each shop is owed. Entries are written once when money moves (ref is unique, so replays are
// no-ops) and never edited. A payout claims every unpaid entry up to its date.
import type { DB } from './db.ts';
import type { Order } from './orders.ts';
import { getShop } from './shops.ts';
import { istDate } from './time.ts';

export type Kind = 'sale' | 'platform_fee' | 'fee_reversal' | 'monthly_fee' | 'gateway_fee' | 'refund' | 'adjustment';

export interface Payout {
  id: number;
  shop_id: number;
  upto_date: string;
  amount_paise: number;
  reference: string;
  paid_by: string;
  paid_at: number;
}

function entry(db: DB, e: { shopId: number; orderId: number | null; kind: Kind; paise: number; date: string; ref: string; note?: string; now: number }) {
  if (!e.paise) return false;
  return db.prepare(`INSERT OR IGNORE INTO ledger_entries (shop_id, order_id, kind, amount_paise, entry_date, ref, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(e.shopId, e.orderId, e.kind, e.paise, e.date, e.ref, e.note ?? null, e.now).changes === 1;
}

const feeApplies = (freeUntil: string | null, date: string) => !freeUntil || date >= freeUntil;

// On payment: the sale, RushMeal's fee (percent per sale, or the month's flat fee on the month's first
// sale), and Razorpay's fee if this shop pays it. Fee settings are read now, so changing them never
// rewrites past days.
export function recordSale(db: DB, o: Pick<Order, 'id' | 'shop_id' | 'total' | 'gateway_fee_paise'>, now: number) {
  const shop = getShop(db, o.shop_id)!;
  const date = istDate(now);
  const base = { shopId: shop.id, orderId: o.id, date, now };
  entry(db, { ...base, kind: 'sale', paise: o.total * 100, ref: `order:${o.id}:sale` });
  if (feeApplies(shop.fee_free_until, date)) {
    if (shop.fee_mode === 'percent') {
      entry(db, { ...base, kind: 'platform_fee', paise: -Math.round((o.total * 100 * shop.fee_percent_bps) / 10_000), ref: `order:${o.id}:platform_fee` });
    } else if (shop.fee_mode === 'monthly') {
      entry(db, { ...base, orderId: null, kind: 'monthly_fee', paise: -shop.fee_monthly * 100, ref: `month:${shop.id}:${date.slice(0, 7)}`, note: `RushMeal fee for ${date.slice(0, 7)}` });
    }
  }
  if (shop.gateway_fee_payer === 'shop' && o.gateway_fee_paise) {
    entry(db, { ...base, kind: 'gateway_fee', paise: -o.gateway_fee_paise, ref: `order:${o.id}:gateway_fee` });
  }
}

// On a refund of the order's own payment (not an extra payment, which was never a sale). A full refund
// also gives back the percent fee; Razorpay keeps its fee, so that entry stays.
export function recordRefund(db: DB, o: Pick<Order, 'id' | 'shop_id' | 'total' | 'payment_id'>, r: { id: number; payment_id: string; amount_paise: number }, now: number) {
  if (r.payment_id !== o.payment_id) return;
  const base = { shopId: o.shop_id, orderId: o.id, date: istDate(now), now };
  entry(db, { ...base, kind: 'refund', paise: -r.amount_paise, ref: `refund:${r.id}` });
  if (r.amount_paise === o.total * 100) {
    const fee = db.prepare('SELECT amount_paise FROM ledger_entries WHERE ref = ?').get(`order:${o.id}:platform_fee`) as { amount_paise: number } | undefined;
    if (fee) entry(db, { ...base, kind: 'fee_reversal', paise: -fee.amount_paise, ref: `order:${o.id}:fee_reversal` });
  }
}

export function recordAdjustment(db: DB, shopId: number, paise: number, note: string, by: string, now: number) {
  return entry(db, { shopId, orderId: null, kind: 'adjustment', paise, date: istDate(now), ref: `adj:${shopId}:${now}:${by}`, note, now });
}

const KINDS: Kind[] = ['sale', 'refund', 'platform_fee', 'fee_reversal', 'monthly_fee', 'gateway_fee', 'adjustment'];

// Unpaid money per shop up to and including a date.
export function pendingPayouts(db: DB, uptoDate: string) {
  const rows = db.prepare(`SELECT shop_id, kind, SUM(amount_paise) paise, MIN(entry_date) since FROM ledger_entries
    WHERE payout_id IS NULL AND entry_date <= ? GROUP BY shop_id, kind`).all(uptoDate) as { shop_id: number; kind: Kind; paise: number; since: string }[];
  const byShop = new Map<number, { shopId: number; since: string; amount: number; parts: Record<Kind, number> }>();
  for (const r of rows) {
    const p = byShop.get(r.shop_id) ?? { shopId: r.shop_id, since: r.since, amount: 0, parts: Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<Kind, number> };
    p.parts[r.kind] += r.paise;
    p.amount += r.paise;
    if (r.since < p.since) p.since = r.since;
    byShop.set(r.shop_id, p);
  }
  return [...byShop.values()].map((p) => ({ ...p, shop: getShop(db, p.shopId)! }));
}

// Marks a shop's unpaid entries up to a finished day as paid by one bank transfer.
export function markPaid(db: DB, shopId: number, uptoDate: string, reference: string, by: string, now: number): Payout | string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(uptoDate) || uptoDate >= istDate(now)) return 'Pay only for days that are over (yesterday or earlier)';
  if (!reference.trim()) return 'Enter the UTR or UPI reference of the transfer';
  return db.transaction(() => {
    const { paise } = db.prepare('SELECT COALESCE(SUM(amount_paise), 0) paise FROM ledger_entries WHERE shop_id = ? AND payout_id IS NULL AND entry_date <= ?').get(shopId, uptoDate) as { paise: number };
    if (paise <= 0) return 'Nothing to pay: the balance is zero or the shop owes RushMeal (it carries to the next payout)';
    const { lastInsertRowid } = db.prepare('INSERT INTO payouts (shop_id, upto_date, amount_paise, reference, paid_by, paid_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(shopId, uptoDate, paise, reference.trim().slice(0, 100), by, now);
    db.prepare('UPDATE ledger_entries SET payout_id = ? WHERE shop_id = ? AND payout_id IS NULL AND entry_date <= ?').run(lastInsertRowid, shopId, uptoDate);
    return db.prepare('SELECT * FROM payouts WHERE id = ?').get(lastInsertRowid) as Payout;
  })();
}

// CSV with spreadsheet-formula injection blocked (a cell starting with = + - @ is quoted as text).
export function toCsv(rows: (string | number | null)[][]): string {
  const cell = (v: string | number | null) => {
    if (v === null) return '';
    if (typeof v === 'number') return String(v);
    const s = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v; // plain numbers like -100.00 stay numbers
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export const rupees = (paise: number) => (paise / 100).toFixed(2);

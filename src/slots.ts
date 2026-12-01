// Per-shop, per-slot capacity. "Used" is counted from live orders, never stored, so cancels and
// expiries free a slot without any counter to keep in step.
import type { DB } from './db.ts';
import { openAt, prepMinutes, takingOrders, type Shop } from './shops.ts';
import { MIN, dayEnd, istDate, slotAtOrAfter, slotOf } from './time.ts';

export const SCHEDULE_BUFFER_MIN = 10; // scheduled ready time must be at least prep + this ahead

export const slotCapacity = (db: DB, shop: Shop, slot: number) =>
  (db.prepare('SELECT capacity FROM slot_caps WHERE shop_id = ? AND slot_start = ?').get(shop.id, slot) as { capacity: number } | undefined)?.capacity ??
  shop.slot_capacity;

export const slotUsed = (db: DB, shopId: number, slot: number) =>
  (db.prepare("SELECT COUNT(*) n FROM orders WHERE shop_id = ? AND slot_start = ? AND state NOT IN ('cancelled','expired')").get(shopId, slot) as { n: number }).n;

export const hasRoom = (db: DB, shop: Shop, slot: number) => slotUsed(db, shop.id, slot) < slotCapacity(db, shop, slot);

export function setSlotCap(db: DB, shopId: number, slot: number, capacity: number | null) {
  if (capacity === null) db.prepare('DELETE FROM slot_caps WHERE shop_id = ? AND slot_start = ?').run(shopId, slot);
  else db.prepare('INSERT INTO slot_caps (shop_id, slot_start, capacity) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET capacity = excluded.capacity').run(shopId, slot, capacity);
}

// "Now": the order is estimated ready at now + prep (+ busy minutes) and holds that slot.
export interface NowSlot { slot: number; readyAt: number; full: boolean }
export function nowSlot(db: DB, shop: Shop, now: number): NowSlot | null {
  if (!takingOrders(shop) || !openAt(shop, now)) return null;
  const readyAt = now + prepMinutes(shop) * MIN;
  const slot = slotOf(readyAt, shop.slot_minutes);
  return { slot, readyAt, full: !hasRoom(db, shop, slot) };
}

export const earliestScheduled = (shop: Shop, now: number) => now + (prepMinutes(shop) + SCHEDULE_BUFFER_MIN) * MIN;

export type SlotCheck = 'ok' | 'paused' | 'too_soon' | 'other_day' | 'closed' | 'full' | 'bad';

// A scheduled ready time: same IST day, at least prep + 10 min ahead, inside open hours, with room.
export function checkScheduled(db: DB, shop: Shop, slot: number, now: number): SlotCheck {
  if (!takingOrders(shop)) return 'paused';
  if (!Number.isInteger(slot) || slotOf(slot, shop.slot_minutes) !== slot) return 'bad';
  if (slot < earliestScheduled(shop, now)) return 'too_soon';
  if (istDate(slot) !== istDate(now)) return 'other_day';
  if (!openAt(shop, slot)) return 'closed';
  if (!hasRoom(db, shop, slot)) return 'full';
  return 'ok';
}

// Bookable scheduled slots left today, earliest first.
export function openSlots(db: DB, shop: Shop, now: number, limit = 60): number[] {
  const out: number[] = [];
  const step = shop.slot_minutes * MIN;
  for (let s = slotAtOrAfter(earliestScheduled(shop, now), shop.slot_minutes); s < dayEnd(now) && out.length < limit; s += step) {
    if (checkScheduled(db, shop, s, now) === 'ok') out.push(s);
  }
  return out;
}

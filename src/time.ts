// IST clock helpers. shortcut: India has no DST, so a fixed +05:30 offset is exact; swap for Intl if RushMeal leaves India.
export const TZ = 'Asia/Kolkata';
const IST = 330 * 60_000;
const DAY = 86_400_000;
export const MIN = 60_000;

export const istDate = (ms: number) => new Date(ms + IST).toISOString().slice(0, 10);
export const dayStart = (ms: number) => ms - ((ms + IST) % DAY);
export const dayEnd = (ms: number) => dayStart(ms) + DAY;

export function fmtTime(ms: number): string {
  const d = new Date(ms + IST);
  const h = d.getUTCHours();
  return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// Start of the IST-aligned slot containing ms ("1:07 PM" -> "1:00 PM" for 10-min slots).
export const slotOf = (ms: number, slotMinutes: number) => ms - ((ms + IST) % (slotMinutes * MIN));
// First slot start at or after ms.
export const slotAtOrAfter = (ms: number, slotMinutes: number) => {
  const s = slotOf(ms, slotMinutes);
  return s === ms ? s : s + slotMinutes * MIN;
};

// Typed time for today: "1", "1pm", "1:30 pm", "13:00", "1.30", "at 1 baje". Without am/pm, the next
// matching clock time today wins (at 12:10, "1" means 1 PM). Null if it is not a time.
export function parseTime(text: string, now: number): number | null {
  const m = text.trim().toLowerCase().match(/^(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|baje)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (min > 59 || h > 23) return null;
  const base = dayStart(now);
  const at = (hh: number) => base + (hh * 60 + min) * MIN;
  if (m[3] === 'am' || m[3] === 'pm') {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3] === 'pm' ? 12 : 0);
    return at(h);
  }
  if (h > 12 || h === 0) return at(h);
  if (at(h) >= now) return at(h);
  return h < 12 ? at(h + 12) : null;
}

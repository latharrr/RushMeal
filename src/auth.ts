// Shop logins: phone + password (scrypt), server-side sessions so a logout, a removed user or a killed
// shop ends access straight away.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DB } from './db.ts';
import type { Shop } from './shops.ts';

export const SESSION_MS = 30 * 24 * 60 * 60 * 1000; // stays logged in on the shop's phone
export const MIN_PASSWORD = 10;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const got = scryptSync(password, Buffer.from(salt, 'hex'), expected.length);
  return expected.length === 64 && timingSafeEqual(expected, got);
}
const DUMMY_HASH = hashPassword(randomBytes(16).toString('hex')); // unknown phones cost the same time as wrong passwords

export const normPhone = (p: string) => {
  const d = p.replace(/\D/g, '');
  return d.length === 10 ? `91${d}` : d; // students and owners type 10-digit Indian numbers
};

export interface ShopUser {
  id: number;
  shop_id: number;
  phone: string;
  name: string;
  role: 'owner' | 'staff';
  active: number;
}

export function upsertShopUser(db: DB, u: { shopId: number; phone: string; name: string; role: 'owner' | 'staff'; password: string }) {
  if (u.password.length < MIN_PASSWORD) throw new Error(`Password must be at least ${MIN_PASSWORD} characters`);
  const phone = normPhone(u.phone);
  if (!/^\d{11,15}$/.test(phone)) throw new Error('Bad phone number');
  db.prepare(`INSERT INTO shop_users (shop_id, phone, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(phone) DO UPDATE SET shop_id = excluded.shop_id, name = excluded.name, password_hash = excluded.password_hash, role = excluded.role, active = 1`)
    .run(u.shopId, phone, u.name.trim(), hashPassword(u.password), u.role, Date.now());
  const user = db.prepare('SELECT * FROM shop_users WHERE phone = ?').get(phone) as ShopUser;
  endSessions(db, 'shop', user.id); // a password reset logs out every device
  return user;
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

// Returns the session token for the cookie, or null. Killed shops and inactive users can't log in.
export function loginShop(db: DB, phone: string, password: string, now = Date.now()): string | null {
  const row = db.prepare(`SELECT u.id, u.password_hash FROM shop_users u JOIN shops s ON s.id = u.shop_id
    WHERE u.phone = ? AND u.active = 1 AND s.status != 'killed'`).get(normPhone(phone)) as { id: number; password_hash: string } | undefined;
  const ok = verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) return null;
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token_hash, role, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(tokenHash(token), 'shop', row.id, now + SESSION_MS, now);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  return token;
}

export function shopSession(db: DB, token: string | undefined, now = Date.now()): { user: ShopUser; shop: Shop } | null {
  if (!token || token.length > 100) return null;
  const row = db.prepare(`SELECT u.id uid FROM sessions x JOIN shop_users u ON u.id = x.user_id JOIN shops s ON s.id = u.shop_id
    WHERE x.token_hash = ? AND x.role = 'shop' AND x.expires_at > ? AND u.active = 1 AND s.status != 'killed'`).get(tokenHash(token), now) as { uid: number } | undefined;
  if (!row) return null;
  const user = db.prepare('SELECT * FROM shop_users WHERE id = ?').get(row.uid) as ShopUser;
  return { user, shop: db.prepare('SELECT * FROM shops WHERE id = ?').get(user.shop_id) as Shop };
}

export const logout = (db: DB, token: string) => db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
export const endSessions = (db: DB, role: string, userId: number) => db.prepare('DELETE FROM sessions WHERE role = ? AND user_id = ?').run(role, userId);

// Failed-login throttle per phone and per IP.
// shortcut: in-memory, so a restart resets it and it only covers one process; move to SQLite if RushMeal runs on more than one.
export function loginThrottle(max = { phone: 5, ip: 20 }, windowMs = 15 * 60 * 1000) {
  const fails = new Map<string, number[]>();
  const recent = (k: string, now: number) => (fails.get(k) ?? []).filter((t) => now - t < windowMs);
  return {
    blocked: (phone: string, ip: string, now = Date.now()) => recent(`p:${phone}`, now).length >= max.phone || recent(`i:${ip}`, now).length >= max.ip,
    fail(phone: string, ip: string, now = Date.now()) {
      for (const k of [`p:${phone}`, `i:${ip}`]) fails.set(k, [...recent(k, now), now]);
    },
    clear: (phone: string) => fails.delete(`p:${phone}`),
  };
}

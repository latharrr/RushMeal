// Signed links sent on WhatsApp (rider "my deliveries" now, the student site next): no login, they
// expire, and a changed id or expiry breaks the signature. Token: <id>.<expiry ms>.<hmac>.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const LINK_MS = 24 * 60 * 60 * 1000;
const mac = (secret: string, kind: string, id: string, exp: number) => createHmac('sha256', secret).update(`${kind}:${id}:${exp}`).digest('base64url');

export const signLink = (secret: string, kind: string, id: string | number, now = Date.now(), ttl = LINK_MS) => {
  const exp = now + ttl;
  return `${id}.${exp}.${mac(secret, kind, String(id), exp)}`;
};

// The id inside a valid, unexpired token, else null.
export function verifyLink(secret: string, kind: string, token: string, now = Date.now()): string | null {
  const [id, expText, sig] = String(token).split('.');
  const exp = Number(expText);
  if (!id || !sig || !Number.isFinite(exp) || exp < now || token.length > 200) return null;
  const want = Buffer.from(mac(secret, kind, id, exp));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got) ? id : null;
}

// Create a shop login, or reset its password (which logs out its devices).
//   npm run shop-user -- <shop-slug> <phone> "<name>" [owner|staff]
// The password is asked for on the terminal, never taken from arguments (they end up in shell history).
import { createInterface } from 'node:readline/promises';
import { upsertShopUser, MIN_PASSWORD } from './auth.ts';
import { openDb } from './db.ts';

const [slug, phone, name, role = 'owner'] = process.argv.slice(2);
if (!slug || !phone || !name || !['owner', 'staff'].includes(role)) {
  console.error('Usage: npm run shop-user -- <shop-slug> <phone> "<name>" [owner|staff]');
  process.exit(1);
}
const db = openDb(process.env.DB_PATH ?? './data/rushmeal.db');
const shop = db.prepare('SELECT id, name FROM shops WHERE slug = ?').get(slug) as { id: number; name: string } | undefined;
if (!shop) {
  console.error(`No shop with slug "${slug}"`);
  process.exit(1);
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
const password = await rl.question(`Password for ${name} at ${shop.name} (${MIN_PASSWORD}+ characters): `);
rl.close();
try {
  const u = upsertShopUser(db, { shopId: shop.id, phone, name, role: role as 'owner' | 'staff', password });
  console.log(`Saved ${u.role} login for ${shop.name}. They sign in with their phone number at /shop.`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

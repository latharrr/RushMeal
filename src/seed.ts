// Dummy shops for local testing: npm run seed. Upserts by slug, so it is safe to re-run.
import { readFileSync } from 'node:fs';
import { openDb, type DB } from './db.ts';
import { importMenu, upsertShop } from './shops.ts';

const dir = new URL('../data/seed/', import.meta.url);

export function seed(db: DB): string[] {
  const shops = JSON.parse(readFileSync(new URL('shops.json', dir), 'utf8')) as ({ menu: string } & Parameters<typeof upsertShop>[1])[];
  return shops.map(({ menu, ...s }) => {
    const shop = upsertShop(db, s);
    return `${shop.name}: ${importMenu(db, shop.id, JSON.parse(readFileSync(new URL(menu, dir), 'utf8')))} items`;
  });
}

if (import.meta.main) {
  const db = openDb(process.env.DB_PATH ?? './data/rushmeal.db');
  console.log(seed(db).join('\n'));
  db.close();
}

import type { DB } from './db.ts';
import { isOpen } from './hours.ts';
import { buildMenu, type Menu, type MenuItem, type MenuNode } from './menu.ts';
import { TZ } from './time.ts';

export interface Shop {
  id: number;
  slug: string;
  name: string;
  owner_phone: string;
  status: 'active' | 'paused' | 'killed';
  open_hours: string;
  prep_presets: string; // JSON array of minutes
  default_prep_min: number;
  busy_extra_min: number;
  slot_minutes: number;
  slot_capacity: number;
  sort: number;
  fee_mode: 'none' | 'percent' | 'monthly';
  fee_percent_bps: number;
  fee_monthly: number;
  fee_free_until: string | null;
  gateway_fee_payer: 'rushmeal' | 'shop';
  payout_details: string;
  pickup_enabled: number;
  delivery_enabled: number;
  delivery_fee: number;
  delivery_area: string;
  delivery_blocks: string; // JSON array
  created_at: number;
}

export const getShop = (db: DB, id: number) => db.prepare('SELECT * FROM shops WHERE id = ?').get(id) as Shop | undefined;

// Shops students can see (killed shops are hidden everywhere).
export const listShops = (db: DB) => db.prepare("SELECT * FROM shops WHERE status != 'killed' ORDER BY sort, name").all() as Shop[];

export const prepMinutes = (shop: Shop) => shop.default_prep_min + shop.busy_extra_min;
export const takingOrders = (shop: Shop) => shop.status === 'active';
export const openAt = (shop: Shop, ms: number) => isOpen(shop.open_hours, TZ, new Date(ms));

export type ShopInput = Partial<Omit<Shop, 'id' | 'created_at'>> & Pick<Shop, 'slug' | 'name' | 'owner_phone'>;

const SHOP_COLS = [
  'name', 'status', 'open_hours', 'prep_presets', 'default_prep_min', 'busy_extra_min', 'slot_minutes', 'slot_capacity', 'sort',
  'fee_mode', 'fee_percent_bps', 'fee_monthly', 'fee_free_until', 'gateway_fee_payer', 'payout_details',
  'pickup_enabled', 'delivery_enabled', 'delivery_fee', 'delivery_area', 'delivery_blocks',
] as const;

export function upsertShop(db: DB, s: ShopInput): Shop {
  isOpen(s.open_hours ?? '11:00-23:00', TZ); // throws on a bad hours spec
  const row: Record<string, unknown> = { slug: s.slug, owner_phone: s.owner_phone.replace(/\D/g, '') };
  for (const k of SHOP_COLS) if (s[k] !== undefined) row[k] = s[k];
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO shops (${cols.join(', ')}, created_at) VALUES (${cols.map((c) => `@${c}`).join(', ')}, @now)
    ON CONFLICT(slug) DO UPDATE SET ${cols.filter((c) => c !== 'slug').map((c) => `${c} = excluded.${c}`).join(', ')}`).run({ ...row, now: Date.now() });
  return db.prepare('SELECT * FROM shops WHERE slug = ?').get(s.slug) as Shop;
}

// Replace a shop's menu from the JSON format Oven Xpress uses ({ menu: { category: [{name, price}] } }).
// Items that keep their id keep their sold-out flag. Past orders are unaffected: order_items is a snapshot.
export function importMenu(db: DB, shopId: number, raw: unknown): number {
  const menu = buildMenu(raw); // validates names and prices, throws on bad input
  db.transaction(() => {
    const off = new Set((db.prepare('SELECT id FROM menu_items WHERE shop_id = ? AND available = 0').all(shopId) as { id: string }[]).map((r) => r.id));
    db.prepare('DELETE FROM menu_items WHERE shop_id = ?').run(shopId);
    db.prepare('DELETE FROM menu_categories WHERE shop_id = ?').run(shopId);
    const cat = db.prepare('INSERT INTO menu_categories (shop_id, id, title, sort) VALUES (?, ?, ?, ?)');
    const item = db.prepare('INSERT INTO menu_items (shop_id, id, category_id, name, price, choices, available, image, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    let n = 0;
    for (const node of menu.nodes.values()) {
      if (!node.id) continue;
      cat.run(shopId, node.id, node.title, n++);
      for (const i of node.items) {
        item.run(shopId, i.id, node.id, i.name, JSON.stringify(i.price), i.choices ? JSON.stringify(i.choices) : null, off.has(i.id) ? 0 : 1, i.image ?? null, n++);
      }
    }
  })();
  return menu.items.size;
}

// The in-memory menu for one shop, rebuilt from the DB each time (a few hundred rows, well under a millisecond).
export function shopMenu(db: DB, shop: Pick<Shop, 'id' | 'name'>): Menu {
  const root: MenuNode = { id: '', title: 'Menu', children: [], items: [] };
  const nodes = new Map<string, MenuNode>([['', root]]);
  const items = new Map<string, MenuItem>();
  for (const c of db.prepare('SELECT id, title FROM menu_categories WHERE shop_id = ? ORDER BY sort').all(shop.id) as { id: string; title: string }[]) {
    const node: MenuNode = { id: c.id, title: c.title, children: [], items: [] };
    nodes.set(c.id, node);
    (nodes.get(c.id.split('.').slice(0, -1).join('.')) ?? root).children.push(node);
  }
  const rows = db.prepare('SELECT * FROM menu_items WHERE shop_id = ? ORDER BY sort').all(shop.id) as {
    id: string; category_id: string; name: string; price: string; choices: string | null; image: string | null;
  }[];
  for (const r of rows) {
    const price = JSON.parse(r.price);
    const item: MenuItem = {
      id: r.id,
      name: r.name,
      path: r.category_id.split('.'),
      price,
      sizes: typeof price === 'object' ? Object.keys(price) : null,
      choices: r.choices ? JSON.parse(r.choices) : null,
      ...(r.image ? { image: r.image } : {}),
    };
    items.set(item.id, item);
    nodes.get(r.category_id)?.items.push(item);
  }
  return { restaurant: shop.name, root, items, nodes };
}

export const soldOut = (db: DB, shopId: number) =>
  new Set((db.prepare('SELECT id FROM menu_items WHERE shop_id = ? AND available = 0').all(shopId) as { id: string }[]).map((r) => r.id));

export const setAvailable = (db: DB, shopId: number, itemId: string, available: boolean) =>
  db.prepare('UPDATE menu_items SET available = ? WHERE shop_id = ? AND id = ?').run(available ? 1 : 0, shopId, itemId).changes === 1;

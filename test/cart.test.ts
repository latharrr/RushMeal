import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { buildMenu, unitPrice } from '../src/menu.ts';
import { addLine, removeItem, setQty, priceCart, formatCart, CartError, type Cart } from '../src/cart.ts';
import { seed } from '../src/seed.ts';
import { importMenu, setAvailable, shopMenu, soldOut, type Shop } from '../src/shops.ts';

const db = openDb(':memory:');
seed(db);
const pizza = db.prepare("SELECT * FROM shops WHERE slug = 'demo-pizza'").get() as Shop;
const paratha = db.prepare("SELECT * FROM shops WHERE slug = 'demo-paratha'").get() as Shop;
const menu = shopMenu(db, pizza);

test('menu round-trips through the DB with exact prices, sizes and choices', () => {
  assert.equal(menu.items.size, 7);
  assert.equal(menu.restaurant, 'Demo Pizza Oven');
  const marg = menu.items.get('pizza.margherita')!;
  assert.deepEqual(marg.sizes, ['regular', 'family']);
  assert.equal(unitPrice(marg, 'family'), 250);
  assert.deepEqual(menu.root.children.map((c) => c.id), ['pizza', 'sides', 'drinks']);
  const thali = shopMenu(db, paratha).items.get('thali.dal_makhni_rice_butter_naan_2_roti')!;
  assert.deepEqual(thali.choices, ['Rice', 'Butter Naan', '2 Roti']);
});

test('menus are per shop: one shop never sees another shop items', () => {
  assert.equal(shopMenu(db, paratha).items.has('pizza.margherita'), false);
});

test('re-import keeps sold-out flags for items that still exist', () => {
  setAvailable(db, pizza.id, 'sides.garlic_bread', false);
  importMenu(db, pizza.id, JSON.parse(JSON.stringify({ menu: { sides: [{ name: 'Garlic Bread', price: 95 }] } })));
  assert.ok(soldOut(db, pizza.id).has('sides.garlic_bread'));
  assert.equal(shopMenu(db, pizza).items.size, 1);
  seed(db); // restore
  assert.equal(shopMenu(db, pizza).items.size, 7);
  setAvailable(db, pizza.id, 'sides.garlic_bread', true);
});

test('bad menus are refused', () => {
  assert.throws(() => buildMenu({ menu: { x: [{ name: 'A', price: 0 }] } }));
  assert.throws(() => buildMenu({ menu: { x: [{ name: 'A', price: { regular: 1.5 } }] } }));
  assert.throws(() => buildMenu({ menu: { x: [{ name: '', price: 10 }] } }));
});

test('cart totals are computed from the menu only', () => {
  let cart: Cart = [];
  cart = addLine(menu, cart, { itemId: 'pizza.margherita', size: 'family', choice: null, qty: 2 });
  cart = addLine(menu, cart, { itemId: 'drinks.oreo_shake', size: null, choice: null, qty: 1 });
  cart = addLine(menu, cart, { itemId: 'pizza.margherita', size: 'family', choice: null, qty: 1 });
  const p = priceCart(menu, cart);
  assert.equal(cart.length, 2);
  assert.equal(p.subtotal, 3 * 250 + 110);
  assert.equal(p.total, 860);
  assert.match(formatCart(menu, cart), /3 × Margherita \(Family\) = ₹750[\s\S]*Total: ₹860/);
});

test('cart edits: remove some, set quantity, remove all', () => {
  let cart: Cart = addLine(menu, [], { itemId: 'sides.peri_peri_fries', size: null, choice: null, qty: 4 });
  cart = removeItem(cart, 'sides.peri_peri_fries', null, 1);
  assert.equal(cart[0].qty, 3);
  cart = setQty(menu, cart, 'sides.peri_peri_fries', null, 5);
  assert.equal(priceCart(menu, cart).total, 500);
  assert.deepEqual(removeItem(cart, 'sides.peri_peri_fries'), []);
});

test('cart refuses unknown items, missing sizes and silly quantities', () => {
  assert.throws(() => addLine(menu, [], { itemId: 'pizza.unicorn', size: null, choice: null, qty: 1 }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: 'pizza.margherita', size: null, choice: null, qty: 1 }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: 'pizza.margherita', size: 'huge', choice: null, qty: 1 }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: 'drinks.cold_coffee', size: null, choice: null, qty: 0 }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: 'drinks.cold_coffee', size: null, choice: null, qty: 21 }), CartError);
  assert.throws(() => addLine(menu, [], { itemId: 'drinks.cold_coffee', size: null, choice: null, qty: 1.5 }), CartError);
});

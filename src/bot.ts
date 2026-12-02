// Student WhatsApp flow: shop → menu/cart → name → now or later → confirm → Razorpay link.
// Claude only maps free text to menu ids; code checks every id and computes every price.
import { addLine, removeItem, setQty, priceCart, formatCart, CartError, lineLabel, type Cart, type CartLine } from './cart.ts';
import { getSession, logChat, orderingPaused, saveSession, setStudentName, studentName } from './db.ts';
import { type Menu, type MenuItem, priceLabel, titleCase, menuForModel } from './menu.ts';
import { mentionsMoney, type Parsed } from './nlu.ts';
import { signLink } from './links.ts';
import { alertAdmin, alertShopOrder, clock, studentLink, type Ctx } from './notify.ts';
import {
  activeOrders, attachPaymentLink, createOrder, getOrder, lastPaidOrder, logEvent, orderLines, paymentAttempts, transition,
  STATE_LABEL, UNPAID, type Order, type OrderLine,
} from './orders.ts';
import { createListPresenter, type MenuPresenter } from './presenter.ts';
import { cancelPaid } from './shop-actions.ts';
import { getShop, listShops, openAt, prepMinutes, shopMenu, soldOut, takingOrders, type Shop } from './shops.ts';
import { SCHEDULE_BUFFER_MIN, checkScheduled, earliestScheduled, nowSlot, openSlots, type SlotCheck } from './slots.ts';
import { MIN, fmtTime, istDate, parseTime, slotAtOrAfter } from './time.ts';
import { sendChoices, type Option } from './whatsapp.ts';

export type Inbound = { kind: 'text'; text: string } | { kind: 'reply'; id: string } | { kind: 'other' };

type Step = 'start' | 'ordering' | 'name' | 'mode' | 'block' | 'room' | 'when' | 'confirm' | 'payment';
interface Session {
  step: Step;
  shopId: number | null;
  cart: Cart;
  pending: CartLine[]; // items still waiting for a size or choice
  slot: number | null; // chosen ready slot
  scheduled: boolean; // true = a time the student picked, false = "now"
  orderId: number | null;
  hinglish: boolean;
  humanUntil: number | null;
  stash: string | null; // first message typed before picking a shop
  mode: 'pickup' | 'delivery' | null;
  block: string | null;
  room: number | null;
}
const fresh = (): Session => ({
  step: 'start', shopId: null, cart: [], pending: [], slot: null, scheduled: false, orderId: null, hinglish: false, humanUntil: null, stash: null,
  mode: null, block: null, room: null,
});

// Everything one message needs about the student's current shop.
interface View {
  ctx: Ctx;
  phone: string;
  s: Session;
  shop: Shop;
  menu: Menu;
  out: Set<string>;
  presenter: MenuPresenter;
  now: number;
}

const HUMAN_MS = 30 * 60 * 1000;
const NLU_PER_HOUR = 40;
const nluCalls = new Map<string, number[]>(); // shortcut: in-memory per-process limit, fine for one process
const PAGE = 9; // list rows per page; the 10th is "More"

const CART_BUTTONS: Option[] = [
  { id: 'menu', title: 'Add more' },
  { id: 'checkout', title: 'Checkout' },
  { id: 'clear', title: 'Clear cart' },
];
const SHOPS_BUTTON: Option = { id: 'shops', title: 'See shops' };

export async function handleInbound(ctx: Ctx, phone: string, msg: Inbound): Promise<void> {
  const s: Session = { ...fresh(), ...getSession<Partial<Session>>(ctx.db, phone, {}) };
  try {
    await route(ctx, phone, msg, s, clock(ctx));
  } finally {
    saveSession(ctx.db, phone, s);
  }
}

async function route(ctx: Ctx, phone: string, msg: Inbound, s: Session, now: number) {
  const wa = ctx.wa;
  const text = msg.kind === 'text' ? msg.text.trim().slice(0, 500) : '';
  const id = msg.kind === 'reply' ? msg.id : '';
  const lower = text.toLowerCase();

  // A person is handling this chat: stay quiet unless the student asks for the bot again.
  if (s.humanUntil && now < s.humanUntil) {
    if (!['menu', 'bot', 'order', 'hi', 'shops'].includes(lower) && !id) {
      if (text) logChat(ctx.db, phone, 'in', text, now); // for the admin's chat inbox
      return;
    }
    s.humanUntil = null;
  }
  if (msg.kind === 'other') return wa.sendText(phone, 'Please type your order or tap the buttons. I can only read text and taps here.');

  // Order-level buttons work from any step.
  if (id.startsWith('newlink:')) return newLink(ctx, phone, s, Number(id.slice(8)), now);
  if (id.startsWith('cancelorder:')) return studentCancel(ctx, phone, s, Number(id.slice(12)));
  if (id.startsWith('askcancel:')) return requestCancel(ctx, phone, Number(id.slice(10)), now);
  if (id.startsWith('again:')) return orderAgain(ctx, phone, s, Number(id.slice(6)), now);
  if (id === 'keep') return wa.sendText(phone, 'Okay, your order stands.');
  if (id === 'human' || /^(talk to (a )?(person|human)|human|agent)$/i.test(text)) return handoff(ctx, phone, s, now);
  if (id === 'status' || /^(status|order status|my orders?|where is my order\??)$/i.test(text)) return showStatus(ctx, phone);
  if (/^cancel( (my )?order)?$/i.test(text)) {
    const o = activeOrders(ctx.db, phone)[0];
    if (o) {
      return wa.sendButtons(phone, `Cancel order *${o.number}* (${STATE_LABEL[o.state]})?`, [
        { id: `cancelorder:${o.id}`, title: 'Yes, cancel it' },
        { id: 'keep', title: 'Keep it' },
      ]);
    }
  }

  // RushMeal paused by the admin: existing orders keep working, nothing new starts.
  if (orderingPaused(ctx.db) && s.step !== 'payment') {
    return wa.sendButtons(phone, "RushMeal isn't taking new orders right now. Orders you've already paid for are not affected. Please check back soon.", [
      { id: 'status', title: 'My orders' },
      { id: 'human', title: 'Talk to a person' },
    ]);
  }

  // Unpaid order in progress: keep the student on the payment step.
  if (s.step === 'payment' && s.orderId) {
    const o = getOrder(ctx.db, s.orderId);
    if (o && UNPAID.includes(o.state)) return paymentReminder(ctx, phone, o);
    Object.assign(s, { step: 'ordering', orderId: null });
  }

  // Shop first. Everything else depends on it.
  if (id === 'shops' || /^(shops|change shop)$/i.test(text)) return askShop(ctx, phone, s, 0);
  if (id.startsWith('shops:')) return askShop(ctx, phone, s, Number(id.slice(6)) || 0);
  if (id.startsWith('s:')) return pickShop(ctx, phone, s, Number(id.slice(2)), now);
  if (!s.shopId || s.step === 'start') {
    if (text && !/^(hi+|hello|hey|hlo|menu|start|order)\b/i.test(text)) s.stash = text;
    return askShop(ctx, phone, s, 0);
  }
  const v = view(ctx, phone, s, now);
  if (!v) return askShop(ctx, phone, s, 0);

  // Menu taps
  if (id.startsWith('n:')) {
    const [, nodeId, page] = id.split(':');
    return v.presenter.showNode(phone, nodeId, Number(page) || 0);
  }
  if (id.startsWith('i:')) {
    s.step = 'ordering';
    s.pending = [{ itemId: id.slice(2), size: null, choice: null, qty: 1 }];
    return processPending(v);
  }
  if (id.startsWith('sz:') && s.pending[0]) {
    s.pending[0].size = id.slice(3);
    return processPending(v);
  }
  if (id.startsWith('ch:') && s.pending[0]) {
    s.pending[0].choice = v.menu.items.get(s.pending[0].itemId)?.choices?.[Number(id.slice(3))] ?? null;
    return processPending(v);
  }
  if (id === 'menu' || lower === 'menu') {
    s.step = 'ordering';
    return v.presenter.showRoot(phone);
  }
  if (id === 'repeat') return repeatLast(v);
  if (id === 'cart' || lower === 'cart') return showCart(v);
  if (id === 'clear') {
    Object.assign(s, { cart: [], pending: [], step: 'ordering' });
    return wa.sendButtons(phone, 'Cart cleared.', [{ id: 'menu', title: 'See menu' }]);
  }
  if (id === 'checkout') return startCheckout(v);
  if (id === 'edit') {
    s.step = 'ordering';
    return showCart(v);
  }
  if (id === 'cancel' || /^cancel$/i.test(text)) {
    Object.assign(s, { cart: [], pending: [], step: 'ordering' });
    return wa.sendButtons(phone, 'Okay, cancelled. Nothing was charged.', [{ id: 'menu', title: 'See menu' }, SHOPS_BUTTON]);
  }

  // Checkout steps
  if (s.step === 'name') {
    if (!/^[\p{L} .'-]{1,40}$/u.test(text)) return wa.sendText(phone, 'Please type just your name (letters only, up to 40).');
    setStudentName(ctx.db, phone, text.replace(/\s+/g, ' '));
    return askMode(v);
  }
  if (s.step === 'mode') {
    if (id === 'mode:pickup' && v.shop.pickup_enabled) return (s.mode = 'pickup'), askWhen(v);
    if (id === 'mode:delivery' && v.shop.delivery_enabled) return (s.mode = 'delivery'), askAddress(v);
    if (/^deliver/i.test(text) && v.shop.delivery_enabled) return (s.mode = 'delivery'), askAddress(v);
    if (/^pick/i.test(text) && v.shop.pickup_enabled) return (s.mode = 'pickup'), askWhen(v);
    return askMode(v);
  }
  if (s.step === 'block') {
    if (id === 'addr:same') return askWhen(v);
    if (id === 'addr:new') return askBlock(v);
    const block = parseBlock(JSON.parse(v.shop.delivery_blocks), id.startsWith('block:') ? id.slice(6) : text);
    if (!block) return askBlock(v, true);
    s.block = block;
    s.step = 'room';
    return wa.sendText(phone, `Block ${block}. Room number?`);
  }
  if (s.step === 'room') {
    const room = parseRoom(text);
    if (room === null) return wa.sendText(phone, 'Please send just your room number, like 512.');
    s.room = room;
    ctx.db.prepare('UPDATE students SET block = ?, room = ? WHERE phone = ?').run(s.block, room, phone);
    return askWhen(v);
  }
  if (s.step === 'when') {
    if (id === 'when:now') return chooseNow(v);
    if (id === 'when:later') return askSlot(v, 0);
    if (id.startsWith('slots:')) return askSlot(v, Number(id.slice(6)) || 0);
    if (id.startsWith('slot:')) return chooseSlot(v, Number(id.slice(5)));
    const t = text ? parseTime(text, now) : null;
    if (t !== null) return chooseSlot(v, slotAtOrAfter(t, v.shop.slot_minutes));
    if (/^now$/i.test(text)) return chooseNow(v);
    return askWhen(v);
  }
  if (s.step === 'confirm') {
    if (id === 'confirm') return placeOrder(v);
    return askConfirm(v);
  }

  if (text) return orderText(v, text);
  return v.presenter.showRoot(phone);
}

function view(ctx: Ctx, phone: string, s: Session, now: number): View | null {
  const shop = s.shopId ? getShop(ctx.db, s.shopId) : undefined;
  if (!shop || shop.status === 'killed') {
    Object.assign(s, { shopId: null, cart: [], pending: [], step: 'start' });
    return null;
  }
  const menu = shopMenu(ctx.db, shop);
  const out = soldOut(ctx.db, shop.id);
  return { ctx, phone, s, shop, menu, out, presenter: createListPresenter(ctx.wa, menu, () => out), now };
}

// ---- Shops ----

function shopLine(db: Ctx['db'], shop: Shop, now: number): string {
  if (!takingOrders(shop)) return 'Not taking orders right now';
  if (openAt(shop, now)) return `Open · ready in ~${prepMinutes(shop)} min`;
  return openSlots(db, shop, now, 1).length ? `Closed now · order for later today` : `Closed for today`;
}

function askShop(ctx: Ctx, phone: string, s: Session, page: number) {
  s.step = 'start';
  const now = clock(ctx);
  const shops = listShops(ctx.db);
  if (!shops.length) return ctx.wa.sendText(phone, 'No shops are taking orders on RushMeal right now. Please check back soon.');
  const rows: Option[] = shops.map((sh) => ({ id: `s:${sh.id}`, title: sh.name, description: shopLine(ctx.db, sh, now) }));
  const paged = rows.length <= 10 ? rows : rows.slice(page * PAGE, page * PAGE + PAGE);
  if (rows.length > 10 && rows.length > (page + 1) * PAGE) paged.push({ id: `shops:${page + 1}`, title: 'More shops…' });
  return ctx.wa.sendList(phone, 'Hi! 👋 Order from LPU food shops, pay here, and pick up without the queue.\nWhich shop?', 'Choose shop', [{ title: 'Shops', rows: paged }]);
}

async function pickShop(ctx: Ctx, phone: string, s: Session, shopId: number, now: number) {
  const shop = getShop(ctx.db, shopId);
  if (!shop || shop.status === 'killed') return askShop(ctx, phone, s, 0);
  if (!takingOrders(shop)) return ctx.wa.sendButtons(phone, `${shop.name} isn't taking orders right now.`, [SHOPS_BUTTON]);
  if (!openAt(shop, now) && !openSlots(ctx.db, shop, now, 1).length) {
    return ctx.wa.sendButtons(phone, `${shop.name} is closed for today. Hours: ${shop.open_hours}.`, [SHOPS_BUTTON]);
  }
  if (s.shopId !== shop.id) Object.assign(s, { cart: [], pending: [], slot: null });
  Object.assign(s, { shopId: shop.id, step: 'ordering' });
  const v = view(ctx, phone, s, now)!;
  const stash = s.stash;
  s.stash = null;
  if (stash) return orderText(v, stash);
  const closedNote = openAt(shop, now) ? '' : ' (closed now, you can order for later today)';
  const last = lastPaidOrder(ctx.db, phone, shop.id);
  if (last) {
    const lines = orderLines(ctx.db, last.id).map((l) => `${l.qty}× ${l.label}`).join(', ');
    return ctx.wa.sendButtons(phone, `${shop.name}${closedNote}. Welcome back!\nLast time: ${lines}`, [
      { id: 'repeat', title: 'Same as last time' },
      { id: 'menu', title: 'See menu' },
    ]);
  }
  return v.presenter.showRoot(phone, `${shop.name}${closedNote}: pick a category, or just type your order.`);
}

// ---- Cart ----

function refill(v: View, lines: Pick<OrderLine, 'item_id' | 'size' | 'choice' | 'qty'>[]): string[] {
  const missing: string[] = [];
  let cart: Cart = [];
  for (const l of lines) {
    const item = v.menu.items.get(l.item_id);
    if (!item || v.out.has(l.item_id)) {
      missing.push(item?.name ?? 'an item no longer on the menu');
      continue;
    }
    try {
      cart = addLine(v.menu, cart, { itemId: l.item_id, size: l.size, choice: l.choice, qty: l.qty });
    } catch {
      missing.push(item.name);
    }
  }
  Object.assign(v.s, { cart, pending: [], step: 'ordering' });
  return missing;
}

function repeatLast(v: View) {
  const last = lastPaidOrder(v.ctx.db, v.phone, v.shop.id);
  if (!last) return v.presenter.showRoot(v.phone, "I couldn't find a past order here. Pick from the menu.");
  const missing = refill(v, orderLines(v.ctx.db, last.id));
  return showCart(v, missing.length ? `Not available now: ${missing.join(', ')}.` : '');
}

async function orderAgain(ctx: Ctx, phone: string, s: Session, orderId: number, now: number) {
  const o = getOrder(ctx.db, orderId);
  if (!o || o.phone !== phone) return ctx.wa.sendText(phone, 'I could not find that order.');
  if (o.state === 'expired') transition(ctx.db, o.id, 'cancelled', 'student', { cancel_reason: 'payment expired' });
  if (s.shopId !== o.shop_id) Object.assign(s, { cart: [], pending: [], slot: null });
  s.shopId = o.shop_id;
  const v = view(ctx, phone, s, now);
  if (!v) return askShop(ctx, phone, s, 0);
  const missing = refill(v, orderLines(ctx.db, o.id));
  return showCart(v, missing.length ? `Not available now: ${missing.join(', ')}. Pick something else from the menu.` : 'Here is your order again. Change it or check out.');
}

async function handoff(ctx: Ctx, phone: string, s: Session, now: number) {
  s.humanUntil = now + HUMAN_MS;
  logChat(ctx.db, phone, 'in', '(asked to talk to a person)', now);
  await alertAdmin(ctx, `Student +${phone} wants to talk to a person.`);
  return ctx.wa.sendText(phone, 'Sure, someone from RushMeal will reply here shortly. Type "menu" any time to order with me again.');
}

function showStatus(ctx: Ctx, phone: string) {
  const list = activeOrders(ctx.db, phone);
  const link = studentLink(ctx, phone);
  const all = link ? `\n\nAll your orders, live: ${link}` : '';
  if (!list.length) return ctx.wa.sendButtons(phone, `You have no orders in progress.${all}`, [SHOPS_BUTTON]);
  const lines = list.map((o) => {
    const shop = getShop(ctx.db, o.shop_id)!;
    const when = o.state === 'preparing' && o.ready_by ? `, ready ~${fmtTime(o.ready_by)}` : o.scheduled_for ? `, for ${fmtTime(o.scheduled_for)}` : '';
    return `*${o.number}* at ${shop.name}: ${STATE_LABEL[o.state]}${when}${o.pickup_code ? `. Code *${o.pickup_code}*` : ''}`;
  });
  return ctx.wa.sendText(phone, lines.join('\n') + all);
}

// Free text: Claude maps it to menu ids; everything is validated against the shop's menu.
async function orderText(v: View, text: string) {
  const { ctx, phone, s } = v;
  const wa = ctx.wa;
  // Typed answer to a pending size/choice question ("family", "rice")
  const p = s.pending[0];
  if (p) {
    const item = v.menu.items.get(p.itemId);
    const lower = text.toLowerCase();
    const size = !p.size && item?.sizes?.find((z) => z.startsWith(lower) || lower.includes(z));
    const choice = p.size || !item?.sizes ? !p.choice && item?.choices?.find((c) => c.toLowerCase() === lower) : null;
    if (size) return (p.size = size), processPending(v);
    if (choice) return (p.choice = choice), processPending(v);
    s.pending = [];
  }

  const calls = (nluCalls.get(phone) ?? []).filter((t) => v.now - t < 3600_000);
  if (calls.length >= NLU_PER_HOUR) return wa.sendText(phone, 'Please use the menu buttons for now 🙏');
  nluCalls.set(phone, [...calls, v.now]);

  const parsed = await ctx.nlu({
    text,
    shop: v.shop.name,
    cart: s.cart.length ? formatCartNoPrices(v.menu, s.cart) : '(empty)',
    menu: menuForModel(v.menu, v.out),
  });
  if (!parsed) return wa.sendButtons(phone, "Sorry, I didn't get that. Tap the menu, or type like \"2 aloo paratha\".", [{ id: 'menu', title: 'See menu' }]);
  s.hinglish = parsed.hinglish;
  const safe = (t: string | null) => (t && !mentionsMoney(t) ? t.slice(0, 300) : null);

  switch (parsed.intent) {
    case 'greeting':
      return v.presenter.showRoot(phone, safe(parsed.reply) ?? `Hi! What would you like from ${v.shop.name}?`);
    case 'menu':
      return v.presenter.showRoot(phone);
    case 'show_cart':
      return showCart(v);
    case 'checkout':
      return startCheckout(v);
    case 'clear_cart':
      s.cart = [];
      return wa.sendButtons(phone, 'Cart cleared.', [{ id: 'menu', title: 'See menu' }]);
    case 'human':
      return handoff(ctx, phone, s, v.now);
    case 'repeat':
      return repeatLast(v);
    case 'status':
      return showStatus(ctx, phone);
    case 'price':
    case 'question': {
      const items = parsed.item_ids.map((i) => v.menu.items.get(i)).filter((i): i is MenuItem => !!i).slice(0, 8);
      const prices = items.map((i) => `${i.name}: ${priceLabel(i)}${v.out.has(i.id) ? ' (sold out)' : ''}`);
      const body = [safe(parsed.reply), ...prices].filter(Boolean).join('\n') || 'You can see everything in the menu.';
      return wa.sendButtons(phone, body, [{ id: 'menu', title: 'See menu' }, { id: 'cart', title: 'My cart' }]);
    }
    case 'cart':
      return applyOps(v, parsed);
    default:
      return wa.sendButtons(phone, safe(parsed.reply) ?? `I can help you order from ${v.shop.name}. What would you like?`, [{ id: 'menu', title: 'See menu' }, SHOPS_BUTTON]);
  }
}

async function applyOps(v: View, parsed: Parsed) {
  const { s } = v;
  const notes: string[] = [];
  const pending: CartLine[] = [];
  for (const op of parsed.ops.slice(0, 15)) {
    const item = v.menu.items.get(op.item_id);
    if (!item) continue; // model gave an id that is not on the menu: drop it
    if (op.action === 'add') {
      if (v.out.has(item.id)) {
        notes.push(`Sorry, ${item.name} is sold out.`);
        continue;
      }
      pending.push({
        itemId: item.id,
        size: op.size && item.sizes?.includes(op.size) ? op.size : null,
        choice: op.choice && item.choices?.includes(op.choice) ? op.choice : null,
        qty: Math.min(Math.max(op.qty || 1, 1), 20),
      });
      continue;
    }
    const size = op.size && item.sizes?.includes(op.size) ? op.size : null;
    try {
      s.cart = op.action === 'remove' ? removeItem(s.cart, item.id, size, op.qty > 0 ? op.qty : undefined) : setQty(v.menu, s.cart, item.id, size, op.qty);
      notes.push(op.action === 'remove' ? `Removed ${item.name}.` : `${item.name} set to ${op.qty}.`);
    } catch (err) {
      notes.push(err instanceof CartError ? err.message : `Could not change ${item.name}.`);
    }
  }
  if (parsed.clarify && !mentionsMoney(parsed.clarify)) notes.push(parsed.clarify.slice(0, 300));
  if (!pending.length && !parsed.ops.length && !notes.length) notes.push("I couldn't find that on the menu. Tap the menu to browse.");
  s.pending = pending;
  return processPending(v, [], notes);
}

// Add pending items one by one, stopping to ask for a size or choice where needed.
async function processPending(v: View, added: string[] = [], notes: string[] = []) {
  const { s, menu, phone } = v;
  while (s.pending.length) {
    const p = s.pending[0];
    const item = menu.items.get(p.itemId);
    if (!item || v.out.has(p.itemId)) {
      notes.push(item ? `Sorry, ${item.name} is sold out.` : 'That item is not on the menu any more.');
      s.pending.shift();
      continue;
    }
    const lead = () => [...notes, ...(added.length ? [`Added ${added.join(', ')}.`] : [])].join('\n');
    if (item.sizes && !p.size) {
      const opts = item.sizes.map((z) => ({ id: `sz:${z}`, title: `${titleCase(z)} ₹${(item.price as Record<string, number>)[z]}` }));
      return sendChoices(v.ctx.wa, phone, `${lead() ? `${lead()}\n\n` : ''}${p.qty} × ${item.name}: which size?`, opts);
    }
    if (item.choices && !p.choice) {
      const opts = item.choices.map((c, i) => ({ id: `ch:${i}`, title: c }));
      return sendChoices(v.ctx.wa, phone, `${lead() ? `${lead()}\n\n` : ''}${p.qty} × ${item.name}: which one would you like?`, opts);
    }
    try {
      s.cart = addLine(menu, s.cart, p);
      added.push(`${p.qty} × ${lineLabel(menu, p)}`);
    } catch (err) {
      notes.push(err instanceof CartError ? err.message : `Could not add ${item.name}.`);
    }
    s.pending.shift();
  }
  return showCart(v, [...notes, ...(added.length ? [`Added ${added.join(', ')} ✅`] : [])].join('\n'));
}

const formatCartNoPrices = (menu: Menu, cart: Cart) =>
  cart.map((l) => `${l.qty} × ${lineLabel(menu, l)} [id ${l.itemId}${l.size ? `, size ${l.size}` : ''}]`).join('\n');

function showCart(v: View, head = '') {
  if (!v.s.cart.length) return v.ctx.wa.sendButtons(v.phone, `${head ? `${head}\n\n` : ''}Your cart is empty.`, [{ id: 'menu', title: 'See menu' }]);
  return v.ctx.wa.sendButtons(v.phone, `${head ? `${head}\n\n` : ''}${formatCart(v.menu, v.s.cart)}`, CART_BUTTONS);
}

// Items that sold out since they were added are dropped before money is asked for.
function dropSoldOut(v: View): string[] {
  const gone = v.s.cart.filter((l) => v.out.has(l.itemId) || !v.menu.items.has(l.itemId)).map((l) => v.menu.items.get(l.itemId)?.name ?? 'an item');
  v.s.cart = v.s.cart.filter((l) => !v.out.has(l.itemId) && v.menu.items.has(l.itemId));
  return gone;
}

// ---- Checkout ----

function startCheckout(v: View) {
  const gone = dropSoldOut(v);
  const note = gone.length ? `Sorry, ${gone.join(', ')} just sold out and was removed.` : '';
  if (!v.s.cart.length) return showCart(v, note);
  if (!studentName(v.ctx.db, v.phone)) {
    v.s.step = 'name';
    return v.ctx.wa.sendText(v.phone, `${note ? `${note}\n\n` : ''}${formatCart(v.menu, v.s.cart)}\n\nWhat name should the shop call out?`);
  }
  return askMode(v, note);
}

// Pickup or delivery, when the shop does delivery. Delivery-only shops go straight to the address.
function askMode(v: View, note = '') {
  const { shop, s } = v;
  if (!shop.delivery_enabled) return (s.mode = 'pickup'), askWhen(v, note);
  if (!shop.pickup_enabled) return (s.mode = 'delivery'), askAddress(v);
  s.step = 'mode';
  return v.ctx.wa.sendButtons(v.phone, `${note ? `${note}\n\n` : ''}Pick it up from ${shop.name}, or have it delivered${shop.delivery_area ? ` (${shop.delivery_area})` : ''}?`, [
    { id: 'mode:pickup', title: 'Pickup' },
    { id: 'mode:delivery', title: shop.delivery_fee ? `Delivery ₹${shop.delivery_fee}` : 'Delivery (free)' },
    { id: 'edit', title: 'Edit order' },
  ]);
}

// Last address if it still fits this shop's blocks, else ask.
function askAddress(v: View) {
  const { ctx, phone, s, shop } = v;
  const saved = ctx.db.prepare('SELECT block, room FROM students WHERE phone = ?').get(phone) as { block: string | null; room: number | null } | undefined;
  if (saved?.block && saved.room && parseBlock(JSON.parse(shop.delivery_blocks), saved.block)) {
    Object.assign(s, { step: 'block', block: saved.block, room: saved.room });
    return ctx.wa.sendButtons(phone, `Deliver to Block ${saved.block}, Room ${saved.room}?`, [
      { id: 'addr:same', title: 'Yes' },
      { id: 'addr:new', title: 'Different room' },
    ]);
  }
  return askBlock(v);
}

function askBlock(v: View, retry = false) {
  const { ctx, phone, s, shop } = v;
  Object.assign(s, { step: 'block', block: null, room: null });
  const blocks = JSON.parse(shop.delivery_blocks) as string[];
  const lead = `${retry ? `Sorry, ${shop.name} doesn't deliver there. ` : shop.delivery_area ? `${shop.name} delivers to ${shop.delivery_area}. ` : ''}Which block are you in?`;
  if (blocks.length && blocks.length <= 10) return sendChoices(ctx.wa, phone, lead, blocks.map((b) => ({ id: `block:${b}`, title: `Block ${b}` })));
  return ctx.wa.sendText(phone, `${lead}${blocks.length ? ` (${blocks.join(', ')})` : ' Like BH4 or 25.'}`);
}

// Known blocks: must be one of them. Otherwise 1-5 letters, digits or dashes, uppercased.
export function parseBlock(blocks: string[], input: string): string | null {
  const v = input.trim().toUpperCase().replace(/^BLOCK\s*/, '').replace(/\s+/g, '');
  if (blocks.length) return blocks.find((b) => b.toUpperCase().replace(/\s+/g, '') === v) ?? null;
  return /^[A-Z0-9-]{1,5}$/.test(v) ? v : null;
}
// A room number: digits only, 1 to 4 of them.
export function parseRoom(input: string): number | null {
  const v = input.trim().replace(/^room\s*/i, '');
  return /^\d{1,4}$/.test(v) && Number(v) > 0 ? Number(v) : null;
}

function askWhen(v: View, note = '') {
  const { ctx, phone, s, shop, now } = v;
  s.step = 'when';
  const ns = nowSlot(ctx.db, shop, now);
  const later = openSlots(ctx.db, shop, now, 1).length > 0;
  const head = note ? `${note}\n\n` : '';
  if (ns && !ns.full) {
    return ctx.wa.sendButtons(phone, `${head}${formatCart(v.menu, s.cart)}\n\nWhen do you want it ready?`, [
      { id: 'when:now', title: `Now (~${prepMinutes(shop)} min)` },
      ...(later ? [{ id: 'when:later', title: 'Schedule for later' }] : []),
      { id: 'edit', title: 'Edit order' },
    ]);
  }
  if (later) return askSlot(v, 0, `${head}${ns ? `${shop.name} is full for the next few minutes.` : `${shop.name} is closed right now.`} `);
  return ctx.wa.sendButtons(phone, `${head}Sorry, ${shop.name} has no pickup times left today.`, [SHOPS_BUTTON]);
}

function askSlot(v: View, page: number, lead = '') {
  const { ctx, phone, s, shop, now } = v;
  s.step = 'when';
  const slots = openSlots(ctx.db, shop, now);
  if (!slots.length) return ctx.wa.sendButtons(phone, `${lead}Sorry, ${shop.name} has no pickup times left today.`, [SHOPS_BUTTON]);
  const start = Math.min(page * PAGE, Math.max(0, slots.length - 1));
  const rows: Option[] = slots.slice(start, start + PAGE).map((t) => ({ id: `slot:${t}`, title: fmtTime(t) }));
  if (slots.length > start + PAGE) rows.push({ id: `slots:${page + 1}`, title: 'Later times…' });
  return ctx.wa.sendList(phone, `${lead}When should it be ready? Pick a time, or type one like "1:30 pm".`, 'Pick a time', [{ title: 'Ready at', rows }]);
}

function chooseNow(v: View) {
  const ns = nowSlot(v.ctx.db, v.shop, v.now);
  if (!ns || ns.full) return askWhen(v);
  Object.assign(v.s, { slot: ns.slot, scheduled: false });
  return askConfirm(v);
}

const slotProblem = (v: View, c: SlotCheck): string =>
  ({
    ok: '',
    paused: `${v.shop.name} isn't taking orders right now.`,
    too_soon: `The earliest ready time is ${fmtTime(slotAtOrAfter(earliestScheduled(v.shop, v.now), v.shop.slot_minutes))}.`,
    other_day: 'Orders are for today only.',
    closed: `${v.shop.name} is closed then (hours ${v.shop.open_hours}).`,
    full: 'That time is fully booked.',
    bad: 'Please pick a time from the list.',
  })[c];

function chooseSlot(v: View, slot: number) {
  const c = checkScheduled(v.ctx.db, v.shop, slot, v.now);
  if (c !== 'ok') return askSlot(v, 0, `${slotProblem(v, c)} `);
  Object.assign(v.s, { slot, scheduled: true });
  return askConfirm(v);
}

function askConfirm(v: View) {
  const { s, shop } = v;
  if (s.slot === null || !s.cart.length) return startCheckout(v);
  s.step = 'confirm';
  const when = s.scheduled ? `Ready at *${fmtTime(s.slot)}*` : `Ready in ~${prepMinutes(shop)} min`;
  const delivery = s.mode === 'delivery';
  const where = delivery ? `Delivery to Block ${s.block}, Room ${s.room}` : 'Pickup';
  return v.ctx.wa.sendButtons(
    v.phone,
    `Please check your order:\n\n${shop.name} · ${where}\n${when}${delivery ? ', then delivered' : ''}\nName: ${studentName(v.ctx.db, v.phone)}\n\n${formatCart(v.menu, s.cart, delivery ? shop.delivery_fee : 0)}\n\nConfirm and pay?`,
    [{ id: 'confirm', title: 'Confirm & pay' }, { id: 'edit', title: 'Edit order' }, { id: 'cancel', title: 'Cancel' }],
  );
}

async function placeOrder(v: View) {
  const { ctx, phone, s, shop, now } = v;
  const gone = dropSoldOut(v);
  if (gone.length) return showCart(v, `Sorry, ${gone.join(', ')} just sold out and was removed. Please check your cart.`);
  const name = studentName(ctx.db, phone);
  if (!s.cart.length || !name) return startCheckout(v);

  // Re-check the time: minutes have passed since it was chosen.
  let slot: number;
  let scheduledFor: number | null = null;
  let visibleAt = now;
  if (s.scheduled && s.slot !== null) {
    const c = checkScheduled(ctx.db, shop, s.slot, now);
    if (c !== 'ok' && c !== 'full') return askSlot(v, 0, `${slotProblem(v, c)} `);
    slot = scheduledFor = s.slot;
    visibleAt = Math.max(now, slot - (prepMinutes(shop) + SCHEDULE_BUFFER_MIN) * MIN);
  } else {
    const ns = nowSlot(ctx.db, shop, now);
    if (!ns) return askWhen(v);
    slot = ns.slot;
  }

  // The shop may have changed its delivery settings since.
  const delivery = s.mode === 'delivery';
  if (delivery ? !shop.delivery_enabled || !s.block || !s.room : !shop.pickup_enabled) return askMode(v);
  const priced = priceCart(v.menu, s.cart, delivery ? shop.delivery_fee : 0);
  const order = createOrder(ctx.db, {
    type: delivery ? 'delivery' : 'pickup', block: delivery ? s.block : null, room: delivery ? s.room : null, deliveryFee: priced.deliveryFee,
    shopId: shop.id, phone, name, scheduledFor, slotStart: slot, visibleAt, serviceDate: istDate(slot), now,
    lines: priced.lines.map((l) => ({ item_id: l.itemId, label: l.label, size: l.size, choice: l.choice, qty: l.qty, unit: l.unit, amount: l.amount })),
    subtotal: priced.subtotal, total: priced.total,
  });
  if (!order) return askWhen(v, 'Sorry, that time just filled up.');
  Object.assign(s, { cart: [], pending: [], step: 'payment', orderId: order.id, slot: null });
  return sendPaymentLink(ctx, phone, order, now);
}

async function sendPaymentLink(ctx: Ctx, phone: string, order: Order, now: number) {
  const shop = getShop(ctx.db, order.shop_id)!;
  try {
    const link = await ctx.payments.createLink({
      amountPaise: order.total * 100,
      referenceId: `${order.number}-${paymentAttempts(ctx.db, order.id) + 1}`,
      description: `RushMeal ${order.number} · ${shop.name}`,
      name: order.name,
      phone,
      expireBy: Math.floor(now / 1000) + ctx.linkMinutes * 60,
      orderId: order.id,
    });
    const payUrl = ctx.appUrl && ctx.linkSecret ? `${ctx.appUrl}/pay/${signLink(ctx.linkSecret, 'pay', order.id, now, ctx.linkMinutes * MIN)}` : link.url;
    const updated = attachPaymentLink(ctx.db, order.id, { id: link.id, url: payUrl, amountPaise: order.total * 100, expiresAt: now + ctx.linkMinutes * MIN });
    if (!updated) throw new Error(`order ${order.number} not in a payable state`);
    return ctx.wa.sendButtons(phone, `Order *${order.number}* placed. Pay *₹${order.total}* here (valid ${ctx.linkMinutes} min):\n${payUrl}\n\nThe shop gets your order as soon as payment is confirmed.`, [
      { id: `cancelorder:${order.id}`, title: 'Cancel order' },
    ]);
  } catch (err) {
    logEvent(ctx.db, order.id, 'link_failed', { error: String(err) });
    return ctx.wa.sendButtons(phone, "Sorry, I couldn't create the payment link. Please try again.", [
      { id: `newlink:${order.id}`, title: 'Try again' },
      { id: `cancelorder:${order.id}`, title: 'Cancel order' },
    ]);
  }
}

function paymentReminder(ctx: Ctx, phone: string, o: Order) {
  if (o.state === 'awaiting_payment' && o.payment_link_url) {
    return ctx.wa.sendButtons(phone, `Order *${o.number}* is waiting for payment of *₹${o.total}*:\n${o.payment_link_url}\n\nI'll confirm here as soon as it's paid.`, [
      { id: `cancelorder:${o.id}`, title: 'Cancel order' },
      { id: 'human', title: 'Talk to a person' },
    ]);
  }
  return ctx.wa.sendButtons(phone, `Order *${o.number}* (₹${o.total}) is not paid yet.`, [
    { id: `newlink:${o.id}`, title: 'New payment link' },
    { id: `cancelorder:${o.id}`, title: 'Cancel order' },
  ]);
}

// placed (link creation failed): retry the link on the same order, which still holds its slot.
// expired: the slot was released, so start a fresh order from the same items (re-checks the time).
async function newLink(ctx: Ctx, phone: string, s: Session, orderId: number, now: number) {
  const o = getOrder(ctx.db, orderId);
  if (!o || o.phone !== phone) return ctx.wa.sendText(phone, 'I could not find that order.');
  if (o.state === 'awaiting_payment') return paymentReminder(ctx, phone, o);
  if (o.state === 'placed') {
    Object.assign(s, { step: 'payment', orderId: o.id });
    return sendPaymentLink(ctx, phone, o, now);
  }
  if (o.state === 'expired') {
    if (s.orderId === o.id) Object.assign(s, { step: 'ordering', orderId: null });
    return orderAgain(ctx, phone, s, o.id, now);
  }
  return ctx.wa.sendText(phone, `Order *${o.number}* is ${STATE_LABEL[o.state]}.`);
}

// Stop an unpaid link from being paid after cancel. If this fails, a late payment is auto-refunded.
async function cancelLink(ctx: Ctx, o: Order) {
  if (o.state !== 'awaiting_payment' || !o.payment_link_id) return;
  await ctx.payments.cancelLink(o.payment_link_id).catch((err) => logEvent(ctx.db, o.id, 'link_cancel_failed', { error: String(err) }));
}

// Before the shop accepts: instant (refund if paid). After: a request the shop approves or rejects.
async function studentCancel(ctx: Ctx, phone: string, s: Session, orderId: number) {
  const o = getOrder(ctx.db, orderId);
  if (!o || o.phone !== phone) return ctx.wa.sendText(phone, 'I could not find that order.');
  if (UNPAID.includes(o.state)) {
    if (!transition(ctx.db, o.id, 'cancelled', 'student', { cancel_reason: 'Cancelled by you' })) return ctx.wa.sendText(phone, `Order *${o.number}* can't be cancelled now.`);
    if (s.orderId === o.id) Object.assign(s, { step: 'ordering', orderId: null });
    await cancelLink(ctx, o);
    return ctx.wa.sendButtons(phone, `Order *${o.number}* cancelled. Nothing was charged.`, [{ id: `again:${o.id}`, title: 'Order again' }, SHOPS_BUTTON]);
  }
  if (o.state === 'paid') {
    const res = await cancelPaid(ctx, o, 'Cancelled by you', 'student');
    if (!res.ok) return ctx.wa.sendText(phone, `${getShop(ctx.db, o.shop_id)!.name} just accepted *${o.number}*. Tap cancel again to ask them to cancel it.`);
    return;
  }
  if ((o.state === 'accepted' || o.state === 'preparing') && o.type === 'delivery') {
    return ctx.wa.sendText(phone, `${getShop(ctx.db, o.shop_id)!.name} has already started on *${o.number}* and a rider is lined up, so delivery orders can't be cancelled now. Need help? Type "talk to a person".`);
  }
  if (o.state === 'accepted' || o.state === 'preparing') {
    if (o.cancel_requested_at) return ctx.wa.sendText(phone, `You've already asked the shop to cancel *${o.number}*. I'll tell you what they say.`);
    return ctx.wa.sendButtons(phone, `The shop has already started on *${o.number}*. Ask them to cancel it? They decide, and if they agree you get a full refund.`, [
      { id: `askcancel:${o.id}`, title: 'Ask shop to cancel' },
      { id: 'keep', title: 'Keep my order' },
    ]);
  }
  return ctx.wa.sendText(phone, `Order *${o.number}* is ${STATE_LABEL[o.state]}, so it can't be cancelled.`);
}

async function requestCancel(ctx: Ctx, phone: string, orderId: number, now: number) {
  const o = getOrder(ctx.db, orderId);
  if (!o || o.phone !== phone) return ctx.wa.sendText(phone, 'I could not find that order.');
  if (o.state === 'paid') return studentCancel(ctx, phone, fresh(), o.id);
  if ((o.state !== 'accepted' && o.state !== 'preparing') || o.type === 'delivery') return ctx.wa.sendText(phone, `Order *${o.number}* is ${STATE_LABEL[o.state]}, so it can't be cancelled.`);
  const asked = ctx.db.prepare("UPDATE orders SET cancel_requested_at = ?, updated_at = ? WHERE id = ? AND cancel_requested_at IS NULL AND state IN ('accepted','preparing')").run(now, now, o.id).changes === 1;
  if (asked) {
    logEvent(ctx.db, o.id, 'cancel_requested', { by: 'student' });
    await alertShopOrder(ctx, getOrder(ctx.db, o.id)!, 'Cancel request');
  }
  return ctx.wa.sendText(phone, `Asked ${getShop(ctx.db, o.shop_id)!.name} to cancel *${o.number}*. I'll tell you what they say. Until then, the order stands.`);
}

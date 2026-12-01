# RushMeal: Milestone 1 plan

Status: **draft for review**. Nothing gets built until you approve it. Sources read: `~/oven-xpress-ai` at 6373447 (70 tests pass) and `latharrr/lathar-labs-whatsapp-console` (the live router).

## 1. What I found

**oven-express-ai** is a single-outlet bot: Node 24 TypeScript (run directly, no build step), Fastify, better-sqlite3, Razorpay Payment Links, Claude Haiku parser, owner `/admin` page. About 1,900 lines of src and 70 tests (the brief says 38; it has grown since).

**The router** is the live `lathar-labs-whatsapp-console`. It owns the Lathar Labs Meta app webhook (`wa.deepanshulathar.com/webhook/meta`) and forwards **every** event to wa-relay (the receptionist brain). **It does not check `phone_number_id`.** If the RushMeal number sits in the same WhatsApp Business Account (WABA) or Meta app, the receptionist would receive and answer student messages.

**So RushMeal does not plug into the router.** RushMeal gets:

- its own WABA (under the Lathar Labs business portfolio)
- its own Meta app
- its own webhook URL on its own subdomain

The console, wa-relay and Oven Xpress stay untouched. RushMeal also drops any event whose `phone_number_id` isn't its own, as Oven Xpress already does.

## 2. Isolation

| | Oven Xpress (untouched) | RushMeal |
|---|---|---|
| Repo | `~/oven-xpress-ai` | `~/RushMeal` → github.com/latharrr/RushMeal |
| DB | `data/oven.db` | `data/rushmeal.db` (own file, WAL) |
| Port | 3000 | 3150 |
| Env | its own `.env` | its own `.env`, every key prefixed the same way, nothing shared |
| WhatsApp | Lathar Labs app | new RushMeal app + WABA + number |
| Razorpay | its keys | separate keys or the same account; webhook URL is RushMeal's own |

Code is **copied in and adapted**, not shared as a package. A change in RushMeal can never break Oven Xpress.

## 3. Reuse map

| oven-xpress-ai file | Decision | Notes |
|---|---|---|
| `signature.ts` | **Reuse as is** | Meta + Razorpay HMAC, constant time |
| `hours.ts` | **Reuse as is** | Open-hours spec, now per shop |
| `auth.ts` (scrypt, signed cookie) | **Reuse + extend** | Token carries role + user id; add a `sessions` table so kill switch / logout revokes |
| `whatsapp.ts` | **Reuse** | Drop `lookupPayment` (in-chat pay not in v1); add template buttons |
| `razorpay.ts` | **Reuse + extend** | Add `refund(paymentId, paise, notes)` and `fetchPayment` |
| `cart.ts` | **Reuse as is** | Cart holds ids only; code prices everything. Cart is per shop |
| `menu.ts` | **Refactor** | Same `Menu` type, but built from DB rows instead of one JSON file. `buildMenu` stays as the JSON importer |
| `presenter.ts` | **Reuse** | 9 rows + "More" paging; also used for the shop picker |
| `nlu.ts` | **Reuse + small refactor** | Shop name in prompt instead of "Oven Xpress"; add `same_as_last`, `schedule`, `cancel` intents. Still: ids + qty only, money-mention filter kept |
| `orders.ts` | **Refactor** | New states (see 5), `shop_id`, slot, pickup code, `ready_by`. `transition()` guarded-move pattern and `applyPaymentEvent()` idempotency kept line for line |
| `db.ts` | **Rewrite schema** | Same helpers (`claimEvent`, sessions) |
| `notify.ts` | **Refactor** | Per-shop owner phone, student copy, ready/leave-now alerts, template fallback outside 24 h |
| `owner.ts` | **Refactor → `shop-actions.ts`** | One `applyShopAction()` called by dashboard and WhatsApp buttons alike (same pattern) |
| `bot.ts` (555 lines) | **Refactor heavily** | Same step machine; add shop picker, Now/Schedule step, slot check, same-as-last, edit/cancel rules. Block/room parsing kept for delivery |
| `server.ts` | **Reuse skeleton** | Raw-body JSON parser, per-phone queue, webhook routes, sweeper |
| `dashboard.ts` + `public/admin.*` | **Replace** | New shop dashboard (mobile first), super admin, rider page, student site |
| `wapay.ts` (in-chat WhatsApp Pay) | **Leave out of v1** | Brief asks for payment links. Easy to port later |

**New code:**

- slots/capacity
- pickup codes
- timers worker (leave-now, overdue, uncollected, rider no-response)
- refunds
- ledger + payouts + CSV
- riders + deliveries
- shop onboarding import (JSON/CSV)
- audit log
- TOTP for admin (node:crypto, no new dependency)
- student site
- fake WhatsApp + fake Razorpay for the lifecycle test

**No new runtime dependencies planned.** Dashboards are plain HTML/JS like today. They poll every 4 s (fine for 60 shops, works on flaky campus wifi) rather than adding websockets.

## 4. Data model (SQLite)

Money rule: menu prices and order totals are whole rupees (as menus are). Anything that touches Razorpay or the ledger is integer **paise**, in columns ending in `_paise`.

```
shops            id, slug, name, owner_name, owner_phone, status(active|paused|killed),
                 pickup_enabled, delivery_enabled, delivery_fee, delivery_area,
                 open_hours, prep_presets_json ("[5,10,15]"), default_prep_min,
                 busy_extra_min, slot_minutes, slot_capacity, schedule_lead_min,
                 fee_mode(none|monthly|percent), fee_value, fee_free_until,
                 created_at
shop_users       id, shop_id, phone, name, password_hash, role(owner|staff), active
menu_categories  id, shop_id, parent_id, title, sort
menu_items       id, shop_id, category_id, name, price_json (number or {size:price}),
                 choices_json, available, image, sort
students         phone PK, name, hostel, last_inbound_at, session_json, human_until
orders           id, number (RM1001…), shop_id, phone, name,
                 type(pickup|delivery), block, room,
                 state, scheduled_for, slot_start, visible_at, ready_by,
                 pickup_code, service_date (IST yyyy-mm-dd),
                 subtotal, delivery_fee, total,
                 payment_link_id, payment_link_url, expires_at, paid_at, payment_id,
                 cancel_reason, cancel_requested_at, leave_sent_at, ready_at,
                 collected_at, overdue_alerted_at, created_at, updated_at
                 UNIQUE(shop_id, service_date, pickup_code)
order_items      id, order_id, item_id, label, size, choice, qty, unit, amount  (snapshot)
payment_links    id, order_id, amount_paise, created_at          (every link ever issued)
refunds          id, order_id, payment_id, amount_paise, reason, status(queued|sent|processed|failed),
                 razorpay_refund_id, requested_by, created_at, updated_at
slot_caps        shop_id, slot_start, capacity                    (overrides only)
riders           id, shop_id, name, phone, active
deliveries       id, order_id, rider_id, assigned_at, pinged_at, reminded_at,
                 owner_alerted_at, left_at, delivered_at, failed_reason
ledger_entries   id, shop_id, order_id, payout_id, kind(sale|refund|fee|adjustment),
                 amount_paise (signed), service_date, created_at
payouts          id, shop_id, service_date, amount_paise, status(pending|paid),
                 reference (UTR), paid_at, paid_by
audit_log        id, actor_type(admin|shop|rider|system), actor_id, action, target, data, at
order_events     id, order_id, type, data, at                     (kept from Oven Xpress)
webhook_events   source, event_id PK                              (idempotency, kept)
sessions         id, role, user_id, expires_at, revoked
```

Changes from the brief's list, and why:

- **No `outlets` table.** Each LPU shop is one counter. A second counter would just be a second shop row.
- **No `slots.used` counter.** "Used" is a `COUNT` of live orders in that slot inside the same write transaction. A counter would drift on every cancel or expiry. `slot_caps` holds only per-slot overrides.
- **No `conversation_state` table.** Session JSON lives on `students`, exactly as Oven Xpress does it.
- **`refunded` is not an order state.** A refund is its own row with its own status. That lets one order be cancelled-and-refunded, or collected-then-partly-refunded (missing item).

## 5. Order states

```
placed → awaiting_payment → paid → accepted → preparing → ready → collected
                ↓    ↑                    ↘ out_for_delivery → delivered
             expired                    ready → no_show (after 30 min)
any pre-collection state → cancelled (rules below)
```

- **paid**: only from a verified Razorpay webhook (or the sweeper's Razorpay fetch) with the exact amount. A repeated event id is a no-op. Same code path as today.
- **accepted → preparing**: one tap. The shop taps a timer (5/10/15/custom) and the order goes straight to `preparing` with `ready_by` set. `accepted` is logged as an event, not a resting state, so the shop never taps twice.
  - Alternative: keep `accepted` as a resting state only for scheduled orders. Say if you want that.
- **Student cancel**: instant before `accepted`. After that, it becomes a request the shop approves or rejects.
- **Rider shops**: no student cancel after accept.
- **Shop cancel / out of stock after paid**: auto full refund, logged with a reason. Student also gets a "pick a swap instead" option.
- **Leave-now alert**: `ready_by − 10 min` (or straight away if the timer is shorter).
  - Ready → reminder at +15 min.
  - No-show button unlocks at +30 min.
  - Overdue (now > `ready_by`, not ready): card turns red, shop alerted once.
- **Scheduled orders**:
  - `visible_at = scheduled_for − (default_prep_min + busy_extra_min + 10)`.
  - Same-day only, so the student stays inside their 24 h WhatsApp window.

## 6. Capacity

- Slot = `floor(ready time / slot_minutes)`.
- **Now** orders count against the slot of their estimated ready time. **Scheduled** orders count against their chosen slot.
- A slot is held from `placed` (when the payment link is sent) and released if the link expires or the order is cancelled. Otherwise 30 people paying at once could overflow a slot.
- A full slot is refused with the next 3 open slots offered as buttons.

## 7. Auth (proposal)

- **Shop owners/staff**: phone + password set by admin at onboarding, scrypt (reused). Server-side session, 30 days on the shop's phone, revoked by the kill switch.
  - Why not WhatsApp OTP: OTP needs an Authentication template (WhatsApp Manager only) and costs per login. Can be added later.
- **Riders**: no login. WhatsApp buttons, plus a signed link to "my deliveries" sent in chat.
- **Super admin**: password hash in env, rate-limited (5/min), TOTP 2FA if `ADMIN_TOTP_SECRET` is set.
- **Students**: no login. "my orders" in chat returns a signed link valid 24 h. Status page by order link. Asked in 11 below.

## 8. Templates to create in Meta (RushMeal WABA, Utility category)

Needed only outside the 24 h window. Students are almost always inside it because they just ordered.

1. `shop_new_order`: "New paid order {{1}} ₹{{2}}, ready by {{3}}." Quick replies: Accept 10 min / Open dashboard
2. `shop_order_alert`: generic owner alert (overdue, cancel request, rider not responding) {{1}}
3. `rider_new_delivery`: "Delivery {{1}} from {{2}} to {{3}}." Quick replies: Leaving shop / Can't take it
4. `order_ready`: "Your order {{1}} is ready. Pickup code {{2}}."
5. `refund_update`: "Refund of ₹{{1}} for order {{2}} started. 5–7 working days."

Exact wording is final in M2/M5 once the flows exist.

## 9. Milestones

Same as the brief. A local commit after each, tests green, then I stop for your review. **No push, deploy or real WhatsApp send without asking.**

- **M2**: multi-shop core: schema, import, student flow, Razorpay **test** links, states, pickup codes, slot capacity. Tests: cart, slots, signature, transitions, codes.
- **M3**: shop dashboard (timers, sound + notification, capacity, busy/pause, sold-out, WhatsApp button backup).
- **M4**: super admin (refunds, ledger, payouts CSV, onboarding, fees, audit, kill switch).
- **M5**: riders and delivery shops.
- **M6**: student site.
- **M7**: hardening, load test (200 orders / 5 min / 3 shops), backups, README, VPS + nginx deploy.

## 10. Risks

- **Shop owners will not have messaged in 24 h**, so their alerts depend on template 1 being approved. The dashboard sound is the primary channel. WhatsApp is backup, as the brief says.
- **Mobile browsers block sound until a tap.** The dashboard opens with a big "Start shift" button, which unlocks audio and keeps the screen awake (Wake Lock).
- **Razorpay fee (~2 %) is not returned on refunds.** Who carries it decides whether "full sales amount" payouts lose money (asked below).

## 11. Open decisions (your call)

My recommendation is in **bold**.

1. **WhatsApp**: which number for RushMeal? **New number in a new WABA + new Meta app** (required for isolation, see 1).
2. **Shop login**: **phone + password** / WhatsApp OTP.
3. **Slots**: **10 min**, default cap **6 orders per slot** for a small kitchen (shop can change).
4. **Scheduling lead**: **prep + 10 min** (brief default); how far ahead can students book? **same day, up to closing**.
5. **Platform fee after month one**: monthly ₹__ or __ %? (configurable either way)
6. **Razorpay fee (~2 %)**: absorbed by **RushMeal** / deducted from the shop's payout / added to the student's total?
7. **Payout mechanics v1**: **manual**: admin marks a day paid with a UTR, CSV export.
8. **Delivery charge for rider shops**: **free by default, per-shop fee**.
9. **No-show**: **no refund** (food was made)? Or partial?
10. **Pilot shops**: which 2–3, with their menus (JSON/CSV/photo)?
11. **Student site login**: **none: signed links sent in WhatsApp**.
12. **App subdomain on the VPS**: e.g. `app.rushmeal.143.lat` (landing stays where it is)?
13. **Policies**: refund 5–7 working days, report wrong/missing items within 2 hours: confirm.

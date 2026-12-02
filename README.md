# RushMeal

WhatsApp-first food pre-order and pickup for LPU campus shops. Students order and pay in WhatsApp,
pick **Now** or a ready time later today, and collect with a short pickup code.

Status: all 7 milestones built, not deployed yet. Plan and data model: [docs/PLAN.md](docs/PLAN.md).
Setting it up for real (Meta app and templates, Razorpay webhooks, VPS, nginx, backups): [docs/DEPLOY.md](docs/DEPLOY.md).

## Run locally

```sh
npm install
cp .env.example .env    # fill in test keys
npm run seed            # three clearly fake "Demo …" shops
npm run dev             # http://localhost:3150
npm test                # fake WhatsApp + fake Razorpay, no network
npm run loadtest        # 200 orders, 3 shops, 5 simulated minutes, over real HTTP (no network)
```

## Shop dashboard

`/shop` on the app's domain, built for the shop's phone. Give each shop a login:

```sh
npm run shop-user -- demo-pizza 98XXXXXXXX "Ravi" owner   # asks for a password (10+ chars); re-run to reset it
```

- **Start shift** turns on a loud repeating alarm for orders waiting to be accepted, browser notifications, and keeps the screen awake.
- New orders: tap a timer (the shop's presets, or Other) to accept, or "Can't make it" with a reason (full refund).
- Cooking cards count down and turn red when late. Ready cards unlock "Not collected" 30 min after ready.
- Type a student's pickup code to find their order. Menu tab: sold-out toggles. Busy & slots: busy minutes, pause, orders per slot.
- Staff logins can do everything except change prep time, default capacity and timer buttons.
- Scheduled orders stay hidden until it's time to start them (ready time − prep − 10 min).

The owner's WhatsApp gets the same actions as buttons (accept, ready, collected, cancel, approve/keep a cancel request),
honoured only from the shop's `owner_phone`. Reminders every 30 s: shop not accepted after 5 min (or at a scheduled
order's start time), student "leave now" 10 min before ready, shop "running late", student "still waiting" 15 min after ready.

Webhooks: `POST /webhooks/whatsapp` (Meta, `X-Hub-Signature-256`) and `POST /webhooks/razorpay`
(events: `payment_link.paid`, `payment_link.expired`, `payment.failed`, `refund.processed`, `refund.failed`).

## Delivery shops and riders

Admin turns delivery on per shop (Shops → Settings): fee (₹0 = free), the area shown to students, and optionally
the list of hostel blocks it delivers to. The shop owner adds riders on the dashboard (Busy, slots & riders).

- Students choose Pickup or Delivery, then block and room (remembered and offered next time). The fee is in the total.
- When the shop accepts, the rider with the fewest open deliveries is offered it on WhatsApp: **Take it / Can't take it**.
  Passing moves it to the next rider; nobody left alerts the shop, which can assign anyone from the card.
- Riders tap **Picked up** and **Delivered** on WhatsApp or on their "my deliveries" page (a signed link in every
  message, valid 24 h, no login). The shop can mark the handover and the delivery for riders without WhatsApp.
- A rider sees the student's name and number only after taking the order, and only for that order.
- Not taken after 3 min: the rider is reminded; after 6 min the shop is told.
- Students can't cancel a delivery order once the shop has accepted it. A shop cancel tells the rider to stop.

## Student site

No login: the "payment received" message and "my orders" carry a signed link (valid 24 h, tied to the student's
number). It shows only that student's last 20 orders, live: progress, pickup code, pay link while open, refund
status. Cancel and "ask the shop to cancel" follow exactly the chat's rules (same handler, same per-student queue).
"Order again" refills the WhatsApp cart. "Something wrong or missing?" is open for 2 hours after collection and lands
in admin Chats. A second tab lists the shops and menus (sold-out items marked) with an "Order on WhatsApp" link
when `WA_PUBLIC_NUMBER` is set.

## Admin


`/admin`. Set it up once: `npm run admin-password` prints `ADMIN_PASSWORD_HASH` and `ADMIN_TOTP_SECRET` for `.env`;
add the secret to an authenticator app. Live payments refuse to start without the 2-step secret.

- **Overview**: today's orders and sales per shop, orders not accepted for 10+ min, failed refunds, people waiting.
  The header button pauses all new ordering (paid orders and shop dashboards keep working).
- **Orders**: search by RM number or phone; cancel & refund, or refund part (a missing item) without changing the order.
- **Refunds**: failed refunds with Retry. Retry first asks Razorpay whether a refund already went through, so it never pays twice.
- **Payouts**: what each shop is owed up to a finished day, "Mark paid" with the UTR, CSVs (due, paid, full ledger).
- **Shops**: add a shop (starts paused, first month fee-free), settings and fees, logins, menu import (JSON or CSV
  `category,name,price` with sized prices as `regular=150;family=250`), ledger adjustments, pause and kill switch.
- **Chats**: what students wrote after "talk to a person", reply as RushMeal, hand back to the bot.
- **Audit**: every admin action and every shop setting, sold-out and capacity change.

### Money

The ledger is written when money moves and never edited (paise, signed):
sale on payment; RushMeal's fee (a % of each sale, or a flat monthly fee charged on the month's first sale) unless
before the shop's free-until date; Razorpay's fee only if the shop is set to pay it (default: RushMeal pays);
refunds of the order's own payment, with the % fee given back on a full refund. Extra payments that are auto-refunded
never touch a shop's ledger. A payout takes every unpaid entry up to a finished day, so a late refund comes off
the next payout. A shop whose balance is negative carries it forward.

## Rules the code enforces

- Prices and totals come from the shop's menu in the DB. Claude only maps free text to item ids.
- An order is paid only by a signed Razorpay event (or the 1-minute sweeper's fetch) for the exact amount. Repeats are no-ops.
- Each 10-minute slot holds at most the shop's cap (default 6). Unpaid orders hold a place until the link expires.
- Scheduled orders: same day, ready time at least prep + 10 minutes ahead.
- Student cancels before the shop accepts: instant, refunded in full if paid. After that it's a request the shop approves or rejects.
- No-show after 30 minutes ready: not refunded.
- Pickup codes: 3 characters without look-alikes, unique per shop per day.

## Operations

- **Backups**: `npm run backup` copies the live DB (safe while running), checks it, keeps the newest `BACKUP_KEEP` (14).
  On the VPS a systemd timer runs it daily at 03:30 IST. Restore steps are in [docs/DEPLOY.md](docs/DEPLOY.md).
- **Schema changes**: append a step to `MIGRATIONS` in `src/db.ts` (never edit the launch `CREATE TABLE`s or old steps).
  Each step runs once at startup in a transaction; `PRAGMA user_version` counts them. Older code refuses a newer DB.
- **Load test** (`npm run loadtest`, `STUDENTS=600` for more): 200 students over 5 simulated minutes, each going
  hi → shop → item → time → name → confirm → paid (signed Razorpay webhook) → owner accepts (WhatsApp button).
  On a MacBook: 200/200 paid and accepted, webhook ack p95 ≈ 14 ms, no slot over capacity, one sale and one paid
  message per order. 600 students: same result, p95 ≈ 16 ms.
- **Logs** never contain query strings or the tokens in student/rider links. `GET /health` checks the DB.

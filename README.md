# RushMeal

WhatsApp-first food pre-order and pickup for LPU campus shops. Students order and pay in WhatsApp,
pick **Now** or a ready time later today, and collect with a short pickup code.

Status: milestone 3 of 7 (shop dashboard). Plan and data model: [docs/PLAN.md](docs/PLAN.md).
Not deployed. Full setup docs (Meta, Razorpay, templates, deploy) arrive with milestone 7.

## Run locally

```sh
npm install
cp .env.example .env    # fill in test keys
npm run seed            # three clearly fake "Demo …" shops
npm run dev             # http://localhost:3150
npm test                # fake WhatsApp + fake Razorpay, no network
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

## Rules the code enforces

- Prices and totals come from the shop's menu in the DB. Claude only maps free text to item ids.
- An order is paid only by a signed Razorpay event (or the 1-minute sweeper's fetch) for the exact amount. Repeats are no-ops.
- Each 10-minute slot holds at most the shop's cap (default 6). Unpaid orders hold a place until the link expires.
- Scheduled orders: same day, ready time at least prep + 10 minutes ahead.
- Student cancels before the shop accepts: instant, refunded in full if paid. After that it's a request the shop approves or rejects.
- No-show after 30 minutes ready: not refunded.
- Pickup codes: 3 characters without look-alikes, unique per shop per day.

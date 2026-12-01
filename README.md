# RushMeal

WhatsApp-first food pre-order and pickup for LPU campus shops. Students order and pay in WhatsApp,
pick **Now** or a ready time later today, and collect with a short pickup code.

Status: milestone 2 of 7 (multi-shop core). Plan and data model: [docs/PLAN.md](docs/PLAN.md).
Not deployed. Full setup docs (Meta, Razorpay, templates, deploy) arrive with milestone 7.

## Run locally

```sh
npm install
cp .env.example .env    # fill in test keys
npm run seed            # three clearly fake "Demo …" shops
npm run dev             # http://localhost:3150
npm test                # fake WhatsApp + fake Razorpay, no network
```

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

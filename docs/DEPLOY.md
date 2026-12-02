# Deploying RushMeal

RushMeal runs as a separate app on the VPS. It has its own Linux user, folder, database, port, `.env`, Meta app, WABA and number.
It shares nothing with Oven Xpress, the Lathar Labs console router or the receptionist, so a mistake here can't reach them.

```
student / shop / rider ── WhatsApp ── Meta ──┐
                                             ▼
browser ── https://app.rushmeal.143.lat ── nginx ── 127.0.0.1:3150  node src/server.ts ── data/rushmeal.db
                                             ▲
                         Razorpay webhooks ──┘
```

## 1. Before the server: accounts

### Meta (WhatsApp Cloud API)

1. In the Lathar Labs business portfolio, create a **new** Meta app (type Business) and add the WhatsApp product.
   Use a **new WABA**, not the console's. Start with Meta's test number; add the real number later.
2. Create a system user with `whatsapp_business_messaging` and `whatsapp_business_management`, and generate a permanent token. This is `WA_TOKEN`.
3. Take these from the app's pages:
   - `WA_PHONE_NUMBER_ID`: WhatsApp → API Setup.
   - `WA_APP_SECRET`: App settings → Basic.
4. Webhook (WhatsApp → Configuration):
   - Callback URL: `https://app.rushmeal.143.lat/webhooks/whatsapp`
   - Verify token: any random string, the same as `WA_VERIFY_TOKEN`
   - Subscribe to the **messages** field.

   Messages for any other `phone_number_id` are ignored.
5. Templates (category **Utility**, language English `en`). Create them in WhatsApp Manager and wait for approval.
   Put each name in `.env`. The order of the quick-reply buttons matters.

| `.env` key | Suggested name | Body | Quick-reply buttons (in this order) |
|---|---|---|---|
| `ALERT_TEMPLATE` | `rushmeal_alert` | `RushMeal alert:` ⏎ `{{1}}` ⏎⏎ `Open the RushMeal dashboard for details.` | none |
| `ORDER_TEMPLATE` | `shop_new_order` | `New RushMeal order {{1}} for {{2}}, to be ready by {{3}}. Tap Accept to start it, or open the order.` | `Accept`, `Open order` |
| `READY_TEMPLATE` | `order_ready` | `Your RushMeal order {{1}} is ready. Show code {{2}} at the counter.` | none |
| `RIDER_TEMPLATE` | `rider_new_delivery` | `New delivery {{1}} from {{2}} to {{3}}. Can you take it?` | `Take it`, `Can't take it` |

   Example values for the review: `RM1042`, `₹250`, `1:30 pm`, `K7M`, `Demo Chai Point`, `Block BH2, Room 512`.

   Templates are only used when the person hasn't messaged RushMeal in the last 24 h. Inside that window they get normal messages with buttons.
   Outside the 24-hour window, Meta allows only templates, so a missing template means a missing message:
   - **Shop and rider messages** fall back to `ALERT_TEMPLATE`. If that is empty too, the message isn't sent and a warning is logged.
   - **The student's "ready" message**: without `READY_TEMPLATE` it is skipped and recorded on the order.

   Set all four before going live.

### Razorpay

1. Use test keys (`rzp_test_…`) until go-live. `PAYMENTS_LIVE=false` must be set with test keys; with any other combination of flag and keys the server refuses to start.
2. Dashboard → Settings → Webhooks → add:
   - URL: `https://app.rushmeal.143.lat/webhooks/razorpay`
   - Secret: a random string, the same as `RAZORPAY_WEBHOOK_SECRET`
   - Events: `payment_link.paid`, `payment_link.expired`, `payment.failed`, `refund.processed`, `refund.failed`

   Payments don't depend on the webhook alone: a lost webhook is caught by the 1-minute sweeper, which asks Razorpay about expired links.

### DNS

Add an `A` record: `app.rushmeal.143.lat` → the VPS IP.

## 2. The server (Ubuntu)

```sh
# Node 24 (needs >= 24.2: TypeScript runs directly, no build step), nginx, certbot
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -
sudo apt install -y nodejs nginx certbot python3-certbot-nginx build-essential
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable   # 3150 stays closed

sudo useradd --system --home /opt/rushmeal --shell /usr/sbin/nologin rushmeal
sudo git clone https://github.com/latharrr/RushMeal.git /opt/rushmeal
cd /opt/rushmeal
sudo npm ci --omit=dev
sudo cp .env.example .env && sudo chmod 600 .env    # fill it in (below)
sudo chown -R rushmeal:rushmeal /opt/rushmeal
```

### `.env` on the VPS

All the keys are described in `.env.example`. On the VPS, set these:

```
HOST=127.0.0.1
TRUST_PROXY=true                 # nginx sets X-Forwarded-For
APP_URL=https://app.rushmeal.143.lat
LINK_SECRET=<openssl rand -base64 36>
DB_PATH=./data/rushmeal.db
```

For the admin login, run `sudo -u rushmeal npm run admin-password` once. It asks for a password and prints `ADMIN_PASSWORD_HASH` and `ADMIN_TOTP_SECRET`.
Put both in `.env` and add the secret to an authenticator app.

Never commit `.env`, and never paste keys into chat or logs.

### Shops

`npm run seed` adds three clearly fake "Demo …" shops for the test phase. Add real shops in `/admin` → Shops. New shops start
paused, with the first month free of RushMeal's fee. Import the menu, set the owner's WhatsApp number, then create logins:

```sh
sudo -u rushmeal npm run shop-user -- <shop-slug> 98XXXXXXXX "Owner name" owner
```

### systemd and nginx

```sh
sudo cp deploy/rushmeal.service deploy/rushmeal-backup.service deploy/rushmeal-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rushmeal rushmeal-backup.timer
journalctl -u rushmeal -f                      # "RushMeal payments TEST mode"

sudo cp deploy/rushmeal-proxy.conf /etc/nginx/snippets/
sudo cp deploy/nginx-app.rushmeal.143.lat.conf /etc/nginx/sites-available/app.rushmeal.143.lat
sudo ln -s /etc/nginx/sites-available/app.rushmeal.143.lat /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d app.rushmeal.143.lat   # HTTPS + auto-renew
curl https://app.rushmeal.143.lat/health        # {"ok":true}
```

Then click **Verify and save** on the Meta webhook form, and send "hi" from a test phone.

The service runs as `rushmeal` and can write only to `/opt/rushmeal/data`. nginx keeps the signed student and rider links out of its access log.
The app's own log drops query strings and those tokens.

## 3. Updating

```sh
cd /opt/rushmeal
sudo -u rushmeal npm run backup
sudo git pull && sudo npm ci --omit=dev && sudo chown -R rushmeal:rushmeal /opt/rushmeal
sudo systemctl restart rushmeal        # graceful: finishes in-flight requests, closes the DB
```

Schema changes apply themselves at startup (`MIGRATIONS` in `src/db.ts`, each one once, in a transaction).
If you roll back to older code after a newer schema has been applied, the server refuses to start. In that case, restore the backup taken before the update.

## 4. Backups and restore

The timer runs `npm run backup` daily at 03:30 IST. It writes `data/backups/rushmeal-YYYYMMDD-HHMM.db` (time in UTC), checks the copy with
`integrity_check`, and keeps the newest 14. Run it by hand at any time: `sudo -u rushmeal npm run backup`.

These backups sit on the same disk as the database. Copy `data/backups/` off the VPS too, for example with a nightly `rclone copy` to cloud storage.
That off-site copy isn't set up here.

Restore:

```sh
sudo systemctl stop rushmeal
sudo -u rushmeal cp data/backups/rushmeal-20261202-2200.db data/rushmeal.db
sudo rm -f data/rushmeal.db-wal data/rushmeal.db-shm
sudo systemctl start rushmeal
```

## 5. Going live

- [ ] A full test day on the test number: order, pay, accept, ready, collect, cancel, refund, a delivery, and a payout CSV.
- [ ] All four templates approved, with their names in `.env`.
- [ ] Real number added to the RushMeal WABA and registered; `WA_PHONE_NUMBER_ID` and `WA_PUBLIC_NUMBER` updated.
- [ ] `ADMIN_PASSWORD_HASH` and `ADMIN_TOTP_SECRET` set. Live payments refuse to start without the 2-step secret.
- [ ] Razorpay live keys (`rzp_live_…`), the live webhook added with its secret, then `PAYMENTS_LIVE=true`, then restart.
      The log must say `payments LIVE mode`.
- [ ] Demo shops killed in `/admin`, and real shops activated.
- [ ] `systemctl list-timers rushmeal-backup.timer` shows the next run, and a manual backup works.

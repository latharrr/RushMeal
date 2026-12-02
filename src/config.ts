// All config comes from env. Fails fast at startup so a bad deploy never half-runs.
export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const missing: string[] = [];
  const req = (k: string) => {
    const v = env[k]?.trim();
    if (!v) missing.push(k);
    return v ?? '';
  };
  const live = env.PAYMENTS_LIVE === 'true';
  const cfg = {
    port: Number(env.PORT ?? 3150),
    host: env.HOST ?? '127.0.0.1', // behind nginx on the VPS; only nginx talks to the app
    trustProxy: env.TRUST_PROXY === 'true', // only behind a proxy you control, or IP rate limits can be spoofed
    dbPath: env.DB_PATH ?? './data/rushmeal.db',
    wa: {
      token: req('WA_TOKEN'),
      phoneNumberId: req('WA_PHONE_NUMBER_ID'),
      appSecret: req('WA_APP_SECRET'),
      verifyToken: req('WA_VERIFY_TOKEN'),
      apiVersion: env.WA_API_VERSION ?? 'v23.0',
      // RushMeal's number as students dial it (91XXXXXXXXXX), for "Open WhatsApp" links. Optional.
      publicNumber: (env.WA_PUBLIC_NUMBER ?? '').replace(/\D/g, ''),
    },
    alerts: {
      adminPhone: req('ADMIN_PHONE').replace(/\D/g, ''),
      // Approved utility template with one {{1}} body param; carries alerts outside the 24 h window.
      template: env.ALERT_TEMPLATE?.trim() || null,
      templateLang: env.ALERT_TEMPLATE_LANG ?? 'en',
      // shop_new_order: body {{1}} order, {{2}} amount, {{3}} ready time; quick replies "Accept" (shop's usual prep time), "Open order".
      orderTemplate: env.ORDER_TEMPLATE?.trim() || null,
      // order_ready: body {{1}} order, {{2}} pickup code; for students outside the 24 h window.
      readyTemplate: env.READY_TEMPLATE?.trim() || null,
      // rider_new_delivery: {{1}} order, {{2}} shop, {{3}} address; quick replies "Take it", "Can't take it".
      riderTemplate: env.RIDER_TEMPLATE?.trim() || null,
    },
    // Public base URL of this app (https://app.rushmeal.143.lat), used in links sent on WhatsApp.
    appUrl: (env.APP_URL ?? '').replace(/\/+$/, ''),
    // Signs the links sent on WhatsApp (rider deliveries, student order pages). 32+ random characters.
    linkSecret: req('LINK_SECRET'),
    razorpay: {
      keyId: req('RAZORPAY_KEY_ID'),
      keySecret: req('RAZORPAY_KEY_SECRET'),
      webhookSecret: req('RAZORPAY_WEBHOOK_SECRET'),
      live,
      linkMinutes: Number(env.PAYMENT_LINK_MINUTES ?? 20),
    },
    claudeModel: env.CLAUDE_MODEL ?? 'claude-haiku-5-5',
    // Super admin at /admin. No hash = admin login is off. npm run admin-password makes both values.
    admin: { passwordHash: env.ADMIN_PASSWORD_HASH?.trim() ?? '', totpSecret: env.ADMIN_TOTP_SECRET?.trim() || null },
  };
  if (!env.ANTHROPIC_API_KEY) missing.push('ANTHROPIC_API_KEY');
  if (cfg.linkSecret && cfg.linkSecret.length < 32) throw new Error('LINK_SECRET must be at least 32 characters');
  if (missing.length) throw new Error(`Missing env: ${missing.join(', ')}`);
  // Live money only when the flag is flipped, and never with mismatched keys.
  const prefix = live ? 'rzp_live_' : 'rzp_test_';
  if (!cfg.razorpay.keyId.startsWith(prefix)) throw new Error(`PAYMENTS_LIVE=${live} needs a ${prefix} key`);
  if (live && cfg.admin.passwordHash && !cfg.admin.totpSecret) throw new Error('Live payments need ADMIN_TOTP_SECRET (admin 2-step login)');
  if (cfg.razorpay.linkMinutes < 15) throw new Error('PAYMENT_LINK_MINUTES must be >= 15 (Razorpay minimum)');
  return cfg;
}

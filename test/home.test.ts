// Public landing and policy pages: Razorpay's website review expects a live root with products, prices,
// contact and terms/refund/privacy pages. These routes carry no tokens and must stay indexable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';
import { buildApp } from '../src/server.ts';
import { TEST_ENV, harness } from './helpers.ts';

test('the site root shows the service, real menu prices and contact, and the policy pages exist', async () => {
  const h = harness();
  const app = buildApp(loadConfig({ ...TEST_ENV }), h.ctx);
  const get = (url: string) => app.inject({ method: 'GET', url });

  const home = await get('/');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Order food on WhatsApp/);
  assert.match(home.body, /Masala Chai/);
  assert.match(home.body, /₹20/); // real menu prices, not placeholders
  assert.match(home.body, /99996 02901/); // contact number
  assert.match(home.body, /deepanshulathar@gmail\.com/);
  assert.match(home.body, /\/terms/);
  assert.match(home.body, /\/refund/);
  assert.match(home.body, /\/privacy/);
  assert.ok(!/noindex/i.test(home.body)); // Razorpay's reviewer must be able to crawl it

  for (const p of ['/terms', '/refund', '/privacy']) {
    const r = await get(p);
    assert.equal(r.statusCode, 200, p);
    assert.match(r.body, /RushMeal/);
  }
  const refund = await get('/refund');
  assert.match(refund.body, /original payment method/);
});

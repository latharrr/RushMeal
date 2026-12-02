// Public landing and policy pages: what a visitor (and Razorpay's website review) sees at the site root.
// Static files with no tokens and no per-user data; indexable on purpose, unlike the signed /s and /pay pages.
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';

const file = (f: string) => readFileSync(new URL(`../public/home/${f}`, import.meta.url), 'utf8');
const pages = { index: file('index.html'), terms: file('terms.html'), refund: file('refund.html'), privacy: file('privacy.html') } as const;

export function registerHomePage(app: FastifyInstance) {
  for (const [route, page] of [['/', 'index'], ['/terms', 'terms'], ['/refund', 'refund'], ['/privacy', 'privacy']] as const) {
    app.get(route, (_req, reply) =>
      reply.type('text/html; charset=utf-8').header('cache-control', 'public, max-age=300').send(pages[page]));
  }
}

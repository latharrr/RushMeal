// Milestone 7: schema migrations and backups.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupDb } from '../src/backup.ts';
import { migrate, openDb, type DB } from '../src/db.ts';
import { seed } from '../src/seed.ts';
import { redactUrl } from '../src/server.ts';

test('migrations run once each, in order; a failed step changes nothing; an older build refuses a newer DB', () => {
  const db = new Database(':memory:');
  const ran: number[] = [];
  const steps = [
    (d: DB) => (ran.push(1), d.exec('CREATE TABLE t (a INTEGER)')),
    (d: DB) => (ran.push(2), d.exec('ALTER TABLE t ADD COLUMN b TEXT')),
  ];
  migrate(db, steps);
  migrate(db, steps);
  assert.deepEqual(ran, [1, 2]);
  assert.equal(db.pragma('user_version', { simple: true }), 2);

  const broken = [...steps, (d: DB) => { d.exec('ALTER TABLE t ADD COLUMN c TEXT'); throw new Error('boom'); }];
  assert.throws(() => migrate(db, broken), /boom/);
  assert.equal(db.pragma('user_version', { simple: true }), 2);
  assert.deepEqual((db.prepare('PRAGMA table_info(t)').all() as { name: string }[]).map((c) => c.name), ['a', 'b']); // rolled back

  assert.throws(() => migrate(db, steps.slice(0, 1)), /schema 2 .* knows 1/);
});

test('backup: a checked copy of the live DB, keeping only the newest N', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rm-backup-'));
  try {
    const dbPath = join(dir, 'live.db');
    const db = openDb(dbPath);
    seed(db); // the live connection stays open, as under the running server
    const out = join(dir, 'backups');
    for (let i = 0; i < 4; i++) await backupDb(dbPath, out, 3, new Date(Date.UTC(2026, 11, 2, 22, i)));
    const files = readdirSync(out).sort();
    assert.deepEqual(files, ['rushmeal-20261202-2201.db', 'rushmeal-20261202-2202.db', 'rushmeal-20261202-2203.db']);
    const copy = new Database(join(out, files[2]), { readonly: true });
    assert.equal((copy.prepare('SELECT COUNT(*) n FROM shops').get() as { n: number }).n, 3);
    copy.close();
    db.close();
    await assert.rejects(backupDb(join(dir, 'missing.db'), out, 3), /unable to open|does not exist/i);
    assert.ok(!existsSync(join(dir, 'missing.db')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('request logs never carry the Meta verify token or a signed link token', () => {
  assert.equal(redactUrl('/webhooks/whatsapp?hub.verify_token=secret'), '/webhooks/whatsapp');
  assert.equal(redactUrl('/s/919876543210.1790000000000.abcDEF'), '/s/[link]');
  assert.equal(redactUrl('/s/api/919876543210.17.abc/orders/4'), '/s/api/[link]/orders/4');
  assert.equal(redactUrl('/rider/api/3.17.abc/9'), '/rider/api/[link]/9');
  assert.equal(redactUrl('/shop/api/state'), '/shop/api/state');
});

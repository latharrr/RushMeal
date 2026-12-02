// Online backup of the live DB (safe while the server runs: SQLite's backup API, WAL included),
// checked with integrity_check, keeping the newest BACKUP_KEEP copies.
//   npm run backup            # DB_PATH → BACKUP_DIR/rushmeal-YYYYMMDD-HHMM.db
// Restore: stop the server, copy a backup over DB_PATH (and delete DB_PATH-wal / -shm), start it.
import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export async function backupDb(dbPath: string, dir: string, keep: number, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-'); // UTC
  const dest = join(dir, `rushmeal-${stamp}.db`);
  const src = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await src.backup(dest);
  } finally {
    src.close();
  }
  const copy = new Database(dest);
  copy.pragma('journal_mode = DELETE'); // one self-contained file, no -wal/-shm beside it
  const ok = copy.pragma('integrity_check', { simple: true });
  copy.close();
  if (ok !== 'ok') {
    rmSync(dest, { force: true });
    throw new Error(`backup failed integrity_check: ${ok}`);
  }
  // Names sort by time; drop all but the newest `keep`.
  const old = readdirSync(dir).filter((f) => /^rushmeal-\d{8}-\d{4}\.db$/.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(dir, f));
  return { file: dest, removed: old };
}

if (import.meta.main) {
  const dbPath = process.env.DB_PATH ?? './data/rushmeal.db';
  const dir = process.env.BACKUP_DIR ?? './data/backups';
  const keep = Number(process.env.BACKUP_KEEP ?? 14);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('BACKUP_KEEP must be a whole number, 1 or more');
  const r = await backupDb(dbPath, dir, keep);
  console.log(`backup ok: ${r.file}${r.removed.length ? ` (removed ${r.removed.length} old)` : ''}`);
}

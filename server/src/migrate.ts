/**
 * Applies the database migrations in order and records which ran:
 *   1. server/db/0000_selfhost_compat.sql  (Supabase compatibility layer)
 *   2. supabase/migrations/0001…           (Pockit's existing migrations, unchanged)
 *
 * Run as the database OWNER, not as pockit_api:
 *   DATABASE_OWNER_URL=postgres://pockit_owner:…@host:5432/pockit npm run migrate
 *
 * Every file is applied once (tracked in public._pockit_migrations). Files
 * already contain their own BEGIN/COMMIT, so a failing file changes nothing.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

export function migrationFiles(): { name: string; path: string }[] {
  const compat = join(root, 'server', 'db', '0000_selfhost_compat.sql');
  const dir = join(root, 'supabase', 'migrations');
  const pockit = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((f) => ({ name: f, path: join(dir, f) }));
  return [{ name: '0000_selfhost_compat.sql', path: compat }, ...pockit];
}

export async function migrate(ownerUrl: string, log: (msg: string) => void = console.log): Promise<string[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('create table if not exists public._pockit_migrations (name text primary key, applied_at timestamptz not null default now())');
    await client.query('revoke all on public._pockit_migrations from public');
    const done = new Set((await client.query<{ name: string }>('select name from public._pockit_migrations')).rows.map((r) => r.name));
    for (const file of migrationFiles()) {
      if (done.has(file.name)) continue;
      log(`applying ${file.name}`);
      await client.query(readFileSync(file.path, 'utf8'));
      await client.query('insert into public._pockit_migrations (name) values ($1)', [file.name]);
      applied.push(file.name);
    }
    log(applied.length ? `done: ${applied.length} applied` : 'database is up to date');
    return applied;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const url = process.env.DATABASE_OWNER_URL;
  if (!url) {
    console.error('Set DATABASE_OWNER_URL (the owner role, not pockit_api).');
    process.exit(1);
  }
  migrate(url).catch((e) => {
    console.error('Migration failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

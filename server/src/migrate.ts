/**
 * Applies the database migrations in order and records which ran:
 *   1. server/db/0000_selfhost_compat.sql  (Supabase compatibility layer)
 *   2. supabase/migrations/0001…           (Pockit's existing migrations, unchanged)
 *
 * Run as the database OWNER, not as pockit_api:
 *   DATABASE_OWNER_URL=postgres://pockit_owner:…@host:5432/pockit npm run migrate
 *
 * Optional stopping point (used by the Supabase data migration, so the new
 * database has exactly the schema that is live on Supabase before data is loaded):
 *   MIGRATE_UNTIL=0012   → applies 0000…0012 only; later files wait for a later run.
 * A stopping point that is OLDER than a migration already applied is refused,
 * because migrations are never rolled back by this tool.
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

export type MigrationFile = { name: string; path: string };
export type MigrateOptions = {
  /** Four-digit migration number to stop at (inclusive), e.g. "0012". Empty/undefined = all. */
  until?: string;
};

/** "0012" → "0012"; "" or undefined → undefined; anything else → error. */
export function parseUntil(value: string | undefined): string | undefined {
  const v = (value ?? '').trim();
  if (v === '') return undefined;
  if (!/^\d{4}$/.test(v)) throw new Error(`MIGRATE_UNTIL must be a four-digit migration number such as 0012 (got "${v}").`);
  return v;
}

const numberOf = (name: string) => name.slice(0, 4);

export function migrationFiles(until?: string): MigrationFile[] {
  const stop = parseUntil(until);
  const compat = join(root, 'server', 'db', '0000_selfhost_compat.sql');
  const dir = join(root, 'supabase', 'migrations');
  const pockit = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((f) => ({ name: f, path: join(dir, f) }));
  const all = [{ name: '0000_selfhost_compat.sql', path: compat }, ...pockit];
  return stop ? all.filter((f) => numberOf(f.name) <= stop) : all;
}

export async function migrate(
  ownerUrl: string,
  log: (msg: string) => void = console.log,
  options: MigrateOptions = {},
): Promise<string[]> {
  const until = parseUntil(options.until);
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('create table if not exists public._pockit_migrations (name text primary key, applied_at timestamptz not null default now())');
    await client.query('revoke all on public._pockit_migrations from public');
    const done = new Set((await client.query<{ name: string }>('select name from public._pockit_migrations')).rows.map((r) => r.name));
    if (until) {
      const newer = [...done].filter((n) => numberOf(n) > until).sort();
      if (newer.length) {
        throw new Error(`MIGRATE_UNTIL=${until} is older than migrations already applied (${newer.join(', ')}). Nothing was changed.`);
      }
      log(`stopping at migration ${until}`);
    }
    for (const file of migrationFiles(until)) {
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
  migrate(url, console.log, { until: process.env.MIGRATE_UNTIL }).catch((e) => {
    console.error('Migration failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

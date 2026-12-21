// One-time copy of every card photo from the current Supabase to the new server.
// Run AFTER the database has been copied (the photo records come with it).
//
//   OLD_URL=https://<old-project>.supabase.co  OLD_SERVICE_KEY=<old service role key> \
//   NEW_URL=https://api.pockit.yourcompany.com  NEW_SERVICE_KEY=<new SUPABASE_SECRET_KEY> \
//   node deploy/copy-card-photos.mjs
//
// Service-role keys can read and write everything: use them only in this
// terminal, never paste them into the app, a file in git, or a chat.
// Safe to run again: existing files are overwritten with the same content.
import { createClient } from '@supabase/supabase-js';

const { OLD_URL, OLD_SERVICE_KEY, NEW_URL, NEW_SERVICE_KEY } = process.env;
if (!OLD_URL || !OLD_SERVICE_KEY || !NEW_URL || !NEW_SERVICE_KEY) {
  console.error('Set OLD_URL, OLD_SERVICE_KEY, NEW_URL and NEW_SERVICE_KEY.');
  process.exit(1);
}

const BUCKET = 'cards';
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const oldDb = createClient(OLD_URL, OLD_SERVICE_KEY, opts);
const newDb = createClient(NEW_URL, NEW_SERVICE_KEY, opts);

/** Every file path in the bucket (photos live in one folder per user). */
async function listAll(prefix = '') {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await oldDb.storage.from(BUCKET).list(prefix, { limit: 1000, offset });
    if (error) throw new Error(`list ${prefix || '/'}: ${error.message}`);
    for (const item of data) {
      const path = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id) out.push(path); // a file
      else out.push(...(await listAll(path))); // a folder
    }
    if (data.length < 1000) return out;
  }
}

const { data: buckets } = await newDb.storage.listBuckets();
if (!buckets?.some((b) => b.id === BUCKET)) {
  const { error } = await newDb.storage.createBucket(BUCKET, { public: false });
  if (error) throw new Error(`create bucket: ${error.message}`);
}

const files = await listAll();
console.log(`${files.length} photos to copy…`);
let copied = 0;
const failed = [];
for (const path of files) {
  const { data, error } = await oldDb.storage.from(BUCKET).download(path);
  if (error || !data) {
    failed.push(path);
    continue;
  }
  const up = await newDb.storage.from(BUCKET).upload(path, data, { upsert: true, contentType: data.type || 'image/jpeg' });
  if (up.error) failed.push(path);
  else if (++copied % 50 === 0) console.log(`  ${copied}/${files.length}`);
}
console.log(`Copied ${copied} of ${files.length}.`);
if (failed.length) {
  console.log(`${failed.length} failed — run the script again to retry:`);
  failed.forEach((p) => console.log('  ' + p));
  process.exit(2);
}

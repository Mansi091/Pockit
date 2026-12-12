/** Card photos on disk + the existing database photo rules. Real PostgreSQL, real files. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setup, SKIP, type TestEnv } from './helpers.js';
import { signPhotoLink, sniffImage } from '../src/routes/images.js';

// Smallest valid-looking images (magic bytes + filler).
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50, 1)]);

describe('card photos', { skip: SKIP }, () => {
  let t: TestEnv;
  before(async () => {
    t = await setup();
  });
  after(async () => t?.close());

  const put = (token: string, path: string, body: Buffer, type = 'image/jpeg') =>
    t.app.inject({ method: 'PUT', url: `/images/${path}`, payload: body, headers: { authorization: `Bearer ${token}`, 'content-type': type } });
  const link = (token: string, path: string) => t.app.inject({ method: 'GET', url: `/images/${path}/link`, headers: { authorization: `Bearer ${token}` } });
  const fetchUrl = (url: string) => t.app.inject({ method: 'GET', url });

  async function contact(ownerId: string, shared: boolean) {
    const id = randomUUID();
    await t.owner(
      `insert into public.contacts (id, user_id, person_name, shared_with_org, card_image_path, created_at, updated_at)
       values ($1, $2, 'Card', $3, $4, now(), now())`,
      [id, ownerId, shared, `${ownerId}/${id}.jpg`],
    );
    return id;
  }

  it('recognises real image types only', () => {
    assert.equal(sniffImage(JPEG), 'image/jpeg');
    assert.equal(sniffImage(PNG), 'image/png');
    assert.equal(sniffImage(Buffer.from('<?php echo 1;')), null);
  });

  it('owner uploads, gets a short-lived link, and the link returns the same bytes', async () => {
    const a = await t.newUser();
    const c = await contact(a.id, false);
    const path = `${a.id}/${c}.jpg`;

    assert.equal((await put(a.token, path, JPEG)).statusCode, 200);
    assert.deepEqual(readFileSync(join(t.uploads, 'cards', a.id, `${c}.jpg`)), JPEG, 'stored on disk');

    const res = await link(a.token, path);
    assert.equal(res.statusCode, 200);
    const file = await fetchUrl(res.json().url);
    assert.equal(file.statusCode, 200);
    assert.equal(file.headers['content-type'], 'image/jpeg');
    assert.deepEqual(file.rawPayload, JPEG);
  });

  it('back side uses the _back name, like before', async () => {
    const a = await t.newUser();
    const c = await contact(a.id, false);
    assert.equal((await put(a.token, `${a.id}/${c}_back.jpg`, PNG, 'image/png')).statusCode, 200);
    assert.ok(existsSync(join(t.uploads, 'cards', a.id, `${c}_back.jpg`)));
  });

  it('nobody can upload into someone else\'s folder', async () => {
    const a = await t.newUser();
    const b = await t.newUser();
    const c = await contact(a.id, false);
    assert.equal((await put(b.token, `${a.id}/${c}.jpg`, JPEG)).statusCode, 403);
    assert.ok(!existsSync(join(t.uploads, 'cards', a.id, `${c}.jpg`)), 'no file written');
  });

  it('refuses non-images, bad names, path tricks and oversized files', async () => {
    const a = await t.newUser();
    const c = await contact(a.id, false);
    assert.equal((await put(a.token, `${a.id}/${c}.jpg`, Buffer.from('not an image'), 'application/octet-stream')).statusCode, 415);
    assert.equal((await put(a.token, `${a.id}/evil.jpg`, JPEG)).statusCode, 400);
    assert.equal((await put(a.token, `..%2F..%2Fetc/passwd.jpg`, JPEG)).statusCode, 400);
    assert.equal((await put(a.token, `${a.id}/${c}.php`, JPEG)).statusCode, 400);
    const big = Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]);
    assert.equal((await put(a.token, `${a.id}/${c}.jpg`, big)).statusCode, 413);
  });

  it('another user cannot get a link to your photo (looks like "not found")', async () => {
    const a = await t.newUser();
    const b = await t.newUser();
    const c = await contact(a.id, false);
    await put(a.token, `${a.id}/${c}.jpg`, JPEG);
    assert.equal((await link(b.token, `${a.id}/${c}.jpg`)).statusCode, 404);
  });

  it('links are tamper-proof and expire', async () => {
    const a = await t.newUser();
    const c = await contact(a.id, false);
    const path = `${a.id}/${c}.jpg`;
    await put(a.token, path, JPEG);
    const url: string = (await link(a.token, path)).json().url;
    assert.equal((await fetchUrl(url.replace(/sig=[^&]+/, 'sig=AAAA'))).statusCode, 403, 'tampered signature');
    const otherC = await contact(a.id, false);
    assert.equal((await fetchUrl(url.replace(c, otherC))).statusCode, 403, 'signature is for one photo only');
    const past = Math.floor(Date.now() / 1000) - 10;
    const expired = `/files/${path}?exp=${past}&sig=${signPhotoLink(t.config.filesSigningSecret, path, past)}`;
    assert.equal((await fetchUrl(expired)).statusCode, 403, 'expired');
  });

  it('a company admin sees photos of SHARED contacts only (same rule as before)', async () => {
    const ceo = await t.newUser();
    const staff = await t.newUser();
    const outsider = await t.newUser();
    const org = randomUUID();
    await t.owner(`insert into public.organizations (id, name, created_by) values ($1, 'Test Co', $2)`, [org, ceo.id]);
    await t.owner(
      `insert into public.organization_members (org_id, user_id, role, display_name) values ($1, $2, 'admin', 'CEO'), ($1, $3, 'member', 'Staff')`,
      [org, ceo.id, staff.id],
    );
    const shared = await contact(staff.id, true);
    const priv = await contact(staff.id, false);
    await put(staff.token, `${staff.id}/${shared}.jpg`, JPEG);
    await put(staff.token, `${staff.id}/${priv}.jpg`, JPEG);

    assert.equal((await link(ceo.token, `${staff.id}/${shared}.jpg`)).statusCode, 200, 'admin sees shared');
    assert.equal((await link(ceo.token, `${staff.id}/${priv}.jpg`)).statusCode, 404, 'admin never sees private');
    assert.equal((await link(outsider.token, `${staff.id}/${shared}.jpg`)).statusCode, 404, 'other companies see nothing');
  });

  it('only the owner can delete; the file is removed from disk', async () => {
    const a = await t.newUser();
    const b = await t.newUser();
    const c = await contact(a.id, false);
    const path = `${a.id}/${c}.jpg`;
    await put(a.token, path, JPEG);
    const del = (token: string) => t.app.inject({ method: 'DELETE', url: `/images/${path}`, headers: { authorization: `Bearer ${token}` } });
    assert.equal((await del(b.token)).statusCode, 404);
    assert.ok(existsSync(join(t.uploads, 'cards', a.id, `${c}.jpg`)));
    assert.equal((await del(a.token)).statusCode, 200);
    assert.ok(!existsSync(join(t.uploads, 'cards', a.id, `${c}.jpg`)));
    assert.equal((await link(a.token, path)).statusCode, 404);
  });
});

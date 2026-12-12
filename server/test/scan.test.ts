/**
 * Card reading (/scan-card) and account suspension (/admin/user-status).
 * Real PostgreSQL. Google Gemini and the Keycloak Admin API are replaced by
 * small local HTTP servers that answer like the real ones (tests only).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { setup, SKIP, type TestEnv } from './helpers.js';

const CARD = {
  lines: ['Asha Rao', 'Sales Head', 'Acme Pvt Ltd', '+91 98765 43210', 'asha@acme.in'],
  personName: 'Asha Rao', companyName: 'Acme Pvt Ltd', designation: 'Sales Head',
  phones: [{ number: '+91 98765 43210', type: 'mobile', extension: '' }, { number: '12', type: '', extension: '' }],
  emails: ['asha@acme.in'], website: '', websites: ['www.acme.in'],
  addresses: [{ label: 'Head', fullAddress: '1 MG Road, Pune', city: 'Pune', state: '', country: 'India', postalCode: '' }],
};
const JPEG_B64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 3)]).toString('base64');

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}
async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('card reading and suspension', { skip: SKIP }, () => {
  let t: TestEnv;
  // Stand-in Gemini: newest model "busy" when gemini.busy, otherwise reads the card.
  const gemini = { busy: false, answer: JSON.stringify(CARD), calls: [] as { model: string; key: string; hasImage: boolean }[] };
  // Stand-in Keycloak admin API.
  const kc = { fail: false, users: new Map<string, boolean>(), logouts: [] as string[] };
  let geminiServer: Server;
  let kcServer: Server;

  before(async () => {
    geminiServer = createServer(async (req, res) => {
      const body = await readBody(req);
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/models?')) {
        return res.end(JSON.stringify({ models: [
          { name: 'models/gemini-9.0-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-8.0-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-9.5-flash-preview', supportedGenerationMethods: ['generateContent'] },
        ] }));
      }
      const model = /^\/models\/([^:]+):generateContent$/.exec(req.url ?? '')?.[1] ?? '?';
      gemini.calls.push({ model, key: String(req.headers['x-goog-api-key']), hasImage: body.includes(JPEG_B64) });
      if (gemini.busy && model === 'gemini-9.0-flash') {
        res.statusCode = 503;
        return res.end(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'overloaded' } }));
      }
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: gemini.answer }] } }] }));
    });
    kcServer = createServer(async (req, res) => {
      const body = await readBody(req);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/realms/pockit/protocol/openid-connect/token') {
        const ok = body.includes('client_id=pockit-admin') && body.includes('client_secret=kc-secret') && body.includes('grant_type=client_credentials');
        res.statusCode = ok ? 200 : 401;
        return res.end(JSON.stringify(ok ? { access_token: 'admin-token' } : { error: 'unauthorized_client' }));
      }
      const m = /^\/admin\/realms\/pockit\/users\/([^/]+)(\/logout)?$/.exec(req.url ?? '');
      if (!m || req.headers.authorization !== 'Bearer admin-token') {
        res.statusCode = 401;
        return res.end('{}');
      }
      if (kc.fail) {
        res.statusCode = 500;
        return res.end('{}');
      }
      if (m[2]) kc.logouts.push(m[1]!);
      else kc.users.set(m[1]!, JSON.parse(body).enabled);
      res.statusCode = 204;
      res.end();
    });
    const geminiBase = await listen(geminiServer);
    const kcBase = await listen(kcServer);
    t = await setup({
      GEMINI_API_KEY: 'test-gemini-key',
      GEMINI_API_BASE: geminiBase,
      SCAN_DAILY_LIMIT: '3',
      KEYCLOAK_ISSUER: `${kcBase}/realms/pockit`,
      KEYCLOAK_ADMIN_CLIENT_ID: 'pockit-admin',
      KEYCLOAK_ADMIN_CLIENT_SECRET: 'kc-secret',
    });
  });
  after(async () => {
    await t?.close();
    geminiServer?.close();
    kcServer?.close();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const scan = (token: string, payload: Record<string, unknown> = { image: JPEG_B64, mimeType: 'image/jpeg' }) =>
    t.app.inject({ method: 'POST', url: '/scan-card', headers: auth(token), payload });
  const setStatus = (token: string, payload: Record<string, unknown>) =>
    t.app.inject({ method: 'POST', url: '/admin/user-status', headers: auth(token), payload });
  const activity = async (userId: string, event: string) =>
    (await t.owner('select count(*)::int as n from public.platform_activity_events where actor_id = $1 and event_type = $2', [userId, event])).rows[0]!.n as number;

  it('reads a card: same answer shape as before, key stays on the server', async () => {
    const a = await t.newUser();
    gemini.calls.length = 0;
    const res = await scan(a.token);
    assert.equal(res.statusCode, 200, res.body);
    const out = res.json();
    assert.equal(out.fields.personName, 'Asha Rao');
    assert.equal(out.fields.companyName, 'Acme Pvt Ltd');
    assert.equal(out.fields.phone, '+91 98765 43210', 'too-short numbers dropped');
    assert.deepEqual(out.fields.phones, [{ raw: '+91 98765 43210', label: 'mobile', extension: null }]);
    assert.equal(out.fields.website, 'www.acme.in');
    assert.equal(out.fields.addresses[0].label, 'head');
    assert.equal(out.lines.length, 5);
    assert.deepEqual(gemini.calls, [{ model: 'gemini-9.0-flash', key: 'test-gemini-key', hasImage: true }], 'newest stable model, never previews');
    assert.ok(!res.body.includes('test-gemini-key'));
    assert.equal(await activity(a.id, 'ocr_succeeded'), 1, 'counted for the Super Admin reports');
  });

  it('falls back to the next model when the newest one is busy', async () => {
    const a = await t.newUser();
    gemini.busy = true;
    gemini.calls.length = 0;
    try {
      const res = await scan(a.token);
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(gemini.calls.map((c) => c.model), ['gemini-9.0-flash', 'gemini-9.0-flash', 'gemini-8.0-flash'], 'one retry, then the backup model');
    } finally {
      gemini.busy = false;
    }
  });

  it('refuses bad input before calling Gemini', async () => {
    const a = await t.newUser();
    gemini.calls.length = 0;
    assert.equal((await scan(a.token, { image: JPEG_B64, mimeType: 'image/gif' })).statusCode, 415);
    assert.equal((await scan(a.token, { image: '', mimeType: 'image/jpeg' })).statusCode, 400);
    assert.equal((await scan(a.token, { image: 'not base64!!', mimeType: 'image/jpeg' })).statusCode, 400);
    assert.equal((await scan(a.token, { image: `data:image/png;base64,${JPEG_B64}`, mimeType: 'image/jpeg' })).statusCode, 400, 'type mismatch');
    assert.equal((await t.app.inject({ method: 'POST', url: '/scan-card', payload: { image: JPEG_B64, mimeType: 'image/jpeg' } })).statusCode, 401);
    assert.equal(gemini.calls.length, 0);
  });

  it('unreadable or empty answers give a clear message', async () => {
    const a = await t.newUser();
    try {
      gemini.answer = 'sorry, no json here';
      assert.equal((await scan(a.token)).json().code, 'structured_parse');
      gemini.answer = JSON.stringify({ ...CARD, lines: [], personName: '', companyName: '', designation: '', phones: [], emails: [], websites: [], addresses: [] });
      assert.equal((await scan(a.token)).json().code, 'empty_extraction');
      assert.equal(await activity(a.id, 'ocr_failed'), 2);
    } finally {
      gemini.answer = JSON.stringify(CARD);
    }
  });

  it('daily limit per user (3 in this test)', async () => {
    const a = await t.newUser();
    for (let i = 0; i < 3; i++) assert.equal((await scan(a.token)).statusCode, 200);
    const fourth = await scan(a.token);
    assert.equal(fourth.statusCode, 429);
    assert.equal(fourth.json().code, 'daily_limit');
    const b = await t.newUser();
    assert.equal((await scan(b.token)).statusCode, 200, 'other users are not affected');
  });

  it('Super Admin suspends: login disabled in Keycloak, signed out, data and scanning blocked; re-activate restores', async () => {
    const boss = await t.newUser();
    await t.owner('insert into public.platform_admins (user_id) values ($1)', [boss.id]);
    const sub = randomUUID();
    const victimToken = await t.sign({ sub, email: `${sub.slice(0, 8)}@test.example`, email_verified: true });
    const victimId = (await t.app.inject({ method: 'GET', url: '/me', headers: auth(victimToken) })).json().id as string;

    const normal = await t.newUser();
    assert.equal((await setStatus(normal.token, { userId: victimId, suspend: true, reasonCode: 'other' })).statusCode, 403, 'only Super Admin');
    assert.equal((await setStatus(boss.token, { userId: victimId, suspend: true, reasonCode: 'made_up' })).statusCode, 400);
    assert.equal(kc.users.has(sub), false, 'nothing changed in Keycloak');

    const res = await setStatus(boss.token, { userId: victimId, suspend: true, reasonCode: 'security_risk' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { success: true, status: 'suspended' });
    assert.equal(kc.users.get(sub), false, 'Keycloak login disabled');
    assert.ok(kc.logouts.includes(sub), 'signed out everywhere');
    assert.equal((await scan(victimToken)).json().code, 'account_suspended', 'even with an old token, scanning is refused');

    const back = await setStatus(boss.token, { userId: victimId, suspend: false, reasonCode: 'user_requested' });
    assert.equal(back.statusCode, 200, back.body);
    assert.equal(kc.users.get(sub), true);
    assert.equal((await scan(victimToken)).statusCode, 200);
  });

  it('if Keycloak fails, data access stays blocked and the Super Admin is told', async () => {
    const boss = await t.newUser();
    await t.owner('insert into public.platform_admins (user_id) values ($1)', [boss.id]);
    const victim = await t.newUser();
    kc.fail = true;
    try {
      const res = await setStatus(boss.token, { userId: victim.id, suspend: true, reasonCode: 'other' });
      assert.equal(res.statusCode, 502);
      assert.equal(res.json().code, 'auth_reconciliation_incomplete');
      assert.equal((await scan(victim.token)).json().code, 'account_suspended');
    } finally {
      kc.fail = false;
    }
  });
});

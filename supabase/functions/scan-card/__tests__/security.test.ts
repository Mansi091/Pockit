type SecurityModule = {
  allowedOrigins: (raw: string | undefined) => string[];
  checkOrigin: (origin: string | null, allowed: string[]) => string | null | false;
  dailyScanLimit: (raw: string | undefined) => number;
  consumeScanQuota: (url: string, auth: string, key: string, limit: number, fetcher?: typeof fetch) => Promise<'ok' | 'limited' | 'unavailable'>;
  withAllowedOrigin: (req: Request, handler: (req: Request) => Promise<Response>, allowed: string[]) => Promise<Response>;
  resolveServerKey: (get: (name: string) => string | undefined) => string;
  serverKeyHeaders: (key: string) => Record<string, string>;
};

let edge: SecurityModule;

beforeAll(() => {
  Object.defineProperty(globalThis, 'Deno', {
    configurable: true,
    value: { serve: jest.fn(), env: { get: jest.fn() } },
  });
  edge = require('../index') as SecurityModule;
});

afterAll(() => {
  delete (globalThis as typeof globalThis & { Deno?: unknown }).Deno;
});

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('only Pockit websites may call scan-card', () => {
  const allowed = ['https://pockit-theta.vercel.app', 'http://localhost:8081'];

  it('defaults to the live site and local development; a secret can replace the list', () => {
    expect(edge.allowedOrigins(undefined)).toEqual(allowed);
    expect(edge.allowedOrigins(' https://cards.mycompany.com/ , https://x.example ')).toEqual(['https://cards.mycompany.com', 'https://x.example']);
  });

  it('accepts listed sites, refuses others, and leaves non-browser calls to the sign-in check', () => {
    expect(edge.checkOrigin('https://pockit-theta.vercel.app', allowed)).toBe('https://pockit-theta.vercel.app');
    expect(edge.checkOrigin('https://evil.example', allowed)).toBe(false);
    expect(edge.checkOrigin('https://pockit-theta.vercel.app.evil.example', allowed)).toBe(false);
    expect(edge.checkOrigin(null, allowed)).toBeNull();
  });

  it('answers other websites with 403 without running the scan', async () => {
    const handler = jest.fn(async () => reply(200, { ok: true }));
    const res = await edge.withAllowedOrigin(new Request('https://x/scan', { method: 'POST', headers: { Origin: 'https://evil.example' } }), handler, allowed);
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('echoes the allowed site instead of "*"', async () => {
    const handler = async () => new Response('{}', { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
    const res = await edge.withAllowedOrigin(new Request('https://x/scan', { headers: { Origin: 'http://localhost:8081' } }), handler, allowed);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8081');
    expect(res.headers.get('Vary')).toBe('Origin');
  });
});

describe('server key works with both Supabase key systems', () => {
  const env = (vars: Record<string, string>) => (name: string) => vars[name];

  it('prefers the legacy service-role key, then the new secret key (self-hosted or cloud)', () => {
    expect(edge.resolveServerKey(env({ SUPABASE_SERVICE_ROLE_KEY: 'eyJ.legacy', SUPABASE_SECRET_KEY: 'sb_secret_x' }))).toBe('eyJ.legacy');
    expect(edge.resolveServerKey(env({ SUPABASE_SECRET_KEY: 'sb_secret_self' }))).toBe('sb_secret_self');
    expect(edge.resolveServerKey(env({ SUPABASE_SECRET_KEYS: '{"default":"sb_secret_cloud"}' }))).toBe('sb_secret_cloud');
    expect(edge.resolveServerKey(env({ SUPABASE_SECRET_KEYS: 'not json' }))).toBe('');
    expect(edge.resolveServerKey(env({}))).toBe('');
  });

  it('sends a new secret key only as apikey, a legacy key also as Bearer', () => {
    expect(edge.serverKeyHeaders('sb_secret_abc')).toEqual({ apikey: 'sb_secret_abc' });
    expect(edge.serverKeyHeaders('eyJ.legacy')).toEqual({ apikey: 'eyJ.legacy', Authorization: 'Bearer eyJ.legacy' });
  });
});

describe('daily scan limit', () => {
  it('uses the SCAN_DAILY_LIMIT secret when it is a sane number, else 100', () => {
    expect(edge.dailyScanLimit(undefined)).toBe(100);
    expect(edge.dailyScanLimit('250')).toBe(250);
    expect(edge.dailyScanLimit('0')).toBe(100);
    expect(edge.dailyScanLimit('abc')).toBe(100);
    expect(edge.dailyScanLimit('5000')).toBe(100);
  });

  it('blocks only when the database says the limit is reached', async () => {
    const ok = jest.fn(async () => reply(200, true)) as unknown as typeof fetch;
    const limited = jest.fn(async () => reply(200, false)) as unknown as typeof fetch;
    expect(await edge.consumeScanQuota('https://db', 'Bearer t', 'k', 100, ok)).toBe('ok');
    expect(await edge.consumeScanQuota('https://db', 'Bearer t', 'k', 100, limited)).toBe('limited');
  });

  it('never blocks scanning when the counter is unavailable (e.g. 0012 not installed)', async () => {
    const missing = jest.fn(async () => reply(404, { code: 'PGRST202' })) as unknown as typeof fetch;
    const down = jest.fn(async () => { throw new Error('network'); }) as unknown as typeof fetch;
    expect(await edge.consumeScanQuota('https://db', 'Bearer t', 'k', 100, missing)).toBe('unavailable');
    expect(await edge.consumeScanQuota('https://db', 'Bearer t', 'k', 100, down)).toBe('unavailable');
  });

  it('sends the user\'s own sign-in, so each person only uses up their own quota', async () => {
    const spy = jest.fn(async () => reply(200, true));
    await edge.consumeScanQuota('https://db', 'Bearer user-token', 'pub-key', 100, spy as unknown as typeof fetch);
    const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://db/rest/v1/rpc/consume_scan_quota');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer user-token');
    expect(JSON.parse(String(init.body))).toEqual({ p_daily_limit: 100 });
  });
});

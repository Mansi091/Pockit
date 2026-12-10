// Pockit — Edge Function `scan-card` (used by the WEB app; phones read cards on-device).
//
// POST { image: <base64 JPEG/PNG, no data: prefix>, mimeType: "image/jpeg" }
//   → { lines: string[], fields: { personName, companyName, designation, phone, email, website, address,
//                                    phones: [{ raw, label, extension }], addresses: [{ label, fullAddress, city, state, country, postalCode }] } }
//
// Security
//   • Only signed-in Pockit users: the caller's access token is checked with Supabase Auth.
//   • The Gemini key is read from the function's secrets (GEMINI_API_KEY). It never
//     reaches the browser. Optional secret GEMINI_MODEL pins a model; otherwise the
//     newest stable "gemini-<version>-flash" model your key can use is picked.
//   • Only Pockit's own websites may call it from a browser (secret ALLOWED_ORIGINS,
//     comma-separated; default: the Vercel site and localhost:8081).
//   • Each user may read at most SCAN_DAILY_LIMIT cards per day (default 100;
//     needs migration 0012). Suspended accounts are refused (migration 0010).
//
// Deploy: Supabase Dashboard → Edge Functions → Deploy a new function → Via editor,
// name it `scan-card`, paste this file, Deploy. Then Edge Functions → Secrets → GEMINI_API_KEY.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const API = 'https://generativelanguage.googleapis.com/v1beta';
const MAX_BASE64 = 6_000_000; // ≈4.5 MB image
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const AUTH_TIMEOUT_MS = 8_000;
const MODEL_LIST_TIMEOUT_MS = 10_000;
const GEMINI_REQUEST_TIMEOUT_MS = 30_000;
const GEMINI_TOTAL_TIMEOUT_MS = 105_000;
const GEMINI_503_MAX_RETRIES = 2; // 3 attempts total
const GEMINI_RETRY_BASE_MS = 300;
const GEMINI_RETRY_MAX_MS = 1_000;
const GEMINI_RETRY_JITTER_MS = 250;
const GEMINI_429_RETRY_MAX_MS = 1_500;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// ── Which websites may call this function ──────────────────────────────
// Browsers send an Origin header; only Pockit's own sites are allowed.
// Override with the secret ALLOWED_ORIGINS (comma-separated) when the site
// moves, e.g. to your own server. Calls without an Origin (not a browser)
// still need a valid Pockit sign-in like every other call.
const DEFAULT_ALLOWED_ORIGINS = ['https://pockit-theta.vercel.app', 'http://localhost:8081'];

export function allowedOrigins(raw: string | undefined): string[] {
  const list = (raw ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_ORIGINS;
}

/** null = no Origin (not a browser); false = a website that is not allowed. */
export function checkOrigin(origin: string | null, allowed: string[]): string | null | false {
  if (!origin) return null;
  return allowed.includes(origin.replace(/\/+$/, '')) ? origin : false;
}

// ── Daily scan limit (migration 0012) ──────────────────────────────────
export function dailyScanLimit(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 100;
}

/**
 * Counts one scan for the signed-in user. 'limited' only when the database
 * says today's limit is used up. If the counter itself can't be reached
 * (e.g. 0012 not installed yet), scanning is NOT blocked — it is logged.
 */
export async function consumeScanQuota(
  supabaseUrl: string, authHeader: string, appKey: string, limit: number, fetcher: typeof fetch = fetch,
): Promise<'ok' | 'limited' | 'unavailable'> {
  try {
    const res = await fetcher(`${supabaseUrl}/rest/v1/rpc/consume_scan_quota`, {
      method: 'POST',
      headers: { Authorization: authHeader, apikey: appKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_daily_limit: limit }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return 'unavailable';
    }
    return (await res.json()) === false ? 'limited' : 'ok';
  } catch {
    return 'unavailable';
  }
}

/**
 * The server's own admin key, for either Supabase key system: legacy JWT
 * service-role key, or a new secret key (SUPABASE_SECRET_KEY on self-hosted,
 * SUPABASE_SECRET_KEYS JSON on Supabase Cloud).
 */
export function resolveServerKey(get: (name: string) => string | undefined): string {
  const legacy = get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  const single = get('SUPABASE_SECRET_KEY');
  if (single) return single;
  try {
    const all = JSON.parse(get('SUPABASE_SECRET_KEYS') ?? '{}') as Record<string, unknown>;
    const key = all.default ?? Object.values(all)[0];
    if (typeof key === 'string') return key;
  } catch {
    // not set / not JSON
  }
  return '';
}

/** New secret keys (sb_secret_…) go in the apikey header only; legacy JWT keys also as Bearer. */
export function serverKeyHeaders(key: string): Record<string, string> {
  return key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
}

async function recordOcrActivity(event: 'ocr_succeeded' | 'ocr_failed', userId: string) {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = resolveServerKey((name) => Deno.env.get(name));
  if (!url || !serviceKey) return;
  try {
    const response = await fetch(`${url}/rest/v1/rpc/record_platform_activity`, {
      method: 'POST',
      headers: { ...serverKeyHeaders(serviceKey), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(1_200),
      body: JSON.stringify({ p_event: event, p_source: 'scan-card', p_actor_id: userId }),
    });
    if (!response.ok) console.error('scan-card activity logging failed', { stage: 'activity_log', status: response.status });
    await response.body?.cancel().catch(() => {});
  } catch {
    console.error('scan-card activity logging failed', { stage: 'activity_log', status: 'network' });
  }
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const controller = new AbortController();
  let rejectTimeout: (reason: unknown) => void = () => {};
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    rejectTimeout(new DOMException('Request timed out.', 'TimeoutError'));
    controller.abort();
  }, timeoutMs);
  try {
    const response = await Promise.race([
      fetcher(input, { ...init, signal: controller.signal }),
      timeout,
    ]);
    const body = response.body
      ? await Promise.race([response.arrayBuffer(), timeout])
      : null;
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function geminiRequestTimeoutMs(deadline: number, now = Date.now()): number {
  return Math.min(GEMINI_REQUEST_TIMEOUT_MS, Math.max(0, deadline - now));
}

export function normalizeBase64Image(image: string, mimeType: string): string | null {
  const dataUrl = /^data:(image\/(?:jpeg|png|webp));base64,(.*)$/is.exec(image);
  const base64 = dataUrl ? dataUrl[2]! : image;
  if (dataUrl && dataUrl[1]!.toLowerCase() !== mimeType) return null;
  if (!base64 || base64.length > MAX_BASE64 || base64.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) return null;
  try {
    const decoded = atob(base64);
    if (btoa(decoded) !== base64) return null;
  } catch {
    return null;
  }
  return base64;
}

type GeminiContactResult = {
  lines: string[];
  personName: string;
  companyName: string;
  designation: string;
  phones: { number: string; type: string; extension: string }[];
  emails: string[];
  website: string;
  websites: string[];
  addresses: {
    label: string;
    fullAddress: string;
    city: string;
    state: string;
    country: string;
    postalCode: string;
  }[];
};

type ParsedGeminiContact =
  | { kind: 'ok'; value: GeminiContactResult }
  | { kind: 'empty' }
  | { kind: 'invalid' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isGeminiContactResult(value: unknown): value is GeminiContactResult {
  if (!isRecord(value)
    || !Array.isArray(value.lines) || !value.lines.every((item) => typeof item === 'string')
    || typeof value.personName !== 'string' || typeof value.companyName !== 'string'
    || typeof value.designation !== 'string' || typeof value.website !== 'string'
    || !Array.isArray(value.emails) || !value.emails.every((item) => typeof item === 'string')
    || !Array.isArray(value.websites) || !value.websites.every((item) => typeof item === 'string')
    || !Array.isArray(value.phones) || !value.phones.every((phone) => isRecord(phone)
      && typeof phone.number === 'string' && typeof phone.type === 'string' && typeof phone.extension === 'string')
    || !Array.isArray(value.addresses) || !value.addresses.every((address) => isRecord(address)
      && typeof address.label === 'string' && typeof address.fullAddress === 'string'
      && typeof address.city === 'string' && typeof address.state === 'string'
      && typeof address.country === 'string' && typeof address.postalCode === 'string')) return false;
  return true;
}

function hasUsableGeminiContactData(value: GeminiContactResult): boolean {
  return value.lines.some((line) => line.trim())
    || [value.personName, value.companyName, value.designation, value.website]
      .some((field) => field.trim())
    || value.phones.some((phone) => phone.number.trim())
    || value.emails.some((email) => email.trim())
    || value.websites.some((website) => website.trim())
    || value.addresses.some((address) => address.fullAddress.trim());
}

export function parseGeminiContactResponse(text: string): ParsedGeminiContact {
  let emptyResult = false;
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const char = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') depth++;
      else if (char === '}' && --depth === 0) {
        try {
          const parsed: unknown = JSON.parse(text.slice(start, i + 1));
          if (!isGeminiContactResult(parsed)) break;
          if (!hasUsableGeminiContactData(parsed)) {
            emptyResult = true;
            break;
          }
          return { kind: 'ok', value: parsed };
        } catch {
          break;
        }
      }
    }
  }
  return emptyResult ? { kind: 'empty' } : { kind: 'invalid' };
}

const MAX_MODELS = 3; // the newest model is often overloaded (503): fall back to up to 2 others
// Google routes these deprecated model IDs to their replacements, so they are
// not independent fallbacks when the replacement is overloaded or timing out.
const REDIRECTED_MODEL_ALIASES = new Set([
  'models/gemini-3.7-flash', // redirected to gemini-3.8-flash
  'models/gemini-3.5-flash', // redirected to gemini-3.6-flash
]);

let cachedModels: string[] | null = null;

/**
 * Stable Gemini models to try, best first: every "gemini-<v>-flash" (newest
 * first), then "gemini-<v>-flash-lite" (newest first). Previews/experiments are
 * never used. Pure, so it can be unit-tested.
 */
export function orderGeminiModels(models: { name: string; supportedGenerationMethods?: string[] }[], limit = MAX_MODELS): string[] {
  return models
    .map((m) => {
      const hit = /^models\/gemini-(\d+(?:\.\d+)?)-flash(-lite)?$/.exec(m.name);
      return hit && !REDIRECTED_MODEL_ALIASES.has(m.name) && m.supportedGenerationMethods?.includes('generateContent')
        ? { name: m.name, version: Number(hit[1]), lite: !!hit[2] }
        : null;
    })
    .filter((x): x is { name: string; version: number; lite: boolean } => !!x)
    .sort((a, b) => Number(a.lite) - Number(b.lite) || b.version - a.version)
    .slice(0, limit)
    .map((x) => x.name);
}

/**
 * Models to try for this request. GEMINI_MODEL (if set) goes first; the
 * automatic list follows it as a fallback so one overloaded model never
 * stops card reading.
 */
async function pickModels(key: string): Promise<string[]> {
  const pinnedRaw = Deno.env.get('GEMINI_MODEL');
  const pinned = pinnedRaw ? (pinnedRaw.startsWith('models/') ? pinnedRaw : `models/${pinnedRaw}`) : null;
  if (!cachedModels) {
    try {
      const res = await fetchWithTimeout(`${API}/models?pageSize=1000`, {
        headers: { 'x-goog-api-key': key },
      }, MODEL_LIST_TIMEOUT_MS);
      if (!res.ok) throw new Error(`Could not list Gemini models (${res.status}). Check GEMINI_API_KEY.`);
      const { models = [] } = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
      cachedModels = orderGeminiModels(models);
    } catch (e) {
      if (!pinned) throw e;
      cachedModels = [];
    }
  }
  const list = pinned ? [pinned, ...cachedModels.filter((m) => m !== pinned)] : cachedModels;
  if (!list.length) throw new Error('No stable Gemini Flash model is available for this key. Set the GEMINI_MODEL secret.');
  return list.slice(0, MAX_MODELS);
}

const PROMPT = `You are reading a photo of a business card (possibly both sides, possibly rotated).
Return JSON only, following the schema.
- "lines": every line of text exactly as printed, top to bottom.
- Fields: copy values EXACTLY as printed. Never guess or invent. Use "" when a field is not on the card.
- personName: the person's name only (no title like "Mr."), not the company.
- companyName: the organisation's name.
- designation: the job title.
- phones: EVERY number on the card, including fax numbers, each as its own item:
    number    = digits as printed INCLUDING any country/area code (e.g. "+91-44 42235400"); leave out
                notes like "(D)" and the extension.
    type      = what the card calls it: "mobile", "landline" (Tel/Ph/Board), "office", "direct" (D/Direct),
                "fax", "whatsapp", or "" when the card gives no label. Do not guess.
    extension = digits after "Ext"/"Extn"/"x", else "".
  "Fax: 228747, 227343" with one shared prefix = two numbers: write the second one in full with the same prefix.
- emails: every email address.
- websites: every website/URL, each as its own string and without "Website:" labels.
- addresses: EVERY separate postal address on the card, each as its own item (do not merge them):
    label       = "registered", "corporate", "head", "branch", "regional", "factory" (also works/plant),
                  "warehouse", "office", "home", or "other" when the card does not say.
    fullAddress = the complete address on one line, parts separated by ", ", without the label words.
    city, state, country, postalCode = only when printed on the card, else "".`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    lines: { type: 'ARRAY', items: { type: 'STRING' } },
    personName: { type: 'STRING' },
    companyName: { type: 'STRING' },
    designation: { type: 'STRING' },
    phones: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { number: { type: 'STRING' }, type: { type: 'STRING' }, extension: { type: 'STRING' } },
        required: ['number', 'type', 'extension'],
      },
    },
    emails: { type: 'ARRAY', items: { type: 'STRING' } },
    website: { type: 'STRING' },
    websites: { type: 'ARRAY', items: { type: 'STRING' } },
    addresses: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          label: { type: 'STRING' },
          fullAddress: { type: 'STRING' },
          city: { type: 'STRING' },
          state: { type: 'STRING' },
          country: { type: 'STRING' },
          postalCode: { type: 'STRING' },
        },
        required: ['label', 'fullAddress', 'city', 'state', 'country', 'postalCode'],
      },
    },
  },
  required: ['lines', 'personName', 'companyName', 'designation', 'phones', 'emails', 'website', 'websites', 'addresses'],
};

const PHONE_TYPES = ['mobile', 'landline', 'office', 'direct', 'fax', 'whatsapp'];
const ADDRESS_LABELS = ['registered', 'corporate', 'head', 'branch', 'regional', 'factory', 'warehouse', 'office', 'home', 'other'];

export interface GeminiRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (response: Response, attempt: number, retryInMs: number) => void | Promise<void>;
}

/** Parse only a bounded retry hint. Never use provider text as a delay. */
export async function geminiRetryDelayMs(response: Response): Promise<number | null> {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1_000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms) && ms >= 0) return Math.min(Math.ceil(ms), 60_000);
  }
  try {
    const body = await response.clone().json() as { error?: { details?: unknown[] } };
    for (const detail of body?.error?.details ?? []) {
      if (!isRecord(detail) || typeof detail.retryDelay !== 'string') continue;
      const hit = /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay);
      if (hit) return Math.min(Math.ceil(Number(hit[1]) * 1_000), 60_000);
    }
  } catch {
    // Ignore malformed bodies.
  }
  return null;
}

/** Retry temporary Gemini 503s, and 429s only when Google gives a short explicit retry hint. */
export async function fetchGeminiWith503Retry(
  send: () => Promise<Response>,
  options: GeminiRetryOptions = {},
): Promise<{ response: Response; attempts: number }> {
  const maxRetries = Math.max(0, Math.min(2, options.maxRetries ?? GEMINI_503_MAX_RETRIES));
  const baseDelayMs = options.baseDelayMs ?? GEMINI_RETRY_BASE_MS;
  const maxDelayMs = options.maxDelayMs ?? GEMINI_RETRY_MAX_MS;
  const jitterMs = options.jitterMs ?? GEMINI_RETRY_JITTER_MS;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; ; attempt++) {
    const response = await send();
    const is503 = response.status === 503;
    const providerDelay = response.status === 429 ? await geminiRetryDelayMs(response) : null;
    const retry429 = providerDelay !== null && providerDelay <= GEMINI_429_RETRY_MAX_MS;
    if ((!is503 && !retry429) || attempt > maxRetries) return { response, attempts: attempt };

    const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    const retryInMs = is503
      ? exponential + Math.floor(Math.max(0, Math.min(0.999999, random())) * jitterMs)
      : providerDelay!;
    await options.onRetry?.(response, attempt, retryInMs);
    await sleep(retryInMs);
  }
}

/** Log an allowlist of non-sensitive Gemini error metadata, never provider messages or payloads. */
export async function geminiErrorDiagnostics(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type')?.split(';')[0]?.slice(0, 80) ?? 'unknown';
  try {
    const body = await response.clone().json() as {
      error?: { code?: unknown; status?: unknown; details?: unknown[] };
    };
    const error = body?.error;
    if (!error || typeof error !== 'object') return { contentType, body: 'omitted_unrecognized_error_shape' };
    const providerReasons = Array.isArray(error.details)
      ? error.details.flatMap((detail) => {
          if (!isRecord(detail) || typeof detail.reason !== 'string') return [];
          return /^[A-Z0-9_]{1,64}$/.test(detail.reason) ? [detail.reason] : [];
        }).slice(0, 4)
      : [];
    const retryDelayMs = await geminiRetryDelayMs(response);
    return {
      contentType,
      ...(typeof error.code === 'number' ? { code: error.code } : {}),
      ...(typeof error.status === 'string' && /^[A-Z_]{1,40}$/.test(error.status) ? { providerStatus: error.status } : {}),
      ...(providerReasons.length ? { providerReasons } : {}),
      ...(retryDelayMs !== null ? { retryDelayMs } : {}),
    };
  } catch {
    return { contentType, body: 'omitted_unparseable_error_body' };
  }
}

export function geminiUnavailableResponse(): Response {
  return json({
    error: 'Card reading is temporarily unavailable. Please wait a moment and try again.',
    code: 'gemini_unavailable',
  }, 503);
}

async function handleScan(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  // 1. Signed-in Pockit users only. Ask Supabase Auth who owns the access token,
  //    using the app's own public key from the request (works with legacy anon
  //    keys and the newer publishable keys alike).
  const authHeader = req.headers.get('Authorization') ?? '';
  const appKey = req.headers.get('apikey') ?? '';
  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  if (!/^Bearer\s+\S+/i.test(authHeader) || !appKey || !supabaseUrl) return json({ error: 'Please sign in to scan cards.' }, 401);
  let who: Response;
  try {
    who = await fetchWithTimeout(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: authHeader, apikey: appKey },
    }, AUTH_TIMEOUT_MS);
  } catch {
    console.error('scan-card auth lookup failed', { stage: 'auth_network' });
    return json({ error: 'Could not verify your sign-in. Check your connection and try again.', code: 'auth_unavailable' }, 503);
  }
  if (!who.ok) return json({ error: 'Please sign in to scan cards.' }, 401);
  let authUser: { id?: unknown };
  try {
    authUser = await who.json();
  } catch {
    return json({ error: 'Could not verify your sign-in. Check your connection and try again.', code: 'auth_unavailable' }, 503);
  }
  if (typeof authUser.id !== 'string') return json({ error: 'Please sign in to scan cards.' }, 401);

  // Deny suspended accounts before reading the image or calling Gemini. This
  // is backed by the same status check used by restrictive RLS policies.
  try {
    const active = await fetchWithTimeout(`${supabaseUrl}/rest/v1/rpc/is_platform_user_active`, {
      method: 'POST',
      headers: { Authorization: authHeader, apikey: appKey, 'Content-Type': 'application/json' },
      body: '{}',
    }, AUTH_TIMEOUT_MS);
    if (!active.ok) {
      console.error('scan-card account status lookup failed', { stage: 'suspension_check', status: active.status });
      return json({ error: 'Could not verify account access right now. Please retry shortly.', code: 'account_status_unavailable' }, 503);
    }
    if (await active.json() !== true) return json({ error: 'This account is suspended. Contact your Pockit administrator.', code: 'account_suspended' }, 403);
  } catch {
    console.error('scan-card account status lookup failed', { stage: 'suspension_check', status: 'network' });
    return json({ error: 'Could not verify account access right now. Please retry shortly.', code: 'account_status_unavailable' }, 503);
  }

  // 2. Validate input.
  const geminiKey = Deno.env.get('GEMINI_API_KEY');
  if (!geminiKey) return json({ error: 'Card reading is not configured: add the GEMINI_API_KEY secret.' }, 500);
  let body: { image?: unknown; mimeType?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid request.' }, 400);
  }
  const imageInput = typeof body.image === 'string' ? body.image : '';
  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.toLowerCase() : '';
  if (!ALLOWED_TYPES.includes(mimeType)) return json({ error: 'Please use a JPG, PNG or WebP image.' }, 415);
  if (!imageInput) return json({ error: 'No image received.' }, 400);
  if (imageInput.length > MAX_BASE64 + 64) return json({ error: 'Image is too large.' }, 413);
  const image = normalizeBase64Image(imageInput, mimeType);
  if (!image) return json({ error: 'The image is not valid Base64. Please choose the image again.' }, 400);
  if (image.length > MAX_BASE64) return json({ error: 'Image is too large.' }, 413);

  // Daily limit per user, counted only for valid requests, before Gemini is paid.
  const limit = dailyScanLimit(Deno.env.get('SCAN_DAILY_LIMIT'));
  const quota = await consumeScanQuota(supabaseUrl, authHeader, appKey, limit);
  if (quota === 'limited') {
    return json({
      error: `You've reached today's limit of ${limit} card scans on the website. It resets at midnight. You can still add contacts manually.`,
      code: 'daily_limit',
    }, 429);
  }
  if (quota === 'unavailable') console.warn('scan-card daily limit check unavailable', { stage: 'scan_quota' });

  // 3. Select the model and submit only normalized image bytes + prompt.
  let models: string[];
  try {
    models = await pickModels(geminiKey);
  } catch {
    console.error('scan-card model selection failed', { stage: 'model_selection' });
    await recordOcrActivity('ocr_failed', authUser.id);
    return json({ error: 'The card-reading service is unavailable. Please try again later.', code: 'model_unavailable' }, 502);
  }
  const requestBody = JSON.stringify({
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType, data: image } }, { text: PROMPT }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA },
  });

  // Try each model in turn. A model that is overloaded (503) or not available
  // to this key (404) hands over to the next one; anything else is final.
  let res: Response | null = null;
  let model = models[0]!;
  let attempts = 0;
  const geminiDeadline = Date.now() + GEMINI_TOTAL_TIMEOUT_MS;
  for (const [i, candidate] of models.entries()) {
    model = candidate;
    try {
      const result = await fetchGeminiWith503Retry(
        () => {
          const timeoutMs = geminiRequestTimeoutMs(geminiDeadline);
          if (!timeoutMs) throw new Error('Gemini request budget exhausted.');
          return fetchWithTimeout(`${API}/${candidate}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
            body: requestBody,
          }, timeoutMs);
        },
        {
          maxRetries: 1, // 2 tries per model; other models are the better retry
          onRetry: async (retryResponse, attempt, retryInMs) => {
            console.warn('scan-card Gemini temporary failure; retrying', {
              stage: 'gemini_http', model: candidate, status: retryResponse.status, attempt, retryInMs,
              providerError: await geminiErrorDiagnostics(retryResponse),
            });
          },
        },
      );
      res = result.response;
      attempts = result.attempts;
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      if (Date.now() >= geminiDeadline) {
        console.warn('scan-card Gemini total request budget exhausted', { stage: 'gemini_budget' });
        await recordOcrActivity('ocr_failed', authUser.id);
        return geminiUnavailableResponse();
      }
      if (timedOut && i < models.length - 1) {
        console.warn('scan-card Gemini request timed out; trying next model', {
          stage: 'gemini_timeout', model: candidate, attempt: attempts + 1, next: models[i + 1],
        });
        continue;
      }
      if (timedOut) {
        console.warn('scan-card Gemini request timed out', {
          stage: 'gemini_timeout', model: candidate, attempt: attempts + 1,
        });
        await recordOcrActivity('ocr_failed', authUser.id);
        return geminiUnavailableResponse();
      }
      console.error('scan-card Gemini request failed', { stage: 'gemini_network', model: candidate, attempt: attempts + 1 });
      await recordOcrActivity('ocr_failed', authUser.id);
      return json({ error: 'Could not reach the card-reading service. Check your connection and try again.', code: 'gemini_network' }, 502);
    }
    const handOver = (res.status === 503 || res.status === 404) && i < models.length - 1;
    if (!handOver) break;
    console.warn('scan-card Gemini model unavailable; trying the next model', {
      stage: 'model_fallback', model: candidate, status: res.status, next: models[i + 1],
      providerError: await geminiErrorDiagnostics(res),
    });
  }
  if (!res) return geminiUnavailableResponse();
  if (!res.ok) {
    const providerError = await geminiErrorDiagnostics(res);
    console.error('scan-card Gemini request rejected', {
      stage: 'gemini_http', model, status: res.status, attempts, providerError,
    });
    if (res.status === 429) {
      await recordOcrActivity('ocr_failed', authUser.id);
      const retryDelayMs = await geminiRetryDelayMs(res);
      const headers = retryDelayMs !== null
        ? { ...CORS, 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil(retryDelayMs / 1_000)) }
        : { ...CORS, 'Content-Type': 'application/json' };
      return new Response(JSON.stringify({
        error: 'The card-reading service is limiting requests right now. Please wait briefly and try again. If this keeps happening, the Gemini API quota or billing for the configured key may need attention.',
        code: 'gemini_rate_limited',
      }), { status: 429, headers });
    }
    if (res.status === 503) {
      await recordOcrActivity('ocr_failed', authUser.id);
      return geminiUnavailableResponse();
    }
    await recordOcrActivity('ocr_failed', authUser.id);
    return json({ error: 'The card could not be read. Please try again.', code: 'gemini_http' }, 502);
  }

  let out: { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  try {
    out = await res.json();
  } catch {
    console.error('scan-card Gemini response was not JSON', { stage: 'gemini_response_json' });
    await recordOcrActivity('ocr_failed', authUser.id);
    return json({ error: 'The card-reading service returned an invalid response. Please try again.', code: 'gemini_response_json' }, 502);
  }
  const parts = out?.candidates?.[0]?.content?.parts;
  const responseText = Array.isArray(parts)
    ? parts.map((part) => part && typeof part.text === 'string' ? part.text : '').join('')
    : '';
  const parsed = parseGeminiContactResponse(responseText);
  if (parsed.kind === 'invalid') {
    console.error('scan-card Gemini structured response parse failed', { stage: 'structured_parse' });
    await recordOcrActivity('ocr_failed', authUser.id);
    return json({ error: 'The card details could not be interpreted. Please retry or enter them manually.', code: 'structured_parse' }, 502);
  }
  if (parsed.kind === 'empty') {
    console.error('scan-card Gemini returned no usable card details', { stage: 'empty_extraction' });
    await recordOcrActivity('ocr_failed', authUser.id);
    return json({ error: 'No card details could be read. Please retry or enter them manually.', code: 'empty_extraction' }, 502);
  }
  const r = parsed.value;

  try {
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const list = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
    const objects = (v: unknown) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []) as Record<string, unknown>[];
    const orNull = (v: unknown) => str(v) || null;
    const phones = objects(r.phones)
      .map((p) => {
        const type = str(p.type).toLowerCase();
        const ext = str(p.extension).replace(/\D/g, '').slice(0, 10);
        return { raw: str(p.number), label: PHONE_TYPES.includes(type) ? type : null, extension: ext || null };
      })
      .filter((p) => p.raw.replace(/\D/g, '').length >= 6);
    const addresses = objects(r.addresses)
      .map((a) => {
        const label = str(a.label).toLowerCase();
        return {
          label: ADDRESS_LABELS.includes(label) ? label : 'other',
          fullAddress: str(a.fullAddress),
          city: orNull(a.city),
          state: orNull(a.state),
          country: orNull(a.country),
          postalCode: orNull(a.postalCode),
        };
      })
      .filter((a) => a.fullAddress);
    const websites = list(r.websites);
    if (!websites.length && str(r.website)) websites.push(str(r.website));

    await recordOcrActivity('ocr_succeeded', authUser.id);
    return json({
      lines: list(r.lines),
      fields: {
        personName: str(r.personName),
        companyName: str(r.companyName),
        designation: str(r.designation),
        phone: phones.map((p) => (p.extension ? `${p.raw} ext. ${p.extension}` : p.raw)).join(', '),
        email: list(r.emails).join(', '),
        website: websites.join(', '),
        address: addresses.map((a) => a.fullAddress).join(' | '),
        phones,
        addresses,
      },
    });
  } catch {
    console.error('scan-card structured contact extraction failed', { stage: 'contact_extraction' });
    await recordOcrActivity('ocr_failed', authUser.id);
    return json({ error: 'The card details could not be extracted. Please retry or enter them manually.', code: 'contact_extraction' }, 502);
  }
}

/** Only Pockit's own websites get a browser-readable answer; other sites are refused. */
export async function withAllowedOrigin(req: Request, handler: (req: Request) => Promise<Response>, allowed: string[]): Promise<Response> {
  const origin = checkOrigin(req.headers.get('Origin'), allowed);
  if (origin === false) {
    return new Response(JSON.stringify({ error: 'This website is not allowed to use Pockit card reading.', code: 'origin_not_allowed' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', Vary: 'Origin' },
    });
  }
  const res = await handler(req);
  const headers = new Headers(res.headers);
  headers.delete('Access-Control-Allow-Origin');
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Vary', 'Origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

Deno.serve((req) => withAllowedOrigin(req, handleScan, allowedOrigins(Deno.env.get('ALLOWED_ORIGINS'))));

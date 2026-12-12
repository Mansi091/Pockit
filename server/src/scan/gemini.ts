/**
 * Card reading with Google Gemini — ported unchanged in behaviour from the
 * Supabase Edge Function `scan-card` (same prompt, schema, model fallback,
 * retries, timeouts and result shaping). No Supabase or Deno APIs.
 */

export const MAX_BASE64 = 6_000_000; // ≈4.5 MB image
export const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MODEL_LIST_TIMEOUT_MS = 10_000;
const GEMINI_REQUEST_TIMEOUT_MS = 30_000;
export const GEMINI_TOTAL_TIMEOUT_MS = 105_000;
const GEMINI_503_MAX_RETRIES = 2; // 3 attempts total
const GEMINI_RETRY_BASE_MS = 300;
const GEMINI_RETRY_MAX_MS = 1_000;
const GEMINI_RETRY_JITTER_MS = 250;
const GEMINI_429_RETRY_MAX_MS = 1_500;

export async function fetchWithTimeout(
  input: string | URL,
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
    const response = await Promise.race([fetcher(input, { ...init, signal: controller.signal }), timeout]);
    const body = response.body ? await Promise.race([response.arrayBuffer(), timeout]) : null;
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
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
    if (Buffer.from(base64, 'base64').toString('base64') !== base64) return null;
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
  addresses: { label: string; fullAddress: string; city: string; state: string; country: string; postalCode: string }[];
};

type ParsedGeminiContact = { kind: 'ok'; value: GeminiContactResult } | { kind: 'empty' } | { kind: 'invalid' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isGeminiContactResult(value: unknown): value is GeminiContactResult {
  return isRecord(value)
    && Array.isArray(value.lines) && value.lines.every((item) => typeof item === 'string')
    && typeof value.personName === 'string' && typeof value.companyName === 'string'
    && typeof value.designation === 'string' && typeof value.website === 'string'
    && Array.isArray(value.emails) && value.emails.every((item) => typeof item === 'string')
    && Array.isArray(value.websites) && value.websites.every((item) => typeof item === 'string')
    && Array.isArray(value.phones) && value.phones.every((phone) => isRecord(phone)
      && typeof phone.number === 'string' && typeof phone.type === 'string' && typeof phone.extension === 'string')
    && Array.isArray(value.addresses) && value.addresses.every((address) => isRecord(address)
      && typeof address.label === 'string' && typeof address.fullAddress === 'string'
      && typeof address.city === 'string' && typeof address.state === 'string'
      && typeof address.country === 'string' && typeof address.postalCode === 'string');
}

function hasUsableGeminiContactData(value: GeminiContactResult): boolean {
  return value.lines.some((line) => line.trim())
    || [value.personName, value.companyName, value.designation, value.website].some((field) => field.trim())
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
const REDIRECTED_MODEL_ALIASES = new Set(['models/gemini-3.7-flash', 'models/gemini-3.5-flash']);

/** Stable "gemini-<v>-flash" models newest first, then "-flash-lite". Previews never used. */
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

/** Model list per API key, cached for the life of the process (like the Edge Function). */
export function createModelPicker(apiBase: string, pinnedRaw?: string) {
  let cached: string[] | null = null;
  const pinned = pinnedRaw ? (pinnedRaw.startsWith('models/') ? pinnedRaw : `models/${pinnedRaw}`) : null;
  return async function pickModels(key: string): Promise<string[]> {
    if (!cached) {
      try {
        const res = await fetchWithTimeout(`${apiBase}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } }, MODEL_LIST_TIMEOUT_MS);
        if (!res.ok) throw new Error(`Could not list Gemini models (${res.status}). Check GEMINI_API_KEY.`);
        const { models = [] } = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
        cached = orderGeminiModels(models);
      } catch (e) {
        if (!pinned) throw e;
        cached = [];
      }
    }
    const list = pinned ? [pinned, ...cached.filter((m) => m !== pinned)] : cached;
    if (!list.length) throw new Error('No stable Gemini Flash model is available for this key. Set GEMINI_MODEL.');
    return list.slice(0, MAX_MODELS);
  };
}

export const PROMPT = `You are reading a photo of a business card (possibly both sides, possibly rotated).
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

export const SCHEMA = {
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
    const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms) && ms >= 0) return Math.min(Math.ceil(ms), 60_000);
  }
  try {
    const body = (await response.clone().json()) as { error?: { details?: unknown[] } };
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
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; ; attempt++) {
    const response = await send();
    const is503 = response.status === 503;
    const providerDelay = response.status === 429 ? await geminiRetryDelayMs(response) : null;
    const retry429 = providerDelay !== null && providerDelay <= GEMINI_429_RETRY_MAX_MS;
    if ((!is503 && !retry429) || attempt > maxRetries) return { response, attempts: attempt };

    const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    const retryInMs = is503 ? exponential + Math.floor(Math.max(0, Math.min(0.999999, random())) * jitterMs) : providerDelay!;
    await options.onRetry?.(response, attempt, retryInMs);
    await sleep(retryInMs);
  }
}

/** Allowlisted, non-sensitive Gemini error metadata for logs (never provider messages or payloads). */
export async function geminiErrorDiagnostics(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type')?.split(';')[0]?.slice(0, 80) ?? 'unknown';
  try {
    const body = (await response.clone().json()) as { error?: { code?: unknown; status?: unknown; details?: unknown[] } };
    const error = body?.error;
    if (!error || typeof error !== 'object') return { contentType, body: 'omitted_unrecognized_error_shape' };
    const providerReasons = Array.isArray(error.details)
      ? error.details
          .flatMap((detail) => (isRecord(detail) && typeof detail.reason === 'string' && /^[A-Z0-9_]{1,64}$/.test(detail.reason) ? [detail.reason] : []))
          .slice(0, 4)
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

/** The answer the app expects (same shape as the Edge Function). */
export function shapeContact(r: GeminiContactResult) {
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
  return {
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
  };
}

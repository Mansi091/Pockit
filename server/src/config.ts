import { z } from 'zod';

/**
 * All settings come from environment variables (never hard-coded secrets).
 * The process refuses to start with a clear message when one is missing.
 */
const Env = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default('0.0.0.0'),

  /** pockit_api login (no rights of its own; switches into authenticated / service_role per request). */
  DATABASE_URL: z.string().url(),

  /** Keycloak realm, e.g. https://auth.pockit.yourcompany.com/realms/pockit */
  KEYCLOAK_ISSUER: z.string().url(),
  /** Client id(s) the app uses; a token must be issued for one of them (azp/aud). Comma-separated. */
  KEYCLOAK_CLIENT_IDS: z.string().min(1),
  /** Optional: fixed JWKS JSON instead of fetching <issuer>/protocol/openid-connect/certs (tests, air-gapped). */
  KEYCLOAK_JWKS_JSON: z.string().optional(),
  /**
   * Optional: where to fetch Keycloak's signing keys, e.g. the internal Docker address
   * http://keycloak:8080/realms/pockit/protocol/openid-connect/certs — so the API does not
   * have to reach the public sign-in domain from inside the server. The token's issuer is
   * still checked against KEYCLOAK_ISSUER. Empty = <KEYCLOAK_ISSUER>/protocol/openid-connect/certs.
   */
  KEYCLOAK_JWKS_URL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().url().regex(/^https?:\/\//i, 'KEYCLOAK_JWKS_URL must start with http:// or https://').optional(),
  ),

  /** Websites allowed to call the API from a browser. Comma-separated. */
  ALLOWED_ORIGINS: z.string().default('http://localhost:8081'),

  /** Card photos on the server's disk (outside any web root). */
  UPLOADS_DIR: z.string().min(1).default('/var/lib/pockit/uploads'),
  /** Secret for short-lived photo links (like Supabase signed URLs). 32+ random characters. */
  FILES_SIGNING_SECRET: z.string().min(32, 'FILES_SIGNING_SECRET must be at least 32 characters'),
  /** Public address of this API, used to build photo links, e.g. https://api.pockit.yourcompany.com */
  PUBLIC_API_URL: z.string().url().optional(),

  /** Card reading (website). Server-side only, never sent to the app. Empty = scanning answers "not configured". */
  GEMINI_API_KEY: z.string().optional(),
  /** Optional: pin a Gemini model, e.g. gemini-3.8-flash (the automatic list stays as fallback). */
  GEMINI_MODEL: z.string().optional(),
  /** Google's API address; only changed in tests. */
  GEMINI_API_BASE: z.string().url().default('https://generativelanguage.googleapis.com/v1beta'),
  /** Card scans per user per day (1–1000). */
  SCAN_DAILY_LIMIT: z.coerce.number().int().min(1).max(1000).default(100),

  /** Keycloak service account allowed to disable users (realm-management: manage-users). For suspension. */
  KEYCLOAK_ADMIN_CLIENT_ID: z.string().optional(),
  KEYCLOAK_ADMIN_CLIENT_SECRET: z.string().optional(),
});

export type Config = {
  nodeEnv: 'development' | 'production' | 'test';
  port: number;
  host: string;
  databaseUrl: string;
  keycloakIssuer: string;
  keycloakClientIds: string[];
  keycloakJwksJson?: string;
  keycloakJwksUrl?: string;
  allowedOrigins: string[];
  uploadsDir: string;
  filesSigningSecret: string;
  publicApiUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  geminiApiBase: string;
  scanDailyLimit: number;
  keycloakAdminClientId?: string;
  keycloakAdminClientSecret?: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
    throw new Error(`Pockit API configuration is incomplete:\n  ${missing}`);
  }
  const e = parsed.data;
  const list = (s: string) => s.split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    databaseUrl: e.DATABASE_URL,
    keycloakIssuer: e.KEYCLOAK_ISSUER.replace(/\/+$/, ''),
    keycloakClientIds: list(e.KEYCLOAK_CLIENT_IDS),
    keycloakJwksJson: e.KEYCLOAK_JWKS_JSON,
    keycloakJwksUrl: e.KEYCLOAK_JWKS_URL,
    allowedOrigins: list(e.ALLOWED_ORIGINS),
    uploadsDir: e.UPLOADS_DIR,
    filesSigningSecret: e.FILES_SIGNING_SECRET,
    publicApiUrl: e.PUBLIC_API_URL?.replace(/\/+$/, ''),
    geminiApiKey: e.GEMINI_API_KEY || undefined,
    geminiModel: e.GEMINI_MODEL || undefined,
    geminiApiBase: e.GEMINI_API_BASE.replace(/\/+$/, ''),
    scanDailyLimit: e.SCAN_DAILY_LIMIT,
    keycloakAdminClientId: e.KEYCLOAK_ADMIN_CLIENT_ID || undefined,
    keycloakAdminClientSecret: e.KEYCLOAK_ADMIN_CLIENT_SECRET || undefined,
  };
}

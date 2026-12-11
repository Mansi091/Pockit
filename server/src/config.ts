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

  /** Websites allowed to call the API from a browser. Comma-separated. */
  ALLOWED_ORIGINS: z.string().default('http://localhost:8081'),
});

export type Config = {
  nodeEnv: 'development' | 'production' | 'test';
  port: number;
  host: string;
  databaseUrl: string;
  keycloakIssuer: string;
  keycloakClientIds: string[];
  keycloakJwksJson?: string;
  allowedOrigins: string[];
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
    allowedOrigins: list(e.ALLOWED_ORIGINS),
  };
}

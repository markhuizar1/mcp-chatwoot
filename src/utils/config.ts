import dotenv from 'dotenv';

dotenv.config();

export interface ChatwootConfig {
  baseUrl: string;
  accountId?: number;
  apiToken: string;
}

export interface PlatformConfig {
  baseUrl: string;
  apiToken: string;
}

export interface BucketConfig {
  publicApi: boolean;
  platformApi: boolean;
  enterprise: boolean;
  helpCenter: boolean;
  platformSafeMode: boolean;
}

export interface ServerConfig {
  mode: 'stdio' | 'http';
  port: number;
  /** MCP_MAX_SESSIONS: maximum number of live HTTP sessions (default 50). */
  maxSessions: number;
  /** MCP_AUTH_FAIL_LIMIT: failed auth attempts per client IP per 60 s before 429 (default 20; 0 disables). */
  authFailLimit: number;
  /** MCP_HTTP_HOST: bind address of the main listener (default 0.0.0.0). */
  host: string;
  authToken?: string;
  /** MCP_HTTP_ALLOW_NO_AUTH=true: allow HTTP mode without AUTH_TOKEN (explicit opt-in). */
  allowNoAuth: boolean;
  logLevel: string;
  safeMode: boolean;
}

function requireEnv(key: string, fallback?: string): string {
  const value = process.env[key] || fallback;
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export function getChatwootConfig(): ChatwootConfig {
  const rawAccountId = process.env.CHATWOOT_ACCOUNT_ID;
  return {
    baseUrl: requireEnv('CHATWOOT_BASE_URL').replace(/\/+$/, ''),
    accountId: rawAccountId ? parseInt(rawAccountId, 10) : undefined,
    apiToken: requireEnv('CHATWOOT_API_TOKEN'),
  };
}

export function getPlatformConfig(): PlatformConfig | null {
  const token = process.env.CHATWOOT_PLATFORM_API_TOKEN;
  if (!token) return null;
  return {
    baseUrl: requireEnv('CHATWOOT_BASE_URL').replace(/\/+$/, ''),
    apiToken: token,
  };
}

export function getBucketConfig(): BucketConfig {
  return {
    publicApi: process.env.MCP_ENABLE_PUBLIC_API === 'true',
    platformApi: process.env.MCP_ENABLE_PLATFORM_API === 'true',
    enterprise: process.env.MCP_ENABLE_ENTERPRISE === 'true',
    helpCenter: process.env.MCP_ENABLE_HELP_CENTER === 'true',
    platformSafeMode: process.env.MCP_PLATFORM_SAFE_MODE !== 'false',
  };
}

/** Returns the value when it is a positive integer, otherwise the fallback. */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Returns the value when it is an integer >= 0 (0 is valid), otherwise the fallback. */
function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw && Number.isInteger(value) && value >= 0 ? value : fallback;
}

export function getServerConfig(): ServerConfig {
  return {
    mode: (process.env.MCP_MODE as 'stdio' | 'http') || 'stdio',
    port: parseInt(process.env.PORT || '3000', 10),
    maxSessions: parsePositiveInt(process.env.MCP_MAX_SESSIONS, 50),
    authFailLimit: parseNonNegativeInt(process.env.MCP_AUTH_FAIL_LIMIT, 20),
    host: process.env.MCP_HTTP_HOST || '0.0.0.0',
    authToken: process.env.AUTH_TOKEN || undefined,
    allowNoAuth: process.env.MCP_HTTP_ALLOW_NO_AUTH === 'true',
    logLevel: process.env.LOG_LEVEL || 'info',
    safeMode: process.env.MCP_SAFE_MODE === 'true',
  };
}

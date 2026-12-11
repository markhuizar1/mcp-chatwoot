import { describe, it, expect, afterEach } from 'vitest';
import { request as httpRequest, type Server } from 'node:http';
import { createRateLimiter } from '../src/oauth/rate-limit.js';
import { startHttpServer } from '../src/http-server.js';
import { getServerConfig } from '../src/utils/config.js';
import { CHATWOOT, base, clearOAuthEnv, MCP_HEADERS, setEnv } from './oauth/helpers.js';

const AUTH = 'auth-rate-test-secret';
let restore: () => void = () => {};
let open: Server[] = [];

function env(values: Record<string, string | undefined> = {}): void {
  restore = setEnv({
    ...clearOAuthEnv(),
    CHATWOOT_BASE_URL: CHATWOOT,
    CHATWOOT_API_TOKEN: 'chatwoot-token',
    AUTH_TOKEN: AUTH,
    PORT: '0',
    LOG_LEVEL: 'error',
    ...values,
  });
}

async function boot(): Promise<Server> {
  const server = await startHttpServer();
  open.push(server);
  return server;
}

afterEach(async () => {
  for (const server of open) await new Promise((resolve) => server.close(resolve));
  open = [];
  restore();
});

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0', id: 0, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
});

/** Sends POST /mcp from a given local address (127.0.0.x) so the server sees a different client IP. */
function post(server: Server, localAddress: string, authorization?: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const { port } = new URL(base(server));
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: Number(port),
        localAddress,
        method: 'POST',
        path: '/mcp',
        headers: { ...MCP_HEADERS, ...(authorization ? { Authorization: authorization } : {}), 'Content-Length': Buffer.byteLength(INITIALIZE) },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(INITIALIZE);
  });
}

describe('brute-force limit on the main listener', () => {
  it('the 21st failed attempt from one IP gets 429 + Retry-After, and a valid token from that IP is refused too', async () => {
    env();
    const server = await boot();
    for (let i = 0; i < 20; i += 1) {
      const wrong = await post(server, '127.0.0.1', i % 2 ? undefined : 'Bearer wrong');
      expect(wrong.status).toBe(401);
    }
    const blocked = await post(server, '127.0.0.1', 'Bearer wrong');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(JSON.parse(blocked.body)).toEqual({ error: 'Too many requests' });

    // checked before the token: a correct token from the same IP is not accepted while blocked
    const valid = await post(server, '127.0.0.1', `Bearer ${AUTH}`);
    expect(valid.status).toBe(429);
  });

  it('a valid token from a different IP still works', async () => {
    env();
    const server = await boot();
    for (let i = 0; i < 25; i += 1) await post(server, '127.0.0.1', 'Bearer wrong');
    const other = await post(server, '127.0.0.2', `Bearer ${AUTH}`);
    expect(other.status).toBe(200);
  });
});

describe('MCP_AUTH_FAIL_LIMIT', () => {
  it('parses to 20 by default, keeps 0, and falls back to 20 for invalid or negative values', () => {
    const cases: Array<[string | undefined, number]> = [
      [undefined, 20], ['', 20], ['0', 0], ['3', 3], ['-1', 20], ['abc', 20], ['1.5', 20],
    ];
    for (const [raw, expected] of cases) {
      const undo = setEnv({ MCP_AUTH_FAIL_LIMIT: raw });
      expect(getServerConfig().authFailLimit, `input ${String(raw)}`).toBe(expected);
      undo();
    }
  });

  it('0 disables the lockout: 25 bad attempts all get 401, never 429', async () => {
    env({ MCP_AUTH_FAIL_LIMIT: '0' });
    const server = await boot();
    for (let i = 0; i < 25; i += 1) {
      const wrong = await post(server, '127.0.0.1', 'Bearer wrong');
      expect(wrong.status).toBe(401);
    }
    const valid = await post(server, '127.0.0.1', `Bearer ${AUTH}`);
    expect(valid.status).toBe(200);
  });

  it('a custom limit of 3: the 4th bad attempt from one IP gets 429', async () => {
    env({ MCP_AUTH_FAIL_LIMIT: '3' });
    const server = await boot();
    for (let i = 0; i < 3; i += 1) {
      expect((await post(server, '127.0.0.1', 'Bearer wrong')).status).toBe(401);
    }
    expect((await post(server, '127.0.0.1', 'Bearer wrong')).status).toBe(429);
  });
});

describe('rate limiter cleanup', () => {
  it('forgets keys whose window expired, so the map does not grow forever', () => {
    let time = 0;
    const limiter = createRateLimiter({ max: 1, windowMs: 1000, now: () => time });
    for (let i = 0; i < 100; i += 1) limiter.hit(`ip-${i}`);
    expect(limiter.size()).toBe(100);
    time = 1000; // every window expired; the next hit sweeps the old keys
    limiter.hit('fresh');
    expect(limiter.size()).toBe(1);
  });

  it('still limits a key within its window', () => {
    let time = 0;
    const limiter = createRateLimiter({ max: 2, windowMs: 1000, now: () => time });
    expect(limiter.hit('a')).toEqual({ allowed: true });
    expect(limiter.hit('a')).toEqual({ allowed: true });
    expect(limiter.hit('a').allowed).toBe(false);
  });
});

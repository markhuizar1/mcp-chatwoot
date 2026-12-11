import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { startHttpServer } from '../src/http-server.js';
import { CHATWOOT, base, clearOAuthEnv, mainRpc, MCP_HEADERS, setEnv } from './oauth/helpers.js';

const AUTH = 'session-test-secret';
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
    MCP_MAX_SESSIONS: undefined,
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

function initialize(server: Server, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base(server)}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, Authorization: `Bearer ${AUTH}`, ...headers },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 0, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    }),
  });
}

async function activeSessions(server: Server): Promise<number> {
  const health = await (await fetch(`${base(server)}/health`)).json();
  return health.activeSessions;
}

describe('the server generates session ids', () => {
  it('a new session gets a server-generated UUID', async () => {
    env();
    const server = await boot();
    const res = await initialize(server);
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await res.text();
  });

  it('an unknown client-chosen Mcp-Session-Id gets 404 and no session is created', async () => {
    env();
    const server = await boot();
    const res = await initialize(server, { 'Mcp-Session-Id': 'client-chosen-id' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Session not found' });
    expect(await activeSessions(server)).toBe(0);
  });

  it('a session created by the server keeps working', async () => {
    env();
    const server = await boot();
    const { res, json } = await mainRpc(server, AUTH, 'tools/list');
    expect(res.status).toBe(200);
    expect(json.result.tools.length).toBeGreaterThan(0);
  });
});

describe('MCP_MAX_SESSIONS caps the number of sessions', () => {
  it('a new session is refused with 503 and Retry-After when the cap is reached', async () => {
    env({ MCP_MAX_SESSIONS: '1' });
    const server = await boot();
    const first = await initialize(server);
    expect(first.status).toBe(200);
    const sessionId = first.headers.get('mcp-session-id') as string;
    await first.text();

    const second = await initialize(server);
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBe('30');
    expect(await second.json()).toEqual({ error: 'Too many sessions' });
    expect(await activeSessions(server)).toBe(1);

    // the existing session is not affected by the cap
    const still = await fetch(`${base(server)}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${AUTH}`, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(still.status).toBe(200);
    await still.text();
  });

  it('an invalid value falls back to the default (a cap of 1 is not applied to "abc")', async () => {
    env({ MCP_MAX_SESSIONS: 'abc' });
    const server = await boot();
    const first = await initialize(server);
    await first.text();
    const second = await initialize(server);
    expect(second.status).toBe(200);
    await second.text();
  });
});

describe('MCP_HTTP_HOST sets the bind address of the main listener', () => {
  it('binds to the given host (127.0.0.1 is not reachable from other interfaces)', async () => {
    env({ MCP_HTTP_HOST: '127.0.0.1' });
    const server = await boot();
    expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
  });

  it('defaults to 0.0.0.0 when unset', async () => {
    env();
    const server = await boot();
    expect((server.address() as AddressInfo).address).toBe('0.0.0.0');
  });
});

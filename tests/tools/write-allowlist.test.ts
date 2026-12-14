import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nock from 'nock';
import { ChatwootClient } from '../../src/api/client.js';
import { handleToolCall } from '../../src/tools/handlers.js';
import { tools as coreTools } from '../../src/tools/definitions.js';
import { createToolGate } from '../../src/tools/gate.js';
import { createToolRegistry } from '../../src/tools/registry.js';
import { isWriteTool } from '../../src/oauth/audit.js';

const base = 'https://chatwoot.example.com';
const client = new ChatwootClient({ baseUrl: base, apiToken: 'test-token', accountId: 1 });
const scope = () => nock(`${base}/api/v1/accounts/1`);
const coreNames = new Set(coreTools.map((t) => t.name));

function envFor(allowlist?: string, readOnly = true, safeMode = false) {
  const values: Record<string, string> = {
    CHATWOOT_BASE_URL: base,
    CHATWOOT_API_TOKEN: 'test-token',
    CHATWOOT_ACCOUNT_ID: '1',
    MCP_ENABLE_PUBLIC_API: 'false',
    MCP_ENABLE_PLATFORM_API: 'false',
    MCP_ENABLE_ENTERPRISE: 'false',
    MCP_ENABLE_HELP_CENTER: 'false',
    MCP_READ_ONLY: readOnly ? 'true' : 'false',
    MCP_SAFE_MODE: safeMode ? 'true' : 'false',
  };
  if (allowlist !== undefined) values.MCP_WRITE_ALLOWLIST = allowlist;
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
}

/** Records every request that reaches nock (any method, any path). Mocks answer 200 so the call completes. */
function countRequests() {
  const hits: string[] = [];
  for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
    nock(base).persist().intercept(/.*/, method).reply(function () {
      hits.push(`${method} ${this.req.path}`);
      return [200, {}];
    });
  }
  return hits;
}

beforeEach(() => { nock.disableNetConnect(); });
afterEach(() => { nock.cleanAll(); vi.unstubAllEnvs(); });

describe('MCP_WRITE_ALLOWLIST with MCP_READ_ONLY', () => {
  it('without the list or with an empty list, only read tools are visible and send_message is blocked', async () => {
    for (const allowlist of [undefined, '']) {
      vi.unstubAllEnvs();
      envFor(allowlist);
      const registry = createToolRegistry();
      const gate = createToolGate(registry);
      expect(gate.listTools().filter((t) => isWriteTool(t.name))).toEqual([]);
      const hits = countRequests();
      const result = await gate.callTool('send_message', { conversation_id: 1, content: 'hola' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toMatch(/MCP_READ_ONLY/);
      expect(hits).toEqual([]);
      nock.cleanAll();
    }
  });

  it('the list exposes exactly send_message and update_contact, tolerating stray spaces and commas', async () => {
    envFor(' send_message , update_contact, ');
    const registry = createToolRegistry();
    const gate = createToolGate(registry);
    const writes = gate.listTools().filter((t) => isWriteTool(t.name)).map((t) => t.name).sort();
    expect(writes).toEqual(['send_message', 'update_contact']);
  });

  it('send_message (reply and private note) and update_contact reach the API', async () => {
    envFor(' send_message , update_contact, ');
    const gate = createToolGate(createToolRegistry());
    const reply = scope().post('/conversations/1/messages', (b) => b.content === 'hola' && b.message_type === 'outgoing' && b.private === false).reply(200, { id: 9 });
    const note = scope().post('/conversations/1/messages', (b) => b.content === 'nota' && b.private === true).reply(200, { id: 10 });
    const update = scope().patch('/contacts/5', { name: 'Ana' }).reply(200, { id: 5 });
    expect((await gate.callTool('send_message', { conversation_id: 1, content: 'hola' })).isError).not.toBe(true);
    expect((await gate.callTool('send_message', { conversation_id: 1, content: 'nota', private: true })).isError).not.toBe(true);
    expect((await gate.callTool('update_contact', { contact_id: 5, name: 'Ana' })).isError).not.toBe(true);
    expect(reply.isDone()).toBe(true);
    expect(note.isDone()).toBe(true);
    expect(update.isDone()).toBe(true);
  });

  it('every other write tool is blocked by the gate, the registry and handleToolCall before any request', async () => {
    envFor(' send_message , update_contact, ');
    const registry = createToolRegistry();
    const gate = createToolGate(registry);
    const hits = countRequests();
    const others = registry.tools.filter((t) => isWriteTool(t.name) && t.name !== 'send_message' && t.name !== 'update_contact');
    expect(others.length).toBeGreaterThan(0);
    for (const tool of others) {
      const results = [await gate.callTool(tool.name, {}), await registry.execute(tool.name, {})];
      if (coreNames.has(tool.name)) results.push(await handleToolCall(client, tool.name, {}));
      for (const result of results) {
        expect(result.isError, tool.name).toBe(true);
        expect(JSON.stringify(result), tool.name).toMatch(/MCP_READ_ONLY/);
      }
    }
    expect(hits).toEqual([]);
  });

  it('send_message with message_type incoming (any other casing too) is rejected before any request', async () => {
    envFor(' send_message , update_contact, ');
    const registry = createToolRegistry();
    const gate = createToolGate(registry);
    const hits = countRequests();
    for (const message_type of ['incoming', 'Incoming']) {
      const args = { conversation_id: 1, content: 'x', message_type };
      const viaGate = await gate.callTool('send_message', args);
      expect(viaGate.isError, `gate ${message_type}`).toBe(true);
      const viaRegistry = await registry.execute('send_message', args);
      expect(viaRegistry.isError, `registry ${message_type}`).toBe(true);
      expect(JSON.stringify(viaRegistry), `registry ${message_type}`).toMatch(/send_message only accepts message_type/);
      const viaHandler = await handleToolCall(client, 'send_message', args);
      expect(viaHandler.isError, `handler ${message_type}`).toBe(true);
      expect(JSON.stringify(viaHandler), `handler ${message_type}`).toMatch(/send_message only accepts message_type/);
    }
    expect(hits).toEqual([]);
  });

  it('delete_contact in the list stays blocked by MCP_SAFE_MODE before any request', async () => {
    envFor('delete_contact', true, true);
    const registry = createToolRegistry();
    const gate = createToolGate(registry);
    expect(gate.listTools().map((t) => t.name)).toContain('delete_contact');
    const hits = countRequests();
    const viaGate = await gate.callTool('delete_contact', { contact_id: 5 });
    expect(viaGate.isError).toBe(true);
    expect(JSON.stringify(viaGate)).toMatch(/MCP_SAFE_MODE/);
    const viaHandler = await handleToolCall(client, 'delete_contact', { contact_id: 5 });
    expect(JSON.stringify(viaHandler)).toMatch(/MCP_SAFE_MODE/);
    expect(hits).toEqual([]);
  });

  it('an unknown name in the list stops the registry from starting', () => {
    envFor('send_mesage');
    expect(() => createToolRegistry()).toThrow(/MCP_WRITE_ALLOWLIST/);
  });

  it('a name whose bucket is disabled stops the registry from starting', () => {
    envFor('public_create_message');
    expect(() => createToolRegistry()).toThrow(/MCP_WRITE_ALLOWLIST/);
  });

  it('without MCP_READ_ONLY the list restricts nothing: create_contact is visible and incoming reaches the API', async () => {
    envFor('send_message', false);
    const gate = createToolGate(createToolRegistry());
    expect(gate.listTools().map((t) => t.name)).toContain('create_contact');
    const incoming = scope().post('/conversations/1/messages', (b) => b.message_type === 'incoming').reply(200, { id: 11 });
    expect((await gate.callTool('send_message', { conversation_id: 1, content: 'x', message_type: 'incoming' })).isError).not.toBe(true);
    expect(incoming.isDone()).toBe(true);
  });
});

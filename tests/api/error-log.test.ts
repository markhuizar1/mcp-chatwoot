import { describe, it, expect, afterEach, vi } from 'vitest';
import type { AxiosInstance } from 'axios';
import { ChatwootClient } from '../../src/api/client.js';
import { ChatwootPlatformClient } from '../../src/api/platform-client.js';
import { ChatwootPublicClient } from '../../src/api/public-client.js';

const BASE = 'https://chatwoot.example.com';
const PHONE = '+15551234567';

afterEach(() => {
  vi.restoreAllMocks();
});

function logged(): string {
  return vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
}

/** The error interceptor registered on an axios instance (the last response interceptor). */
function errorInterceptor(instance: AxiosInstance): (error: unknown) => unknown {
  const handlers = (instance.interceptors.response as unknown as { handlers: Array<{ rejected?: (e: unknown) => unknown } | null> }).handlers;
  const last = handlers.filter((h): h is { rejected: (e: unknown) => unknown } => Boolean(h?.rejected)).pop();
  if (!last) throw new Error('no error interceptor');
  return last.rejected;
}

/** A failed request whose config.url carries a query string (phone numbers and emails can be in it). */
function failedRequest(url: string): unknown {
  return { message: 'Request failed with status code 500', config: { url, method: 'get' }, response: { status: 500, data: {} } };
}

describe('API error logs show the URL path only, never the query string', () => {
  it('Application API client', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new ChatwootClient({ baseUrl: BASE, accountId: 1, apiToken: 't' }) as unknown as { http: AxiosInstance };
    expect(() => errorInterceptor(client.http)(failedRequest(`/api/v1/accounts/1/contacts?phone=${encodeURIComponent(PHONE)}`))).toThrow();
    expect(logged()).toContain('/api/v1/accounts/1/contacts');
    expect(logged()).not.toContain(PHONE);
    expect(logged()).not.toContain('phone=');
  });

  it('Platform API client', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new ChatwootPlatformClient({ baseUrl: BASE, apiToken: 't' }) as unknown as { http: AxiosInstance };
    expect(() => errorInterceptor(client.http)(failedRequest(`/platform/api/v1/users?email=${encodeURIComponent(PHONE)}`))).toThrow();
    expect(logged()).toContain('/platform/api/v1/users');
    expect(logged()).not.toContain(PHONE);
    expect(logged()).not.toContain('email=');
  });

  it('Public API client', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new ChatwootPublicClient(BASE) as unknown as { forInbox(id: string): AxiosInstance };
    expect(() => errorInterceptor(client.forInbox('abc'))(failedRequest(`/contacts?phone_number=${encodeURIComponent(PHONE)}`))).toThrow();
    expect(logged()).toContain('/contacts');
    expect(logged()).not.toContain(PHONE);
    expect(logged()).not.toContain('phone_number=');
  });
});

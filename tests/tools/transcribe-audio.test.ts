import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import nock from 'nock';
import { ChatwootClient } from '../../src/api/client.js';
import { handleToolCall } from '../../src/tools/handlers.js';
import { attachmentTools } from '../../src/tools/attachments.js';
import { tools } from '../../src/tools/definitions.js';
import { readOnlyDenial } from '../../src/tools/read-only.js';
import { isWriteTool } from '../../src/oauth/audit.js';
import { clearTranscriptionCache } from '../../src/utils/whisper.js';

const base = 'https://chatwoot.example.com';
const whisper = 'http://whisper.example.com:9000';
const client = new ChatwootClient({ baseUrl: base, apiToken: 'test-token', accountId: 1 });
const scope = (account = 1) => nock(`${base}/api/v1/accounts/${account}`);
const call = (name: string, args: Record<string, unknown> = {}) => handleToolCall(client, name, args);
const text = (r: Awaited<ReturnType<typeof call>>) => JSON.parse((r.content[0] as { text: string }).text);
const voice = Buffer.from('OggS voice note bytes');
const reply = { text: 'quiero cotizar el plan anual', language: 'spanish', duration: 4.5 };

const dl = (name: string) => `/rails/active_storage/blobs/redirect/signed-token/${name}`;
function att(id: number, name: string, extra: Record<string, unknown> = {}) {
  return { id, file_type: 'audio', extension: name.split('.').pop(), file_name: name, data_url: base + dl(name), file_size: voice.length, ...extra };
}
function mockMessage(attachments: unknown[], message = 3, account = 1) {
  return scope(account).get('/conversations/2/messages').query({ before: message + 1 }).reply(200, { payload: [{ id: message, attachments }] });
}
const args = (extra: Record<string, unknown> = {}) => ({ conversation_id: 2, message_id: 3, attachment_id: 5, ...extra });
const whisperCall = (language = 'es') => {
  const query = language === 'auto' ? { task: 'transcribe', output: 'json' } : { task: 'transcribe', output: 'json', language };
  return nock(whisper).post('/asr', body => typeof body === 'string' && body.includes('filename="audio.ogg"')).query(query).reply(200, reply);
};

beforeEach(() => {
  nock.disableNetConnect();
  process.env.WHISPER_URL = whisper;
  clearTranscriptionCache();
});
afterEach(() => {
  nock.cleanAll();
  for (const k of ['WHISPER_URL', 'WHISPER_TIMEOUT_MS', 'MCP_ATTACHMENT_MAX_BYTES', 'MCP_READ_ONLY']) delete process.env[k];
});

describe('transcribe_audio: definition', () => {
  it('is a read tool, visible by default and under MCP_READ_ONLY', async () => {
    expect(tools.map(t => t.name)).toContain('transcribe_audio');
    expect(attachmentTools.map(t => t.name)).toContain('transcribe_audio');
    expect(isWriteTool('transcribe_audio')).toBe(false);
    expect(readOnlyDenial('transcribe_audio', {})).toBeUndefined();
    const schema = attachmentTools.find(t => t.name === 'transcribe_audio')!.inputSchema as { required: string[]; additionalProperties: boolean };
    expect(schema.required).toEqual(['conversation_id', 'message_id', 'attachment_id']);
    expect(schema.additionalProperties).toBe(false);
    process.env.MCP_READ_ONLY = 'true';
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    expect((await call('transcribe_audio', args())).isError).not.toBe(true);
  });
});

describe('transcribe_audio: transcription and cache', () => {
  it('downloads the voice note, sends it to Whisper and returns text, language and duration', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    expect(text(await call("transcribe_audio", args()))).toEqual({
      attachment_id: 5, message_id: 3, text: reply.text, language: 'spanish', duration_seconds: 4.5, cached: false,
    });
  });

  it('serves a repeated request from the cache: no download, no Whisper call', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    await call('transcribe_audio', args());
    mockMessage([att(5, 'nota.ogg')]);
    expect(text(await call('transcribe_audio', args())).cached).toBe(true);
  });

  it('runs again for another language', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    await call('transcribe_audio', args());
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall('en');
    expect(text(await call('transcribe_audio', args({ language: 'en' }))).cached).toBe(false);
  });

  it('runs again for the same attachment in another account', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    await call('transcribe_audio', args());
    mockMessage([att(5, 'nota.ogg')], 3, 2);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    expect(text(await call('transcribe_audio', args({ account_id: 2 }))).cached).toBe(false);
  });

  it('joins a retry that arrives while the first transcription is in progress: one download, one Whisper call', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    mockMessage([att(5, 'nota.ogg')]);
    const download = nock(base).get(dl('nota.ogg')).delay(100).reply(200, voice);
    const transcription = whisperCall();
    const [first, second] = await Promise.all([call('transcribe_audio', args()), call('transcribe_audio', args())]);
    expect(download.isDone()).toBe(true);
    expect(transcription.isDone()).toBe(true);
    expect(text(first).text).toBe(reply.text);
    expect(text(second).text).toBe(reply.text);
  });

  it('a cached attachment asked for with another message is an error, not the transcription', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    await call('transcribe_audio', args());
    mockMessage([att(9, 'otra.ogg')], 7);
    const result = await call('transcribe_audio', { conversation_id: 2, message_id: 7, attachment_id: 5 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('Attachment not found on this message.');
    expect(JSON.stringify(result)).not.toContain(reply.text);
  });
});

describe('transcribe_audio: rules and errors', () => {
  it('rejects an attachment that is not audio', async () => {
    mockMessage([att(5, 'contrato.pdf', { file_type: 'file' })]);
    const result = await call('transcribe_audio', args());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('not audio');
  });

  it('rejects audio over MCP_ATTACHMENT_MAX_BYTES before downloading', async () => {
    process.env.MCP_ATTACHMENT_MAX_BYTES = '1000';
    mockMessage([att(5, 'nota.ogg', { file_size: 5000 })]);
    const result = await call('transcribe_audio', args());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('exceeds size limit');
  });

  it('reports a missing WHISPER_URL as disabled, without calling Chatwoot', async () => {
    delete process.env.WHISPER_URL;
    const result = await call('transcribe_audio', args());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('Transcription disabled: set WHISPER_URL.');
  });

  it('validates the language code', async () => {
    expect((await call('transcribe_audio', args({ language: 'spanish language' }))).isError).toBe(true);
    expect((await call('transcribe_audio', args({ language: 'ES' }))).isError).toBe(true);
  });

  it('turns a Whisper outage into a clear error that does not show the internal URL', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    nock(whisper).post('/asr').query(true).reply(503, 'busy');
    const result = await call('transcribe_audio', args());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('unavailable (HTTP 503)');
    expect(JSON.stringify(result)).not.toContain('whisper.example.com');
  });

  it('a failed transcription is not cached', async () => {
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    nock(whisper).post('/asr').query(true).reply(503, 'busy');
    expect((await call('transcribe_audio', args())).isError).toBe(true);
    mockMessage([att(5, 'nota.ogg')]);
    nock(base).get(dl('nota.ogg')).reply(200, voice);
    whisperCall();
    expect(text(await call('transcribe_audio', args())).cached).toBe(false);
  });
});

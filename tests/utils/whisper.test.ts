import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nock from 'nock';
import { cachedTranscription, clearTranscriptionCache, transcribe, type Transcription } from '../../src/utils/whisper.js';

// Whisper is an internal HTTP service; every test uses an example host.
const whisper = 'http://whisper.example.com:9000';
const reply = { text: 'hola mundo', language: 'spanish', duration: 3.2 };
const audio = Buffer.from('OggS fake voice note');
const expected: Transcription = { text: 'hola mundo', language: 'spanish', duration_seconds: 3.2 };

beforeEach(() => {
  nock.disableNetConnect();
  process.env.WHISPER_URL = whisper;
  clearTranscriptionCache();
});
afterEach(() => {
  nock.cleanAll();
  delete process.env.WHISPER_URL;
  delete process.env.WHISPER_TIMEOUT_MS;
});

const multipartAudio = (body: unknown) => typeof body === 'string' && body.includes('name="audio_file"') && body.includes('filename="audio.ogg"');

describe('transcribe: request to the Whisper service', () => {
  it('posts the audio as multipart field audio_file with task, output and language (default es)', async () => {
    const s = nock(whisper).post('/asr', multipartAudio).query({ task: 'transcribe', output: 'json', language: 'es' }).reply(200, reply);
    expect(await transcribe(audio, 'audio.ogg', 'es')).toEqual(expected);
    expect(s.isDone()).toBe(true);
  });

  it('omits the language parameter for auto, so Whisper detects it', async () => {
    const s = nock(whisper).post('/asr', multipartAudio).query({ task: 'transcribe', output: 'json' }).reply(200, reply);
    await transcribe(audio, 'audio.ogg', 'auto');
    expect(s.isDone()).toBe(true);
  });

  it('keeps the base path of WHISPER_URL when it has one', async () => {
    process.env.WHISPER_URL = `${whisper}/proxy/`;
    const s = nock(whisper).post('/proxy/asr').query(true).reply(200, reply);
    await transcribe(audio, 'audio.ogg', 'es');
    expect(s.isDone()).toBe(true);
  });

  it('reports a missing WHISPER_URL as disabled, without any request', async () => {
    delete process.env.WHISPER_URL;
    await expect(transcribe(audio, 'audio.ogg', 'es')).rejects.toThrow('Transcription disabled: set WHISPER_URL.');
  });

  it('rejects an invalid WHISPER_URL without echoing it', async () => {
    process.env.WHISPER_URL = 'ftp://internal-secret.example.com';
    const error = await transcribe(audio, 'audio.ogg', 'es').catch(e => e as Error);
    expect(error.message).toBe('Transcription service URL is invalid.');
    expect(error.message).not.toContain('internal-secret');
  });

  it('maps a 400 to a rejection and a 503 to unavailable, without the internal URL', async () => {
    nock(whisper).post('/asr').query(true).reply(400, { detail: 'bad audio' });
    const rejected = await transcribe(audio, 'audio.ogg', 'es').catch(e => e as Error);
    expect(rejected.message).toMatch(/rejected the request \(HTTP 400\)/);
    expect(rejected.message).not.toContain('whisper.example.com');

    nock(whisper).post('/asr').query(true).reply(503, 'busy');
    const unavailable = await transcribe(audio, 'audio.ogg', 'es').catch(e => e as Error);
    expect(unavailable.message).toMatch(/unavailable \(HTTP 503\)/);
    expect(unavailable.message).not.toContain('whisper.example.com');
  });

  it('maps a network failure to unreachable', async () => {
    nock(whisper).post('/asr').query(true).replyWithError('connect refused');
    await expect(transcribe(audio, 'audio.ogg', 'es')).rejects.toThrow('Transcription service unreachable.');
  });

  it('times out after WHISPER_TIMEOUT_MS', async () => {
    process.env.WHISPER_TIMEOUT_MS = '50';
    nock(whisper).post('/asr').query(true).delayConnection(1000).reply(200, reply);
    await expect(transcribe(audio, 'audio.ogg', 'es')).rejects.toThrow('Transcription timed out.');
  });

  it('rejects a response without text', async () => {
    nock(whisper).post('/asr').query(true).reply(200, { language: 'spanish' });
    await expect(transcribe(audio, 'audio.ogg', 'es')).rejects.toThrow('Transcription service returned an unexpected response.');
  });

  it('does not follow redirects', async () => {
    nock(whisper).post('/asr').query(true).reply(302, '', { Location: 'http://elsewhere.example.com/' });
    await expect(transcribe(audio, 'audio.ogg', 'es')).rejects.toThrow(/HTTP 302/);
  });
});

describe('cachedTranscription', () => {
  const result = (text: string): Transcription => ({ text, language: 'spanish', duration_seconds: 1 });

  it('runs once per key and serves later calls from the cache', async () => {
    const run = vi.fn(async () => result('one'));
    expect(await cachedTranscription('a', run)).toEqual({ result: result('one'), cached: false });
    expect(await cachedTranscription('a', run)).toEqual({ result: result('one'), cached: true });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('runs again for another key', async () => {
    const run = vi.fn(async () => result('x'));
    await cachedTranscription('es:1', run);
    await cachedTranscription('en:1', run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('joins a transcription that is still in flight: one run for simultaneous calls', async () => {
    let finish: (value: Transcription) => void = () => undefined;
    const run = vi.fn(() => new Promise<Transcription>(resolve => { finish = resolve; }));
    const first = cachedTranscription('busy', run);
    const retry = cachedTranscription('busy', run);
    finish(result('shared'));
    const [a, b] = await Promise.all([first, retry]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(a.result).toEqual(result('shared'));
    expect(b.result).toEqual(result('shared'));
    expect(b.cached).toBe(true);
  });

  it('does not keep a failure: the next call runs again', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('Transcription service unreachable.'))
      .mockResolvedValueOnce(result('second try'));
    await expect(cachedTranscription('flaky', run)).rejects.toThrow('unreachable');
    expect((await cachedTranscription('flaky', run)).result.text).toBe('second try');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps at most 500 entries and drops the oldest', async () => {
    const run = vi.fn(async () => result('v'));
    for (let i = 0; i < 500; i++) await cachedTranscription(`k${i}`, run);
    await cachedTranscription('k500', run);
    expect((await cachedTranscription('k1', run)).cached).toBe(true);
    expect((await cachedTranscription('k0', run)).cached).toBe(false);
  });

  it('clearTranscriptionCache empties the cache', async () => {
    const run = vi.fn(async () => result('c'));
    await cachedTranscription('c', run);
    clearTranscriptionCache();
    expect((await cachedTranscription('c', run)).cached).toBe(false);
  });
});

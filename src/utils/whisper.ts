import axios from 'axios';

/**
 * Client of the internal Whisper service (onerahmet/openai-whisper-asr-webservice). The URL comes
 * from WHISPER_URL. Errors never include the URL, the host or the file name; Whisper logs names.
 */
export interface Transcription {
  text: string;
  language: string;
  duration_seconds: number;
}

const DEFAULT_TIMEOUT_MS = 240000;
const CACHE_LIMIT = 500;
/** Key -> transcription in flight or done. Insertion order is age: the first key is the oldest. */
const cache = new Map<string, Promise<Transcription>>();

function serviceBase(): URL {
  const raw = process.env.WHISPER_URL?.trim();
  if (!raw) throw new Error('Transcription disabled: set WHISPER_URL.');
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Transcription service URL is invalid.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Transcription service URL is invalid.');
  return url;
}

/** Fails before any request when WHISPER_URL is missing or invalid. */
export function assertWhisperConfigured(): void {
  serviceBase();
}

function timeoutMs(): number {
  const value = Number(process.env.WHISPER_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

/**
 * Sends the audio to POST {WHISPER_URL}/asr. language "auto" omits the parameter and lets Whisper
 * detect it. Redirects are not followed.
 */
export async function transcribe(bytes: Buffer, filename: string, language: string): Promise<Transcription> {
  const base = serviceBase();
  const url = new URL(`${base.pathname.replace(/\/$/, '')}/asr`, base.origin);
  url.searchParams.set('task', 'transcribe');
  url.searchParams.set('output', 'json');
  if (language !== 'auto') url.searchParams.set('language', language);
  const form = new FormData();
  form.append('audio_file', new Blob([new Uint8Array(bytes)]), filename);

  let response;
  try {
    response = await axios.post(url.href, form, {
      timeout: timeoutMs(),
      maxRedirects: 0,
      maxBodyLength: Infinity,
      maxContentLength: 10 * 1024 * 1024,
      validateStatus: () => true,
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') throw new Error('Transcription timed out.');
    throw new Error('Transcription service unreachable.');
  }
  const status = response.status;
  if (status >= 500) throw new Error(`Transcription service unavailable (HTTP ${status}).`);
  if (status < 200 || status >= 300) throw new Error(`Transcription service rejected the request (HTTP ${status}).`);
  const data = (response.data ?? {}) as { text?: unknown; language?: unknown; duration?: unknown };
  if (typeof data.text !== 'string') throw new Error('Transcription service returned an unexpected response.');
  return {
    text: data.text,
    language: typeof data.language === 'string' ? data.language : 'unknown',
    duration_seconds: typeof data.duration === 'number' && Number.isFinite(data.duration) ? data.duration : 0,
  };
}

/**
 * Runs the transcription once per key. A call that arrives while the first one is in flight joins
 * it (one request). A failure is removed, so the next call tries again. The cache holds at most
 * CACHE_LIMIT entries and drops the oldest. It lives in memory only.
 */
export function cachedTranscription(key: string, run: () => Promise<Transcription>): Promise<{ result: Transcription; cached: boolean }> {
  const existing = cache.get(key);
  if (existing) return existing.then(result => ({ result, cached: true }));
  const promise = (async () => run())();
  cache.set(key, promise);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key);
  });
  return promise.then(result => ({ result, cached: false }));
}

/** Tests only. */
export function clearTranscriptionCache(): void {
  cache.clear();
}

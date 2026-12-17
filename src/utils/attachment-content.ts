import { Worker } from 'node:worker_threads';
import { extname } from 'node:path';

export type Extracted =
  | { kind: 'pdf'; total_pages: number; text: string; scanned: boolean; pages_without_text: number[]; truncated: boolean }
  | { kind: 'spreadsheet'; sheets: { name: string; total_rows: number; rows: string[][]; truncated: boolean }[]; truncated: boolean };

export interface ExtractOptions {
  /** The file is a CSV (decoded as UTF-8, or Windows-1252 when that fails). */
  csv: boolean;
  /** Rows returned per sheet (the total is still reported). */
  maxRows: number;
  /** Test hook: the default is 30 seconds. */
  timeoutMs?: number;
}

export interface ExtractJob {
  kind: 'pdf' | 'spreadsheet';
  bytes: Uint8Array;
  csv: boolean;
  maxRows: number;
}

type WorkerMessage = { ok: true; result: Extracted } | { ok: false; message: string };

const DEFAULT_TIMEOUT_MS = 30000;
const WORKER_HEAP_MB = 256;
/** The worker is a sibling file: .js in dist, .ts under vitest (which then needs the tsx loader). */
const WORKER_FILE = new URL('./attachment-worker' + extname(import.meta.url), import.meta.url);
const WORKER_EXEC_ARGV = extname(import.meta.url) === '.ts' ? ['--import', 'tsx'] : [];

/** Jobs run one at a time, so a burst of attachments cannot multiply memory use. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Extracts text (PDF) or rows (spreadsheets) in a worker thread with a heap cap. A job that
 * exceeds the timeout terminates its worker; the next job starts a fresh one.
 */
export function extractContent(kind: 'pdf' | 'spreadsheet', bytes: Buffer, options: ExtractOptions): Promise<Extracted> {
  const job: ExtractJob = { kind, bytes: new Uint8Array(bytes), csv: options.csv, maxRows: options.maxRows };
  const run = queue.then(() => runWorker(job, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  queue = run.catch(() => undefined);
  return run;
}

function runWorker(job: ExtractJob, timeoutMs: number): Promise<Extracted> {
  return new Promise<Extracted>((resolve, reject) => {
    const worker = new Worker(WORKER_FILE, {
      workerData: job,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
      execArgv: WORKER_EXEC_ARGV,
    });
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      void worker.terminate();
      settle();
    };
    timer = setTimeout(() => finish(() => reject(new Error('Attachment extraction timed out.'))), timeoutMs);
    worker.once('message', (message: WorkerMessage) => finish(() => (message.ok ? resolve(message.result) : reject(new Error(message.message)))));
    worker.once('error', () => finish(() => reject(new Error('Attachment could not be read (damaged, unsupported or too large to process).'))));
    worker.once('exit', () => finish(() => reject(new Error('Attachment extraction stopped unexpectedly.'))));
  });
}

const IMAGE_SIGNATURES: Array<{ mime: string; test: (b: Buffer) => boolean }> = [
  { mime: 'image/jpeg', test: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', test: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/gif', test: b => b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a' },
  { mime: 'image/webp', test: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

/** MIME type from the leading bytes (never from the file name); undefined when not a supported image. */
export function imageMimeType(bytes: Buffer): string | undefined {
  return IMAGE_SIGNATURES.find(signature => signature.test(bytes))?.mime;
}

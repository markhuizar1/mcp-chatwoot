import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ChatwootClient } from '../api/client.js';
import { attachmentLimit } from '../utils/attachments.js';
import { extractContent, imageMimeType, type Extracted } from '../utils/attachment-content.js';
import { sanitizeResponse } from '../utils/sanitize.js';
import { assertWhisperConfigured, cachedTranscription, transcribe } from '../utils/whisper.js';
import { validateToolArgs } from './input-guard.js';

type Args = Record<string, unknown>;
type Obj = Record<string, unknown>;

/** Images returned as image content must also fit this size (the MCP limit is the lower of the two). */
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 200;
const SCANNED_WARNING = 'No text layer found: the PDF looks scanned. OCR is not supported; ask for a text copy or a photo of the page.';
const TRANSCRIBE_HINT = 'Audio: call transcribe_audio with the same conversation_id, message_id and attachment_id to get the text.';
const SPREADSHEET_EXTENSIONS = new Set(['xlsx', 'xls', 'csv']);
/** Returned as image content. */
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);
/** Image formats that are recognized by name but returned as a link (HEIC, BMP, TIFF, ...). */
const OTHER_IMAGE_EXTENSIONS = new Set(['heic', 'heif', 'bmp', 'tif', 'tiff']);
const AUDIO_EXTENSIONS = new Set(['ogg', 'oga', 'opus', 'mp3', 'm4a', 'aac', 'amr', 'wav', 'webm']);

export interface AttachmentRef {
  id: number;
  dataUrl: string;
  fileType?: string;
  extension?: string;
  fileSize?: number;
  fileName?: string;
}

const asObject = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {});
const id = (description: string) => ({ type: 'number', description });

export const attachmentTools: Tool[] = [{
  name: 'get_attachment',
  description: 'Read the content of a message attachment (identified by conversation, message and attachment ID). PDF: extracted text per document, flagged as scanned when it has no text layer (OCR is not supported). Excel/CSV (xlsx, xls, csv): rows of each sheet as text, cut at max_rows per sheet (default 200); dates as yyyy-mm-dd, numbers as displayed. JPEG, PNG, GIF and WebP up to 5 MB: returned as an image, checked by their bytes. Audio (voice notes) is returned as a link with a hint to use transcribe_audio. Other types, and files over MCP_ATTACHMENT_MAX_BYTES, are returned as the download link and size. The file is downloaded through its signed link without the API token and is not written to disk. Read-only.',
  inputSchema: {
    type: 'object',
    properties: {
      conversation_id: id('Conversation ID'),
      message_id: id('Message ID that carries the attachment'),
      attachment_id: id('Attachment ID'),
      max_rows: { type: 'integer', minimum: 1, maximum: 5000, default: DEFAULT_MAX_ROWS, description: 'Spreadsheets only: rows returned per sheet, header included (1-5000). The total is still reported.' },
      account_id: id('Account ID; defaults to CHATWOOT_ACCOUNT_ID. Use get_profile to discover accounts.'),
    },
    required: ['conversation_id', 'message_id', 'attachment_id'],
    additionalProperties: false,
  },
}, {
  name: 'transcribe_audio',
  description: 'Transcribe a voice note or audio attachment (identified by conversation, message and attachment ID) with the internal Whisper service (WHISPER_URL). Returns the text, the detected or requested language and the duration in seconds. Spanish by default; pass language "auto" to let Whisper detect it. Results are cached in memory per account, attachment and language, so a repeated call does not transcribe again (cached: true). The audio is sent to Whisper only, never to a third party. Read-only.',
  inputSchema: {
    type: 'object',
    properties: {
      conversation_id: id('Conversation ID'),
      message_id: id('Message ID that carries the audio'),
      attachment_id: id('Attachment ID of the audio'),
      language: { type: 'string', default: 'es', description: 'Two- or three-letter language code (es, en, pt), or "auto" to detect it. Default es.' },
      account_id: id('Account ID; defaults to CHATWOOT_ACCOUNT_ID. Use get_profile to discover accounts.'),
    },
    required: ['conversation_id', 'message_id', 'attachment_id'],
    additionalProperties: false,
  },
}];

/**
 * Finds an attachment on a message through the conversation's messages (one request, the message
 * and the one before it). Shared with download_message_attachment and transcribe_audio.
 */
export async function findAttachment(client: ChatwootClient, args: Args): Promise<AttachmentRef> {
  const messageId = args.message_id as number;
  if (messageId >= 2147483647) throw new Error('Message ID exceeds supported pagination cursor.');
  const result = asObject(await client.listMessages(args.conversation_id as number, args.account_id as number | undefined, { before: messageId + 1 }));
  const message = Array.isArray(result.payload) ? result.payload.map(asObject).find(m => m.id === messageId) : undefined;
  const attachment = Array.isArray(message?.attachments) ? message.attachments.map(asObject).find(a => a.id === args.attachment_id) : undefined;
  if (!attachment || typeof attachment.data_url !== 'string') throw new Error('Attachment not found on this message.');
  return {
    id: attachment.id as number,
    dataUrl: attachment.data_url,
    fileType: typeof attachment.file_type === 'string' ? attachment.file_type : undefined,
    extension: typeof attachment.extension === 'string' ? attachment.extension : undefined,
    fileSize: typeof attachment.file_size === 'number' ? attachment.file_size : undefined,
    fileName: typeof attachment.file_name === 'string' ? attachment.file_name : undefined,
  };
}

/** Audio by file_type or by a known audio extension. Shared with transcribe_audio. */
export function isAudio(fileType: string | undefined, extension: string): boolean {
  return fileType === 'audio' || AUDIO_EXTENSIONS.has(extension);
}

/** Extension from the metadata, else from the file name, else from the last path segment of the link. */
function extensionOf(ref: AttachmentRef): string {
  const fromMetadata = ref.extension?.trim().replace(/^\./, '').toLowerCase();
  if (fromMetadata && /^[a-z0-9]+$/.test(fromMetadata)) return fromMetadata;
  let fromLink: string | undefined;
  try { fromLink = decodeURIComponent(new URL(ref.dataUrl, 'http://attachment.invalid').pathname.split('/').pop() ?? ''); } catch { fromLink = undefined; }
  for (const name of [ref.fileName, fromLink]) {
    const match = name ? /\.([a-z0-9]+)$/i.exec(name.trim()) : null;
    if (match) return match[1].toLowerCase();
  }
  return '';
}

function jsonBlock(data: unknown): CallToolResult['content'][number] {
  return { type: 'text', text: JSON.stringify(sanitizeResponse(data)) };
}

/** Downloads with a cap; a body over the cap is reported as undefined rather than as an error. */
async function fetchWithin(client: ChatwootClient, ref: AttachmentRef, cap: number): Promise<Buffer | undefined> {
  try {
    return await client.downloadAttachment(ref.dataUrl, cap);
  } catch (error) {
    if (error instanceof Error && error.message === 'Attachment exceeds size limit.') return undefined;
    throw error;
  }
}

/** Container signatures: zip (xlsx) and OLE2 (xls). */
function looksLikeXlsx(bytes: Buffer): boolean {
  return bytes.subarray(0, 2).equals(Buffer.from('PK')) || bytes.subarray(0, 8).equals(Buffer.from('D0CF11E0A1B11AE1', 'hex'));
}

export async function handleAttachmentTool(client: ChatwootClient, name: string, args: Args): Promise<CallToolResult | undefined> {
  const definition = attachmentTools.find(t => t.name === name);
  if (!definition) return undefined;
  const checked = validateToolArgs(definition, args, { strict: true });
  if (!checked.ok) throw new Error(checked.message);
  const input = checked.args;
  if (name === 'transcribe_audio') return transcribeResult(client, input);
  const ref = await findAttachment(client, input);
  const limit = attachmentLimit();
  const extension = extensionOf(ref);
  const base = {
    attachment_id: ref.id,
    message_id: input.message_id,
    file_name: ref.fileName ?? null,
    extension: extension || null,
    file_size: ref.fileSize ?? null,
  };
  const link = (reason: string, extra: Obj = {}) => ({ content: [jsonBlock({ ...base, kind: 'link', reason, data_url: ref.dataUrl, ...extra })] });
  const maxRows = (input.max_rows as number | undefined) ?? DEFAULT_MAX_ROWS;

  if (isAudio(ref.fileType, extension)) return link('unsupported_type', { hint: TRANSCRIBE_HINT });
  if (ref.fileType === 'video') return link('unsupported_type');

  if (extension === 'pdf' || SPREADSHEET_EXTENSIONS.has(extension)) {
    if (ref.fileSize !== undefined && ref.fileSize > limit) return link('exceeds_size_limit');
    const bytes = await fetchWithin(client, ref, limit);
    if (!bytes) return link('exceeds_size_limit');
    if (extension === 'pdf' && !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Attachment content does not match its type (pdf).');
    // .xls is read leniently: many systems export HTML or XML under that name. .xlsx must be a zip or OLE file.
    if (extension === 'xlsx' && !looksLikeXlsx(bytes)) throw new Error('Attachment content does not match its type (xlsx).');
    return documentResult(bytes, extension, base, maxRows);
  }

  if (OTHER_IMAGE_EXTENSIONS.has(extension)) return link('unsupported_type');
  if (SUPPORTED_IMAGE_EXTENSIONS.has(extension) || (extension === '' && ref.fileType === 'image')) {
    // The extension can be wrong, so the MIME type comes from the bytes.
    const cap = Math.min(limit, IMAGE_MAX_BYTES);
    const reason = limit < IMAGE_MAX_BYTES ? 'exceeds_size_limit' : 'image_too_large';
    if (ref.fileSize !== undefined && ref.fileSize > cap) return link(reason);
    const bytes = await fetchWithin(client, ref, cap);
    if (!bytes) return link(reason);
    return imageResult(bytes, base, link);
  }

  if (extension === '') {
    // No extension anywhere: download within the MCP limit and sniff the first bytes.
    if (ref.fileSize !== undefined && ref.fileSize > limit) return link('exceeds_size_limit');
    const bytes = await fetchWithin(client, ref, limit);
    if (!bytes) return link('exceeds_size_limit');
    if (bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return documentResult(bytes, 'pdf', base, maxRows);
    if (imageMimeType(bytes)) {
      if (bytes.length > IMAGE_MAX_BYTES) return link('image_too_large');
      return imageResult(bytes, base, link);
    }
  }

  return link('unsupported_type');
}

async function documentResult(bytes: Buffer, extension: string, base: Obj, maxRows: number): Promise<CallToolResult> {
  const kind = extension === 'pdf' ? 'pdf' : 'spreadsheet';
  const extracted: Extracted = await extractContent(kind, bytes, { csv: extension === 'csv', maxRows });
  const warning = extracted.kind === 'pdf' && extracted.scanned ? SCANNED_WARNING : undefined;
  return { content: [jsonBlock({ ...base, kind: extracted.kind, extracted, ...(warning ? { warning } : {}) })] };
}

/** Image content from the bytes; undefined MIME (not a supported image) is returned as the link. */
function imageResult(bytes: Buffer, base: Obj, link: (reason: string) => CallToolResult): CallToolResult {
  const mimeType = imageMimeType(bytes);
  if (!mimeType) return link('unsupported_type');
  return {
    content: [
      { type: 'image', data: bytes.toString('base64'), mimeType },
      jsonBlock({ ...base, kind: 'image', mime_type: mimeType }),
    ],
  };
}

/** Transcribes audio through Whisper. Order: configuration, attachment on this message, then the cache. */
async function transcribeResult(client: ChatwootClient, input: Args): Promise<CallToolResult> {
  assertWhisperConfigured();
  const language = (input.language as string | undefined) ?? 'es';
  if (language !== 'auto' && !/^[a-z]{2,3}$/.test(language)) throw new Error('Invalid language: use a two- or three-letter code, or auto.');
  const ref = await findAttachment(client, input);
  const extension = extensionOf(ref);
  if (!isAudio(ref.fileType, extension)) throw new Error('Attachment is not audio.');
  const limit = attachmentLimit();
  if (ref.fileSize !== undefined && ref.fileSize > limit) throw new Error('Audio exceeds size limit.');
  const account = (input.account_id as number | undefined) ?? client.currentAccountId;
  if (account === undefined) throw new Error('account_id is required for transcription when CHATWOOT_ACCOUNT_ID is not set.');
  // The neutral name is what Whisper sees; the original name never leaves the MCP.
  const filename = AUDIO_EXTENSIONS.has(extension) ? `audio.${extension}` : 'audio';
  const { result, cached } = await cachedTranscription(`${account}:${ref.id}:${language}`, async () => {
    const bytes = await client.downloadAttachment(ref.dataUrl, limit);
    return transcribe(bytes, filename, language);
  });
  return { content: [jsonBlock({ attachment_id: ref.id, message_id: input.message_id, ...result, cached })] };
}

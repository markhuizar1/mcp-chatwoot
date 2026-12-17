import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import nock from 'nock';
import * as XLSX from 'xlsx';
import { ChatwootClient } from '../../src/api/client.js';
import { handleToolCall } from '../../src/tools/handlers.js';
import { attachmentTools } from '../../src/tools/attachments.js';
import { tools } from '../../src/tools/definitions.js';
import { readOnlyDenial } from '../../src/tools/read-only.js';

const base = 'https://chatwoot.example.com';
const client = new ChatwootClient({ baseUrl: base, apiToken: 'test-token', accountId: 1 });
const scope = () => nock(`${base}/api/v1/accounts/1`);
const call = (name: string, args: Record<string, unknown> = {}) => handleToolCall(client, name, args);
const text = (r: Awaited<ReturnType<typeof call>>, index = 0) => JSON.parse((r.content[index] as { text: string }).text);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png body')]);
const MB = 1024 * 1024;

/** Minimal PDF with one text line; enough for the magic-byte check and the text layer. */
function pdf(line: string): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => { const at = body.length; body += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n `).join('\n')}\n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

function workbook(rows: unknown[][]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Hoja');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

const dl = (name: string) => `/rails/active_storage/blobs/redirect/signed-token/${name}`;
/** Attachment as Chatwoot lists it on a message. */
function att(id: number, name: string, extra: Record<string, unknown> = {}) {
  return { id, file_type: 'file', extension: name.split('.').pop(), file_name: name, data_url: base + dl(name), ...extra };
}
/** Registers the message listing used to find an attachment (conversation 2, message 3). */
function mockMessage(attachments: unknown[]) {
  return scope().get('/conversations/2/messages').query({ before: 4 }).reply(200, { payload: [{ id: 3, attachments }] });
}
const args = (attachment_id = 5, extra: Record<string, unknown> = {}) => ({ conversation_id: 2, message_id: 3, attachment_id, ...extra });

beforeEach(() => { nock.disableNetConnect(); });
afterEach(() => {
  nock.cleanAll();
  for (const k of ['MCP_ATTACHMENT_MAX_BYTES', 'MCP_READ_ONLY', 'MCP_ATTACHMENTS_DIR']) delete process.env[k];
});

describe('get_attachment: definition', () => {
  it('is a read tool, visible in the default tool list, with strict parameters', () => {
    expect(tools.map(t => t.name)).toContain('get_attachment');
    expect(attachmentTools.map(t => t.name)).toEqual(['get_attachment', 'transcribe_audio']);
    expect(readOnlyDenial('get_attachment', {})).toBeUndefined();
    const schema = attachmentTools[0].inputSchema as { required: string[]; additionalProperties: boolean; properties: Record<string, { minimum?: number; maximum?: number }> };
    expect(schema.required).toEqual(['conversation_id', 'message_id', 'attachment_id']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.max_rows).toMatchObject({ minimum: 1, maximum: 5000 });
  });

  it('stays callable under MCP_READ_ONLY=true', async () => {
    process.env.MCP_READ_ONLY = 'true';
    mockMessage([att(5, 'report.pdf')]);
    nock(base).get(dl('report.pdf')).reply(200, pdf('read only ok'));
    const result = await call('get_attachment', args());
    expect(result.isError).not.toBe(true);
    expect(text(result).extracted.text).toContain('read only ok');
  });
});

describe('get_attachment: documents', () => {
  it('returns the extracted PDF text with page information', async () => {
    mockMessage([att(5, 'invoice.pdf', { file_size: 900 })]);
    nock(base).get(dl('invoice.pdf')).reply(200, pdf('Total due 42 EUR'));
    const payload = text(await call('get_attachment', args()));
    expect(payload).toMatchObject({ attachment_id: 5, message_id: 3, file_name: 'invoice.pdf', extension: 'pdf', kind: 'pdf' });
    expect(payload.extracted).toMatchObject({ kind: 'pdf', total_pages: 1, scanned: false });
    expect(payload.extracted.text).toContain('Total due 42 EUR');
    expect(payload.warning).toBeUndefined();
  });

  it('warns when the PDF has no text layer (scanned)', async () => {
    const scanned = Buffer.from(pdf('x').toString('latin1').replace('(x) Tj', ''), 'latin1');
    mockMessage([att(5, 'scan.pdf')]);
    nock(base).get(dl('scan.pdf')).reply(200, scanned);
    const payload = text(await call('get_attachment', args()));
    expect(payload.extracted.scanned).toBe(true);
    expect(payload.warning).toMatch(/scanned/);
  });

  it('returns sheets of an xlsx, cut at max_rows', async () => {
    mockMessage([att(5, 'ventas.xlsx')]);
    nock(base).get(dl('ventas.xlsx')).reply(200, workbook([['Producto', 'Monto'], ['Cafe', 50], ['Te', 30]]));
    const payload = text(await call('get_attachment', args(5, { max_rows: 2 })));
    expect(payload.kind).toBe('spreadsheet');
    expect(payload.extracted.sheets[0]).toMatchObject({ name: 'Hoja', total_rows: 3, truncated: true, rows: [['Producto', 'Monto'], ['Cafe', '50']] });
  });

  it('rejects max_rows outside 1..5000 before any request', async () => {
    for (const max_rows of [0, 5001]) expect((await call('get_attachment', args(5, { max_rows }))).isError).toBe(true);
    expect((await call('get_attachment', args(5, { unknown: true }))).isError).toBe(true);
  });

  it('rejects a file whose content does not match its extension', async () => {
    mockMessage([att(5, 'fake.pdf')]);
    nock(base).get(dl('fake.pdf')).reply(200, Buffer.from('<html>not a pdf</html>'));
    const result = await call('get_attachment', args());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('does not match its type');
  });
});

describe('get_attachment: images', () => {
  it('returns a PNG as an image content block plus metadata', async () => {
    mockMessage([att(5, 'foto.png', { file_type: 'image', file_size: PNG.length })]);
    nock(base).get(dl('foto.png')).reply(200, PNG);
    const result = await call('get_attachment', args());
    expect(result.content[0]).toEqual({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
    expect(text(result, 1)).toMatchObject({ kind: 'image', extension: 'png', file_name: 'foto.png' });
  });

  it('returns only the link for an image over 5 MB, without downloading it', async () => {
    mockMessage([att(5, 'grande.jpg', { file_type: 'image', file_size: 6 * MB })]);
    const payload = text(await call('get_attachment', args()));
    expect(payload).toMatchObject({ kind: 'link', reason: 'image_too_large', file_size: 6 * MB, data_url: base + dl('grande.jpg') });
  });

  it('returns only the link for HEIC', async () => {
    mockMessage([att(5, 'iphone.heic', { file_type: 'image', file_size: 1234 })]);
    expect(text(await call('get_attachment', args()))).toMatchObject({ kind: 'link', reason: 'unsupported_type', file_size: 1234 });
  });
});

describe('get_attachment: other types and limits', () => {
  it('returns the link and size for an unsupported type (docx) without downloading it', async () => {
    mockMessage([att(5, 'contrato.docx', { file_size: 2048 })]);
    expect(text(await call('get_attachment', args()))).toMatchObject({ kind: 'link', reason: 'unsupported_type', file_size: 2048, data_url: base + dl('contrato.docx') });
  });

  it('returns the link instead of downloading when the metadata size is over MCP_ATTACHMENT_MAX_BYTES', async () => {
    process.env.MCP_ATTACHMENT_MAX_BYTES = '1000';
    mockMessage([att(5, 'big.pdf', { file_size: 5000 })]);
    expect(text(await call('get_attachment', args()))).toMatchObject({ kind: 'link', reason: 'exceeds_size_limit' });
  });

  it('returns the link when the download itself exceeds MCP_ATTACHMENT_MAX_BYTES', async () => {
    process.env.MCP_ATTACHMENT_MAX_BYTES = '1000';
    mockMessage([att(5, 'growing.pdf')]);
    nock(base).get(dl('growing.pdf')).reply(200, Buffer.alloc(2000, 0x41));
    expect(text(await call('get_attachment', args()))).toMatchObject({ kind: 'link', reason: 'exceeds_size_limit' });
  });

  it('reports a missing attachment as an error', async () => {
    mockMessage([att(6, 'other.pdf')]);
    const result = await call('get_attachment', args(5));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('Attachment not found on this message.');
  });
});

describe('get_attachment: credentials', () => {
  it('never sends the API token to the attachment download', async () => {
    mockMessage([att(5, 'report.pdf')]);
    let seen: Record<string, unknown> = {};
    nock(base).get(dl('report.pdf')).reply(function () { seen = this.req.headers as Record<string, unknown>; return [200, pdf('token check')]; });
    expect((await call('get_attachment', args())).isError).not.toBe(true);
    expect(seen.api_access_token).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain('test-token');
  });
});

describe('get_attachment: extensions, sniffing and audio', () => {
  it('uses the MIME type detected from the bytes when the extension is wrong (.jpg that is PNG)', async () => {
    mockMessage([att(5, 'foto.jpg', { file_type: 'image', file_size: PNG.length })]);
    nock(base).get(dl('foto.jpg')).reply(200, PNG);
    const result = await call('get_attachment', args());
    expect(result.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  });

  it('returns the link (unsupported_type) when an image extension holds bytes that are not an image', async () => {
    mockMessage([att(5, 'raro.png', { file_type: 'image', file_size: 20 })]);
    nock(base).get(dl('raro.png')).reply(200, Buffer.from('definitely not an image'));
    expect(text(await call('get_attachment', args()))).toMatchObject({ kind: 'link', reason: 'unsupported_type' });
  });

  it('treats an image file_type with no extension as an image candidate and sniffs it', async () => {
    mockMessage([att(5, 'foto', { file_type: 'image', extension: null, file_size: PNG.length })]);
    nock(base).get(dl('foto')).reply(200, PNG);
    const result = await call('get_attachment', args());
    expect(result.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  });

  it('sniffs a file with no extension anywhere: PDF bytes are extracted as a PDF', async () => {
    mockMessage([att(5, 'documento', { file_type: 'file', extension: null })]);
    nock(base).get(dl('documento')).reply(200, pdf('sniffed pdf text'));
    const payload = text(await call('get_attachment', args()));
    expect(payload).toMatchObject({ kind: 'pdf', extension: null });
    expect(payload.extracted.text).toContain('sniffed pdf text');
  });

  it('returns the link for a file with no extension whose bytes are neither PDF nor image', async () => {
    mockMessage([att(5, 'mystery', { file_type: 'file', extension: null })]);
    nock(base).get(dl('mystery')).reply(200, Buffer.from('plain bytes'));
    expect(text(await call('get_attachment', args()))).toMatchObject({ kind: 'link', reason: 'unsupported_type' });
  });

  it('returns an image found by sniffing that is over 5 MB as the link (image_too_large)', async () => {
    mockMessage([att(5, 'sinext', { file_type: 'image', extension: null })]);
    nock(base).get(dl('sinext')).reply(200, Buffer.concat([PNG, Buffer.alloc(6 * MB, 0)]));
    expect(text(await call('get_attachment', args()))).toMatchObject({ kind: 'link', reason: 'image_too_large' });
  });

  it('returns a voice note as a link with a transcribe_audio hint, without downloading it', async () => {
    mockMessage([att(5, 'nota.ogg', { file_type: 'audio', file_size: 1234 })]);
    const payload = text(await call('get_attachment', args()));
    expect(payload).toMatchObject({ kind: 'link', reason: 'unsupported_type', file_size: 1234 });
    expect(payload.hint).toMatch(/transcribe_audio/);
  });

  it('does not download audio without an extension either', async () => {
    mockMessage([att(5, 'nota', { file_type: 'audio', extension: null })]);
    const result = await call('get_attachment', args());
    expect(result.isError).not.toBe(true);
    expect(text(result)).toMatchObject({ kind: 'link' });
  });

  it('rejects an .xlsx whose bytes are neither a zip nor an OLE file (HTML export renamed)', async () => {
    mockMessage([att(5, 'datos.xlsx')]);
    nock(base).get(dl('datos.xlsx')).reply(200, Buffer.from('<html><table><tr><td>1</td></tr></table></html>'));
    const result = await call('get_attachment', args());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('does not match its type (xlsx)');
  });
});

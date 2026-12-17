import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { extractContent, imageMimeType, type Extracted } from '../../src/utils/attachment-content.js';

// Every fixture is built here: hand-written minimal PDFs and SheetJS-written workbooks. No real files.

/** Minimal PDF: a page is one text line, several lines (array), or null (no text layer). */
function makePdf(pages: Array<string | string[] | null>, options: { encrypted?: boolean } = {}): Buffer {
  const pageCount = pages.length;
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] /Count ${pageCount} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((text, i) => {
    const literal = (line: string) => `(${line.replace(/[()\\]/g, '\\$&')})`;
    const content = text === null ? '' : Array.isArray(text)
      ? `BT /F1 6 Tf 4 TL 10 780 Td ${text.map(line => `${literal(line)} Tj T*`).join(' ')} ET`
      : `BT /F1 12 Tf 72 720 Td ${literal(text)} Tj ET`;
    objects[4 + 2 * i] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`;
    objects[5 + 2 * i] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });
  if (options.encrypted) objects[objects.length] = '<< /Filter /Standard /V 1 /R 2 /O <' + '00'.repeat(32) + '> /U <' + '00'.repeat(32) + '> /P -4 >>';
  const encryptRef = options.encrypted ? ` /Encrypt ${objects.length - 1} 0 R` : '';
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let n = 1; n < objects.length; n++) {
    offsets[n] = Buffer.byteLength(body, 'latin1');
    body += `${n} 0 obj\n${objects[n]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < objects.length; n++) body += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R${encryptRef} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

function workbook(sheets: Record<string, unknown[][]>, bookType: 'xlsx' | 'xls' = 'xlsx'): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType }));
}

/** CRC-32 (IEEE) for zip entries. */
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Zip archive with stored (uncompressed) entries, to hand-write xlsx parts. */
function zipStored(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

/** xlsx whose sheet declares the whole grid (A1:XFD1048576, as whole-column formatting does) but holds 3 rows. */
function sparseXlsx(): Buffer {
  const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:XFD1048576"/><sheetData><row r="1">${cell("A1", "a")}${cell("B1", "b")}</row><row r="2">${cell("A2", "1")}${cell("B2", "2")}</row><row r="3">${cell("A3", "3")}${cell("B3", "4")}</row></sheetData></worksheet>`;
  return zipStored({
    "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels": '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    "xl/workbook.xml": '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Ancha" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": sheet,
  });
}

const excelSerial = (y: number, m: number, d: number) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;
const sheetOf = (result: Extracted, index = 0) => {
  if (result.kind !== 'spreadsheet') throw new Error('expected a spreadsheet');
  return result.sheets[index];
};
const opts = { csv: false, maxRows: 200 };

describe('extractContent: PDF', () => {
  it('extracts the text of every page with the page count', async () => {
    const result = await extractContent('pdf', makePdf(['Invoice total 42', 'Second page text']), opts);
    expect(result).toMatchObject({ kind: 'pdf', total_pages: 2, scanned: false, pages_without_text: [], truncated: false });
    if (result.kind !== 'pdf') throw new Error('expected pdf');
    expect(result.text).toContain('Invoice total 42');
    expect(result.text).toContain('Second page text');
  });

  it('flags a scanned PDF (no text on any page)', async () => {
    const result = await extractContent('pdf', makePdf([null, null]), opts);
    expect(result).toMatchObject({ kind: 'pdf', total_pages: 2, scanned: true, pages_without_text: [1, 2], text: '' });
  });

  it('reports only the pages without text when the document is mixed', async () => {
    const result = await extractContent('pdf', makePdf(['Some text on page one', null]), opts);
    expect(result).toMatchObject({ kind: 'pdf', total_pages: 2, scanned: false, pages_without_text: [2] });
  });

  it('caps the extracted text at 100000 characters and says so', async () => {
    // 8 pages of 180 lines x 92 characters: about 132000 characters of text.
    const lines = Array.from({ length: 180 }, () => 'x'.repeat(92));
    const result = await extractContent('pdf', makePdf(Array.from({ length: 8 }, () => lines)), opts);
    if (result.kind !== 'pdf') throw new Error('expected pdf');
    expect(result.text.length).toBeLessThanOrEqual(100000);
    expect(result.truncated).toBe(true);
  });

  it('turns a damaged PDF into a readable error', async () => {
    await expect(extractContent('pdf', Buffer.from('%PDF-1.4\nthis is not a pdf body'), opts)).rejects.toThrow(/could not be read/);
  });

  it('turns a password-protected PDF into a readable error', async () => {
    await expect(extractContent('pdf', makePdf(['secret'], { encrypted: true }), opts)).rejects.toThrow(/password/i);
  });

  it('times out and the next job still works', async () => {
    await expect(extractContent('pdf', makePdf(['timeout check']), { ...opts, timeoutMs: 1 })).rejects.toThrow(/timed out/);
    const next = await extractContent('pdf', makePdf(['after timeout']), opts);
    if (next.kind !== 'pdf') throw new Error('expected pdf');
    expect(next.text).toContain('after timeout');
  });
});

describe('extractContent: spreadsheets', () => {
  it('reads every sheet of an xlsx with its name', async () => {
    const buffer = workbook({ Ventas: [['Producto', 'Monto'], ['Cafe', 50]], Clientes: [['Nombre'], ['Ana']] });
    const result = await extractContent('spreadsheet', buffer, opts);
    if (result.kind !== 'spreadsheet') throw new Error('expected spreadsheet');
    expect(result.sheets.map(s => s.name)).toEqual(['Ventas', 'Clientes']);
    expect(result.sheets[0]).toMatchObject({ total_rows: 2, truncated: false, rows: [['Producto', 'Monto'], ['Cafe', '50']] });
    expect(result.sheets[1].rows).toEqual([['Nombre'], ['Ana']]);
    expect(result.truncated).toBe(false);
  });

  it('reads a legacy xls (BIFF8) workbook', async () => {
    const result = sheetOf(await extractContent('spreadsheet', workbook({ Hoja1: [['a', 'b'], ['1', '2']] }, 'xls'), opts));
    expect(result.rows).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('cuts rows at max_rows and reports the real total', async () => {
    const rows = [['n'], ...Array.from({ length: 9 }, (_, i) => [`row ${i + 1}`])];
    const result = await extractContent('spreadsheet', workbook({ Datos: rows }), { csv: false, maxRows: 3 });
    expect(sheetOf(result)).toMatchObject({ name: 'Datos', total_rows: 10, truncated: true });
    expect(sheetOf(result).rows).toHaveLength(3);
    expect(result.kind === 'spreadsheet' && result.truncated).toBe(true);
  });

  it('formats Excel dates as yyyy-mm-dd, not as US month/day text', async () => {
    const serial = excelSerial(2026, 12, 16);
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['Fecha'], ['x']]);
    ws.A2 = { t: 'n', v: serial, z: 'mm/dd/yy' };
    XLSX.utils.book_append_sheet(wb, ws, 'Fechas');
    const result = sheetOf(await extractContent('spreadsheet', Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })), opts));
    expect(result.rows[1][0]).toBe('2026-12-16');
  });

  it('keeps leading zeros and phone numbers stored as text', async () => {
    const result = sheetOf(await extractContent('spreadsheet', workbook({ Contactos: [['Telefono', 'Codigo'], ['0555123', '00123']] }), opts));
    expect(result.rows[1]).toEqual(['0555123', '00123']);
  });

  it('reads a UTF-8 CSV with comma separators', async () => {
    const csv = Buffer.from('nombre,ciudad\nJosé,León\n', 'utf8');
    const result = sheetOf(await extractContent('spreadsheet', csv, { csv: true, maxRows: 200 }));
    expect(result.rows).toEqual([['nombre', 'ciudad'], ['José', 'León']]);
  });

  it('reads a Windows-1252 CSV with semicolons, keeping accents, columns and leading zeros', async () => {
    // "Teléfono" and "José" encoded as Windows-1252 bytes (é = 0xE9), not UTF-8.
    const text = 'Nombre;Teléfono;Fecha\nJosé;0555;15/12/2026\n';
    const bytes = Buffer.from(Array.from(text, ch => ch.charCodeAt(0) > 255 ? 0x3f : ch.charCodeAt(0)));
    const result = sheetOf(await extractContent('spreadsheet', bytes, { csv: true, maxRows: 200 }));
    expect(result.rows[0]).toEqual(['Nombre', 'Teléfono', 'Fecha']);
    expect(result.rows[1]).toEqual(['José', '0555', '15/12/2026']);
  });

  it('marks text over 100000 characters as truncated', async () => {
    const rows = [['texto'], ...Array.from({ length: 2000 }, () => ['x'.repeat(100)])];
    const result = await extractContent('spreadsheet', workbook({ Largo: rows }), opts);
    expect(result.kind === 'spreadsheet' && result.truncated).toBe(true);
    expect(sheetOf(result).rows.length).toBeLessThan(2000);
  });

  it('ignores a declared range far larger than the data (whole-column formatting)', async () => {
    const result = sheetOf(await extractContent('spreadsheet', sparseXlsx(), opts));
    expect(result).toMatchObject({ name: 'Ancha', total_rows: 3, truncated: false });
    expect(result.rows).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });

  it('charges 3 characters of overhead per cell against the text budget', async () => {
    // 1000 rows x 50 cells of one character: 1 + 3 per cell is over the 100000 budget, the bare text is not.
    const rows = Array.from({ length: 1000 }, () => Array.from({ length: 50 }, () => 'a'));
    const result = await extractContent('spreadsheet', workbook({ Ancho: rows }), opts);
    expect(result.kind === 'spreadsheet' && result.truncated).toBe(true);
    expect(sheetOf(result).rows.length).toBeLessThan(1000);
  });

  it('formats a date with a time part as yyyy-mm-dd hh:mm', async () => {
    const serial = excelSerial(2026, 12, 16);
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['Fecha'], ['x'], ['x']]);
    ws.A2 = { t: 'n', v: serial, z: 'mm/dd/yy' };
    ws.A3 = { t: 'n', v: serial + 0.5, z: 'dd/mm/yyyy hh:mm' };
    XLSX.utils.book_append_sheet(wb, ws, 'Horas');
    const result = sheetOf(await extractContent('spreadsheet', Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })), opts));
    expect(result.rows[1][0]).toBe('2026-12-16');
    expect(result.rows[2][0]).toBe('2026-12-16 12:00');
  });

  it('turns a corrupt workbook into a readable error', async () => {
    await expect(extractContent('spreadsheet', Buffer.from('PK\x03\x04 broken'), opts)).rejects.toThrow(/could not be read/);
  });
});

describe('imageMimeType', () => {
  it('detects JPEG, PNG, GIF and WebP by their first bytes', () => {
    expect(imageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]))).toBe('image/jpeg');
    expect(imageMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(imageMimeType(Buffer.from('GIF89a', 'latin1'))).toBe('image/gif');
    expect(imageMimeType(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'))).toBe('image/webp');
  });

  it('returns undefined for anything else, including HEIC and plain text', () => {
    expect(imageMimeType(Buffer.from('hello'))).toBeUndefined();
    expect(imageMimeType(Buffer.from('\x00\x00\x00\x18ftypheic', 'latin1'))).toBeUndefined();
  });
});

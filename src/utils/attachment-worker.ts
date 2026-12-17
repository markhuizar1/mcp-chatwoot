// Runs in a worker thread (see attachment-content.ts). Self-contained: it imports only packages and
// node: modules, plus type-only imports (erased at build time). It never logs its input.
import { parentPort, workerData } from 'node:worker_threads';
import { getDocumentProxy, extractText } from 'unpdf';
import * as XLSX from 'xlsx';
import type { Extracted, ExtractJob } from './attachment-content.js';

const TEXT_LIMIT = 100000;
const CELL_OVERHEAD = 3;
/** A page with fewer non-blank characters than this has no text layer. */
const MIN_PAGE_TEXT = 10;
const PASSWORD_MESSAGE = 'PDF is password protected; send an unprotected copy.';
const GENERIC_MESSAGE = 'Attachment could not be read (damaged or unsupported).';

async function pdfContent(bytes: Uint8Array): Promise<Extracted> {
  const doc = await getDocumentProxy(bytes);
  const { totalPages, text } = await extractText(doc, { mergePages: false });
  const pages = Array.isArray(text) ? text : [text];
  const pagesWithoutText: number[] = [];
  pages.forEach((page, index) => {
    if (page.replace(/\s/g, '').length < MIN_PAGE_TEXT) pagesWithoutText.push(index + 1);
  });
  const joined = pages.map(page => page.trim()).filter(Boolean).join('\n\n');
  return {
    kind: 'pdf',
    total_pages: totalPages,
    text: joined.slice(0, TEXT_LIMIT),
    scanned: pagesWithoutText.length === pages.length,
    pages_without_text: pagesWithoutText,
    truncated: joined.length > TEXT_LIMIT,
  };
}

/** UTF-8 when the bytes are valid UTF-8; otherwise Windows-1252, the usual encoding of Spanish Excel exports. */
function decodeCsv(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Excel in Spanish-speaking locales writes ";" as separator; the first line decides. */
function csvSeparator(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const semicolons = (firstLine.match(/;/g) ?? []).length;
  const commas = (firstLine.match(/,/g) ?? []).length;
  return semicolons > commas ? ';' : ',';
}

/** ISO date (yyyy-mm-dd), with hh:mm only when the cell has a time part. Excel dates are read as UTC. */
function isoDateText(value: Date): string {
  const iso = value.toISOString();
  const hasTime = value.getUTCHours() + value.getUTCMinutes() + value.getUTCSeconds() > 0;
  return hasTime ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

/**
 * Sets the sheet range to the last row and column that hold a value. A declared range can be the
 * whole grid (whole-column formatting: A1:XFD1048576), which would otherwise be expanded into
 * millions of empty rows. The range still starts at A1, so leading blank rows keep their place.
 */
function limitToData(sheet: XLSX.WorkSheet): void {
  let lastRow = -1;
  let lastCol = -1;
  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const cell = sheet[key] as XLSX.CellObject | undefined;
    if (!cell || cell.v === undefined || cell.v === null || cell.v === '') continue;
    const address = XLSX.utils.decode_cell(key);
    lastRow = Math.max(lastRow, address.r);
    lastCol = Math.max(lastCol, address.c);
  }
  if (lastRow < 0) {
    delete sheet['!ref'];
    return;
  }
  sheet['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lastRow, c: lastCol } });
}

function spreadsheetContent(bytes: Uint8Array, csv: boolean, maxRows: number): Extracted {
  let workbook: XLSX.WorkBook;
  const options = { cellDates: true, cellFormula: false, cellHTML: false, cellStyles: false };
  if (csv) {
    const text = decodeCsv(bytes);
    // raw: keeps every CSV cell as text, so "0555" and "00123" are not turned into numbers.
    workbook = XLSX.read(text, { ...options, type: 'string', FS: csvSeparator(text), raw: true });
  } else {
    workbook = XLSX.read(bytes, { ...options, type: 'array' });
  }
  let budget = TEXT_LIMIT;
  let anyTruncated = false;
  const sheets = workbook.SheetNames.map(name => {
    const sheet = workbook.Sheets[name];
    for (const key of Object.keys(sheet)) {
      const cell = sheet[key] as XLSX.CellObject | undefined;
      if (key.startsWith('!') || !cell || cell.t !== 'd' || !(cell.v instanceof Date) || Number.isNaN(cell.v.getTime())) continue;
      cell.w = isoDateText(cell.v);
    }
    limitToData(sheet);
    const all = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: '' });
    const rows: string[][] = [];
    let truncated = false;
    for (const row of all) {
      if (rows.length >= maxRows) { truncated = true; break; }
      const cells = row.map(value => String(value));
      // Each cell costs its text plus 3 characters of JSON overhead, so empty cells still count.
      const size = cells.reduce((sum, cell) => sum + cell.length + CELL_OVERHEAD, 0);
      if (size > budget) { truncated = true; break; }
      budget -= size;
      rows.push(cells);
    }
    anyTruncated ||= truncated;
    return { name, total_rows: all.length, rows, truncated };
  });
  return { kind: 'spreadsheet', sheets, truncated: anyTruncated };
}

async function run(job: ExtractJob): Promise<Extracted> {
  if (job.kind === 'pdf') return pdfContent(job.bytes);
  return spreadsheetContent(job.bytes, job.csv, job.maxRows);
}

const job = workerData as ExtractJob;
run(job).then(
  result => parentPort?.postMessage({ ok: true, result }),
  // Library errors can carry details of the file; only two fixed messages leave the worker.
  (error: unknown) => {
    const password = error instanceof Error && error.name === 'PasswordException';
    parentPort?.postMessage({ ok: false, message: password ? PASSWORD_MESSAGE : GENERIC_MESSAGE });
  },
);

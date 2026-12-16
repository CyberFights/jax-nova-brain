'use strict';

const zlib = require('zlib');

/**
 * Document text extraction with no dependencies, for personality profiles.
 * Supports .txt .md .json .csv .html .docx .pdf (best-effort text layer).
 */

class DocumentError extends Error {
  constructor(message, code = 'EXTRACT_FAILED') {
    super(message);
    this.code = code;
  }
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

/** Minimal ZIP reader: enough to pull word/document.xml out of a .docx. */
function unzipEntry(buffer, wanted) {
  // End of central directory record.
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i > buffer.length - 66000; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocumentError('Not a valid .docx (zip) file.');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (name === wanted) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = buffer.subarray(start, start + compressedSize);
      if (method === 0) return compressed;
      if (method === 8) return zlib.inflateRawSync(compressed);
      throw new DocumentError(`Unsupported .docx compression (${method}).`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new DocumentError('Document body not found in .docx file.');
}

function extractDocx(buffer) {
  const xml = unzipEntry(buffer, 'word/document.xml').toString('utf8');
  return decodeEntities(
    xml.replace(/<w:p[\s>]/g, '\n<w:p ').replace(/<[^>]+>/g, ''),
  ).replace(/\n{3,}/g, '\n\n').trim();
}

/** Best-effort PDF text: inflate streams, pull Tj/TJ string operands. */
function extractPdf(buffer) {
  const chunks = [];
  let index = 0;
  while (true) {
    const start = buffer.indexOf('stream', index);
    if (start < 0) break;
    const dataStart = buffer.indexOf('\n', start) + 1;
    const end = buffer.indexOf('endstream', dataStart);
    if (end < 0) break;
    let raw = buffer.subarray(dataStart, end);
    if (raw[raw.length - 1] === 0x0a) raw = raw.subarray(0, raw.length - 1);
    if (raw[raw.length - 1] === 0x0d) raw = raw.subarray(0, raw.length - 1);
    let text = '';
    try { text = zlib.inflateSync(raw).toString('latin1'); }
    catch { text = raw.toString('latin1'); }
    for (const match of text.matchAll(/\((?:\\.|[^()\\])*\)\s*(?:Tj|'|")/g)) {
      chunks.push(match[0].slice(1, match[0].lastIndexOf(')'))
        .replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n'));
    }
    for (const match of text.matchAll(/\[((?:\((?:\\.|[^()\\])*\)|[^\]])*)\]\s*TJ/g)) {
      const parts = [...match[1].matchAll(/\((?:\\.|[^()\\])*\)/g)]
        .map((p) => p[0].slice(1, -1).replace(/\\([()\\])/g, '$1'));
      if (parts.length) chunks.push(parts.join(''));
    }
    index = end + 9;
  }
  const out = chunks.join(' ').replace(/[ \t]{2,}/g, ' ').trim();
  if (!out) throw new DocumentError('No extractable text in that PDF (it may be scanned images).');
  return out;
}

function extractText({ filename = '', contentType = '', buffer }) {
  const name = filename.toLowerCase();
  const type = contentType.toLowerCase();
  if (name.endsWith('.docx') || type.includes('wordprocessingml')) return extractDocx(buffer);
  if (name.endsWith('.pdf') || type.includes('pdf')) return extractPdf(buffer);
  if (name.endsWith('.html') || name.endsWith('.htm') || type.includes('html')) {
    return decodeEntities(buffer.toString('utf8')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')).replace(/\s{2,}/g, ' ').trim();
  }
  if (/\.(txt|md|markdown|json|csv|log)$/.test(name) || type.startsWith('text/') || type.includes('json')) {
    return buffer.toString('utf8').trim();
  }
  // Unknown type: accept it if it decodes as mostly-printable text.
  const text = buffer.toString('utf8');
  const printable = [...text].filter((c) => c === '\n' || c === '\t' || (c >= ' ' && c !== '\uFFFD')).length;
  if (text.length && printable / text.length > 0.9) return text.trim();
  throw new DocumentError(
    `Unsupported document type${filename ? ` (${filename})` : ''}. Send .txt, .md, .json, .csv, .html, .docx or .pdf.`,
    'UNSUPPORTED_TYPE',
  );
}

/** Minimal multipart/form-data parser: text fields + files, size-capped. */
function parseMultipart(buffer, contentType, maxFileBytes = 8 * 1024 * 1024) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
  if (!boundaryMatch) throw new DocumentError('Missing multipart boundary.', 'BAD_UPLOAD');
  const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`);
  const fields = {};
  const files = [];
  let cursor = buffer.indexOf(boundary);
  while (cursor >= 0) {
    const partStart = cursor + boundary.length;
    if (buffer[partStart] === 0x2d && buffer[partStart + 1] === 0x2d) break; // closing --
    const headerEnd = buffer.indexOf('\r\n\r\n', partStart);
    if (headerEnd < 0) break;
    const headers = buffer.toString('utf8', partStart, headerEnd);
    const next = buffer.indexOf(boundary, headerEnd + 4);
    if (next < 0) break;
    // Body ends just before the CRLF that precedes the next boundary.
    const body = buffer.subarray(headerEnd + 4, next - 2);
    const disposition = /content-disposition:[^\n]*name="([^"]+)"(?:[^\n]*filename="([^"]*)")?/i.exec(headers);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
    if (disposition) {
      const [, fieldName, filename] = disposition;
      if (filename) {
        if (body.length > maxFileBytes) {
          throw new DocumentError('Uploaded file too large.', 'FILE_TOO_LARGE');
        }
        files.push({
          fieldName,
          filename,
          contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
          buffer: Buffer.from(body),
        });
      } else {
        fields[fieldName] = body.toString('utf8');
      }
    }
    cursor = next;
  }
  return { fields, files };
}

module.exports = { extractText, parseMultipart, DocumentError };

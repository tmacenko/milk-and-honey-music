// api/contract-parse.js — reads a contract PDF with Claude and returns the
// terms the Contracts tab stores (party, type, term, guaranteed money,
// incentives, payout schedule). Staff review the result before it is saved —
// nothing here writes to the sheet.
//
// POST { files: [{ data: <base64>, mime, name }], name } → { terms }
// (legacy { pdf: <base64> } still accepted). PDFs and images go to Claude as
// documents / images; .docx and .txt are flattened to text here first.
// Admin sessions only.
//
// Vercel caps a request body at ~4.5MB, so anything bigger arrives in pieces:
//   POST ?op=chunk { id, i, data }   — one slice of the JSON payload above,
//                                      stored encrypted in Blob (lib/encstore)
//   POST ?op=parse { id, n, name }   — stitch the n slices back together,
//                                      delete them, and read as usual.
// PDFs over ~18MB go to Claude through the Files API instead of inline base64
// (the Messages request itself is capped at 32MB). Claude reads PDFs up to
// 32MB / 100 pages; beyond that the answer is a clear error and manual entry.
const Anthropic = require('@anthropic-ai/sdk');
const { toFile } = require('@anthropic-ai/sdk');
const zlib = require('zlib');
const { authState } = require('../lib/auth');
const { loadEnc, saveEnc, listBlobs, deleteBlobs } = require('../lib/encstore');

const FILES_BETA = 'files-api-2025-04-14';
const INLINE_MAX = 24e6;        // base64 chars (~18MB raw) sent inline; above → Files API
const TOTAL_MAX = 45e6;         // base64 chars (~33MB raw) — Claude's 32MB PDF ceiling
const CHUNK_ID = /^[a-z0-9]{16,40}$/;
// Without a Blob token (local runs) slices live in memory for the one process.
const MEM = new Map();
const chunkPath = (id, i) => `contract-upload/${id}/${i}.enc.json`;
async function putChunk(id, i, data, secret) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) { MEM.set(chunkPath(id, i), data); return; }
  await saveEnc(chunkPath(id, i), { data }, secret);
}
async function getChunk(id, i, secret) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return MEM.get(chunkPath(id, i)) || null;
  const o = await loadEnc(chunkPath(id, i), secret);
  return o && typeof o.data === 'string' ? o.data : null;
}
async function dropChunks(id) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) { for (const k of [...MEM.keys()]) if (k.startsWith(`contract-upload/${id}/`)) MEM.delete(k); return; }
  try { const urls = (await listBlobs(`contract-upload/${id}/`)).map(b => b.url); if (urls.length) await deleteBlobs(urls); } catch { /* best effort */ }
}

const MODEL = 'claude-opus-5-5';

const SYSTEM = `You read athlete contracts for a sports agency and pull out the money terms. The documents are NIL agreements, university revenue-share (NIL license) agreements, marketing representation agreements, and similar.

Rules:
- "guaranteed" is the total cash the athlete is owed if they simply stay in good standing for the term — sum every fixed payment, including any initial/signing payment. Do not include conditional money.
- "incentives" are conditional payments (performance, playtime, milestones, enhancements). One entry each with the condition as the label.
- "payouts" is the full schedule of fixed payments in order. Use ISO dates (YYYY-MM-DD). "period" is the span the payment covers, in words (e.g. "Jan 5 – Jan 31, 2027"), not ISO. If a payment has no calendar date (e.g. "within 10 days of signing"), leave date empty and keep period to a few words ("Initial payment on signing").
- "type": "Rev-share" for a school/institution NIL license or revenue-share agreement; "NIL" for an agency, collective, or brand NIL/marketing agreement; "Other" otherwise.
- "party" is the organization paying the athlete (school, agency, collective, brand) — short name, no "LLC" unless needed to tell it apart.
- "year" is the calendar year the agreement mainly covers (the year most payments land).
- "start"/"end": the term dates. If the start is not stated, use the first payment period's start date.
- "notes": at most 15 words, only terms that change the money or obligations (exclusivity, buyout, clawback, conditions to pay). Skip spelling quirks and boilerplate. Empty if nothing notable.
- Amounts are plain numbers in dollars, no symbols.
- If the document is not a contract, set type to "Other" and leave the money fields empty.`;

const SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    athlete: { type: 'string' },
    party: { type: 'string' },
    type: { type: 'string', enum: ['Rev-share', 'NIL', 'Other'] },
    year: { type: 'integer' },
    start: { type: 'string' },
    end: { type: 'string' },
    guaranteed: { type: 'number' },
    incentives: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { label: { type: 'string' }, amount: { type: 'number' } }, required: ['label', 'amount'] } },
    payouts: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { date: { type: 'string' }, period: { type: 'string' }, amount: { type: 'number' } }, required: ['date', 'period', 'amount'] } },
    notes: { type: 'string' },
  },
  required: ['athlete', 'party', 'type', 'year', 'start', 'end', 'guaranteed', 'incentives', 'payouts', 'notes'],
};

// Minimal .docx reader: the file is a zip; find word/document.xml through the
// central directory, inflate it, and flatten the XML to text.
function docxText(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('Not a .docx file');
  let p = buf.readUInt32LE(eocd + 16);
  const n = buf.readUInt16LE(eocd + 10);
  for (let i = 0; i < n && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    if (buf.toString('utf8', p + 46, p + 46 + nlen) === 'word/document.xml') {
      const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
      const raw = buf.subarray(start, start + csize);
      return (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8')
        .replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '\n').replace(/<w:br[^>]*\/>/g, '\n').replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/\n{3,}/g, '\n\n').trim();
    }
    p += 46 + nlen + elen + clen;
  }
  throw new Error('No document text in this .docx');
}
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
// One content block per uploaded file. Big PDFs are uploaded to the Files API
// first and referenced by id (needs the files beta on the message).
async function blockFor(f, client) {
  const data = String(f.data || '').replace(/\s+/g, ''), mime = String(f.mime || '');
  if (mime === 'application/pdf') {
    if (data.length <= INLINE_MAX) return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
    const up = await client.beta.files.upload({ file: await toFile(Buffer.from(data, 'base64'), String(f.name || 'contract.pdf').slice(0, 120), { type: 'application/pdf' }), betas: [FILES_BETA] });
    return { type: 'document', source: { type: 'file', file_id: up.id }, _fileId: up.id };
  }
  if (IMAGE_MIMES.has(mime)) return { type: 'image', source: { type: 'base64', media_type: mime, data } };
  if (mime === DOCX) return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: docxText(Buffer.from(data, 'base64')) }, title: String(f.name || 'document').slice(0, 120) };
  if (mime === 'text/plain') return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: Buffer.from(data, 'base64').toString('utf8') }, title: String(f.name || 'document').slice(0, 120) };
  throw new Error(`Unsupported file type${f.name ? ` for ${f.name}` : ''}`);
}

const TOO_BIG = 'Too large to read automatically (Claude reads PDFs up to 32MB and 100 pages).';
function readError(e) {
  const status = e && e.status, m = String((e && e.message) || '');
  if (status === 413 || /too large|exceeds|too many pages|maximum.*pages/i.test(m)) return TOO_BIG;
  return `Read failed: ${m.slice(0, 200)}`;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { configured, admin } = authState(req);
  if (configured && !admin) return res.status(401).json({ error: 'Not authorized' });
  const op = String((req.query && req.query.op) || '');
  const secret = process.env.AUTH_SECRET || '';
  let body = req.body || {};

  if (op === 'chunk') {
    const { id, i, data } = body;
    const n = Number(i);
    if (!CHUNK_ID.test(String(id)) || !Number.isInteger(n) || n < 0 || n > 40 || typeof data !== 'string' || !data) return res.status(400).json({ error: 'Bad upload piece' });
    try { await putChunk(String(id), n, data, secret); } catch (e) { return res.status(502).json({ error: `Upload failed: ${e.message}` }); }
    return res.json({ ok: true });
  }
  if (op === 'parse') {
    const { id, n } = body;
    const count = Number(n);
    if (!CHUNK_ID.test(String(id)) || !Number.isInteger(count) || count < 1 || count > 41) return res.status(400).json({ error: 'Bad upload' });
    let joined;
    try {
      const parts = await Promise.all(Array.from({ length: count }, (_, i) => getChunk(String(id), i, secret)));
      await dropChunks(String(id));
      if (parts.some(p => p == null)) return res.status(400).json({ error: 'Upload incomplete — try again.' });
      joined = parts.join('');
      if (joined.length > TOTAL_MAX) return res.status(413).json({ error: TOO_BIG });
      body = { ...JSON.parse(joined), name: body.name };
    } catch (e) { return res.status(400).json({ error: `Upload could not be read: ${e.message}` }); }
  }

  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI is not configured on the server.' });
  const { pdf, files, name } = body;
  const list = Array.isArray(files) && files.length ? files.slice(0, 40) : (typeof pdf === 'string' && pdf ? [{ data: pdf, mime: 'application/pdf', name }] : []);
  if (!list.length) return res.status(400).json({ error: 'Missing file' });
  if (list.reduce((t, f) => t + String(f.data || '').length, 0) > TOTAL_MAX) return res.status(413).json({ error: TOO_BIG });
  const client = new Anthropic();
  let blocks = [];
  try { for (const f of list) blocks.push(await blockFor(f, client)); } catch (e) {
    const status = e && e.status;
    return res.status(status && status >= 500 ? 502 : 400).json({ error: status ? readError(e) : e.message });
  }
  const fileIds = blocks.map(b => b._fileId).filter(Boolean);
  blocks = blocks.map(({ _fileId, ...b }) => b);
  const what = list.every(f => IMAGE_MIMES.has(String(f.mime))) ? (list.length > 1 ? `these ${list.length} images (pages of one contract)` : 'this image of a contract') : 'this document';
  try {
    const params = {
      model: MODEL, max_tokens: 8000, system: SYSTEM,
      output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: [
        ...blocks,
        { type: 'text', text: `Extract the contract terms from ${what}${name ? ` (file: ${String(name).slice(0, 120)})` : ''}.` },
      ] }],
    };
    const msg = fileIds.length ? await client.beta.messages.create({ ...params, betas: [FILES_BETA] }) : await client.messages.create(params);
    if (msg.stop_reason === 'refusal') return res.status(422).json({ error: 'The AI declined to read this file. Enter the terms by hand.' });
    const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    let terms;
    try { terms = JSON.parse(text); } catch { return res.status(502).json({ error: 'Could not read the terms. Enter them by hand.' }); }
    return res.json({ terms });
  } catch (e) {
    return res.status(502).json({ error: readError(e) });
  } finally {
    for (const id of fileIds) client.beta.files.delete(id, { betas: [FILES_BETA] }).catch(() => {});
  }
};

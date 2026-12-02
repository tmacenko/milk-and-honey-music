// api/contract-parse.js — reads a contract PDF with Claude and returns the
// terms the Contracts tab stores (party, type, term, guaranteed money,
// incentives, payout schedule). Staff review the result before it is saved —
// nothing here writes to the sheet.
//
// POST { files: [{ data: <base64>, mime, name }], name } → { terms }
// (legacy { pdf: <base64> } still accepted). PDFs and images go to Claude as
// documents / images; .docx and .txt are flattened to text here first.
// Admin sessions only. The PDF comes straight from the browser (contracts are
// a few hundred KB; Vercel's body ceiling is ~4.5MB).
const Anthropic = require('@anthropic-ai/sdk');
const zlib = require('zlib');
const { authState } = require('../lib/auth');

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
// One content block per uploaded file.
function blockFor(f) {
  const data = String(f.data || '').replace(/\s+/g, ''), mime = String(f.mime || '');
  if (mime === 'application/pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  if (IMAGE_MIMES.has(mime)) return { type: 'image', source: { type: 'base64', media_type: mime, data } };
  if (mime === DOCX) return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: docxText(Buffer.from(data, 'base64')) }, title: String(f.name || 'document').slice(0, 120) };
  if (mime === 'text/plain') return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: Buffer.from(data, 'base64').toString('utf8') }, title: String(f.name || 'document').slice(0, 120) };
  throw new Error(`Unsupported file type${f.name ? ` for ${f.name}` : ''}`);
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { configured, admin } = authState(req);
  if (configured && !admin) return res.status(401).json({ error: 'Not authorized' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI is not configured on the server.' });
  const { pdf, files, name } = req.body || {};
  const list = Array.isArray(files) && files.length ? files.slice(0, 40) : (typeof pdf === 'string' && pdf ? [{ data: pdf, mime: 'application/pdf', name }] : []);
  if (!list.length) return res.status(400).json({ error: 'Missing file' });
  let blocks;
  try { blocks = list.map(blockFor); } catch (e) { return res.status(400).json({ error: e.message }); }
  const what = list.every(f => IMAGE_MIMES.has(String(f.mime))) ? (list.length > 1 ? `these ${list.length} images (pages of one contract)` : 'this image of a contract') : 'this document';
  try {
    const client = new Anthropic();
    const msg = await client.messages.create({
      model: MODEL, max_tokens: 8000, system: SYSTEM,
      output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: [
        ...blocks,
        { type: 'text', text: `Extract the contract terms from ${what}${name ? ` (file: ${String(name).slice(0, 120)})` : ''}.` },
      ] }],
    });
    if (msg.stop_reason === 'refusal') return res.status(422).json({ error: 'The AI declined to read this file. Enter the terms by hand.' });
    const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    let terms;
    try { terms = JSON.parse(text); } catch { return res.status(502).json({ error: 'Could not read the terms. Enter them by hand.' }); }
    return res.json({ terms });
  } catch (e) {
    const status = e && e.status;
    return res.status(502).json({ error: status === 413 ? 'File too large to read automatically.' : `Read failed: ${e.message}` });
  }
};

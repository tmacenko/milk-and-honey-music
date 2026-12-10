// api/portal.js — Transfer portal data layer (sports).
//
// Source: College Football Data (api.collegefootballdata.com/player/portal),
// which mirrors 247's portal list — first/last name, position, origin,
// destination, entry date, 247 composite rating/stars, eligibility. Free with
// the CFBD_API_KEY the prospects build already uses; no scraping.
//
// GET ?sync=1[&dryRun=1]  cron/admin: pull the current and next season, upsert
//                         into the hidden TransferPortal tab (one row per
//                         player+origin+season), match names against the
//                         College tab (clients) and Recruiting Info (board),
//                         flag rows that left the feed as withdrawn.
// GET [?season=2027|all]  staff: the tab as JSON for the Portal page.
//
// Row: key, season, name, firstName, lastName, position, origin, destination,
// transferDate, rating, stars, eligibility, status (in portal | committed |
// withdrawn), client (College-tab name when name AND school match),
// clientNameOnly (name matched, school didn't — a different player or a stale
// Team), board (Recruiting Info name, same rule), firstSeen, lastSeen,
// updatedAt.
const crypto = require('crypto');
const { authState } = require('../lib/auth');
const { makeCachedGet, clearSheetCache } = require('../lib/sheetcache');

const SHEET_ID = process.env.SPORTS_SHEET_ID;
const TAB = 'TransferPortal';
const HEAD = ['key', 'season', 'name', 'firstName', 'lastName', 'position', 'origin', 'destination', 'transferDate', 'rating', 'stars', 'eligibility', 'status', 'client', 'clientNameOnly', 'board', 'firstSeen', 'lastSeen', 'updatedAt'];
const CFBD = 'https://api.collegefootballdata.com';

const b64url = s => Buffer.from(s).toString('base64url');
async function getToken(scope = 'https://www.googleapis.com/auth/spreadsheets') {
  const key = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY);
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iss: key.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sign = crypto.createSign('RSA-SHA256'); sign.update(`${header}.${payload}`);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${payload}.${sign.sign(key.private_key, 'base64url')}` }),
  });
  const data = await r.json();
  if (!data.access_token) throw new Error('Auth failed: ' + JSON.stringify(data));
  return data.access_token;
}
async function sheetGetRaw(token, range) {
  const r = await fetch(`${SHEET_ID ? `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(range)}` : ''}`, { headers: { Authorization: `Bearer ${token}` } });
  const data = await r.json();
  if (data.error) throw new Error(`Sheets API error on "${range}": ${data.error.code} ${data.error.message}`);
  return data;
}
const sheetGet = makeCachedGet(sheetGetRaw, 'sports');
async function sheetsCall(token, path, body) {
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json();
  if (d.error) throw new Error(`Sheets error: ${d.error.code} ${d.error.message}`);
  return d;
}
function parseRows(data) {
  const rows = data?.values || [];
  if (rows.length < 2) return [];
  const h = rows[0].map(x => String(x || '').trim());
  return rows.slice(1).map(r => { const o = {}; h.forEach((k, i) => { if (k) o[k] = r[i] ?? ''; }); return o; });
}

// Same person: accents, punctuation and Jr/II suffixes don't matter.
const nameKey = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, '').replace(/[^a-z]/g, '');
// Same school: "Penn State" ~ "Penn State University"; "Ole Miss" ≠ "Mississippi" is accepted as a miss.
const schoolKey = s => String(s || '').toLowerCase().replace(/\b(university|college|of|the|st\.?)\b/g, '').replace(/[^a-z]/g, '');
const sameSchool = (a, b) => { const x = schoolKey(a), y = schoolKey(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };

// The portal "season" is the one the player will play in: a December entry is
// for next fall. CFBD keeps late movers on the prior season through the
// autumn, so both the current and the next calendar year are pulled.
function seasonsNow(d = new Date()) { const y = d.getUTCFullYear(); return [y, y + 1]; }

async function cfbdPortal(season) {
  const r = await fetch(`${CFBD}/player/portal?year=${season}`, { headers: { Authorization: `Bearer ${process.env.CFBD_API_KEY}`, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`CFBD ${r.status} for season ${season}`);
  const list = await r.json();
  return Array.isArray(list) ? list : [];
}

async function ensureTab(token) {
  try { return await sheetGetRaw(token, `'${TAB}'!A1:${String.fromCharCode(64 + HEAD.length)}1`); }
  catch (e) {
    if (!/400|Unable to parse range/i.test(e.message)) throw e;
    await sheetsCall(token, ':batchUpdate', { requests: [{ addSheet: { properties: { title: TAB, hidden: true, gridProperties: { rowCount: 12000, columnCount: HEAD.length } } } }] });
    await sheetsCall(token, '/values:batchUpdate', { valueInputOption: 'RAW', data: [{ range: `'${TAB}'!A1`, values: [HEAD] }] });
    return { values: [HEAD] };
  }
}

async function sync(token, dryRun) {
  const seasons = seasonsNow();
  const [feeds, college, board, existingData] = await Promise.all([
    Promise.all(seasons.map(cfbdPortal)),
    sheetGetRaw(token, 'College!A:Q'), sheetGetRaw(token, "'Recruiting Info'!A:Q"),
    dryRun ? sheetGetRaw(token, `'${TAB}'!A:S`).catch(() => ({ values: [HEAD] })) : ensureTab(token).then(() => sheetGetRaw(token, `'${TAB}'!A:S`)),
  ]);
  const clients = parseRows(college).map(r => ({ name: r['Name'], school: r['Team'] || r['School'] || '' })).filter(c => c.name);
  const boardRows = parseRows(board).map(r => ({ name: r['Player Name'] || r['Name'], school: r['School'] || '' })).filter(c => c.name);
  const byName = (list) => { const m = {}; list.forEach(c => { (m[nameKey(c.name)] = m[nameKey(c.name)] || []).push(c); }); return m; };
  const clientsBy = byName(clients), boardBy = byName(boardRows);
  const existing = {}; parseRows(existingData).forEach(r => { if (r.key) existing[r.key] = r; });
  const now = new Date().toISOString(), today = now.slice(0, 10);
  const seen = new Set(), out = [];
  const stats = { seasons, fetched: 0, new: 0, committed: 0, withdrawn: 0, clients: 0, board: 0, nameOnly: 0 };
  feeds.forEach((list, i) => list.forEach(e => {
    const name = `${e.firstName || ''} ${e.lastName || ''}`.trim();
    if (!name) return;
    stats.fetched++;
    const key = `${seasons[i]}|${nameKey(name)}|${schoolKey(e.origin)}`;
    if (seen.has(key)) return; // CFBD occasionally lists a player twice
    seen.add(key);
    const prev = existing[key];
    const k = nameKey(name);
    const cl = (clientsBy[k] || []).find(c => sameSchool(c.school, e.origin) || sameSchool(c.school, e.destination));
    const clNameOnly = !cl && (clientsBy[k] || [])[0];
    const bd = (boardBy[k] || []).find(c => sameSchool(c.school, e.origin) || sameSchool(c.school, e.destination));
    const status = e.destination ? 'committed' : 'in portal';
    if (!prev) stats.new++;
    if (status === 'committed') stats.committed++;
    if (cl) stats.clients++; if (clNameOnly) stats.nameOnly++; if (bd) stats.board++;
    out.push({
      key, season: String(seasons[i]), name, firstName: e.firstName || '', lastName: e.lastName || '', position: e.position || '', origin: e.origin || '', destination: e.destination || '',
      transferDate: e.transferDate ? String(e.transferDate).slice(0, 10) : '', rating: e.rating != null ? String(e.rating) : '', stars: e.stars != null ? String(e.stars) : '', eligibility: e.eligibility || '',
      status, client: cl ? cl.name : '', clientNameOnly: clNameOnly ? clNameOnly.name : '', board: bd ? bd.name : '',
      firstSeen: (prev && prev.firstSeen) || today, lastSeen: today, updatedAt: now,
    });
  }));
  // Rows that left the feed for a season we just pulled: withdrawn (kept, dated).
  Object.values(existing).forEach(r => {
    if (seen.has(r.key) || !seasons.includes(parseInt(r.season, 10))) return;
    stats.withdrawn++;
    out.push({ ...HEAD.reduce((o, h) => (o[h] = r[h] || '', o), {}), status: 'withdrawn', updatedAt: r.status === 'withdrawn' ? r.updatedAt : now });
  });
  // Older seasons already on the tab ride along untouched.
  Object.values(existing).forEach(r => { if (!seasons.includes(parseInt(r.season, 10)) && r.key) out.push(HEAD.reduce((o, h) => (o[h] = r[h] || '', o), {})); });
  out.sort((a, b) => (b.transferDate || '').localeCompare(a.transferDate || '') || a.name.localeCompare(b.name));
  stats.rows = out.length;
  if (!dryRun) {
    const values = out.map(r => HEAD.map(h => r[h] ?? ''));
    await sheetsCall(token, `/values/${encodeURIComponent(`'${TAB}'!A2:S`)}:clear`, {});
    for (let i = 0; i < values.length; i += 2000) {
      await sheetsCall(token, '/values:batchUpdate', { valueInputOption: 'RAW', data: [{ range: `'${TAB}'!A${2 + i}`, values: values.slice(i, i + 2000) }] });
    }
    clearSheetCache();
  }
  if (dryRun) stats.sample = { clients: out.filter(r => r.client).slice(0, 10).map(r => `${r.client} · ${r.origin} → ${r.destination || '?'} · ${r.transferDate}`), nameOnly: out.filter(r => r.clientNameOnly).slice(0, 6).map(r => `${r.name} (${r.origin}) ~ ${r.clientNameOnly}`), board: out.filter(r => r.board).slice(0, 6).map(r => `${r.board} · ${r.origin}`), newest: out.slice(0, 3).map(r => `${r.name} ${r.position} ${r.origin} ${r.transferDate}`) };
  return stats;
}

function authorized(req) {
  const { configured, admin } = authState(req);
  if (!configured || admin) return true;
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return String(req.headers['authorization'] || '') === `Bearer ${secret}` || (req.query || {}).key === secret;
}

module.exports = async (req, res) => {
  if (!SHEET_ID) return res.status(500).json({ error: 'SPORTS_SHEET_ID not set' });
  if (!authorized(req)) return res.status(403).json({ error: 'Not authorized' });
  const q = req.query || {};
  try {
    if (['1', 'true'].includes(String(q.sync || ''))) {
      if (!process.env.CFBD_API_KEY) return res.status(500).json({ error: 'CFBD_API_KEY not set' });
      const dryRun = ['1', 'true'].includes(String(q.dryRun || ''));
      const token = await getToken();
      const stats = await sync(token, dryRun);
      return res.json({ success: true, dryRun, ...stats });
    }
    // Staff read: cookie sessions only (the cron secret is for the sync).
    const { configured, admin } = authState(req);
    if (configured && !admin) return res.status(403).json({ error: 'Not authorized' });
    const token = await getToken('https://www.googleapis.com/auth/spreadsheets.readonly');
    const rows = parseRows(await sheetGet(token, `'${TAB}'!A:S`).catch(() => ({ values: [HEAD] })));
    const seasons = [...new Set(rows.map(r => r.season))].filter(Boolean).sort();
    const want = String(q.season || '') === 'all' ? null : String(q.season || seasons[seasons.length - 1] || '');
    const list = want ? rows.filter(r => r.season === want) : rows;
    const synced = rows.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), '');
    res.setHeader('Cache-Control', 'private, max-age=120');
    return res.json({ season: want, seasons, synced, rows: list });
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
};

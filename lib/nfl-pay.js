// lib/nfl-pay.js — NFL game-check math shared by the Tuesday pay-week cron
// (api/refresh-depth.js task=payweeks), the Spotrac cash sync, and the
// /api/nfl-pay calendar endpoint the app reads.
//
// Model: a player earns 1/18th of his weekly-paid money for every regular-
// season week he is on the roster at the Tuesday 4 PM ET lock. Weekly-paid
// money = base salary + roster bonus + workout bonus for the season (Spotrac's
// cash table). Signing, option and restructure bonuses are lumps paid at
// signing and tracked separately; incentives count toward the max only.
// Practice-squad weeks pay the CBA weekly minimum. Fines are ignored.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WEEKS = 18;

// CBA practice-squad weekly minimum (two or fewer credited seasons), by
// season. Years not listed use the latest earlier figure.
const PS_WEEKLY = { 2025: 13000, 2026: 13750, 2027: 14500, 2030: 16750 };
const psRateFor = (season) => {
  const ys = Object.keys(PS_WEEKLY).map(Number).filter(y => y <= season).sort((a, b) => b - a);
  return PS_WEEKLY[ys[0]] || PS_WEEKLY[2026];
};

// Known Week 1 Tuesdays, used when ESPN's calendar is unreachable.
const WEEK1_FALLBACK = { 2026: '2026-09-08' };

// The season a date belongs to: January and February still settle the season
// that kicked off the previous September.
const seasonFor = (d = new Date()) => d.getUTCMonth() < 2 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();

// Tuesday of pay week 1 for a season, as 'YYYY-MM-DD'. ESPN's regular-season
// week windows run Wednesday to Tuesday, so Week 2's start minus eight days is
// the Tuesday before Week 1's games. Week 1's own window opens the Sunday
// before kickoff and is only used as a cross-check.
async function week1Tuesday(season) {
  let iso = WEEK1_FALLBACK[season] || '';
  try {
    const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${season}&limit=1`, { headers: { 'User-Agent': UA } });
    const d = await r.json();
    const reg = ((((d.leagues || [])[0] || {}).calendar) || []).find(c => /regular season/i.test(c.label || ''));
    const entry = (n) => reg && (reg.entries || []).find(e => new RegExp(`^week ${n}$`, 'i').test(e.label || ''));
    const utcDate = (s) => { const x = new Date(s); return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())); };
    const w2 = entry(2);
    if (w2 && w2.startDate) {
      const t = utcDate(w2.startDate); t.setUTCDate(t.getUTCDate() - 8);
      if (t.getUTCDay() === 2) iso = t.toISOString().slice(0, 10);
    }
    if (!iso) {
      const w1 = entry(1);
      if (w1 && w1.startDate) {
        const t = utcDate(w1.startDate);
        while (t.getUTCDay() !== 2) t.setUTCDate(t.getUTCDate() + 1);
        iso = t.toISOString().slice(0, 10);
      }
    }
  } catch { /* fall back to the table */ }
  if (!iso) throw new Error(`No NFL calendar for ${season}`);
  return iso;
}

// Roster-lock instant for pay week k: that week's Tuesday at 21:00Z, which is
// 4 PM ET in standard time and 5 PM in daylight time — always past the lock.
function lockOf(week1Iso, k) {
  const [y, m, d] = week1Iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 7 * (k - 1), 21, 0, 0));
}
const lockIso = (week1Iso, k) => lockOf(week1Iso, k).toISOString().slice(0, 10);
// Game checks land the Friday after the lock.
const payDayIso = (week1Iso, k) => { const d = lockOf(week1Iso, k); d.setUTCDate(d.getUTCDate() + 3); return d.toISOString().slice(0, 10); };

// Pay weeks whose lock has passed (0 before the season, 18 once it's done).
function currentWeek(week1Iso, now = new Date()) {
  let w = 0;
  for (let k = 1; k <= WEEKS; k++) if (lockOf(week1Iso, k) <= now) w = k;
  return w;
}

// What one pay week earns from the roster status at the lock and the season's
// Spotrac cash row. amount null = on the roster but no Spotrac cash on file.
function payWeekAmount(status, cash, season) {
  const s = String(status || '').toLowerCase();
  if (/free agent|retired|inactive|released|waived|unsigned|^cut/.test(s)) return { amount: 0, note: '' };
  if (/practice/.test(s)) return { amount: psRateFor(season), note: 'Practice squad rate' };
  if (!cash) return { amount: null, note: 'No Spotrac cash data' };
  return { amount: Math.round(((cash.base || 0) + (cash.roster || 0) + (cash.workout || 0)) / WEEKS), note: '' };
}

// Spotrac player page → { [year]: { base, signing, roster, option, workout,
// restructure, incentives, total } } in whole dollars, from the active deal's
// cash table (the "Cash Total" breakdown, current and future years). Falls
// back to the career earnings table ("Annual cash") when the breakdown is
// missing. null when neither parses.
function parseSpotracCash(html) {
  const text = s => String(s).replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  const money = s => { const n = parseFloat(String(s || '').replace(/[^0-9.-]/g, '')); return Number.isFinite(n) ? Math.round(n) : 0; };
  const COLS = [
    ['base', /^base/i], ['signing', /^signing( bonus)?$/i], ['roster', /roster bonus/i], ['option', /^option bonus$/i],
    ['workout', /^workout bonus$/i], ['restructure', /^restructure/i], ['incentives', /^incentives$/i], ['total', /^(cash total|annual cash)$/i],
  ];
  const found = [];
  for (const tm of String(html).matchAll(/<table[^>]*>([\s\S]*?)<\/table>/g)) {
    const heads = [...tm[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(m => text(m[1]));
    const isBreakdown = heads.some(h => /^cash total$/i.test(h));
    if (!isBreakdown && !heads.some(h => /^annual cash$/i.test(h))) continue;
    const map = {};
    COLS.forEach(([k, re]) => { const i = heads.findIndex(h => re.test(h)); if (i >= 0) map[k] = i; });
    if (map.base == null || map.total == null) continue;
    const out = {};
    for (const rm of tm[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...rm[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => text(m[1]));
      // The year cell can carry an injury icon whose markup survives the tag
      // strip ("2024 Injured List\">"), so match the leading year only.
      const ym = String(cells[0] || '').match(/^(20\d\d)\b/);
      if (!ym) continue;
      const row = {};
      for (const [k, i] of Object.entries(map)) row[k] = money(cells[i]);
      if (!row.base && !row.total) continue; // void years, blank past seasons
      // A traded player shows two rows for one year (the old team's dead-cash
      // line is tiny) — keep the one with the most cash.
      if (out[ym[1]] && out[ym[1]].total >= row.total) continue;
      out[ym[1]] = row;
    }
    if (Object.keys(out).length) found.push({ pri: isBreakdown ? 0 : 1, out });
  }
  found.sort((a, b) => a.pri - b.pri);
  return found.length ? found[0].out : null;
}

// Spotrac player page → the CURRENT contract's headline terms, as the team
// contracts table would show them: { years: '2026–2026', total: '$247,500',
// aav: '$247,500', gtd: '$0', type: 'Practice Squad' }. The team table only
// lists active-roster deals, so practice-squad (and reserve/futures) players
// get their real terms from here. null when the block isn't on the page.
function parseSpotracCurrent(html) {
  const src = String(html);
  const i = src.search(/<div[^>]*class="[^"]*contract-wrapper[^"]*"[^>]*data-current-contract="true"/);
  if (i < 0) return null;
  const block = src.slice(i, i + 40000);
  const text = s => String(s).replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  const grab = (cls) => { const m = block.match(new RegExp(`<span[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/span>`)); return m ? text(m[1]) : ''; };
  const yearsRaw = grab('player-preview-contract-title-years');
  const ym = yearsRaw.match(/(20\d\d)\s*[–-]\s*(20\d\d)/);
  const type = (yearsRaw.match(/·\s*([A-Za-z /]+)$/) || [])[1] || grab('player-preview-contract-title-type').replace(/^[·\s]+/, '');
  const amount = grab('player-preview-contract-title-amount'); // "1-year, $247,500"
  const am = amount.match(/(\d+)-year[s]?,\s*(\$[\d,]+(?:\.\d+)?[KMB]?)/i);
  if (!ym || !am) return null;
  const money = s => { const m = String(s).match(/\$([\d,.]+)\s*([KMB])?/i); if (!m) return 0; const n = parseFloat(m[1].replace(/,/g, '')); const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1; return Math.round(n * mult); };
  const total = money(am[2]), years = parseInt(am[1], 10) || (ym[2] - ym[1] + 1);
  const fmt = n => '$' + Math.round(n).toLocaleString('en-US');
  // Terms bar: label span then value span, in order (AAV, AAV %, Gtd, Full Gtd, …).
  const bar = {};
  for (const m of block.matchAll(/player-preview-terms-summary-label"[^>]*>([\s\S]*?)<\/span>\s*<span[^>]*player-preview-terms-summary-value"[^>]*>([\s\S]*?)<\/span>/g)) bar[text(m[1]).toLowerCase()] = text(m[2]);
  const gtd = bar['gtd'] || bar['full gtd'] || '';
  return { years: `${ym[1]}–${ym[2]}`, total: fmt(total), aav: years ? fmt(total / years) : fmt(total), gtd: gtd ? fmt(money(gtd)) : '', type: type.trim() };
}

// OverTheCap player page → the current contract and its cash by year. OTC
// serves plain Node fetches (Spotrac fingerprints TLS and refuses them), so
// it's the primary source; Spotrac's parsers above are the fallback.
//   { team: 'Tennessee Titans', teamAbbr: 'TEN', position: 'Wide Receiver',
//     type: 'Practice', signed: 2026, years: '2026–2026', total: '$247,500',
//     aav: '$247,500', gtd: '$0', cashByYear: { 2026: { base, roster, workout,
//     signing, total } }, notes: 'Jamari Thrash signed …' }
// Span and total come from the Contract History table's active row (signed
// year + length; the cash-flow table lists only the seasons still to be
// paid). The end stretches to the last cash year when OTC pays past the
// stated length (Sutton: 4 yrs signed 2025, cash through 2029 → 2025–2029,
// as Spotrac shows). A deal signed this season sums its yearly cash instead,
// leaving out "Old Money" from the prior deal folded in (Cropper's practice
// squad deal is $247,500, not $289,583). AAV is OTC's APY except for one-year
// deals. Cash by year keeps Spotrac's shape: base, roster, workout and option
// from the contract table, signing = the rest of the year's cash; seasons
// already paid come from the salary-cap-history table (Cash Paid).
// null when the page has no current contract.
function parseOtcPlayer(html) {
  const src = String(html);
  const text = s => String(s).replace(/<[^>]+>/g, ' ').replace(/&#?[a-z0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  const money = s => { const m = String(s || '').match(/\(?\$?([\d,]+(?:\.\d+)?)\)?/); if (!m) return null; const n = Math.round(parseFloat(m[1].replace(/,/g, ''))); return /^\s*\(/.test(String(s).trim()) ? -n : n; };
  const fmt = n => '$' + Math.round(n).toLocaleString('en-US');
  const info = [...src.matchAll(/<ul class="contract-info">([\s\S]*?)<\/ul>/g)].map(m => text(m[1])).join(' ');
  const cv = info.match(/Contract Value:\s*\$([\d,]+)\s*\(\$([\d,]+)\s*APY\)/i);
  if (!cv) return null;
  const headline = money(cv[1]), apy = money(cv[2]);
  const gtdM = info.match(/Fully Guaranteed Money:\s*(\$[\d,]+)/i);
  const payoutM = info.match(/(20\d\d) Cash Payout:\s*(\$[\d,]+)/i);
  const hdr = src.match(/<h4>Current Contract<\/h4>\s*<h5>\(([^,)]+),\s*signed\s*(\d{4})\)<\/h5>/i);
  // Cash flows: header years, "Cash Due" row (an "Old Money" column is skipped).
  const cash = {};
  const cf = src.match(/<table class="[^"]*cash-flow-table[^"]*">([\s\S]*?)<\/table>/);
  if (cf) {
    const heads = [...(cf[1].match(/<thead>([\s\S]*?)<\/thead>/) || ['', ''])[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(m => text(m[1]));
    const row = cf[1].match(/<tr class="annual-cash">([\s\S]*?)<\/tr>/);
    if (row) {
      const cells = [...row[1].matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].filter(m => !/old-money/.test(m[1])).map(m => text(m[2])).slice(1);
      const years = heads.filter(h => /^20\d\d$/.test(h));
      years.forEach((y, i) => { const v = money(cells[i]); if (v != null) cash[y] = v; });
    }
  }
  const years = Object.keys(cash).map(Number).sort((a, b) => a - b);
  if (!years.length) return null;
  // Contract History: the row whose Status is Active (else Elevated, else the last).
  let act = null;
  const hi = src.indexOf('<h4>Contract History</h4>');
  const ht = hi >= 0 ? src.slice(hi).match(/<table[^>]*>([\s\S]*?)<\/table>/) : null;
  if (ht) {
    const rows = [];
    for (const rm of ht[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const c = [...rm[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => text(m[1]));
      if (c.length < 8 || !/^\d{4}$/.test(c[3])) continue;
      rows.push({ team: c[0], type: c[1], status: c[2], signed: +c[3], yrs: parseInt(c[4], 10) || 0, total: money(c[5]), apy: money(c[6]), gtd: money(c[7]) });
    }
    act = rows.find(r => /^active$/i.test(r.status)) || rows.find(r => /^elevated$/i.test(r.status)) || rows[rows.length - 1] || null;
  }
  const first = years[0], last = years[years.length - 1];
  const start = act && act.signed ? act.signed : first;
  const end = Math.max(act && act.yrs ? start + act.yrs - 1 : 0, last);
  const allPaid = years.every(y => cash[y] >= 0);
  const total = first === start && allPaid ? years.reduce((s, y) => s + cash[y], 0) : (act && act.total) || headline;
  const span = end - start + 1;
  // Contract table: columns by header class (base-salary, regular-roster-bonus, workout-bonus).
  const parts = {};
  const ct = src.match(/<table class="[^"]*current-contract[^"]*">([\s\S]*?)<\/table>/);
  if (ct) {
    const ths = [...(ct[1].match(/<thead>([\s\S]*?)<\/thead>/) || ['', ''])[1].matchAll(/<th([^>]*)>/g)].map(m => (m[1].match(/class="([^"]*)"/) || [])[1] || '');
    const col = (c) => ths.findIndex(x => x.split(/\s+/).includes(c));
    // Per-game roster bonuses are paid with game checks, so they count as roster money.
    const ci = { base: [col('base-salary')], roster: [col('regular-roster-bonus'), col('per-game-roster-bonus')], workout: [col('workout-bonus')], option: [col('option-bonus')] };
    for (const rm of ct[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...rm[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => text(m[1]));
      const ym = String(cells[0] || '').match(/^(20\d\d)\b/);
      if (!ym) continue;
      const row = {};
      for (const [k, idx] of Object.entries(ci)) { const v = idx.filter(i => i >= 0).reduce((t, i) => t + Math.max(0, money(cells[i]) || 0), 0); if (idx.some(i => i >= 0)) row[k] = v; }
      parts[ym[1]] = row;
    }
  }
  const cashByYear = {};
  // Seasons already paid (this contract's, before the first cash-flow year).
  const hist = src.match(/<table class="[^"]*salary-cap-history[^"]*">([\s\S]*?)<\/table>/);
  if (hist && first > start) {
    const ths = [...(hist[1].match(/<thead>([\s\S]*?)<\/thead>/) || ['', ''])[1].matchAll(/<th([^>]*)>/g)].map(m => (m[1].match(/class="([^"]*)"/) || [])[1] || '');
    const col = (c) => ths.findIndex(x => x.split(/\s+/).includes(c));
    const hc = { base: [col('base-salary')], roster: [col('regular-roster-bonus'), col('per-game-roster-bonus')], workout: [col('workout-bonus')], option: [col('option-bonus')] };
    for (const rm of hist[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...rm[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => text(m[1]));
      const y = parseInt(cells[0], 10);
      if (!(y >= start && y < first)) continue;
      const row = cashByYear[y] || { base: 0, total: 0 }; // a traded player has two rows for the year
      row.total += Math.max(0, money(cells[cells.length - 1]) || 0);
      for (const [k, idx] of Object.entries(hc)) { const v = idx.filter(i => i >= 0).reduce((t, i) => t + Math.max(0, money(cells[i]) || 0), 0); if (v) row[k] = (row[k] || 0) + v; }
      cashByYear[y] = row;
    }
    for (const y of Object.keys(cashByYear)) { const r = cashByYear[y]; const signing = r.total - r.base - (r.roster || 0) - (r.workout || 0) - (r.option || 0); if (signing > 0) r.signing = signing; }
  }
  for (const y of years) {
    let tot = cash[y];
    if (tot < 0) tot = payoutM && +payoutM[1] === y ? money(payoutM[2]) : 0; // new-money accounting; this season's real payout when OTC states it
    const p = parts[y] || {};
    const row = { base: p.base || 0, total: tot };
    if (p.roster) row.roster = p.roster;
    if (p.workout) row.workout = p.workout;
    if (p.option) row.option = p.option;
    const signing = tot - row.base - (row.roster || 0) - (row.workout || 0) - (row.option || 0);
    if (signing > 0) row.signing = signing;
    cashByYear[y] = row;
  }
  const notesM = src.match(/<div class="contract-notes">([\s\S]*?)<\/div>/);
  const notes = notesM ? text(notesM[1]).replace(/^Contract Notes\s*/i, '') : '';
  const teamM = src.match(/og:description" content="[^"]*?with the ([A-Z][A-Za-z.' ]+?) for \$/);
  const abbrM = src.match(/<h3 class="([A-Z]{2,3})-fg">/);
  const posM = src.match(/<h4><a href="\/position\/[^"]*">([^<]+)<\/a>/);
  return {
    team: teamM ? teamM[1].trim() : '', teamAbbr: abbrM ? abbrM[1] : '', position: posM ? text(posM[1]) : '',
    type: hdr ? hdr[1].trim() : '', signed: hdr ? +hdr[2] : 0,
    years: `${start}–${end}`, total: fmt(total), aav: fmt(span === 1 ? total : (act && act.apy) || apy),
    gtd: act && act.gtd != null ? fmt(act.gtd) : gtdM ? fmt(money(gtdM[1])) : '', cashByYear, notes,
  };
}

module.exports = { UA, WEEKS, PS_WEEKLY, psRateFor, seasonFor, week1Tuesday, lockOf, lockIso, payDayIso, currentWeek, payWeekAmount, parseSpotracCash, parseSpotracCurrent, parseOtcPlayer };

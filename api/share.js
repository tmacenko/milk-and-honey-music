// api/share.js — handles both group roster and individual one-pager shares
const crypto = require('crypto');
const PDFDocument = require('pdfkit');

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
// Canonical production domain — hardcoded so links/OG always use the live
// domain regardless of stale Vercel env vars. Keep in sync with page.js / share-og.js.
const APP_URL = 'https://www.milkandhoneyfamily.com';
const slugOf = name => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const BLOB_API = 'https://blob.vercel-storage.com';
// Public store host for direct (simple-op) reads — LIST is a capped "advanced"
// op. Derived from the token: vercel_blob_rw_{storeId}_{secret}.
const BLOB_PUBLIC = (() => {
  const m = String(process.env.BLOB_READ_WRITE_TOKEN || '').match(/^vercel_blob_rw_([A-Za-z0-9]+)_/);
  return m ? `https://${m[1]}.public.blob.vercel-storage.com` : null;
})();

// ── Players share (sports, v2) ──────────────────────────────────────────────
// The agent picks who it's for (brand / coach / custom) and which sections to
// include; this whitelist is the ONLY place fields get into the link, so
// anything not listed — contracts, estimated value, Team Fit, notes, contact
// info, past brand partners, high schoolers' 247 ratings or stats — can never
// leak, whatever the browser sends.
const PLAYER_SECTIONS = ['measurables', 'hometown', 'socials', 'interests', 'stats', 'depth', 'offers', 'film', 'contact'];
// ── Live links ──────────────────────────────────────────────────────────────
// A live players-share stores a rule instead of relying on the frozen list:
// every open resolves it against the roster as the app shows it right now.
//   season — next season's college roster (College clients minus seniors
//            unless marked returning/out for that season, plus that class's
//            high schoolers; portal entrants read "Transfer portal").
//   names  — a fixed set of people whose details stay current.
const LIVE_KINDS = ['season', 'names'];
const athletesApi = require('./athletes');
const nameKey = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const parseReach = v => { if (!v) return 0; const t = String(v).trim().toUpperCase(); const n = parseFloat(t.replace(/[^0-9.]/g, '')) || 0; return t.includes('M') ? n * 1e6 : t.includes('K') ? n * 1e3 : n; };
const classYear = a => a.espnClass || a.yearInSchool || '';
// Football order for roster sorting: offense QB→OL, defense DL→DB, specialists.
const POS_ORDER = ['QB', 'RB', 'WR', 'TE', 'OL', 'DL', 'LB', 'DB', 'ST'];
const posGroup = (pos) => { const p = String(pos || '').toUpperCase().trim();
  return /^QB/.test(p) ? 'QB' : /^(RB|FB|HB)/.test(p) ? 'RB' : /^WR/.test(p) ? 'WR' : /^TE/.test(p) ? 'TE' : (/^(OT|OG|IOL|OL(?!B))/.test(p) || /^(C|G|T)$/.test(p)) ? 'OL'
    : /^(DT|DE|DL|NT|EDGE)/.test(p) ? 'DL' : /^(LB|ILB|OLB|MLB)/.test(p) ? 'LB' : /^(CB|DB|FS|SS|S|NB)/.test(p) ? 'DB' : /^(K|P|LS|PK)/.test(p) ? 'ST' : ''; };
const posKey = (pos) => { const i = POS_ORDER.indexOf(posGroup(pos)); return `${i < 0 ? 9 : i}|${String(pos || '')}`; };
const nextCollegeSeason = (d = new Date()) => d.getUTCFullYear() + (d.getUTCMonth() >= 7 ? 1 : 0);
const CLASS_IDX = { Freshman: 1, Sophomore: 2, Junior: 3, Senior: 4 };
// Seasons a college player can still play from `season` (the coming one)
// onward: five seasons each (2026 rule), from AppData firstYear when staff set
// it, else from ESPN's class (a Freshman this past season has used one).
// Marked out for that season → 0; marked returning → at least 1. High
// schoolers on a season roster are first-years → 5. Null = unknown.
function eligibilityLeft(a, season, seasonRoster) {
  if (a.level === 'High School') return seasonRoster ? 5 : null;
  if (a.level !== 'College') return null;
  const mark = nextMark(a, season);
  if (mark === 'out') return 0;
  const cls = CLASS_IDX[classYear(a)] || 0;
  const fy = parseInt(a.firstYear, 10) || (cls ? season - cls : 0);
  if (!fy) return null;
  return Math.max(mark === 'returning' ? 1 : 0, Math.min(5, 5 - (season - fy)));
}
const nextMark = (a, season) => { const m = String(a.nextSeason || '').match(/^(\d{4}):(returning|out)$/); return m && m[1] === String(season) ? m[2] : ''; };
function liveOffers(a) {
  let list = []; try { list = JSON.parse(a.offers247 || '[]'); } catch { list = []; }
  const committedTo = String(a.committedTo || '').toLowerCase();
  return (Array.isArray(list) ? list : []).filter(r => Array.isArray(r) && r[0]).map(r => ({ school: String(r[0]), logo: athletesApi.teamLogoFor('College', '', String(r[0]), '') || '', committed: /commit/i.test(String(r[2] || '')) || (!!committedTo && committedTo === String(r[0]).toLowerCase()) }));
}
// Same shape the share builder sends (mapPlayer in App.jsx).
function livePlayer(a, portal, seasonRoster, season) {
  const p = a.level === 'College' ? portal.find(r => r.client === a.name && r.status !== 'withdrawn') : null;
  // Portal entrants keep the school they're leaving until they commit; the
  // season roster lists a high schooler under the college they're headed to.
  const team = p ? (p.destination || a.college || '') : seasonRoster && a.level === 'High School' ? (a.committedTo || 'Uncommitted') : (a.nflTeam || a.college || '');
  const teamLogo = p && p.destination ? (athletesApi.teamLogoFor('College', '', p.destination, '') || '') : a.teamLogo;
  // Season roster: everyone's year as of next season (HS senior → College Freshman).
  const NEXT_YEAR = { Freshman: 'Sophomore', Sophomore: 'Junior', Junior: 'Senior', Senior: 'Senior' };
  const hs = a.level === 'High School';
  const level = seasonRoster && hs ? 'College' : a.level;
  const year = seasonRoster ? (hs ? 'Freshman' : NEXT_YEAR[classYear(a)] || classYear(a)) : a.level === 'College' ? classYear(a) : '';
  return {
    name: a.name, level, position: a.position, jerseyNumber: a.jerseyNumber, team, photoUrl: a.photoUrl, teamLogo,
    portal: p ? (p.destination ? 'committed' : 'in portal') : '', portalFrom: p ? (p.origin || a.college || '') : '', portalTo: p ? (p.destination || '') : '',
    height: a.height, weight: a.weight, year, classOf: seasonRoster ? '' : a.classOf, hometown: a.hometown,
    elig: eligibilityLeft(a, season, seasonRoster), firstYear: a.firstYear, nextSeason: a.nextSeason, espnClass: a.espnClass, yearInSchool: a.yearInSchool,
    instagram: a.instagram, twitter: a.twitter, tiktok: a.tiktok,
    igFollowers: parseReach(a.igFollowers), twitterFollowers: parseReach(a.twitterFollowers), tiktokFollowers: parseReach(a.tiktokFollowers),
    growth7d: a.growth7d, growth7dPct: a.growth7dPct, interests: a.interests,
    espnId: a.level !== 'High School' ? a.espnId : '', depthRank: a.depthRank, depthPos: a.depthPos,
    offers: a.level === 'High School' ? liveOffers(a) : undefined, filmUrl: a.level === 'High School' ? a.filmUrl : '',
  };
}
async function resolveLive(live, on) {
  const token = await athletesApi.getToken();
  const [{ athletes }, portalData] = await Promise.all([
    athletesApi.loadAthletes(token),
    athletesApi.sheetGet(token, "'TransferPortal'!A:S").catch(() => ({ values: [] })), // portal tags on both kinds
  ]);
  const season = parseInt(live.season, 10) || nextCollegeSeason();
  const portal = athletesApi.parseRows(portalData).filter(r => String(r.season) === String(season));
  // Hidden athletes (public = FALSE on the sheet) never appear on a live link,
  // whichever way the link was built.
  const visible = athletes.filter(a => a.public !== false);
  let list;
  if (live.kind === 'season') {
    list = visible.filter(a => (a.level === 'College' && (nextMark(a, season) === 'returning' || (nextMark(a, season) !== 'out' && classYear(a) !== 'Senior'))) || (a.level === 'High School' && String(a.classOf) === String(season)));
    const byLast = n => { const w = String(n).toLowerCase().split(/\s+/); return `${w[w.length - 1]} ${w.slice(0, -1).join(' ')}`; };
    list.sort((x, y) => posKey(x.position).localeCompare(posKey(y.position)) || byLast(x.name).localeCompare(byLast(y.name)));
  } else {
    const byKey = new Map(visible.map(a => [nameKey(a.name), a]));
    list = (live.names || []).map(n => byKey.get(nameKey(n))).filter(Boolean);
  }
  return list.slice(0, 150).map(a => sanitizePlayer(livePlayer(a, portal, live.kind === 'season', season), on));
}
const str = (v, n = 120) => (v == null ? '' : String(v).slice(0, n));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const httpUrl = (v) => (/^https?:\/\//i.test(String(v || '').trim()) ? String(v).trim().slice(0, 400) : '');
function sanitizePlayer(a, on) {
  const hs = a.level === 'High School', amateurOrPro = !hs;
  const o = {
    name: str(a.name, 80), level: str(a.level, 20), position: str(a.position, 20), jerseyNumber: str(a.jerseyNumber, 4),
    team: str(a.team, 80), photoUrl: httpUrl(a.photoUrl), teamLogo: httpUrl(a.teamLogo),
  };
  // Transfer portal entry (public record): in portal | committed, plus the
  // school either side, so the page can tag "Transfer portal" / "Transfer from …".
  if (['in portal', 'committed'].includes(a.portal)) { o.portal = a.portal; o.portalFrom = str(a.portalFrom, 80); o.portalTo = str(a.portalTo, 80); }
  if (on.measurables) {
    o.height = str(a.height, 12); o.weight = str(a.weight, 12);
    // College rows carry eligibility left (0–5 seasons) instead of a year label.
    o.year = hs ? str(a.classOf, 4) : '';
    if (a.elig != null && Number.isFinite(Number(a.elig))) o.elig = Math.max(0, Math.min(5, Math.round(Number(a.elig))));
  }
  if (on.hometown) o.hometown = str(a.hometown, 60);
  if (on.socials) {
    o.instagram = str(a.instagram, 40); o.twitter = str(a.twitter, 40); o.tiktok = str(a.tiktok, 40);
    o.igFollowers = num(a.igFollowers); o.twitterFollowers = num(a.twitterFollowers); o.tiktokFollowers = num(a.tiktokFollowers);
    o.growth7d = num(a.growth7d); o.growth7dPct = num(a.growth7dPct);
  }
  if (on.interests) o.interests = (Array.isArray(a.interests) ? a.interests : String(a.interests || '').split(',')).map(x => str(x, 40).trim()).filter(Boolean).slice(0, 12);
  if (on.stats && amateurOrPro && /^\d+$/.test(String(a.espnId || ''))) o.espnId = String(a.espnId);
  if (on.depth && amateurOrPro && num(a.depthRank) > 0) { o.depthRank = num(a.depthRank); o.depthPos = str(a.depthPos, 12); }
  if (on.offers && hs && Array.isArray(a.offers)) o.offers = a.offers.slice(0, 80).map(x => ({ school: str(x && x.school, 60), logo: httpUrl(x && x.logo), committed: !!(x && x.committed) })).filter(x => x.school);
  if (on.film && hs) o.filmUrl = httpUrl(a.filmUrl);
  return o;
}

// ── Roster PDF generation (merged here, not a standalone file, to stay
// under Vercel Hobby's 12-serverless-function-per-deployment cap) ──────────
const MH_LOGO_BUF = Buffer.from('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', 'base64');

const PDF_COLS = 3, PDF_ROWS = 5;
const PDF_PER_PAGE = PDF_COLS * PDF_ROWS;
const PDF_PAGE_W = 612, PDF_PAGE_H = 792; // US Letter, in PDF points
const PDF_MARGIN = 32;
const PDF_CONTENT_W = PDF_PAGE_W - PDF_MARGIN * 2;
const PDF_CONTENT_H = PDF_PAGE_H - PDF_MARGIN * 2;
const PDF_HEADER_H = 42;
const PDF_HEADER_GAP = 10;
const PDF_GAP = 9;
const PDF_GRID_H = PDF_CONTENT_H - PDF_HEADER_H - PDF_HEADER_GAP;
const PDF_CARD_H = Math.floor((PDF_GRID_H - (PDF_ROWS - 1) * PDF_GAP) / PDF_ROWS);
const PDF_CARD_W = Math.floor((PDF_CONTENT_W - (PDF_COLS - 1) * PDF_GAP) / PDF_COLS);

const PDF_BG = '#080809', PDF_SURFACE = '#111113', PDF_BORDER = '#1e1e22';
const PDF_TEXT = '#f4f4f5', PDF_TEXT2 = '#b4b4be', PDF_TEXT3 = '#8a8a98';
const PDF_GREEN = '#3eaa78';

// Single-path brand glyphs (24x24 viewBox) for social icons in the one-sheet.
const ICON_PATHS = {
  twitter: 'M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-4.714-6.231-5.401 6.231H2.746l7.73-8.835L1.254 2.25H8.08l4.253 5.622 5.911-5.622zm-1.161 17.52h1.833L7.084 4.126H5.117z',
  tiktok: 'M19.59 6.69a4.83 4.83 0 01-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 01-2.88 2.5 2.89 2.89 0 01-2.89-2.89 2.89 2.89 0 012.89-2.89c.28 0 .54.04.79.1V9.01a6.3 6.3 0 00-.79-.05 6.34 6.34 0 00-6.34 6.34 6.34 6.34 0 006.34 6.34 6.34 6.34 0 006.33-6.34V8.69a8.18 8.18 0 004.78 1.52V6.73a4.85 4.85 0 01-1.01-.04z',
  spotify: 'M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z',
  apple: 'M23.994 6.124a9.23 9.23 0 00-.24-2.19c-.317-1.31-1.062-2.31-2.18-3.043a5.022 5.022 0 00-1.877-.726 10.496 10.496 0 00-1.564-.15c-.04-.003-.083-.01-.124-.013H5.986c-.152.01-.303.017-.455.026-.747.043-1.49.123-2.193.4-1.336.53-2.3 1.452-2.865 2.78-.192.448-.292.925-.363 1.408-.056.392-.088.785-.1 1.18 0 .032-.007.062-.01.093v12.223c.01.14.017.283.027.424.05.815.154 1.624.497 2.373.65 1.42 1.738 2.353 3.234 2.801.42.127.856.187 1.293.228.555.053 1.11.06 1.667.06h11.03a12.5 12.5 0 001.57-.1c.822-.106 1.596-.35 2.295-.81a5.046 5.046 0 001.88-2.207c.186-.42.293-.87.37-1.324.113-.675.138-1.358.137-2.04-.002-3.8 0-7.595-.003-11.393zm-6.423 3.99v5.712c0 .417-.058.827-.244 1.206-.29.59-.76.962-1.388 1.14-.35.1-.706.157-1.07.173-.95.045-1.773-.6-1.943-1.536a1.88 1.88 0 011.038-2.022c.323-.16.67-.25 1.018-.324.378-.082.758-.153 1.134-.24.274-.063.457-.23.51-.516a.904.904 0 00.02-.193c0-1.815 0-3.63-.002-5.443a.725.725 0 00-.026-.185c-.04-.15-.15-.243-.304-.234-.16.01-.318.035-.475.066-.76.15-1.52.303-2.28.456l-2.325.47-1.374.278c-.016.003-.032.01-.048.013-.277.077-.377.203-.39.49-.002.042 0 .086 0 .13-.002 2.602 0 5.204-.003 7.805 0 .42-.047.836-.215 1.227-.278.64-.77 1.04-1.434 1.233-.35.1-.71.16-1.075.172-.96.036-1.755-.6-1.92-1.544-.14-.812.23-1.685 1.154-2.075.357-.15.73-.232 1.108-.31.287-.06.575-.116.86-.177.383-.083.583-.323.6-.714v-.15c0-2.96 0-5.922.002-8.882 0-.123.013-.25.042-.37.07-.285.273-.448.546-.518.255-.066.515-.112.774-.165.733-.15 1.466-.296 2.2-.444l2.27-.46c.67-.134 1.34-.27 2.01-.403.22-.043.442-.088.663-.106.31-.025.523.17.554.482.008.073.012.148.012.223.002 1.91.002 3.822 0 5.732z',
  soundcloud: 'M23.999 14.165c-.052 1.796-1.612 3.169-3.4 3.169h-8.18a.68.68 0 0 1-.675-.683V7.862a.747.747 0 0 1 .452-.724s.75-.513 2.333-.513a5.364 5.364 0 0 1 2.763.755 5.433 5.433 0 0 1 2.57 3.54c.282-.08.574-.121.868-.12.884 0 1.73.358 2.347.992s.948 1.49.922 2.373ZM10.721 8.421c.247 2.98.427 5.697 0 8.672a.264.264 0 0 1-.53 0c-.395-2.946-.22-5.718 0-8.672a.264.264 0 0 1 .53 0ZM9.072 9.448c.285 2.659.37 4.986-.006 7.655a.277.277 0 0 1-.55 0c-.331-2.63-.256-5.02 0-7.655a.277.277 0 0 1 .556 0Zm-1.663-.257c.27 2.726.39 5.171 0 7.904a.266.266 0 0 1-.532 0c-.38-2.69-.257-5.21 0-7.904a.266.266 0 0 1 .532 0Zm-1.647.77a26.108 26.108 0 0 1-.008 7.147.272.272 0 0 1-.542 0 27.955 27.955 0 0 1 0-7.147.275.275 0 0 1 .55 0Zm-1.67 1.769c.421 1.865.228 3.5-.029 5.388a.257.257 0 0 1-.514 0c-.21-1.858-.398-3.549 0-5.389a.272.272 0 0 1 .543 0Zm-1.655-.273c.388 1.897.26 3.508-.01 5.412-.026.28-.514.283-.54 0-.244-1.878-.347-3.54-.01-5.412a.283.283 0 0 1 .56 0Zm-1.668.911c.4 1.268.257 2.292-.026 3.572a.257.257 0 0 1-.514 0c-.241-1.262-.354-2.312-.023-3.572a.283.283 0 0 1 .563 0Z',
  youtube: 'M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z',
  beatport: 'M21.429 17.055a7.114 7.114 0 0 1-.794 3.246 6.917 6.917 0 0 1-2.181 2.492 6.698 6.698 0 0 1-3.063 1.163 6.653 6.653 0 0 1-3.239-.434 6.796 6.796 0 0 1-2.668-1.932 7.03 7.03 0 0 1-1.481-2.983 7.124 7.124 0 0 1 .049-3.345 7.015 7.015 0 0 1 1.566-2.937l-4.626 4.73-2.421-2.479 5.201-5.265a3.791 3.791 0 0 0 1.066-2.675V0h3.41v6.613a7.172 7.172 0 0 1-.519 2.794 7.02 7.02 0 0 1-1.559 2.353l-.153.156a6.768 6.768 0 0 1 3.49-1.725 6.687 6.687 0 0 1 3.845.5 6.873 6.873 0 0 1 2.959 2.564 7.118 7.118 0 0 1 1.118 3.8Zm-3.089 0a3.89 3.89 0 0 0-.611-2.133 3.752 3.752 0 0 0-1.666-1.424 3.65 3.65 0 0 0-2.158-.233 3.704 3.704 0 0 0-1.92 1.037 3.852 3.852 0 0 0-1.031 1.955 3.908 3.908 0 0 0 .205 2.213c.282.7.76 1.299 1.374 1.721a3.672 3.672 0 0 0 2.076.647 3.637 3.637 0 0 0 2.635-1.096c.347-.351.622-.77.81-1.231.188-.461.285-.956.286-1.456Z',
};

// Country -> ISO code (lowercase; flagcdn regional codes for the home nations).
const COUNTRY_ISO = {
  'united states': 'us', 'usa': 'us', 'us': 'us', 'u.s.': 'us',
  'united kingdom': 'gb', 'uk': 'gb', 'britain': 'gb', 'great britain': 'gb',
  'england': 'gb-eng', 'scotland': 'gb-sct', 'wales': 'gb-wls',
  'canada': 'ca', 'australia': 'au', 'germany': 'de', 'france': 'fr',
  'sweden': 'se', 'norway': 'no', 'denmark': 'dk', 'netherlands': 'nl',
  'spain': 'es', 'italy': 'it', 'brazil': 'br', 'mexico': 'mx',
  'japan': 'jp', 'south korea': 'kr', 'new zealand': 'nz', 'ireland': 'ie',
  'belgium': 'be', 'switzerland': 'ch', 'austria': 'at', 'portugal': 'pt',
  'south africa': 'za', 'nigeria': 'ng', 'ghana': 'gh', 'colombia': 'co',
  'argentina': 'ar', 'chile': 'cl', 'israel': 'il',
};
function flagUrl(country) {
  const iso = COUNTRY_ISO[String(country || '').split('/')[0].trim().toLowerCase()];
  return iso ? `https://flagcdn.com/w40/${iso}.png` : null;
}

// Draw a monochrome social glyph (24x24 path) scaled to `size`.
function drawSocialIcon(doc, kind, x, y, size, color) {
  const s = size / 24;
  doc.save();
  doc.translate(x, y).scale(s);
  try {
    if (kind === 'instagram') {
      doc.lineWidth(2).roundedRect(2, 2, 20, 20, 5.5).stroke(color);
      doc.circle(12, 12, 4.5).lineWidth(2).stroke(color);
      doc.circle(17.5, 6.5, 1.3).fill(color);
    } else if (ICON_PATHS[kind]) {
      doc.path(ICON_PATHS[kind]).fill(color);
    }
  } catch {}
  doc.restore();
}

// White rounded-square logo tile that matches the dashboard (cover-fit, clipped).
function drawLogoTile(doc, buf, x, y, size) {
  const r = Math.round(size * 0.22);
  doc.roundedRect(x, y, size, size, r).fill('#ffffff');
  if (!buf) return;
  doc.save();
  try {
    doc.roundedRect(x, y, size, size, r).clip();
    doc.image(buf, x - size * 0.05, y - size * 0.05, { cover: [size * 1.1, size * 1.1], align: 'center', valign: 'center' });
  } catch {}
  doc.restore();
}

function pdfInitials(name) {
  return (name || '').split(' ').filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
}

// PDFKit can only embed JPEG/PNG; many hosts serve WebP/AVIF (even at ".jpg"
// URLs, via content negotiation) which used to silently drop the photo.
function pdfImageKind(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  return null;
}
// Warm-instance image cache: headshots/logos barely change, and prefetching
// hundreds of them dominates PDF generation time. Capped so a long-lived
// instance can't grow without bound (each entry is a ~5-50KB buffer).
const IMG_CACHE = new Map();
const IMG_CACHE_MAX = 800;
function imgCachePut(url, buf) {
  if (IMG_CACHE.size >= IMG_CACHE_MAX) IMG_CACHE.delete(IMG_CACHE.keys().next().value);
  IMG_CACHE.set(url, buf);
}

async function pdfFetchImageBuffer(url) {
  if (!url) return null;
  if (IMG_CACHE.has(url)) return IMG_CACHE.get(url);
  const get = async (u) => {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'image/jpeg,image/png;q=0.9,*/*;q=0.5' } });
      if (!r.ok) return null;
      return Buffer.from(await r.arrayBuffer());
    } catch { return null; }
  };
  const buf = await get(url);
  if (buf && pdfImageKind(buf)) { imgCachePut(url, buf); return buf; }
  // Unsupported format — re-pull through the weserv proxy, which converts to JPEG.
  const converted = await get(`https://images.weserv.nl/?url=${encodeURIComponent(url)}&output=jpg&w=800`);
  const out = converted && pdfImageKind(converted) ? converted : null;
  if (out) imgCachePut(url, out);
  return out;
}

// Logo URLs in the share payload are mostly homepage URLs (e.g. https://bmi.com),
// not images -- the web UI converts those to the Google favicon service at render
// time. The PDF must do the same, else it fetches HTML and the logo never shows.
function resolveLogoUrl(url) {
  if (!url) return null;
  if (/\.(png|jpg|jpeg|gif|svg|webp)(\?|$)/i.test(url)) return url;
  if (url.startsWith('http')) return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(url)}&sz=64`;
  return null;
}

function cardFields(c) {
  const types = (c.types || []).join(' · ');
  const team = c.label || c.pro || '';
  // Accept a full logo array (the in-app export), else rebuild it from the
  // share payload's pro/publisher/label logo lists (hosted share links store
  // those instead), else fall back to the single legacy field.
  const shareLogos = [...(c.proLogos || []), ...(c.pubLogos || []), ...(c.labelLogos || [])]
    .map(l => l && l.url).filter(Boolean);
  const raw = (c.logoUrls && c.logoUrls.length) ? c.logoUrls
    : shareLogos.length ? shareLogos : [c.logoUrl];
  const seen = new Set();
  const logoUrls = raw.map(resolveLogoUrl).filter(u => u && !seen.has(u) && seen.add(u));
  return { photoUrl: c.photoUrl, logoUrls, flag: flagUrl(c.country), line1: types, line2: team };
}
function pdfDrawHeader(doc, title, count, isFirst) {
  doc.image(MH_LOGO_BUF, PDF_MARGIN, PDF_MARGIN + 8, { fit: [60, 26], align: 'left', valign: 'top' });
  doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(15).text(title, PDF_MARGIN + 70, PDF_MARGIN + 12, { width: PDF_CONTENT_W - 70 - 90, height: 18, ellipsis: true });
  if (isFirst) {
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(10);
    const countText = `${count} client${count !== 1 ? 's' : ''}`;
    const w = doc.widthOfString(countText);
    doc.text(countText, PDF_MARGIN + PDF_CONTENT_W - w, PDF_MARGIN + 15, { lineBreak: false });
  }
  doc.moveTo(PDF_MARGIN, PDF_MARGIN + PDF_HEADER_H).lineTo(PDF_MARGIN + PDF_CONTENT_W, PDF_MARGIN + PDF_HEADER_H).lineWidth(1.5).strokeColor(PDF_GREEN).stroke();
}

async function pdfPrefetchImages(items) {
  const urls = new Set();
  items.forEach(item => {
    const { photoUrl, logoUrls, flag } = cardFields(item);
    if (photoUrl) urls.add(photoUrl);
    logoUrls.forEach(u => urls.add(u));
    if (flag) urls.add(flag);
  });
  const cache = new Map();
  const list = Array.from(urls);
  const CHUNK = 40;
  for (let i = 0; i < list.length; i += CHUNK) {
    const chunk = list.slice(i, i + CHUNK);
    await Promise.all(chunk.map(async url => { cache.set(url, await pdfFetchImageBuffer(url)); }));
  }
  return cache;
}

function pdfDrawCard(doc, item, x, y, imageCache, pathPrefix = '') {
  doc.roundedRect(x, y, PDF_CARD_W, PDF_CARD_H, 8).fillAndStroke(PDF_SURFACE, PDF_BORDER);
  const slug = slugOf(item.name);
  // Mixed rosters (the "All" view) carry a per-card prefix so athletes link
  // into /sports/... while musicians keep root slugs.
  if (slug) doc.link(x, y, PDF_CARD_W, PDF_CARD_H, `${APP_URL}/${item.pathPrefix ?? pathPrefix}${slug}`);

  const { photoUrl, logoUrls, flag, line1, line2 } = cardFields(item);
  const pad = 12;
  const avR = 18;
  const avCx = x + pad + avR, avCy = y + pad + avR;

  const photoBuf = photoUrl ? imageCache.get(photoUrl) : null;
  let drewPhoto = false;
  if (photoBuf) {
    doc.save();
    try {
      doc.circle(avCx, avCy, avR).clip();
      doc.image(photoBuf, avCx - avR, avCy - avR, { fit: [avR * 2, avR * 2], align: 'center', valign: 'center' });
      drewPhoto = true;
    } catch { drewPhoto = false; }
    doc.restore(); // always restore -- otherwise a failed image leaks the clip
  }
  if (!drewPhoto) {
    doc.circle(avCx, avCy, avR).fillAndStroke('#18181b', PDF_BORDER);
    doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(11).text(pdfInitials(item.name), avCx - avR, avCy - 5, { width: avR * 2, align: 'center', lineBreak: false });
  }

  const textX = x + pad;
  const textY = avCy + avR + 8;
  const textW = PDF_CARD_W - pad * 2;
  doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(11).text(item.name || '', textX, textY, { width: textW, height: 13, ellipsis: true });

  let ny = textY + 14;
  if (line1) {
    let lx = textX;
    const flagBuf = flag ? imageCache.get(flag) : null;
    if (flagBuf) { try { doc.image(flagBuf, lx, ny, { fit: [14, 10], valign: 'center' }); } catch {} lx += 19; }
    doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(9).text(line1, lx, ny, { width: textX + textW - lx, height: 11, ellipsis: true });
    ny += 12;
  }

  // Favicon row along the bottom (all PROs / publishers / labels), so every
  // affiliation shows -- not just the first. Mirrors the share-page badges.
  const tiles = logoUrls.map(u => imageCache.get(u)).filter(Boolean);
  if (tiles.length) {
    const ls = 20, tgap = 5;
    const ty = y + PDF_CARD_H - pad - ls;
    let lx = textX;
    tiles.slice(0, 6).forEach(buf => { drawLogoTile(doc, buf, lx, ty, ls); lx += ls + tgap; });
  } else if (line2) {
    // No resolvable logos -- fall back to the text label so the card isn't bare.
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(8).text(line2, textX, y + PDF_CARD_H - pad - 10, { width: textW, height: 10, ellipsis: true });
  }
}

async function buildRosterPdf(items, title, pathPrefix = '') {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, bufferPages: true });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise(resolve => doc.on('end', resolve));

  const imageCache = await pdfPrefetchImages(items);

  const pages = [];
  for (let i = 0; i < items.length; i += PDF_PER_PAGE) pages.push(items.slice(i, i + PDF_PER_PAGE));
  if (pages.length === 0) pages.push([]);

  for (let p = 0; p < pages.length; p++) {
    if (p > 0) doc.addPage({ size: 'LETTER', margin: 0 });
    doc.rect(0, 0, PDF_PAGE_W, PDF_PAGE_H).fill(PDF_BG);
    pdfDrawHeader(doc, title, items.length, p === 0);

    const pageItems = pages[p];
    for (let i = 0; i < pageItems.length; i++) {
      const col = i % PDF_COLS, row = Math.floor(i / PDF_COLS);
      const cx = PDF_MARGIN + col * (PDF_CARD_W + PDF_GAP);
      const cy = PDF_MARGIN + PDF_HEADER_H + PDF_HEADER_GAP + row * (PDF_CARD_H + PDF_GAP);
      pdfDrawCard(doc, pageItems[i], cx, cy, imageCache, pathPrefix);
    }
  }

  doc.end();
  await done;
  return Buffer.concat(chunks);
}

// ── Detailed roster PDF (1 × 4 rich bands, mirrors the on-screen detailed card) ──
async function pdfPrefetchDetailed(items, logoUrlFor) {
  const urls = new Set();
  items.forEach(c => {
    if (c.photoUrl) urls.add(c.photoUrl);
    const f = flagUrl(c.country); if (f) urls.add(f);
    (c.logoUrls || []).filter(Boolean).forEach(u => urls.add(u));
    [c.pro, c.publisher, c.label].filter(Boolean)
      .flatMap(v => String(v).split(',').map(s => s.trim())).filter(Boolean)
      .forEach(n => { const u = logoUrlFor(n); if (u) urls.add(u); });
  });
  const cache = new Map();
  const list = Array.from(urls);
  for (let i = 0; i < list.length; i += 20) {
    await Promise.all(list.slice(i, i + 20).map(async u => cache.set(u, await pdfFetchImageBuffer(u))));
  }
  return cache;
}

// Small pill chips drawn inline (e.g. credits next to the socials). Stops at maxX.
function drawInlineChips(doc, items, x, y, maxX) {
  if (!items || !items.length) return;
  let cx = x; const h = 15, padX = 7, gap = 5;
  doc.font('Helvetica').fontSize(8);
  for (const it of items) {
    const s = String(it);
    const w = doc.widthOfString(s) + padX * 2;
    if (cx + w > maxX) break;
    doc.roundedRect(cx, y, w, h, 7).fillAndStroke('#18181b', PDF_BORDER);
    doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(8).text(s, cx + padX, y + 3.7, { lineBreak: false });
    cx += w + gap;
  }
}

function drawDetailedBand(doc, c, bx, by, bw, bh, cache, logoUrlFor, pathPrefix = '') {
  doc.roundedRect(bx, by, bw, bh, 12).fillAndStroke(PDF_SURFACE, PDF_BORDER);
  const slug = slugOf(c.name);
  if (slug) doc.link(bx, by, bw, bh, `${APP_URL}/${c.pathPrefix ?? pathPrefix}${slug}`);
  const pad = 18, avR = 32;
  const avCx = bx + pad + avR, avCy = by + pad + avR;

  const photoBuf = c.photoUrl && cache.get(c.photoUrl);
  let drew = false;
  if (photoBuf) {
    doc.save();
    try { doc.circle(avCx, avCy, avR).clip(); doc.image(photoBuf, avCx - avR, avCy - avR, { cover: [avR * 2, avR * 2], align: 'center', valign: 'center' }); drew = true; } catch {}
    doc.restore();
  }
  if (!drew) {
    doc.circle(avCx, avCy, avR).fillAndStroke('#18181b', PDF_BORDER);
    doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(16).text(pdfInitials(c.name), avCx - avR, avCy - 9, { width: avR * 2, align: 'center', lineBreak: false });
  }

  const tx = avCx + avR + 16;
  const rightPad = bx + bw - pad;

  // Logo tiles (right-aligned): direct URLs (sports team logo) or resolved by name.
  const logoItems = (c.logoUrls && c.logoUrls.length)
    ? c.logoUrls.filter(Boolean).map(u => ({ url: u }))
    : [c.pro, c.publisher, c.label].filter(Boolean)
        .flatMap(v => String(v).split(',').map(s => s.trim())).filter(Boolean)
        .map(n => ({ name: n, url: logoUrlFor(n) })).filter(l => l.url);
  let lx = rightPad; const ls = 28;
  logoItems.slice(0, 4).reverse().forEach(l => { lx -= ls; drawLogoTile(doc, cache.get(l.url), lx, by + pad, ls); lx -= 6; });
  const textRight = logoItems.length ? lx - 4 : rightPad;

  doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(16).text(c.name || '', tx, by + pad, { width: textRight - tx, height: 19, ellipsis: true });

  // Types · flag · location
  let sy = by + pad + 22, sx = tx;
  const flagBuf = flagUrl(c.country) && cache.get(flagUrl(c.country));
  if (flagBuf) { try { doc.image(flagBuf, sx, sy - 1, { fit: [13, 9] }); } catch {} sx += 17; }
  const subText = [(c.types || []).join(' · '), [c.city, c.state].filter(Boolean).join(', ')].filter(Boolean).join('   ·   ');
  if (subText) { doc.font('Helvetica').fontSize(9.5).fillColor(PDF_TEXT2).text(subText, sx, sy, { width: textRight - sx, height: 12, ellipsis: true, lineBreak: false }); }

  // Socials, with credits pills inline right after them (mirrors the one-sheet).
  const socials = [
    c.instagram && { k: 'instagram', url: `https://instagram.com/${c.instagram}` },
    c.twitter && { k: 'twitter', url: `https://x.com/${c.twitter}` },
    c.tiktok && { k: 'tiktok', url: `https://tiktok.com/@${c.tiktok}` },
    c.spotifyUrl && { k: 'spotify', url: c.spotifyUrl },
    c.appleMusicUrl && { k: 'apple', url: c.appleMusicUrl },
    c.soundcloudUrl && { k: 'soundcloud', url: c.soundcloudUrl },
    c.youtube && { k: 'youtube', url: c.youtube },
    c.beatport && { k: 'beatport', url: c.beatport },
  ].filter(Boolean);
  let ix = tx; const socY = by + pad + 40;
  socials.forEach(s => { drawSocialIcon(doc, s.k, ix, socY, 14, PDF_TEXT2); if (s.url) doc.link(ix - 2, socY - 2, 18, 18, s.url); ix += 21; });
  if (c.credits && c.credits.length) drawInlineChips(doc, c.credits, ix + (socials.length ? 8 : 0), socY - 3, textRight);

  // Divider below the header (keeps the bio clear of the photo).
  const dividerY = Math.max(avCy + avR, socY + 15) + 12;
  doc.moveTo(bx + pad, dividerY).lineTo(bx + bw - pad, dividerY).lineWidth(1).strokeColor(PDF_BORDER).stroke();

  // Bio (roomy) + labeled lines (music: supporters/key shows; sports: brands/interests).
  const sections = c.sections || [['Supporters', c.supporters], ['Key shows', c.keyShows]];
  const contentW = bw - pad * 2;
  const nSec = sections.filter(([, items]) => items && items.length).length;
  const bottomReserve = nSec ? nSec * 13 + 8 + pad : pad;
  let y = dividerY + 12;
  if (c.bio) {
    const bioH = Math.max(by + bh - y - bottomReserve, 24);
    doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(9).text(String(c.bio), bx + pad, y, { width: contentW, height: bioH, ellipsis: true, lineGap: 2.5 });
    y = doc.y + 10;
  }
  const compactLine = (label, items) => {
    if (!items || !items.length) return;
    doc.font('Helvetica-Bold').fontSize(7).fillColor(PDF_TEXT3).text(label.toUpperCase(), bx + pad, y + 1.5, { lineBreak: false, characterSpacing: 0.5 });
    const lw = doc.widthOfString(label.toUpperCase()) + 10;
    doc.font('Helvetica').fontSize(8.5).fillColor(PDF_TEXT).text(items.join('   ·   '), bx + pad + lw, y, { width: contentW - lw, height: 11, ellipsis: true, lineBreak: false });
    y += 13;
  };
  sections.forEach(([label, items]) => compactLine(label, items));
}

async function buildDetailedRosterPdf(items, title, logos, pathPrefix = '') {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, bufferPages: true });
  const chunks = []; doc.on('data', c => chunks.push(c));
  const done = new Promise(r => doc.on('end', r));
  const logoUrlFor = name => resolveLogoUrl((logos[String(name).toLowerCase()] || {}).url);
  const cache = await pdfPrefetchDetailed(items, logoUrlFor);

  const M = PDF_MARGIN, bandW = PDF_CONTENT_W;
  const top = PDF_MARGIN + PDF_HEADER_H + PDF_HEADER_GAP;
  const bottom = PDF_PAGE_H - 34;
  const ROWS = 3, gap = 14;
  const bandH = Math.floor((bottom - top - (ROWS - 1) * gap) / ROWS);

  const pages = [];
  for (let i = 0; i < items.length; i += ROWS) pages.push(items.slice(i, i + ROWS));
  if (!pages.length) pages.push([]);

  for (let p = 0; p < pages.length; p++) {
    if (p > 0) doc.addPage({ size: 'LETTER', margin: 0 });
    doc.rect(0, 0, PDF_PAGE_W, PDF_PAGE_H).fill(PDF_BG);
    pdfDrawHeader(doc, title, items.length, p === 0);
    pages[p].forEach((c, i) => drawDetailedBand(doc, c, M, top + i * (bandH + gap), bandW, bandH, cache, logoUrlFor, pathPrefix));
  }

  doc.end();
  await done;
  return Buffer.concat(chunks);
}

// ── Social board export: the Social page table as a LANDSCAPE letter PDF ─────
// Player | Team | Instagram | X | TikTok | Total [| 7-day Growth] [| Score] —
// growth and score columns drop out via the export menu toggles. Rows arrive
// preformatted from the client (raw numbers); we format and paginate.
async function buildSocialPdf(data) {
  const rows = data.rows || [];
  const showGrowth = data.includeGrowth !== false;
  const showScore = data.includeScore !== false;
  const W = 792, H = 612, M = 32, CW = W - M * 2;
  const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 0, bufferPages: true });
  const chunks = []; doc.on('data', c => chunks.push(c));
  const done = new Promise(r => doc.on('end', r));
  const fmt = (n) => { n = Number(n) || 0; const a = Math.abs(n);
    return a >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
      : a >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : String(Math.round(n)); };
  const RED = '#dc2626';
  const cols = [
    { key: 'name', label: 'PLAYER', w: 0.20 },
    { key: 'team', label: 'TEAM', w: 0.17 },
    { key: 'ig', label: 'INSTAGRAM', w: 0.11 },
    { key: 'x', label: 'X', w: 0.10 },
    { key: 'tk', label: 'TIKTOK', w: 0.11 },
    { key: 'total', label: 'TOTAL', w: 0.10 },
    ...(showGrowth ? [{ key: 'growth', label: '7-DAY GROWTH', w: 0.12 }] : []),
    ...(showScore ? [{ key: 'score', label: 'SCORE', w: 0.08 }] : []),
  ];
  const wsum = cols.reduce((s, c) => s + c.w, 0);
  cols.forEach(c => { c.w = c.w / wsum * CW; });
  const rowH = 30, headRowH = 24, topY = M + 46;
  const perPage = Math.max(1, Math.floor((H - topY - headRowH - M) / rowH));
  const pages = [];
  for (let i = 0; i < rows.length; i += perPage) pages.push(rows.slice(i, i + perPage));
  if (!pages.length) pages.push([]);
  const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  // Headshots for the Player column (warm-instance cache makes repeats cheap).
  const photoCache = new Map();
  const photoUrls = [...new Set(rows.map(r => r.photoUrl).filter(Boolean))];
  for (let i = 0; i < photoUrls.length; i += 40) {
    await Promise.all(photoUrls.slice(i, i + 40).map(async u => { photoCache.set(u, await pdfFetchImageBuffer(u)); }));
  }
  pages.forEach((pageRows, pi) => {
    if (pi > 0) doc.addPage({ size: 'LETTER', layout: 'landscape', margin: 0 });
    doc.rect(0, 0, W, H).fill(PDF_BG);
    doc.image(MH_LOGO_BUF, M, M - 2, { fit: [54, 24] });
    doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(14).text(data.title || 'Social', M + 64, M + 1, { width: CW - 64 - 220, height: 16, ellipsis: true });
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(9)
      .text(`${rows.length} player${rows.length !== 1 ? 's' : ''} · ${dateStr}`, M, M + 4, { width: CW, align: 'right', lineBreak: false });
    if (data.subtitle) doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(9).text(data.subtitle, M + 64, M + 20, { width: CW - 64 - 220, height: 11, ellipsis: true });
    doc.moveTo(M, topY - 8).lineTo(M + CW, topY - 8).lineWidth(1.5).strokeColor(PDF_GREEN).stroke();
    let hx = M;
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PDF_TEXT3);
    cols.forEach(c => { doc.text(c.label, hx + 6, topY + 8, { width: c.w - 12, characterSpacing: 0.8, lineBreak: false }); hx += c.w; });
    doc.moveTo(M, topY + headRowH).lineTo(M + CW, topY + headRowH).lineWidth(0.7).strokeColor(PDF_BORDER).stroke();
    pageRows.forEach((r, ri) => {
      const y = topY + headRowH + ri * rowH;
      if (ri % 2 === 1) doc.rect(M, y, CW, rowH).fill(PDF_SURFACE);
      let cx = M;
      cols.forEach(c => {
        const pad = 6, tw = c.w - pad * 2;
        if (c.key === 'name') {
          const avR = 10, avCx = cx + pad + avR, avCy = y + rowH / 2;
          const buf = r.photoUrl ? photoCache.get(r.photoUrl) : null;
          let drew = false;
          if (buf) {
            doc.save();
            try {
              doc.circle(avCx, avCy, avR).clip();
              doc.image(buf, avCx - avR, avCy - avR, { fit: [avR * 2, avR * 2], align: 'center', valign: 'center' });
              drew = true;
            } catch { drew = false; }
            doc.restore();
          }
          if (!drew) {
            doc.circle(avCx, avCy, avR).fillAndStroke('#18181b', PDF_BORDER);
            doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(6.5).text(pdfInitials(r.name), avCx - avR, avCy - 3, { width: avR * 2, align: 'center', lineBreak: false });
          }
          const nx = cx + pad + avR * 2 + 7, nw = c.w - pad * 2 - avR * 2 - 7;
          doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(9.5).text(r.name || '', nx, y + (r.level ? 5 : 10), { width: nw, height: 12, ellipsis: true });
          if (r.level) doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(7.5).text(String(r.level), nx, y + 17, { width: nw, lineBreak: false });
        } else if (c.key === 'team') {
          doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(9).text(r.team || '—', cx + pad, y + 10, { width: tw, height: 11, ellipsis: true });
        } else if (c.key === 'ig' || c.key === 'x' || c.key === 'tk') {
          // Growth toggle off hides the per-platform deltas too, not just the column.
          const n = Number(r[c.key]) || 0, d = showGrowth ? (Number(r[c.key + 'D']) || 0) : 0;
          doc.fillColor(n ? PDF_TEXT : PDF_TEXT3).font('Helvetica-Bold').fontSize(9.5).text(n ? fmt(n) : '—', cx + pad, y + (d ? 5 : 10), { width: tw, lineBreak: false });
          if (d) doc.fillColor(d > 0 ? PDF_GREEN : RED).font('Helvetica-Bold').fontSize(7.5).text(`${d > 0 ? '+' : '-'}${fmt(Math.abs(d))}`, cx + pad, y + 17, { width: tw, lineBreak: false });
        } else if (c.key === 'total') {
          doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(9.5).text(fmt(r.total), cx + pad, y + 10, { width: tw, lineBreak: false });
        } else if (c.key === 'growth') {
          const g = Number(r.growth) || 0;
          const pct = String(r.growthPct || '').trim();
          const txt = g ? `${g > 0 ? '+' : '-'}${fmt(Math.abs(g))}${pct ? ` · ${pct}%` : ''}` : '—';
          doc.fillColor(g > 0 ? PDF_GREEN : g < 0 ? RED : PDF_TEXT3).font('Helvetica-Bold').fontSize(9.5).text(txt, cx + pad, y + 10, { width: tw, lineBreak: false });
        } else if (c.key === 'score') {
          const s = r.score;
          doc.fillColor(s != null && s >= 70 ? PDF_GREEN : PDF_TEXT).font('Helvetica-Bold').fontSize(9.5).text(s != null ? String(s) : '—', cx + pad, y + 10, { width: tw, lineBreak: false });
        }
        cx += c.w;
      });
      doc.moveTo(M, y + rowH).lineTo(M + CW, y + rowH).lineWidth(0.5).strokeColor(PDF_BORDER).stroke();
    });
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(8).text(`Page ${pi + 1} of ${pages.length}`, M, H - M + 8, { width: CW, align: 'right', lineBreak: false });
  });
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

// ── Roster table export: landscape one-row-per-player table ──────────────────
// Player [Level under the name] | Pos | Team/School | Agent | Social reach.
// Columns drop out via the export menu's checkboxes (body.include flags) so a
// copy sent to a college GM can leave agents (or anything else) off.
async function buildRosterTablePdf(data) {
  const rows = data.rows || [];
  const inc = data.include || {};
  const on = k => inc[k] !== false;
  const W = 792, H = 612, M = 32, CW = W - M * 2;
  const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 0, bufferPages: true });
  const chunks = []; doc.on('data', c => chunks.push(c));
  const done = new Promise(r => doc.on('end', r));
  const fmt = (n) => { n = Number(n) || 0; const a = Math.abs(n);
    return a >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
      : a >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : String(Math.round(n)); };
  // Columns per section: the class column only applies below the NFL —
  // "Elig. left" for College, "Class" for High School — and the team header
  // matches the section.
  const colsFor = (label) => {
    const classLabel = label === 'High School' ? 'CLASS' : label === 'College' ? 'ELIG. LEFT' : String(data.classLabel || 'CLASS').toUpperCase().slice(0, 16);
    const teamLabel = label === 'NFL' ? 'TEAM' : label ? 'SCHOOL' : String(data.teamLabel || 'Team / School').toUpperCase();
    const cols = [
      { key: 'name', label: 'PLAYER', w: 0.25 },
      ...(on('position') ? [{ key: 'position', label: 'POS', w: 0.07 }] : []),
      ...(on('class') && label !== 'NFL' ? [{ key: 'class', label: classLabel, w: 0.10 }] : []),
      ...(on('team') ? [{ key: 'team', label: teamLabel, w: 0.24 }] : []),
      ...(on('agent') ? [{ key: 'agent', label: 'AGENT', w: 0.21 }] : []),
      ...(on('reach') ? [{ key: 'reach', label: 'SOCIAL REACH', w: 0.11 }] : []),
    ];
    const wsum = cols.reduce((t, c) => t + c.w, 0);
    cols.forEach(c => { c.w = c.w / wsum * CW; });
    return cols;
  };
  const rowH = 30, headRowH = 24, bandH = 26, topY = M + 46;
  // Mixed levels: one section per level (NFL → College → High School), each
  // starting on its own page under a band that names it; order within a
  // level is kept as sent. A single level renders as before.
  const LEVEL_ORDER = ['NFL', 'College', 'High School'];
  const levels = on('level') ? [...new Set(rows.map(r => r.level || ''))] : [];
  const sections = levels.length > 1
    ? [...levels].sort((a, b) => (LEVEL_ORDER.indexOf(a) + 1 || 9) - (LEVEL_ORDER.indexOf(b) + 1 || 9)).map(l => ({ label: l || 'Other', rows: rows.filter(r => (r.level || '') === l) }))
    : [{ label: '', rows }];
  const pages = [];
  for (const sec of sections) {
    const avail = H - topY - headRowH - M - (sec.label ? bandH : 0);
    const perPage = Math.max(1, Math.floor(avail / rowH));
    for (let i = 0; i < sec.rows.length; i += perPage) pages.push({ label: sec.label, count: sec.rows.length, rows: sec.rows.slice(i, i + perPage) });
  }
  if (!pages.length) pages.push({ label: '', count: 0, rows: [] });
  const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const photoCache = new Map();
  const photoUrls = [...new Set(rows.flatMap(r => [r.photoUrl, r.teamLogo]).filter(Boolean))];
  for (let i = 0; i < photoUrls.length; i += 40) {
    await Promise.all(photoUrls.slice(i, i + 40).map(async u => { photoCache.set(u, await pdfFetchImageBuffer(u)); }));
  }
  pages.forEach(({ label, count, rows: pageRows }, pi) => {
    if (pi > 0) doc.addPage({ size: 'LETTER', layout: 'landscape', margin: 0 });
    const bandY = label ? topY : 0, headY = label ? topY + bandH : topY;
    const cols = colsFor(label);
    doc.rect(0, 0, W, H).fill(PDF_BG);
    doc.image(MH_LOGO_BUF, M, M - 2, { fit: [54, 24] });
    doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(14).text(data.title || 'Roster', M + 64, M + 1, { width: CW - 64 - 220, height: 16, ellipsis: true });
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(9)
      .text(`${rows.length} player${rows.length !== 1 ? 's' : ''} · ${dateStr}`, M, M + 4, { width: CW, align: 'right', lineBreak: false });
    if (data.subtitle) doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(9).text(data.subtitle, M + 64, M + 20, { width: CW - 64 - 220, height: 11, ellipsis: true });
    doc.moveTo(M, topY - 8).lineTo(M + CW, topY - 8).lineWidth(1.5).strokeColor(PDF_GREEN).stroke();
    if (label) {
      doc.fillColor(PDF_GREEN).font('Helvetica-Bold').fontSize(10).text(String(label).toUpperCase(), M, bandY + 8, { width: CW - 120, characterSpacing: 1.2, lineBreak: false });
      doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(8).text(`${count} player${count !== 1 ? 's' : ''}`, M, bandY + 10, { width: CW, align: 'right', lineBreak: false });
    }
    let hx = M;
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PDF_TEXT3);
    cols.forEach(c => { doc.text(c.label, hx + 6, headY + 8, { width: c.w - 12, characterSpacing: 0.8, lineBreak: false }); hx += c.w; });
    doc.moveTo(M, headY + headRowH).lineTo(M + CW, headY + headRowH).lineWidth(0.7).strokeColor(PDF_BORDER).stroke();
    pageRows.forEach((r, ri) => {
      const y = headY + headRowH + ri * rowH;
      if (ri % 2 === 1) doc.rect(M, y, CW, rowH).fill(PDF_SURFACE);
      let cx = M;
      cols.forEach(c => {
        const pad = 6, tw = c.w - pad * 2;
        if (c.key === 'name') {
          const avR = 10, avCx = cx + pad + avR, avCy = y + rowH / 2;
          const buf = r.photoUrl ? photoCache.get(r.photoUrl) : null;
          let drew = false;
          if (buf) {
            doc.save();
            try {
              // Zoomed cover crop — ESPN headshots put the face in the upper
              // middle, so the window sits high on an oversized square.
              const S = avR * 2 * 1.4;
              doc.circle(avCx, avCy, avR).clip();
              doc.image(buf, avCx - S / 2, avCy - S / 2 + avR * 0.45, { cover: [S, S], align: 'center', valign: 'center' });
              drew = true;
            } catch { drew = false; }
            doc.restore();
          }
          if (!drew) {
            doc.circle(avCx, avCy, avR).fillAndStroke('#18181b', PDF_BORDER);
            doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(6.5).text(pdfInitials(r.name), avCx - avR, avCy - 3, { width: avR * 2, align: 'center', lineBreak: false });
          }
          const showLevel = on('level') && r.level && !label; // the section band already names the level
          const nx = cx + pad + avR * 2 + 7, nw = c.w - pad * 2 - avR * 2 - 7;
          doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(9.5).text(r.name || '', nx, y + (showLevel ? 5 : 10), { width: nw, height: 12, ellipsis: true });
          if (showLevel) doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(7.5).text(String(r.level), nx, y + 17, { width: nw, lineBreak: false });
        } else if (c.key === 'team') {
          const lbuf = r.teamLogo ? photoCache.get(r.teamLogo) : null;
          let tx = cx + pad;
          if (lbuf) {
            try {
              doc.roundedRect(tx, y + rowH / 2 - 7.5, 15, 15, 3.5).fill('#ffffff');
              doc.image(lbuf, tx + 1.5, y + rowH / 2 - 6, { fit: [12, 12], align: 'center', valign: 'center' });
              tx += 21;
            } catch { /* text-only cell */ }
          }
          doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(9).text(r.team || '—', tx, y + 10, { width: c.w - pad - (tx - cx), height: 11, ellipsis: true });
        } else if (c.key === 'reach') {
          const n = Number(r.reach) || 0;
          doc.fillColor(n ? PDF_TEXT : PDF_TEXT3).font('Helvetica-Bold').fontSize(9.5).text(n ? fmt(n) : '—', cx + pad, y + 10, { width: tw, lineBreak: false });
        } else {
          doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(9).text(r[c.key] || '—', cx + pad, y + 10, { width: tw, height: 11, ellipsis: true });
        }
        cx += c.w;
      });
      doc.moveTo(M, y + rowH).lineTo(M + CW, y + rowH).lineWidth(0.5).strokeColor(PDF_BORDER).stroke();
    });
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(8).text(`Page ${pi + 1} of ${pages.length}`, M, H - M + 8, { width: CW, align: 'right', lineBreak: false });
  });
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

// ── Gifting sheet export: landscape table for sending product ────────────────
// Player | Team [| Shirt..Gloves] [| Gaming] [| Address] — the three groups
// drop out via export-menu toggles. Address gets a wide, wrapping cell.
async function buildGiftingPdf(data) {
  const rows = data.rows || [];
  const showSizes = data.includeSizes !== false;
  const showGaming = data.includeGaming !== false;
  const showAddress = data.includeAddress !== false;
  const W = 792, H = 612, M = 32, CW = W - M * 2;
  const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 0, bufferPages: true });
  const chunks = []; doc.on('data', c => chunks.push(c));
  const done = new Promise(r => doc.on('end', r));
  const SIZES = [['shirt', 'SHIRT'], ['hoodie', 'HOODIE'], ['shorts', 'SHORTS'], ['pants', 'PANTS'], ['shoes', 'SHOES'], ['gloves', 'GLOVES']];
  const cols = [
    { key: 'name', label: 'PLAYER', w: 0.17 },
    { key: 'team', label: 'TEAM', w: 0.13 },
    ...(showSizes ? SIZES.map(([k, l]) => ({ key: k, label: l, w: 0.055 })) : []),
    ...(showGaming ? [{ key: 'gaming', label: 'GAMING', w: 0.08 }] : []),
    ...(showAddress ? [{ key: 'address', label: 'ADDRESS', w: 0.29 }] : []),
  ];
  const wsum = cols.reduce((s, c) => s + c.w, 0);
  cols.forEach(c => { c.w = c.w / wsum * CW; });
  const rowH = 34, headRowH = 24, topY = M + 46;
  const perPage = Math.max(1, Math.floor((H - topY - headRowH - M) / rowH));
  const pages = [];
  for (let i = 0; i < rows.length; i += perPage) pages.push(rows.slice(i, i + perPage));
  if (!pages.length) pages.push([]);
  const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const photoCache = new Map();
  const photoUrls = [...new Set(rows.map(r => r.photoUrl).filter(Boolean))];
  for (let i = 0; i < photoUrls.length; i += 40) {
    await Promise.all(photoUrls.slice(i, i + 40).map(async u => { photoCache.set(u, await pdfFetchImageBuffer(u)); }));
  }
  pages.forEach((pageRows, pi) => {
    if (pi > 0) doc.addPage({ size: 'LETTER', layout: 'landscape', margin: 0 });
    doc.rect(0, 0, W, H).fill(PDF_BG);
    doc.image(MH_LOGO_BUF, M, M - 2, { fit: [54, 24] });
    doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(14).text(data.title || 'Gifting', M + 64, M + 1, { width: CW - 64 - 220, height: 16, ellipsis: true });
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(9)
      .text(`${rows.length} player${rows.length !== 1 ? 's' : ''} · ${dateStr}`, M, M + 4, { width: CW, align: 'right', lineBreak: false });
    if (data.subtitle) doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(9).text(data.subtitle, M + 64, M + 20, { width: CW - 64 - 220, height: 11, ellipsis: true });
    doc.moveTo(M, topY - 8).lineTo(M + CW, topY - 8).lineWidth(1.5).strokeColor(PDF_GREEN).stroke();
    let hx = M;
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PDF_TEXT3);
    // No width box on narrow headers — natural single-line width, never wraps.
    cols.forEach(c => { doc.text(c.label, hx + 6, topY + 8, { characterSpacing: 0.5, lineBreak: false }); hx += c.w; });
    doc.moveTo(M, topY + headRowH).lineTo(M + CW, topY + headRowH).lineWidth(0.7).strokeColor(PDF_BORDER).stroke();
    pageRows.forEach((r, ri) => {
      const y = topY + headRowH + ri * rowH;
      if (ri % 2 === 1) doc.rect(M, y, CW, rowH).fill(PDF_SURFACE);
      let cx = M;
      cols.forEach(c => {
        const pad = 6, tw = c.w - pad * 2;
        if (c.key === 'name') {
          const avR = 10, avCx = cx + pad + avR, avCy = y + rowH / 2;
          const buf = r.photoUrl ? photoCache.get(r.photoUrl) : null;
          let drew = false;
          if (buf) {
            doc.save();
            try {
              doc.circle(avCx, avCy, avR).clip();
              doc.image(buf, avCx - avR, avCy - avR, { fit: [avR * 2, avR * 2], align: 'center', valign: 'center' });
              drew = true;
            } catch { drew = false; }
            doc.restore();
          }
          if (!drew) {
            doc.circle(avCx, avCy, avR).fillAndStroke('#18181b', PDF_BORDER);
            doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(6.5).text(pdfInitials(r.name), avCx - avR, avCy - 3, { width: avR * 2, align: 'center', lineBreak: false });
          }
          const nx = cx + pad + avR * 2 + 7, nw = c.w - pad * 2 - avR * 2 - 7;
          doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(9.5).text(r.name || '', nx, y + (r.level ? 7 : 12), { width: nw, height: 12, ellipsis: true });
          if (r.level) doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(7.5).text(String(r.level), nx, y + 19, { width: nw, lineBreak: false });
        } else if (c.key === 'team') {
          doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(8.5).text(r.team || '—', cx + pad, y + 12, { width: tw, height: 11, ellipsis: true });
        } else if (c.key === 'address') {
          const v = String(r.address || '').trim();
          doc.fillColor(v ? PDF_TEXT2 : PDF_TEXT3).font('Helvetica').fontSize(7.5)
            .text(v || '—', cx + pad, v.length > 45 ? y + 6 : y + 12, { width: tw, height: 22, ellipsis: true });
        } else {
          const v = String(r[c.key] || '').trim();
          doc.fillColor(v ? PDF_TEXT : PDF_TEXT3).font('Helvetica-Bold').fontSize(9).text(v || '—', cx + pad, y + 12, { width: tw, height: 11, ellipsis: true });
        }
        cx += c.w;
      });
      doc.moveTo(M, y + rowH).lineTo(M + CW, y + rowH).lineWidth(0.5).strokeColor(PDF_BORDER).stroke();
    });
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(8).text(`Page ${pi + 1} of ${pages.length}`, M, H - M + 8, { width: CW, align: 'right', lineBreak: false });
  });
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

async function sendRosterPdf(data, res) {
  const items = (data.athletes || data.clients || []).map(it => ({
    ...it,
    // Deep-link each card by ITS OWN level — mixed "All" shares hold both
    // athletes (→ /sports/slug) and musicians (→ /slug) in one list.
    pathPrefix: it.pathPrefix ?? (['NFL', 'College', 'High School'].includes(it?.level) ? 'sports/' : ''),
  }));
  const title = data.title || 'Milk & Honey Music — Client Roster';
  const pdf = await buildRosterPdf(items, title, '');
  const filename = title.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.pdf';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(pdf);
}

// One row of pill chips with an uppercase label; returns the new y cursor.
function pdfChipRow(doc, label, items, x, y, maxW) {
  if (!items || !items.length) return y;
  doc.fillColor(PDF_TEXT3).font('Helvetica-Bold').fontSize(8).text(label.toUpperCase(), x, y, { characterSpacing: 1, lineBreak: false });
  y += 15;
  let cx = x; const gap = 6, padX = 10, chipH = 20;
  items.forEach(it => {
    doc.font('Helvetica').fontSize(9.5);
    const w = doc.widthOfString(String(it)) + padX * 2;
    if (cx + w > x + maxW) { cx = x; y += chipH + 6; }
    doc.roundedRect(cx, y, w, chipH, 10).fillAndStroke(PDF_SURFACE, PDF_BORDER);
    doc.fillColor(PDF_TEXT).text(String(it), cx + padX, y + 5.5, { lineBreak: false });
    cx += w + gap;
  });
  return y + chipH + 16;
}

// Individual "one-sheet" PDF for a single client.
async function buildClientPdf(c, logos) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, bufferPages: true });
  const chunks = []; doc.on('data', x => chunks.push(x));
  const done = new Promise(r => doc.on('end', r));
  const W = PDF_PAGE_W, M = 40, CW = W - M * 2;

  const logoNames = [c.pro, c.publisher, c.label].filter(Boolean)
    .flatMap(v => String(v).split(',').map(s => s.trim())).filter(Boolean);
  const logoItems = logoNames.map(name => ({ name, url: resolveLogoUrl((logos[name.toLowerCase()] || {}).url) })).filter(l => l.url);
  const isArtist = c.spotifyTopTracks && c.spotifyTopTracks.length;
  const tracks = (isArtist ? c.spotifyTopTracks : (c.spotifySongCredits || [])).slice(0, 6);
  const tracksLabel = isArtist ? 'Popular' : 'Songs worked on';

  const flagU = flagUrl(c.country);
  const urls = [...new Set([c.headerUrl, c.photoUrl, flagU, ...logoItems.map(l => l.url), ...tracks.map(t => t.artwork)].filter(Boolean))];
  const cache = new Map();
  await Promise.all(urls.map(async u => cache.set(u, await pdfFetchImageBuffer(u))));

  doc.rect(0, 0, W, PDF_PAGE_H).fill(PDF_BG);

  // Banner
  const bannerBuf = c.headerUrl && cache.get(c.headerUrl);
  const bannerH = 150;
  if (bannerBuf) {
    doc.save();
    try { doc.rect(0, 0, W, bannerH).clip(); doc.image(bannerBuf, 0, 0, { cover: [W, bannerH], align: 'center', valign: 'center' }); } catch {}
    doc.restore();
    doc.save(); doc.fillOpacity(0.45); doc.rect(0, 0, W, bannerH).fill('#080809'); doc.restore(); doc.fillOpacity(1);
  }

  // Avatar (straddles the banner bottom when present) + name/type/location
  const avR = 38;
  const avCy = bannerBuf ? bannerH : M + avR;
  const avCx = M + avR;
  doc.circle(avCx, avCy, avR + 2.5).fillAndStroke(PDF_BG, '#28282d');
  const photoBuf = c.photoUrl && cache.get(c.photoUrl);
  let drewAvatar = false;
  if (photoBuf) {
    doc.save();
    try { doc.circle(avCx, avCy, avR).clip(); doc.image(photoBuf, avCx - avR, avCy - avR, { cover: [avR * 2, avR * 2], align: 'center', valign: 'center' }); drewAvatar = true; } catch {}
    doc.restore();
  }
  if (!drewAvatar) {
    doc.circle(avCx, avCy, avR).fill(PDF_SURFACE);
    doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(20).text(pdfInitials(c.name), avCx - avR, avCy - 11, { width: avR * 2, align: 'center', lineBreak: false });
  }

  // Contact Rep pill — drawn first so the name width can make room for it;
  // sits on the name line (right-aligned), matching the share page.
  let pillW = 0;
  if (c.contact) {
    const label = 'Contact Rep';
    doc.font('Helvetica-Bold').fontSize(9.5);
    pillW = doc.widthOfString(label) + 22;
    const ph = 23, pxX = W - M - pillW, pyY = avCy - 23;
    doc.roundedRect(pxX, pyY, pillW, ph, 8).lineWidth(1.2).fillAndStroke('#0c1712', PDF_GREEN);
    doc.fillColor(PDF_GREEN).font('Helvetica-Bold').fontSize(9.5).text(label, pxX + 11, pyY + 6.5, { lineBreak: false });
    if (c.contactEmail) doc.link(pxX, pyY, pillW, ph, `mailto:${c.contactEmail}`);
  }

  const nameX = avCx + avR + 18, nameW = W - M - nameX - (pillW ? pillW + 14 : 0);
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(22).text(c.name || '', nameX, avCy - 24, { width: nameW, height: 26, ellipsis: true });

  // Types · flag · location, on one line
  const typesText = (c.types || []).join('  ·  ');
  const locText = [c.city, c.state].filter(Boolean).join(', ') || (c.country ? String(c.country).split('/')[0].trim() : '');
  const flagBuf = flagU ? cache.get(flagU) : null;
  const subY = avCy + 2;
  let sx = nameX;
  doc.font('Helvetica').fontSize(10.5).fillColor('#ffffff');
  if (typesText) { doc.text(typesText, sx, subY, { lineBreak: false }); sx += doc.widthOfString(typesText) + 16; }
  if (flagBuf) { try { doc.image(flagBuf, sx, subY - 1, { fit: [15, 11] }); } catch {} sx += 20; }
  if (locText) { doc.fillColor('#ffffff').font('Helvetica').fontSize(10.5).text(locText, sx, subY, { lineBreak: false }); }

  // Socials row (each icon is a clickable link)
  const socials = [
    c.instagram && { k: 'instagram', url: `https://instagram.com/${c.instagram}` },
    c.twitter && { k: 'twitter', url: `https://x.com/${c.twitter}` },
    c.tiktok && { k: 'tiktok', url: `https://tiktok.com/@${c.tiktok}` },
    c.spotifyUrl && { k: 'spotify', url: c.spotifyUrl },
    c.appleMusicUrl && { k: 'apple', url: c.appleMusicUrl },
    c.soundcloudUrl && { k: 'soundcloud', url: c.soundcloudUrl },
    c.youtube && { k: 'youtube', url: c.youtube },
    c.beatport && { k: 'beatport', url: c.beatport },
  ].filter(Boolean);
  let ix = nameX; const socY = avCy + 20;
  socials.forEach(s => {
    drawSocialIcon(doc, s.k, ix, socY, 16, '#ffffff');
    if (s.url) doc.link(ix - 2, socY - 2, 20, 20, s.url);
    ix += 25;
  });

  let y = avCy + avR + 26;

  if (c.bio) {
    doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(10).text(String(c.bio), M, y, { width: CW, align: 'left', lineGap: 3, height: 92, ellipsis: true });
    y = doc.y + 20;
  }

  if (logoItems.length) {
    const bh = 56, iconR = 15, cellW = CW / logoItems.length;
    doc.roundedRect(M, y, CW, bh, 12).fillAndStroke(PDF_SURFACE, PDF_BORDER);
    const ls = iconR * 2;
    logoItems.forEach((l, i) => {
      const cx0 = M + cellW * i + 16, cy = y + bh / 2, buf = cache.get(l.url);
      drawLogoTile(doc, buf, cx0, cy - ls / 2, ls);
      doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(9).text(l.name, cx0 + ls + 8, cy - 5, { width: cellW - ls - 24, height: 12, ellipsis: true, lineBreak: false });
    });
    y += bh + 20;
  }

  y = pdfChipRow(doc, 'Supporters', c.supporters, M, y, CW);
  y = pdfChipRow(doc, 'Key shows', c.keyShows, M, y, CW);

  if (tracks.length) {
    doc.fillColor(PDF_TEXT3).font('Helvetica-Bold').fontSize(8).text(tracksLabel.toUpperCase(), M, y, { characterSpacing: 1, lineBreak: false });
    y += 15;
    const cols = 6, gap = 10, tw = (CW - (cols - 1) * gap) / cols;
    tracks.forEach((t, i) => {
      const tx = M + i * (tw + gap), buf = t.artwork && cache.get(t.artwork);
      let drewArt = false;
      if (buf) { doc.save(); try { doc.roundedRect(tx, y, tw, tw, 6).clip(); doc.image(buf, tx, y, { cover: [tw, tw], align: 'center', valign: 'center' }); drewArt = true; } catch {} doc.restore(); }
      if (!drewArt) doc.roundedRect(tx, y, tw, tw, 6).fill(PDF_SURFACE);
      doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(7).text(t.title || '', tx, y + tw + 5, { width: tw, height: 9, ellipsis: true, lineBreak: false });
      doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(6.5).text(t.artist || '', tx, y + tw + 14, { width: tw, height: 8, ellipsis: true, lineBreak: false });
      if (t.url) doc.link(tx, y, tw, tw + 22, t.url);
    });
    y += tw + 34;
  }

  // Footer brand mark
  doc.image(MH_LOGO_BUF, W / 2 - 30, PDF_PAGE_H - 44, { fit: [60, 24], align: 'center', valign: 'center' });

  doc.end();
  await done;
  return Buffer.concat(chunks);
}

// One "one-sheet" PDF for a single athlete (mirrors buildClientPdf's layout).
async function buildAthletePdf(a) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, bufferPages: true });
  const chunks = []; doc.on('data', x => chunks.push(x));
  const done = new Promise(r => doc.on('end', r));
  const W = PDF_PAGE_W, M = 40, CW = W - M * 2;

  const teamLogoUrl = a.teamLogo || '';
  const urls = [...new Set([a.heroImageUrl, a.photoUrl, teamLogoUrl].filter(Boolean))];
  const cache = new Map();
  await Promise.all(urls.map(async u => cache.set(u, await pdfFetchImageBuffer(u))));

  doc.rect(0, 0, W, PDF_PAGE_H).fill(PDF_BG);

  // Banner
  const bannerBuf = a.heroImageUrl && cache.get(a.heroImageUrl);
  const bannerH = 150;
  if (bannerBuf) {
    doc.save();
    try { doc.rect(0, 0, W, bannerH).clip(); doc.image(bannerBuf, 0, 0, { cover: [W, bannerH], align: 'center', valign: 'center' }); } catch {}
    doc.restore();
    doc.save(); doc.fillOpacity(0.45); doc.rect(0, 0, W, bannerH).fill('#080809'); doc.restore(); doc.fillOpacity(1);
  }

  // Avatar
  const avR = 38;
  const avCy = bannerBuf ? bannerH : M + avR;
  const avCx = M + avR;
  doc.circle(avCx, avCy, avR + 2.5).fillAndStroke(PDF_BG, '#28282d');
  const photoBuf = a.photoUrl && cache.get(a.photoUrl);
  let drewAvatar = false;
  if (photoBuf) {
    doc.save();
    try { doc.circle(avCx, avCy, avR).clip(); doc.image(photoBuf, avCx - avR, avCy - avR, { cover: [avR * 2, avR * 2], align: 'center', valign: 'center' }); drewAvatar = true; } catch {}
    doc.restore();
  }
  if (!drewAvatar) {
    doc.circle(avCx, avCy, avR).fill(PDF_SURFACE);
    doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(20).text(pdfInitials(a.name), avCx - avR, avCy - 11, { width: avR * 2, align: 'center', lineBreak: false });
  }

  // Name + position · team (with team logo)
  const nameX = avCx + avR + 18, nameW = W - M - nameX;
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(22).text(a.name || '', nameX, avCy - 24, { width: nameW, height: 26, ellipsis: true });
  const team = a.nflTeam || a.college || '';
  const typeText = [a.position, team].filter(Boolean).join('   ·   ');
  const subY = avCy + 2;
  let sx = nameX;
  const teamBuf = teamLogoUrl ? cache.get(teamLogoUrl) : null;
  if (teamBuf) { drawLogoTile(doc, teamBuf, sx, subY - 3, 16); sx += 22; }
  if (typeText) { doc.font('Helvetica').fontSize(10.5).fillColor('#ffffff').text(typeText, sx, subY, { lineBreak: false }); }

  // Socials with follower counts
  const socials = [
    a.instagram && { k: 'instagram', url: `https://instagram.com/${a.instagram}`, count: a.igFollowers },
    a.twitter && { k: 'twitter', url: `https://x.com/${a.twitter}`, count: a.twitterFollowers },
    a.tiktok && { k: 'tiktok', url: `https://tiktok.com/@${a.tiktok}`, count: a.tiktokFollowers },
  ].filter(Boolean);
  let ix = nameX; const socY = avCy + 20;
  socials.forEach(s => {
    drawSocialIcon(doc, s.k, ix, socY, 16, '#ffffff');
    if (s.url) doc.link(ix - 2, socY - 2, 20, 20, s.url);
    ix += 22;
    if (s.count) { doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9.5).text(String(s.count), ix, socY + 3, { lineBreak: false }); ix += doc.widthOfString(String(s.count)) + 16; }
  });

  // Contact pill (top-right) → partnerships inbox
  {
    const label = 'Contact';
    doc.font('Helvetica-Bold').fontSize(9.5);
    const tw = doc.widthOfString(label), pw = tw + 22, ph = 23, px = W - M - pw, py = bannerBuf ? 16 : M;
    doc.roundedRect(px, py, pw, ph, 8).lineWidth(1.2).fillAndStroke('#0c1712', PDF_GREEN);
    doc.fillColor(PDF_GREEN).font('Helvetica-Bold').fontSize(9.5).text(label, px + 11, py + 6.5, { lineBreak: false });
    doc.link(px, py, pw, ph, `mailto:marketing@milkhoneysports.com?subject=${encodeURIComponent('Partnership inquiry — ' + (a.name || ''))}`);
  }

  let y = avCy + avR + 26;

  if (a.bio) {
    doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(10).text(String(a.bio), M, y, { width: CW, align: 'left', lineGap: 3, height: 92, ellipsis: true });
    y = doc.y + 20;
  }

  // Stat row (height / weight / jersey / hometown / draft)
  const info = [
    a.height && ['Height', a.height],
    a.weight && ['Weight', a.weight],
    a.jerseyNumber && ['Jersey', `#${a.jerseyNumber}`],
    a.hometown && ['Hometown', a.hometown],
    a.classOf && ['Class of', a.classOf],
    a.committedTo && ['Committed', a.committedTo],
    (a.draftYear || a.draftRound || a.draftPick) && ['Draft', [a.draftYear, a.draftRound && `R${a.draftRound}`, a.draftPick && `P${a.draftPick}`].filter(Boolean).join(' ')],
  ].filter(Boolean).slice(0, 5);
  if (info.length) {
    const bh = 52, cellW = CW / info.length;
    doc.roundedRect(M, y, CW, bh, 12).fillAndStroke(PDF_SURFACE, PDF_BORDER);
    info.forEach(([label, value], i) => {
      const cx0 = M + cellW * i;
      if (i > 0) doc.moveTo(cx0, y + 11).lineTo(cx0, y + bh - 11).lineWidth(1).strokeColor(PDF_BORDER).stroke();
      doc.fillColor(PDF_TEXT3).font('Helvetica-Bold').fontSize(7.5).text(String(label).toUpperCase(), cx0 + 14, y + 13, { width: cellW - 20, characterSpacing: 0.5, lineBreak: false });
      doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(12).text(String(value), cx0 + 14, y + 26, { width: cellW - 20, height: 15, ellipsis: true, lineBreak: false });
    });
    y += bh + 20;
  }

  y = pdfChipRow(doc, 'Interests', a.interests, M, y, CW);

  // Footer brand mark
  doc.image(MH_LOGO_BUF, W / 2 - 30, PDF_PAGE_H - 44, { fit: [60, 24], align: 'center', valign: 'center' });

  doc.end();
  await done;
  return Buffer.concat(chunks);
}

// Team Fit report — one page for a player/family: who, their priorities, and
// the top schools with fit band and the reasons behind each. Internal agent
// marks/notes are never sent here.
async function buildFitReportPdf(data) {
  const W = 612, H = 792, M = 36, CW = W - M * 2;
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, bufferPages: true });
  const chunks = []; doc.on('data', c => chunks.push(c));
  const done = new Promise(r => doc.on('end', r));
  const p = data.player || {};
  const rows = (data.rows || []).slice(0, 10);
  // Standard PDF fonts have no ★ — spell it out.
  const clean = (x) => String(x ?? '').replace(/(\d)\s*★/g, '$1-star').replace(/★/g, '*');
  const imgs = new Map();
  await Promise.all([p.photo, ...rows.map(r => r.logo)].filter(Boolean).map(async u => { imgs.set(u, await pdfFetchImageBuffer(u)); }));
  const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  doc.rect(0, 0, W, H).fill(PDF_BG);
  doc.image(MH_LOGO_BUF, M, M, { fit: [54, 24] });
  doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(9).text(`Team Fit report · ${dateStr}`, M, M + 7, { width: CW, align: 'right', lineBreak: false });
  // Player header
  let y = M + 44;
  const avR = 26;
  const pbuf = p.photo ? imgs.get(p.photo) : null;
  let drew = false;
  if (pbuf) {
    doc.save();
    try { const S = avR * 2 * 1.4; doc.circle(M + avR, y + avR, avR).clip(); doc.image(pbuf, M + avR - S / 2, y + avR - S / 2 + avR * 0.45, { cover: [S, S], align: 'center', valign: 'center' }); drew = true; } catch { drew = false; }
    doc.restore();
  }
  if (!drew) {
    doc.circle(M + avR, y + avR, avR).fill(PDF_SURFACE);
    doc.fillColor(PDF_TEXT2).font('Helvetica-Bold').fontSize(16).text(pdfInitials(p.name), M, y + avR - 9, { width: avR * 2, align: 'center', lineBreak: false });
  }
  const tx = M + avR * 2 + 16;
  doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(24).text(p.name || 'Player', tx, y + 2, { width: CW - (tx - M), lineBreak: false, ellipsis: true });
  doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(11).text(p.line || '', tx, y + 32, { width: CW - (tx - M), lineBreak: false, ellipsis: true });
  y += avR * 2 + 20;
  // Facts
  const facts = (p.facts || []).slice(0, 4);
  if (facts.length) {
    const fw = CW / facts.length;
    facts.forEach(([l, v], i) => {
      doc.fillColor(PDF_TEXT3).font('Helvetica-Bold').fontSize(7.5).text(clean(l).toUpperCase(), M + i * fw, y, { width: fw - 8, characterSpacing: 0.8, lineBreak: false });
      doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(12).text(clean(v || '—'), M + i * fw, y + 12, { width: fw - 8, height: 15, lineBreak: false, ellipsis: true });
    });
    y += 44;
  }
  // Priorities
  if (data.priorities) {
    doc.fillColor(PDF_TEXT3).font('Helvetica-Bold').fontSize(7.5).text('WHAT MATTERS MOST', M, y, { characterSpacing: 0.8, lineBreak: false });
    doc.fillColor(PDF_TEXT2).font('Helvetica').fontSize(9.5).text(clean(data.priorities), M, y + 12, { width: CW });
    y = doc.y + 12;
  }
  doc.moveTo(M, y).lineTo(M + CW, y).lineWidth(1.5).strokeColor(PDF_GREEN).stroke();
  y += 12;
  doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(13).text('Best-fit schools', M, y, { lineBreak: false });
  y += 22;
  // Rows
  const rowH = Math.min(52, Math.floor((H - M - 40 - y) / Math.max(1, rows.length)));
  rows.forEach((r, i) => {
    const ry = y + i * rowH;
    if (i % 2 === 1) doc.rect(M, ry, CW, rowH).fill(PDF_SURFACE);
    doc.fillColor(PDF_TEXT3).font('Helvetica-Bold').fontSize(9).text(String(i + 1), M + 4, ry + rowH / 2 - 5, { width: 14, align: 'right', lineBreak: false });
    const lb = r.logo ? imgs.get(r.logo) : null;
    // White tile so dark logos (Cincinnati, Duke…) read on the dark page.
    const ls = 28, lx = M + 24, ly = ry + rowH / 2 - ls / 2;
    doc.roundedRect(lx, ly, ls, ls, 6).fill('#ffffff');
    if (lb) { try { doc.image(lb, lx + 3, ly + 3, { fit: [ls - 6, ls - 6], align: 'center', valign: 'center' }); } catch { /* skip logo */ } }
    const nx = M + 60, nw = CW - 60 - 90;
    const chips = [r.offered ? 'Offered' : ''].filter(Boolean).join(' · ');
    doc.fillColor(PDF_TEXT).font('Helvetica-Bold').fontSize(11).text(r.name || '', nx, ry + 8, { width: nw, lineBreak: false, ellipsis: true, continued: !!chips });
    if (chips) doc.fillColor(PDF_GREEN).font('Helvetica-Bold').fontSize(8).text(`   ${chips.toUpperCase()}`, { lineBreak: false });
    doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(8.5).text(clean([r.sub, ...(r.reasons || [])].filter(Boolean).join('  ·  ')), nx, ry + 24, { width: nw, height: rowH - 26, ellipsis: true });
    doc.fillColor(r.fit >= 70 ? PDF_GREEN : PDF_TEXT).font('Helvetica-Bold').fontSize(16).text(String(r.fit ?? ''), M + CW - 86, ry + 8, { width: 80, align: 'right', lineBreak: false });
    doc.fillColor(PDF_TEXT3).font('Helvetica-Bold').fontSize(7).text(String(r.tier || '').toUpperCase(), M + CW - 86, ry + 28, { width: 80, align: 'right', characterSpacing: 0.6, lineBreak: false });
  });
  doc.fillColor(PDF_TEXT3).font('Helvetica').fontSize(7.5).text(data.footnote || 'Fit combines playing-time outlook, program level, NFL development, distance from home, academics, scheme, roster building and coaching stability, weighted by the player’s priorities. A guide for conversations, not a guarantee.', M, H - M - 22, { width: CW });
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

function sendPdf(buf, filename, res) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(buf);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!TOKEN) return res.status(500).json({ error: 'BLOB_READ_WRITE_TOKEN not set' });

  // ── POST: save share ────────────────────────────────────────────────────────
  if (req.method === 'POST') {
    try {
      const body = req.body;
      if (!body) return res.status(400).json({ error: 'No data provided' });

      // Live PDF generation (no blob write): renders whatever the caller sends,
      // which is data they already have — so it needs no extra auth.
      if (body.action === 'roster-pdf') {
        const items = body.clients || [];
        const title = body.title || 'Milk & Honey Music — Client Roster';
        const pathPrefix = body.pathPrefix || '';
        const pdf = body.layout === 'detailed'
          ? await buildDetailedRosterPdf(items, title, body.logos || {}, pathPrefix)
          : await buildRosterPdf(items, title, pathPrefix);
        const suffix = body.layout === 'detailed' ? '-detailed' : '';
        return sendPdf(pdf, title.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + suffix + '.pdf', res);
      }
      if (body.action === 'client-pdf') {
        if (!body.client?.name) return res.status(400).json({ error: 'No client provided' });
        const pdf = await buildClientPdf(body.client, body.logos || {});
        const fname = body.client.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.pdf';
        return sendPdf(pdf, fname, res);
      }
      if (body.action === 'athlete-pdf') {
        if (!body.athlete?.name) return res.status(400).json({ error: 'No athlete provided' });
        const pdf = await buildAthletePdf(body.athlete);
        const fname = body.athlete.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.pdf';
        return sendPdf(pdf, fname, res);
      }
      if (body.action === 'social-pdf') {
        const pdf = await buildSocialPdf(body);
        const fname = (body.title || 'social-board').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.pdf';
        return sendPdf(pdf, fname, res);
      }
      if (body.action === 'roster-table-pdf') {
        const pdf = await buildRosterTablePdf(body);
        const fname = (body.title || 'roster').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '-roster.pdf';
        return sendPdf(pdf, fname, res);
      }
      if (body.action === 'fit-report-pdf') {
        if (!body.player?.name) return res.status(400).json({ error: 'No player provided' });
        const pdf = await buildFitReportPdf(body);
        const fname = body.player.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '-team-fit.pdf';
        return sendPdf(pdf, fname, res);
      }
      if (body.action === 'gifting-pdf') {
        const pdf = await buildGiftingPdf(body);
        const fname = (body.title || 'gifting-sheet').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.pdf';
        return sendPdf(pdf, fname, res);
      }

      const id = crypto.randomBytes(8).toString('hex');
      const filename = `share-${id}.json`;

      let payload;
      if (body.type === 'players-share') {
        // Staff only: the contact card is the signed-in agent.
        const st = require('../lib/auth').authState(req);
        if (st.configured && !st.admin) return res.status(403).json({ error: 'Log in to share players.' });
        const on = {};
        PLAYER_SECTIONS.forEach(k => { on[k] = !!(body.sections || {})[k]; });
        const athletes = (Array.isArray(body.athletes) ? body.athletes : []).slice(0, 150).filter(a => a && a.name).map(a => sanitizePlayer(a, on));
        if (!athletes.length) return res.status(400).json({ error: 'No players selected' });
        const lv = body.live && typeof body.live === 'object' && LIVE_KINDS.includes(body.live.kind) ? body.live : null;
        const live = !lv ? null : lv.kind === 'season'
          ? { kind: 'season', season: parseInt(lv.season, 10) || 0 }
          : { kind: 'names', names: (Array.isArray(lv.names) ? lv.names : []).slice(0, 150).map(n => str(n, 80)).filter(Boolean) };
        if (live && live.kind === 'season' && !live.season) return res.status(400).json({ error: 'Bad season' });
        const id = crypto.randomBytes(8).toString('hex');
        const payload = {
          id, type: 'players-share', v: live ? 3 : 2, createdAt: new Date().toISOString(),
          live, // the frozen `athletes` below is the fallback if a live resolve fails
          expiresAt: body.expiresAt && !isNaN(new Date(body.expiresAt)) ? new Date(body.expiresAt).toISOString() : null,
          audience: ['brand', 'coach', 'custom'].includes(body.audience) ? body.audience : 'custom',
          title: str(body.title, 100) || 'Milk & Honey Sports', note: str(body.note, 600),
          sections: on,
          contact: on.contact && st.user ? { name: str(st.user.name, 60), email: str(st.user.email, 80) } : null,
          athletes,
        };
        const up = await fetch(`${BLOB_API}/share-${id}.json`, {
          method: 'PUT',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-api-version': '7', 'content-type': 'application/json', 'x-add-random-suffix': '0' },
          body: JSON.stringify(payload),
        });
        if (!up.ok) throw new Error(`Blob upload failed (${up.status})`);
        return res.json({ id, url: `${APP_URL}/players/${id}` });
      }
      // Past brand partners are never shared, in any format.
      if (body.athlete) delete body.athlete.brands;
      (body.athletes || []).forEach(x => { if (x) delete x.brands; });
      if (body.type === 'individual') {
        if (!body.athlete?.name) return res.status(400).json({ error: 'No athlete provided' });
        payload = JSON.stringify({
          id,
          type: 'individual',
          createdAt: new Date().toISOString(),
          athlete:       body.athlete,
          brandName:     body.brandName     || '',
          keywords:      body.keywords      || [],
          pitch:         body.pitch         || '',
          ideas:         body.ideas         || [],
          aboutText:     body.aboutText     || '',
          secondaryPhoto: body.secondaryPhoto || null,
          brandLogo:     body.brandLogo     || null,
          theme:         body.theme         || 'dark',
          // Pitch mode + generic outreach
          pitchMode:     body.pitchMode     || 'specific',
          outreachTitle: body.outreachTitle || '',
          outreachCards: body.outreachCards || [],
          // Photo positioning
          photoX:        body.photoX        ?? 50,
          photoY:        body.photoY        ?? 50,
          photoZoom:     body.photoZoom     ?? 100,
          fontScale:     body.fontScale     ?? 1.0,
          // Section toggles
          toggles: {
            showSocials:   body.toggles?.showSocials   ?? true,
            showMusic:     body.toggles?.showMusic     ?? true,
            showInterests: body.toggles?.showInterests ?? true,
            showBrands:    body.toggles?.showBrands    ?? true,
            showPitch:     body.toggles?.showPitch     ?? true,
          },
        });
      } else if (body.type === 'roster-share') {
        // Interactive shareable roster
        const { athletes, title, expiresAt } = body;
        if (!athletes?.length) return res.status(400).json({ error: 'No athletes provided' });
        payload = JSON.stringify({
          id, type: 'roster-share',
          createdAt: new Date().toISOString(),
          expiresAt: expiresAt || null,
          title: title || 'Milk & Honey Sports — Athlete Roster',
          athletes,
        });
      } else {
        // Group roster
        const { athletes, title, showSocials, showReach, showStats, showClassOf, cardSize, theme } = body;
        if (!athletes?.length) return res.status(400).json({ error: 'No athletes provided' });
        payload = JSON.stringify({
          id, type: 'group', createdAt: new Date().toISOString(),
          title: title || 'Milk & Honey Sports — Athlete Roster',
          athletes, settings: { showSocials, showReach, showStats, showClassOf, cardSize, theme },
        });
      }

      const uploadResp = await fetch(`${BLOB_API}/${filename}`, {
        method: 'PUT',
        // Suffix-less name → the GET path can read the public URL directly
        // (simple op) instead of LIST (capped "advanced" op).
        headers: { 'authorization': `Bearer ${TOKEN}`, 'x-api-version': '7', 'content-type': 'application/json', 'x-add-random-suffix': '0' },
        body: payload,
      });

      const uploadText = await uploadResp.text();
      if (!uploadResp.ok) throw new Error(`Blob upload failed (${uploadResp.status}): ${uploadText}`);

      const url = body.type === 'roster-share'
        ? `${APP_URL}/roster/${id}`
        : `${APP_URL}/share/${id}`;
      return res.json({ id, url });
    } catch (err) {
      console.error('Share create error:', err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // ── GET: retrieve share ─────────────────────────────────────────────────────
  if (req.method === 'GET') {
    try {
      const { id } = req.query;
      if (!id) return res.status(400).json({ error: 'Missing id' });

      // New shares live at a deterministic public URL (simple op). Fall back to
      // LIST by prefix only for legacy links whose blobs carry a random suffix.
      let dataResp = BLOB_PUBLIC ? await fetch(`${BLOB_PUBLIC}/share-${id}.json`).catch(() => null) : null;
      if (!dataResp || !dataResp.ok) {
        const listParams = new URLSearchParams({ prefix: `share-${id}`, limit: '1' });
        const listResp = await fetch(`${BLOB_API}?${listParams}`, {
          headers: { 'authorization': `Bearer ${TOKEN}`, 'x-api-version': '7' },
        });
        if (!listResp.ok) return res.status(404).json({ error: 'Share not found' });

        const listData = await listResp.json();
        const blob = listData.blobs?.[0];
        if (!blob) return res.status(404).json({ error: 'Share not found or expired' });

        dataResp = await fetch(blob.url);
        if (!dataResp.ok) return res.status(404).json({ error: 'Share content unavailable' });
      }

      let data;
      try { data = await dataResp.json(); }
      catch(e) { return res.status(500).json({ error: 'Failed to parse share data' }); }
      // Expired player links stop serving their data (not just a client check).
      if (data.type === 'players-share' && data.expiresAt && new Date(data.expiresAt) < new Date()) return res.status(410).json({ error: 'expired' });
      if (data.type === 'players-share' && data.live) {
        res.setHeader('Cache-Control', 'no-store');
        try { data.athletes = await resolveLive(data.live, data.sections || {}); data.updatedAt = new Date().toISOString(); }
        catch (e) { console.error('Live share resolve failed:', e.message); data.updatedAt = data.createdAt; } // snapshot from creation
      }

      if (req.query.format === 'pdf') {
        try {
          // A single-person share downloads as the individual one-sheet, not a
          // one-card roster grid. The share payload carries the same fields the
          // one-sheet builders read; logos arrive pre-resolved as logo arrays.
          const people = data.athletes || data.clients || [];
          if (people.length === 1) {
            const p = people[0];
            const fname = String(p.name || 'share').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.pdf';
            if (['NFL', 'College', 'High School'].includes(p.level)) {
              return sendPdf(await buildAthletePdf(p), fname, res);
            }
            const logos = {};
            [...(p.proLogos || []), ...(p.pubLogos || []), ...(p.labelLogos || [])].forEach(l => {
              if (l?.name && l?.url) logos[String(l.name).toLowerCase()] = { url: l.url };
            });
            return sendPdf(await buildClientPdf(p, logos), fname, res);
          }
          // Player links download as the same roster table the builder makes
          // (live links render today's roster; the page carries the fields).
          if (data.type === 'players-share') {
            const on = data.sections || {};
            const rows = people.map(a => ({
              name: a.name, photoUrl: a.photoUrl || '', level: a.level || '', position: a.position || '',
              class: a.elig != null ? `${a.elig} yr${a.elig === 1 ? '' : 's'}` : String(a.year || ''),
              team: a.team || '', teamLogo: a.teamLogo || '', agent: '',
              reach: num(a.igFollowers) + num(a.twitterFollowers) + num(a.tiktokFollowers),
            }));
            const hasNfl = people.some(a => a.level === 'NFL'), hasAm = people.some(a => a.level !== 'NFL');
            const pdf = await buildRosterTablePdf({
              title: data.title || 'Milk & Honey Sports Roster', subtitle: '',
              teamLabel: hasNfl && hasAm ? 'Team / School' : hasNfl ? 'Team' : 'School',
              classLabel: people.some(a => a.elig != null) ? 'Elig. left' : 'Class',
              include: { position: true, class: !!on.measurables && rows.some(r => r.class), team: true, level: new Set(people.map(a => a.level)).size > 1, agent: false, reach: !!on.socials && rows.some(r => r.reach) },
              rows,
            });
            return sendPdf(pdf, String(data.title || 'roster').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') + '.pdf', res);
          }
          return await sendRosterPdf(data, res);
        }
        catch (err) { console.error('Roster PDF error:', err); return res.status(500).send('Failed to generate PDF: ' + err.message); }
      }

      return res.json(data);
    } catch (err) {
      console.error('Share fetch error:', err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};

module.exports.resolveLive = resolveLive; // live links (also used by tests)

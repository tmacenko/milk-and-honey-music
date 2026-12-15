// lib/cfbd-recruits.js — College Football Data recruiting: the 247 composite
// (rating, stars, national rank), commitment, size and hometown for ranked
// high-school recruits, published by API. The substitute for scraping 247
// while it blocks the server (since 2026-11-05). CFBD only carries the
// classes 247 has ranked (today: the senior class), and never unranked kids.
// One request per class year, cached per warm instance for an hour.
const cache = {};
async function recruitsFor(year) {
  const k = String(year);
  if (cache[k] && Date.now() - cache[k].at < 3600000) return cache[k].list;
  const key = process.env.CFBD_API_KEY;
  if (!key) throw new Error('CFBD_API_KEY not set');
  const r = await fetch(`https://api.collegefootballdata.com/recruiting/players?year=${year}&classification=HighSchool`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`CFBD ${r.status} for class ${year}`);
  const list = await r.json();
  cache[k] = { at: Date.now(), list: Array.isArray(list) ? list : [] };
  return cache[k].list;
}
const nameKey = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, '').replace(/[^a-z]/g, '');
const schoolKey = s => String(s || '').toLowerCase().replace(/\bsaint\b/g, 'st').replace(/\bmount\b/g, 'mt').replace(/\bfort\b/g, 'ft').replace(/\b(high school|hs|senior|academy|prep|preparatory|school)\b/g, '').replace(/[^a-z]/g, '');
const sameSchool = (a, b) => { const x = schoolKey(a), y = schoolKey(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };
const heightOf = (inches) => (inches > 0 ? `${Math.floor(inches / 12)}'${Math.round(inches % 12)}"` : '');
// Same shape as the 247 search candidates in api/athletes.js, minus the link.
function candidate(r) {
  return {
    source: 'cfbd', url247: '', link: '', photo: '',
    name: r.name || '', school: r.school || '', hometown: [r.city, r.stateProvince].filter(Boolean).join(', '),
    position: String(r.position || '').toUpperCase(), classYear: String(r.year || ''),
    height: heightOf(r.height), weight: r.weight ? String(Math.round(r.weight)) : '',
    stars: r.stars || 0, rating: r.rating != null ? String(r.rating) : '', natRank: r.ranking || '', committedTo: r.committedTo || '',
  };
}
const yearsFor = (classOf) => { const now = new Date().getUTCFullYear(); const cls = parseInt(String(classOf || '').replace(/\D/g, ''), 10); return cls ? [cls] : [now + 1, now, now + 2]; };
// One recruit by exact name; a shared name is settled by high school or
// hometown state, otherwise it stays manual ({ hit: null, ambiguous: true }).
async function findRecruit({ name, school, classOf, hometown }) {
  const nk = nameKey(name);
  let hits = [];
  for (const y of yearsFor(classOf)) {
    const list = await recruitsFor(y);
    hits = list.filter(r => nameKey(r.name) === nk);
    if (hits.length) break;
  }
  if (!hits.length) return { hit: null, ambiguous: false };
  if (hits.length > 1) {
    const st = String(hometown || '').split(',').pop().trim().toUpperCase();
    hits = hits.filter(r => sameSchool(r.school, school) || (st.length === 2 && r.stateProvince === st));
    if (hits.length !== 1) return { hit: null, ambiguous: true };
  }
  return { hit: candidate(hits[0]), ambiguous: false };
}
// Search-assist candidates for the add / link flows (name contains, school
// match floats up), up to six.
async function searchRecruits({ name, school, classOf }) {
  const nk = nameKey(name);
  if (nk.length < 3) return [];
  const out = [];
  for (const y of yearsFor(classOf)) {
    let list = []; try { list = await recruitsFor(y); } catch { continue; }
    list.filter(r => nameKey(r.name).includes(nk)).forEach(r => out.push(candidate(r)));
  }
  out.sort((a, b) => (nameKey(b.name) === nk ? 1 : 0) - (nameKey(a.name) === nk ? 1 : 0) || (sameSchool(b.school, school) ? 1 : 0) - (sameSchool(a.school, school) ? 1 : 0));
  return out.slice(0, 6);
}
module.exports = { recruitsFor, findRecruit, searchRecruits, heightOf };

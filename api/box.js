// api/box.js — per-person document folders backed by the company's Box.
//
// The app authenticates server-to-server as its Box service account (Client
// Credentials Grant) and keeps a simple folder tree in that account's storage:
//   Milk & Honey Portal/Sports|Music/<person>/Contracts|Marketing|Miscellaneous
// Folders are found by name and created on demand — no sheet schema changes.
// Team members see the same tree in normal Box once the service account's
// folders are shared with them (one-time collaboration invite).
//
// GET  ?person=Name&kind=sports|music[&sub=contracts|marketing|misc]
//        → { folderId, uploadTo, token, folders:{ contracts|marketing|misc:
//            { id, items:[{id,name,size,modifiedAt}] } }, loose:[files still at
//            the person's root], items:[every file] }
//          `token` is downscoped to the person's folder (upload/download/
//          preview, covers its subfolders) so the browser can push files
//          straight to upload.box.com — big files never pass through this
//          function (Vercel caps bodies ~4.5MB). `uploadTo` is the subfolder
//          id for `sub` (Miscellaneous when omitted).
// GET  ?download=fileId → { url } — a short-lived direct download link.
// POST { action:'delete', fileId } → moves the file to the Box trash.
// POST { action:'copy', fileId, person, kind, sub } → copy into that subfolder.
// POST { action:'organize', person, kind, contracts:[fileIds], marketing:[fileIds] }
//        → one-time tidy: files still loose at the person's root move into
//          Contracts / Marketing by id, everything else into Miscellaneous.
//
// GET  ?invite=email → owner-only: adds that Box user as an Editor on the
//        portal folder so it shows up in their own Box (idempotent).
//
// All calls require an admin session (company logins only).
const { authState } = require('../lib/auth');
const { seasonFor } = require('../lib/nfl-pay');
const OWNERS = String(process.env.USAGE_OWNERS || 'tyler@milkhoneyla.com').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);

const API = 'https://api.box.com/2.0';
// The folder tree lives in the COMPANY Box: Tyler created "Milk & Honey
// Portal/Sports|Music" and invited the app's service account as an Editor, so
// everything the app stores is natively visible to the team. The app walks
// (and if ever missing, creates) this path from its own root — collaborated
// folders appear there automatically.
const ROOTS = { sports: ['Milk & Honey Portal', 'Sports'], music: ['Milk & Honey Portal', 'Music'] };
// Every person's folder holds these three; new uploads always land in one.
// Contracts is split one level further by season: Contracts/2026/…
const SUBS = { contracts: 'Contracts', marketing: 'Marketing', misc: 'Miscellaneous' };
const seasonOf = (y) => /^20\d\d$/.test(String(y || '')) ? String(y) : String(seasonFor(new Date()));

// Service-account token + root folder ids, cached per warm instance.
let cachedToken = null, cachedTokenExp = 0;
const rootIds = {};

function envOk() {
  return process.env.BOX_CLIENT_ID && process.env.BOX_CLIENT_SECRET && process.env.BOX_ENTERPRISE_ID;
}

async function serviceToken() {
  if (cachedToken && Date.now() < cachedTokenExp) return cachedToken;
  const r = await fetch('https://api.box.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.BOX_CLIENT_ID,
      client_secret: process.env.BOX_CLIENT_SECRET,
      box_subject_type: 'enterprise',
      box_subject_id: process.env.BOX_ENTERPRISE_ID,
    }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error('Box auth failed: ' + (d.error_description || d.error || r.status));
  cachedToken = d.access_token;
  cachedTokenExp = Date.now() + Math.max(60, (d.expires_in || 3600) - 300) * 1000;
  return cachedToken;
}

async function boxApi(token, path, opts = {}) {
  const r = await fetch(`${API}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (r.status === 204) return {};
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Box ${path}: ${d.message || d.code || r.status}`);
  return d;
}

async function findOrCreateFolder(token, parentId, name) {
  const list = await boxApi(token, `/folders/${parentId}/items?limit=1000&fields=id,name,type`);
  const hit = (list.entries || []).find(e => e.type === 'folder' && e.name.toLowerCase() === name.toLowerCase());
  if (hit) return hit.id;
  try {
    const made = await boxApi(token, '/folders', {
      method: 'POST', body: JSON.stringify({ name, parent: { id: String(parentId) } }),
    });
    return made.id;
  } catch (e) {
    // Lost a create race — the folder exists now; find it.
    if (/item_name_in_use|409/.test(e.message)) {
      const again = await boxApi(token, `/folders/${parentId}/items?limit=1000&fields=id,name,type`);
      const h2 = (again.entries || []).find(x => x.type === 'folder' && x.name.toLowerCase() === name.toLowerCase());
      if (h2) return h2.id;
    }
    throw e;
  }
}

async function rootFor(token, kind) {
  const path = ROOTS[kind];
  if (!path) throw new Error('Bad kind');
  if (rootIds[kind]) return rootIds[kind];
  let id = '0';
  for (const name of path) id = await findOrCreateFolder(token, id, name);
  rootIds[kind] = id;
  return id;
}

const listItems = (token, folderId) => boxApi(token, `/folders/${folderId}/items?limit=1000&fields=id,name,type,size,modified_at`).then(d => d.entries || []);
const fileRows = (entries) => entries.filter(e => e.type === 'file')
  .map(e => ({ id: e.id, name: e.name, size: e.size || 0, modifiedAt: e.modified_at || '' }))
  .sort((a, b) => (b.modifiedAt || '').localeCompare(a.modifiedAt || ''));

// A person's folder plus its three subfolders (created when missing), with
// the files in each and whatever is still loose at the root.
async function personTree(token, kind, person) {
  const rootId = await rootFor(token, kind);
  const folderId = await findOrCreateFolder(token, rootId, person);
  const top = await listItems(token, folderId);
  const subIds = {};
  for (const [k, name] of Object.entries(SUBS)) {
    const hit = top.find(e => e.type === 'folder' && e.name.toLowerCase() === name.toLowerCase());
    subIds[k] = hit ? hit.id : await findOrCreateFolder(token, folderId, name);
  }
  const lists = await Promise.all(Object.values(subIds).map(id => listItems(token, id)));
  const folders = {};
  Object.keys(subIds).forEach((k, i) => { folders[k] = { id: subIds[k], items: fileRows(lists[i]) }; });
  // Contracts: files live in season folders; list those too, tagged by year.
  const yearFolders = lists[0].filter(e => e.type === 'folder' && /^20\d\d$/.test(e.name));
  const yearLists = await Promise.all(yearFolders.map(f => listItems(token, f.id)));
  folders.contracts.years = Object.fromEntries(yearFolders.map(f => [f.name, f.id]));
  folders.contracts.items = [...folders.contracts.items.map(x => ({ ...x, year: '' })), ...yearFolders.flatMap((f, i) => fileRows(yearLists[i]).map(x => ({ ...x, year: f.name })))]
    .sort((a, b) => (b.year || '').localeCompare(a.year || '') || (b.modifiedAt || '').localeCompare(a.modifiedAt || ''));
  return { folderId, folders, loose: fileRows(top) };
}
// Contracts/<season> folder id, created when missing.
async function seasonFolder(token, tree, year) {
  const y = seasonOf(year);
  return tree.folders.contracts.years[y] || (tree.folders.contracts.years[y] = await findOrCreateFolder(token, tree.folders.contracts.id, y));
}

// Exchange the service token for one that can only touch this one folder —
// safe to hand to the browser for direct uploads/downloads.
async function downscope(token, folderId) {
  const r = await fetch('https://api.box.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: token,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      scope: 'item_upload item_download item_preview',
      resource: `${API}/folders/${folderId}`,
    }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error('Box downscope failed: ' + (d.error_description || d.error || r.status));
  return d.access_token;
}

// Folder names must avoid Box-invalid characters; keep them human-readable.
const safeName = (s) => String(s || '').trim().replace(/[/\\]/g, '-').slice(0, 100);

module.exports = async (req, res) => {
  const { configured, admin, user } = authState(req);
  if (configured && !admin) return res.status(401).json({ error: 'Not authorized' });
  if (!envOk()) return res.status(501).json({ error: 'Box is not connected yet (missing BOX_* env vars).' });

  try {
    const token = await serviceToken();

    if (req.method === 'GET' && req.query.invite) {
      if (!user || !OWNERS.includes(String(user.email || '').toLowerCase())) return res.status(403).json({ error: 'Owner only' });
      const login = String(req.query.invite).trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(login)) return res.status(400).json({ error: 'Bad email' });
      const portalId = await findOrCreateFolder(token, '0', ROOTS.sports[0]);
      try {
        const c = await boxApi(token, '/collaborations', {
          method: 'POST', body: JSON.stringify({ item: { type: 'folder', id: String(portalId) }, accessible_by: { type: 'user', login }, role: 'editor' }),
        });
        return res.json({ ok: true, folder: ROOTS.sports[0], login, role: c.role, status: c.status });
      } catch (e) {
        if (/already|user_already_collaborator|409/.test(e.message)) return res.json({ ok: true, folder: ROOTS.sports[0], login, existed: true });
        throw e;
      }
    }

    // Read-only diagnostics: proves auth works and shows what the service
    // account can see at its root (collaborated folders appear there).
    if (req.method === 'GET' && req.query.probe) {
      const list = await boxApi(token, '/folders/0/items?limit=1000&fields=id,name,type');
      const out = { ok: true, rootItems: (list.entries || []).map(e => `${e.type}: ${e.name}`) };
      // ?probe=where — who owns the portal folder, where it sits in the
      // owner's Box, who it's shared with, and what's inside (troubleshooting
      // "I can't find the folder in our account").
      if (req.query.probe === 'where') {
        const me = await boxApi(token, '/users/me?fields=name,login');
        out.serviceAccount = `${me.name} <${me.login}>`;
        out.folders = [];
        for (const e of (list.entries || []).filter(x => x.type === 'folder')) {
          const f = await boxApi(token, `/folders/${e.id}?fields=id,name,owned_by,created_by,path_collection`);
          const col = await boxApi(token, `/folders/${e.id}/collaborations?fields=accessible_by,role,status`).catch(() => ({}));
          const kids = await boxApi(token, `/folders/${e.id}/items?limit=100&fields=id,name,type`);
          const sub = [];
          for (const k of (kids.entries || []).filter(x => x.type === 'folder')) {
            const n = await boxApi(token, `/folders/${k.id}/items?limit=1000&fields=name,type`);
            sub.push({ name: k.name, count: n.total_count, sample: (n.entries || []).slice(0, 5).map(x => x.name) });
          }
          out.folders.push({
            name: f.name, id: f.id,
            owner: `${f.owned_by?.name || ''} <${f.owned_by?.login || ''}>`,
            createdBy: `${f.created_by?.name || ''} <${f.created_by?.login || ''}>`,
            pathInOwnerBox: (f.path_collection?.entries || []).map(x => x.name).join(' / ') || '(top level)',
            collaborators: (col.entries || []).map(c => `${c.accessible_by?.name || ''} <${c.accessible_by?.login || ''}> ${c.role} ${c.status}`),
            subfolders: sub,
          });
        }
      }
      return res.json(out);
    }

    // ?people=sports|music → the person folders under that root (names only),
    // for the one-time organize pass.
    if (req.method === 'GET' && req.query.people) {
      const rootId = await rootFor(token, String(req.query.people));
      const items = await listItems(token, rootId);
      return res.json({ people: items.filter(e => e.type === 'folder').map(e => e.name).sort() });
    }

    // Box's hosted preview for one file — an expiring (~60 min) URL that
    // renders docs/images/video inside an iframe, no download needed.
    if (req.method === 'GET' && req.query.preview) {
      const d = await boxApi(token, `/files/${encodeURIComponent(req.query.preview)}?fields=expiring_embed_link`);
      const url = d.expiring_embed_link && d.expiring_embed_link.url;
      if (!url) return res.status(500).json({ error: 'No preview available for this file' });
      return res.json({ url });
    }

    if (req.method === 'GET' && req.query.download) {
      const r = await fetch(`${API}/files/${encodeURIComponent(req.query.download)}/content`, {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'manual',
      });
      const url = r.headers.get('location');
      if (!url) return res.status(500).json({ error: 'No download link from Box' });
      return res.json({ url });
    }

    if (req.method === 'GET') {
      const person = safeName(req.query.person);
      const kind = String(req.query.kind || 'sports');
      if (!person) return res.status(400).json({ error: 'Missing person' });
      const sub = SUBS[req.query.sub] ? req.query.sub : 'misc';
      const tree = await personTree(token, kind, person);
      const scoped = await downscope(token, tree.folderId);
      const items = [...tree.loose, ...Object.values(tree.folders).flatMap(f => f.items)]
        .sort((a, b) => (b.modifiedAt || '').localeCompare(a.modifiedAt || ''));
      const uploadTo = sub === 'contracts' ? await seasonFolder(token, tree, req.query.year) : tree.folders[sub].id;
      return res.json({ ...tree, uploadTo, items, token: scoped });
    }

    if (req.method === 'POST') {
      const { action, fileId } = req.body || {};
      if (action === 'delete' && fileId) {
        await boxApi(token, `/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
        return res.json({ success: true });
      }
      // Copy an existing file into another person's folder (multi-client brand
      // deals put a copy in every tagged player's folder).
      if (action === 'copy' && fileId && req.body.person) {
        const tree = await personTree(token, String(req.body.kind || 'sports'), safeName(req.body.person));
        const folderId = tree.folders[SUBS[req.body.sub] ? req.body.sub : 'misc'].id;
        try {
          const copied = await boxApi(token, `/files/${encodeURIComponent(fileId)}/copy`, {
            method: 'POST', body: JSON.stringify({ parent: { id: String(folderId) } }),
          });
          return res.json({ success: true, fileId: copied.id });
        } catch (e) {
          // Same name already in that folder — treat as done.
          if (/item_name_in_use|409/.test(e.message)) return res.json({ success: true, existed: true });
          throw e;
        }
      }
      if (action === 'organize' && req.body.person) {
        const tree = await personTree(token, String(req.body.kind || 'sports'), safeName(req.body.person));
        // contracts: [fileId] or [{ id, year }] — the year picks the season folder.
        const contractYear = Object.fromEntries((req.body.contracts || []).map(c => typeof c === 'object' && c ? [String(c.id), c.year] : [String(c), '']));
        const into = (id) => id in contractYear ? 'contracts' : (req.body.marketing || []).map(String).includes(id) ? 'marketing' : 'misc';
        const moved = { contracts: 0, marketing: 0, misc: 0 }, stuck = [];
        for (const f of tree.loose) {
          const k = into(f.id);
          try {
            const dest = k === 'contracts' ? await seasonFolder(token, tree, contractYear[f.id]) : tree.folders[k].id;
            await boxApi(token, `/files/${f.id}`, { method: 'PUT', body: JSON.stringify({ parent: { id: String(dest) } }) });
            moved[k]++;
          } catch (e) { stuck.push(`${f.name}: ${e.message}`); }
        }
        return res.json({ success: true, moved, stuck });
      }
      return res.status(400).json({ error: 'Unknown action' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('Box error:', err);
    return res.status(500).json({ error: err.message });
  }
};

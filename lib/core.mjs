/**
 * Oceanic Lab Workflow v2: server logic.
 * A function-by-function port of the Apps Script Code.gs (version 2). Google Sheets is replaced by
 * Postgres tables (via the `db` adapter) and Google Drive by Supabase Storage plus a `files` registry
 * (via the `files` adapter). Every rule of the original is kept: roles and access levels, status
 * locks, version checks, append-only logs, administrator deletes and restores, ID formats, PDFs.
 *
 * Differences forced by the platform (the front end is adapted to them in its api bridge):
 *  - File bytes never pass through this server. Upload functions check the request and return a
 *    one-time upload slot; the browser sends the file straight to storage.
 *  - Readers of stored files (getImage, getAssetData, getStructure, getStructureFile) return a
 *    short-lived link instead of the bytes; the browser fetches it.
 *  - "Drive links" are /f/<fileId> on this site; they open a signed link after sign-in.
 *
 * This is an R&D tracking tool, not a validated (21 CFR Part 11) ELN or LIMS.
 */
import { buildPdf, entryDoc, sheetDoc } from './pdf.mjs';

export const CONFIG = {
  ENFORCE_INDEPENDENT_REVIEW: false,
  MAX_FILE_BYTES: 20 * 1024 * 1024,
  MARVIN_URL: '',
  MARVIN_CLIENT_JS: ''
};

export const COLLECTIONS = ['entries', 'requests', 'samples', 'inventory', 'usage', 'config', 'coas', 'equipment', 'eqlog', 'glass', 'glasslog', 'sops', 'moas', 'calcs', 'routes', 'ros', 'projects', 'team', 'safety', 'ppe', 'ppelog', 'procure', 'spares', 'sparelog', 'columns', 'collog'];
const GENERIC = ['inventory', 'usage', 'config', 'coas', 'equipment', 'eqlog', 'glass', 'glasslog', 'sops', 'moas', 'calcs', 'routes', 'ros', 'projects', 'team', 'safety', 'ppe', 'ppelog', 'procure', 'spares', 'sparelog', 'columns', 'collog'];
const APPEND_ONLY = ['usage', 'eqlog', 'glasslog', 'calcs', 'ppelog', 'sparelog', 'collog'];
const ADDRESS = 'Oceanic Pharmachem Pvt. Ltd (R&D center)\nUnit No. - 11, Ground Floor,\nSteelmade Industrial Estate\nMarol Udyog Premises Co. Op. Soc. Ltd,\nAndheri (East)\nMumbai 400059';
const MAX_DOC = 49000 * 40;
export const TEST_NAMES = { HPLC: 'HPLC assay', LCMS: 'LCMS', GCMS: 'GCMS', NMR: '1H NMR', KF: 'Moisture by KF (volumetric)', KFC: 'Moisture by KF coulometer', ICPMS: 'Elemental impurities by ICP-MS', MP: 'Melting point', BP: 'Boiling point' };
const DELETABLE = ['entries', 'requests', 'samples', 'inventory', 'usage', 'coas', 'equipment', 'eqlog', 'glass', 'glasslog', 'sops', 'moas', 'calcs', 'routes', 'ros', 'projects', 'team', 'safety', 'ppe', 'ppelog', 'procure', 'spares', 'sparelog', 'columns', 'collog'];
const ACC_COLL = { inventory: 'inventory', usage: 'inventory', coas: 'coa', equipment: 'equipment', eqlog: 'equipment', glass: 'glassware', glasslog: 'glassware',
  sops: 'sops', moas: 'ard', routes: 'crd', ros: 'crd', projects: 'projects', team: 'team', safety: 'safety', ppe: 'ppe', ppelog: 'ppe', procure: 'procure', spares: 'equipment', sparelog: 'equipment', columns: 'equipment', collog: 'equipment' };
const ACC_NAMES = { projects: 'Projects', eln: 'ELN entries', requests: 'Sample requests', lims: 'LIMS', sheets: 'Sample sheets', inventory: 'Chemical inventory', procure: 'Chemical procurement',
  coa: 'Certificates (COA)', sops: 'SOPs', ard: 'ARD methods and assays', crd: 'CRD routes and reagents', equipment: 'Equipment', glassware: 'Glassware', team: 'Team members', safety: 'Safety', ppe: 'PPE inventory' };
const STRUCT_EXT = { cdx: 'chemical/x-cdx', cdxml: 'chemical/x-cdxml', mol: 'chemical/x-mdl-molfile', sdf: 'chemical/x-mdl-sdfile', sd: 'chemical/x-mdl-sdfile', rxn: 'chemical/x-mdl-rxnfile',
  rdf: 'chemical/x-mdl-rdfile', mrv: 'chemical/x-mrv', ket: 'application/json', skc: 'chemical/x-mdl-isis', smi: 'chemical/x-daylight-smiles', smiles: 'chemical/x-daylight-smiles',
  cml: 'chemical/x-cml', inchi: 'chemical/x-inchi', jdx: 'chemical/x-jcamp-dx', dx: 'chemical/x-jcamp-dx' };
const ORIG_EXT = { pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  tif: 'image/tiff', tiff: 'image/tiff', txt: 'text/plain', rtf: 'application/rtf', odt: 'application/vnd.oasis.opendocument.text' };

export class UserError extends Error {}
const fail = (m) => { throw new UserError(m); };
const nowIso = () => new Date().toISOString();
const text_ = (v, max) => String(v == null ? '' : v).slice(0, max || 2000);
const okId = (id) => /^[\w-]{10,}$/.test(id || '');
const safeName = (name) => String(name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 150);
// storage keys: keep the folder layout, but only safe characters
const keySeg = (s) => String(s || 'x').replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'x';
const yearOf = (start) => { const y = String(start || '').slice(0, 4); return /^\d{4}$/.test(y) ? y : String(new Date().getFullYear()); };
const newFileId = () => 'f' + Date.now().toString(36) + Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => (b % 36).toString(36)).join('');

export function nextId(prefix, ids) {
  const start = prefix + '-' + new Date().getFullYear() + '-';
  let max = 0;
  ids.forEach((id) => {
    if (String(id).indexOf(start) === 0) {
      const n = parseInt(String(id).slice(start.length, start.length + 4), 10);
      if (n > max) max = n;
    }
  });
  return start + ('000' + (max + 1)).slice(-4);
}

export function calc(e) {
  const rows = (e.reagents || []).map((r) => {
    const mass = parseFloat(r.mass), mw = parseFloat(r.mw);
    let as = parseFloat(r.assay);
    if (!(as > 0 && as <= 100)) as = 100;
    const vol = parseFloat(r.vol), molar = parseFloat(r.molar);
    if (vol > 0 && molar > 0) return vol * molar;
    return mass >= 0 && mw > 0 ? mass * as / 100 / mw * 1000 : null;
  });
  const lim = rows[e.limiting || 0];
  const pm = parseFloat(e.productMw), act = parseFloat(e.actualYield);
  const theo = lim && pm > 0 ? lim * pm / 1000 : null;
  return { rows, lim, theo, pct: theo && act >= 0 ? act / theo * 100 : null };
}
const testDone = (t) => !!(t.result && t.outcome && t.outcome !== 'Pending');
export function sampleStatus(s) {
  if (s.reportIssued) return 'Report issued';
  if (s.approved) return 'Approved';
  const keys = Object.keys(s.tests || {});
  const done = keys.filter((k) => testDone(s.tests[k])).length;
  if (keys.length && done === keys.length) return 'Ready for review';
  return done ? 'In testing' : 'Registered';
}
function summaryOf(name, doc) {
  if (name === 'entries') return doc.title || '';
  if (name === 'inventory' || name === 'equipment') return [doc.name, doc.cas || doc.type, doc.lot || doc.serial].filter(Boolean).map(String).join(', ');
  if (name === 'glass') return [doc.capacity, doc.item].filter(Boolean).map(String).join(' ');
  if (name === 'config') return 'App settings';
  if (name === 'projects') return [doc.name, doc.code].filter(Boolean).map(String).join(', ');
  if (name === 'routes') return [doc.target, doc.cas].filter(Boolean).map(String).join(', ');
  if (name === 'calcs') return [doc.title, doc.ref, doc.summary].filter(Boolean).map(String).join(', ');
  if (name === 'sops' || name === 'moas' || name === 'ros') return [doc.title, 'v' + (doc.ver || 1)].filter(Boolean).map(String).join(', ');
  if (APPEND_ONLY.indexOf(name) >= 0) return [doc.container || doc.equipment || doc.glass, doc.type || doc.kind, doc.amount || doc.change || doc.result].filter(Boolean).map(String).join(', ');
  return [doc.product, doc.batch].filter(Boolean).map(String).join(', ');
}
function cleanTest(t) {
  const c = {};
  ['method', 'instrument', 'result', 'limit', 'outcome', 'link', 'fileName', 'factor', 'from', 'to', 'bp', 'pressure', 'punit'].forEach((f) => { if (t[f] !== undefined) c[f] = text_(t[f], 500); });
  ['method', 'instrument', 'result', 'limit', 'link', 'fileName'].forEach((f) => { if (c[f] === undefined) c[f] = ''; });
  if (!c.outcome) c.outcome = 'Pending';
  c.fileId = okId(t.fileId) ? t.fileId : '';
  if (Array.isArray(t.reps)) c.reps = t.reps.slice(0, 10).map((r) => ({ w: text_(r.w, 30), v: text_(r.v, 30), ug: text_(r.ug, 30) }));
  if (Array.isArray(t.files)) c.files = t.files.slice(0, 40).map((f) => ({
    id: text_(f.id, 40), name: text_(f.name, 200), mime: ['application/pdf', 'image/png', 'image/jpeg'].indexOf(f.mime) >= 0 ? f.mime : 'application/pdf',
    caption: text_(f.caption, 200), ref: okId(f.ref) ? f.ref : '', previews: (Array.isArray(f.previews) ? f.previews : []).filter(okId).slice(0, 10), pages: Number(f.pages) || 0, at: text_(f.at, 40)
  })).filter((f) => f.ref);
  if (Array.isArray(t.elements)) c.elements = t.elements.slice(0, 80).map((r) => ({ el: text_(r.el, 10), iso: text_(r.iso, 10), limit: text_(r.limit, 30), result: text_(r.result, 40) }));
  return c;
}

/**
 * db adapter:   list(coll) -> [{id, doc}]; get(coll,id) -> {id,doc}|null;
 *               insert(coll,row) (throws {conflict:true} on duplicate); update(coll,id,prevVersion,row) -> bool;
 *               audit(entry); reserve(coll,id,heldMs) -> bool; heldIds(coll) -> [id];
 *               litGet(cas,maxAgeMs) -> data|null; litPut(cas,data);
 *               fileAdd(row); fileGet(id) -> row|null
 * files adapter: signedUpload(path) -> {token}; signedUrl(path, seconds, downloadName?) -> url; copy(from,to);
 *               put(path, bytes, mime); download(path) -> Uint8Array
 */
export function makeApi({ db, files, user, origin, config = {}, fetchJson }) {
  const cfg = { ...CONFIG, ...config };
  const me = { email: String(user.email || '').toLowerCase(), name: String(user.email || '').toLowerCase().split('@')[0] };
  if (!me.email) fail('Sign in to use this app.');
  const bucket = cfg.bucket || 'lab-files';
  const fileLink = (id) => (origin || '') + '/f/' + encodeURIComponent(id);

  /* ---------- storage, with a per-request read cache ---------- */
  const mem = {};
  async function readAll(name) {
    if (COLLECTIONS.indexOf(name) < 0) fail('Unknown record type.');
    if (!mem[name]) {
      const out = {};
      (await db.list(name)).forEach((r) => { out[r.id] = r.doc; });
      mem[name] = out;
    }
    return mem[name];
  }
  const clone = (o) => JSON.parse(JSON.stringify(o));
  async function getDoc(name, id, allowDeleted) {
    const doc = (await readAll(name))[id];
    if (!doc) fail(id + ' was not found.');
    if (doc.deleted && !allowDeleted) fail(id + ' was deleted by an administrator.');
    return clone(doc);
  }
  async function writeDoc(name, doc) {
    const prev = Number(doc.version) || 0;
    doc.version = prev + 1;
    const json = JSON.stringify(doc);
    if (json.length > MAX_DOC) fail('This record is too large to save. Shorten the text or remove some drawings.');
    const status = name === 'samples' ? sampleStatus(doc) : (doc.status || (doc.disposed || doc.retired ? 'Retired' : ''));
    const row = { id: String(doc.id), summary: summaryOf(name, doc).slice(0, 500), status: String(status || ''), version: doc.version, updated_at: nowIso(), updated_by: me.email, doc };
    let saved = false;
    if (prev > 0) saved = await db.update(name, row.id, prev, row);
    if (!saved) {
      const exists = await db.get(name, row.id);
      if (exists) { doc.version = prev; fail('Someone else changed this record. Reload it and enter your change again.'); }
      try { await db.insert(name, row); }
      catch (e) { doc.version = prev; if (e && e.conflict) fail('Someone else changed this record. Reload it and enter your change again.'); throw e; }
    }
    await db.audit({ collection: name, record_id: row.id, version: doc.version,
      action: doc.history && doc.history.length ? String(doc.history[doc.history.length - 1].action || '') : (APPEND_ONLY.indexOf(name) >= 0 ? 'Log line added' : 'Saved'),
      by_email: me.email, at: nowIso(), snapshot: doc });
    if (mem[name]) mem[name][row.id] = clone(doc);
    return doc;
  }
  const checkVersion = (cur, incoming) => {
    if (Number(incoming.version) !== Number(cur.version)) fail('Someone else changed this record. Reload it and enter your change again.');
  };
  const log = (doc, action) => { doc.history = (doc.history || []).concat([{ at: nowIso(), by: me.name, email: me.email, action }]); };
  const didBy = (doc, action, email) => (doc.history || []).some((h) => h.action === action && h.email === email);
  const requireOtherPerson = (doc, action) => { if (cfg.ENFORCE_INDEPENDENT_REVIEW && didBy(doc, action, me.email)) fail('A different person must do this step.'); };

  /* ---------- settings and access by role ---------- */
  const settings = async () => (await readAll('config')).settings || {};
  const access = async () => (await readAll('config')).access || {};
  async function level(mod, email) {
    const a = await access();
    if (!a.enforce) return 3;
    if (((await settings()).admins || []).indexOf(email) >= 0) return 3;
    if (mod === 'admin') return 0;
    const u = (a.users || []).filter((x) => x.id === email && x.active !== false)[0];
    const role = u ? u.role : (a.defRole || ''), p = (a.roles || {})[role];
    if (!p) return 0;
    if (mod === 'home') return 1;
    return Number(p[mod]) || 0;
  }
  async function need(mod, n) {
    const l = await level(mod, me.email);
    if (l < n) fail('Your role allows ' + ['no access to', 'only viewing', 'editing but not approving in', 'approving in'][l] + ' ' + (ACC_NAMES[mod] || mod) + '. Ask an administrator if you need more access.');
  }
  async function needAnyEdit() {
    for (const m of Object.keys(ACC_NAMES)) if (await level(m, me.email) >= 2) return;
    fail('Your role is view-only.');
  }
  async function requireAdmin() {
    if (((await settings()).admins || []).indexOf(me.email) < 0) fail('Only an administrator can do this.');
  }
  async function testCodes() {
    const t = (await settings()).tests;
    let codes = Object.keys(TEST_NAMES);
    (t || []).forEach((x) => { if (x && x.code && codes.indexOf(x.code) < 0) codes.push(x.code); });
    if (t && t.length) codes = codes.filter((c) => { const f = t.filter((x) => x.code === c)[0]; return !f || f.enabled !== false; });
    return codes;
  }
  async function testName(k) {
    const f = ((await settings()).tests || []).filter((x) => x.code === k)[0];
    return (f && f.name) || TEST_NAMES[k] || k;
  }
  async function addressLines() {
    return String((((await settings()).coa || {}).address) || ADDRESS).split(/\r?\n/).filter(Boolean);
  }

  /* insert a brand-new record, rebuilding its ID if two people created one at the same moment */
  async function createNew(name, build) {
    for (let attempt = 0; attempt < 6; attempt++) {
      delete mem[name];
      const doc = await build();
      try { return await writeDoc(name, doc); }
      catch (e) { if (!(e instanceof UserError) || attempt === 5) throw e; }
    }
  }

  /* ---------- reading ---------- */
  async function getState() {
    await Promise.all(COLLECTIONS.map((c) => readAll(c)));
    const hide = async (mod, coll) => (await level(mod, me.email) > 0 ? mem[coll] : {});
    const out = { me, independentReview: cfg.ENFORCE_INDEPENDENT_REVIEW,
      marvin: cfg.MARVIN_URL ? { url: cfg.MARVIN_URL, script: cfg.MARVIN_CLIENT_JS || cfg.MARVIN_URL + 'js/client/client.js' } : null };
    for (const c of COLLECTIONS) out[c] = mem[c];
    out.projects = await hide('projects', 'projects');
    out.team = await hide('team', 'team'); out.safety = await hide('safety', 'safety');
    out.ppe = await hide('ppe', 'ppe'); out.ppelog = await hide('ppe', 'ppelog'); out.procure = await hide('procure', 'procure');
    return JSON.stringify(out);
  }

  /* ---------- ELN entries ---------- */
  async function liveEntry(id) {
    const cur = await getDoc('entries', id);
    if (cur.deleted) fail(cur.id + ' was deleted by an administrator.');
    return cur;
  }
  async function createEntry() {
    await need('eln', 2);
    const doc = await createNew('entries', async () => {
      const d = {
        id: nextId('CHEM', Object.keys(await readAll('entries'))), title: '', project: '', chemist: me.name, start: '',
        objective: '', safety: '', drive: '',
        compounds: [{ name: '', role: '', smiles: '' }],
        reagents: [{ material: '', mw: '', mass: '', lot: '' }], limiting: 0,
        steps: [{ time: '', step: '', temp: '', obs: '' }],
        product: '', batch: '', productMw: '', actualYield: '', status: 'Draft', checks: [], history: []
      };
      log(d, 'Entry created');
      return d;
    });
    return JSON.stringify(doc);
  }
  function mergeEntry(cur, d) {
    ['title', 'project', 'chemist', 'start', 'product', 'batch', 'productMw', 'actualYield', 'drive', 'schemeFileId', 'mrvFileId'].forEach((k) => { cur[k] = text_(d[k], 500); });
    cur.reactionSmiles = text_(d.reactionSmiles, 4000);
    cur.reactionJme = text_(d.reactionJme, 20000);
    cur.reactionMol = text_(d.reactionMol, 60000);
    cur.reactionSvg = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(d.reactionSvg || '') ? String(d.reactionSvg).slice(0, 40000) : '';
    cur.extra = {};
    Object.keys(d.extra || {}).slice(0, 30).forEach((k) => { cur.extra[text_(k, 40)] = text_(d.extra[k], 500); });
    cur.objective = text_(d.objective);
    cur.safety = text_(d.safety);
    cur.conclusion = text_(d.conclusion, 4000);
    cur.compounds = Array.isArray(d.compounds) ? d.compounds : [];
    cur.reagents = Array.isArray(d.reagents) ? d.reagents : [];
    cur.steps = (Array.isArray(d.steps) ? d.steps : []).slice(0, 200).map((x) => {
      const o = {};
      ['type', 'time', 'dur', 'temp', 'ipcMethod', 'ipcResult', 'ipcOut', 'devNote'].forEach((k) => { o[k] = text_(x && x[k], 300); });
      o.step = text_(x && x.step, 4000); o.obs = text_(x && x.obs, 4000); o.dev = !!(x && x.dev);
      return o;
    });
    cur.limiting = Number(d.limiting) || 0;
    cur.checks = Array.isArray(d.checks) ? d.checks : [];
    cur.reports = (Array.isArray(d.reports) ? d.reports : []).slice(0, 60).map((f) => ({
      id: text_(f.id, 40), name: text_(f.name, 200), mime: ['application/pdf', 'image/png', 'image/jpeg'].indexOf(f.mime) >= 0 ? f.mime : 'application/pdf', tech: text_(f.tech, 40),
      caption: text_(f.caption, 200), ref: okId(f.ref) ? f.ref : '', previews: (Array.isArray(f.previews) ? f.previews : []).filter(okId).slice(0, 10), pages: Number(f.pages) || 0, at: text_(f.at, 40)
    })).filter((f) => f.ref);
  }
  async function saveEntry(json) {
    await need('eln', 2);
    const d = JSON.parse(json), cur = await liveEntry(d.id);
    if (cur.status !== 'Draft') fail('This entry is locked. Reopen it to make changes.');
    checkVersion(cur, d);
    mergeEntry(cur, d);
    log(cur, 'Entry saved');
    return JSON.stringify(await writeDoc('entries', cur));
  }
  async function submitEntry(json) {
    await need('eln', 2);
    const d = JSON.parse(json), cur = await liveEntry(d.id);
    if (cur.status !== 'Draft') fail('This entry has already been submitted.');
    checkVersion(cur, d);
    mergeEntry(cur, d);
    const missing = [];
    if (!cur.title) missing.push('title');
    if (!cur.chemist) missing.push('chemist');
    if (calc(cur).rows.filter((x) => x !== null).length === 0) missing.push('one reagent with MW and mass');
    const nChecks = ((await settings()).checks || []).length || 4;
    for (let ci = 0; ci < nChecks; ci++) if (!cur.checks[ci]) { missing.push('all the checks'); break; }
    if (missing.length) fail('Add before submitting: ' + missing.join(', ') + '.');
    cur.status = 'Submitted';
    log(cur, 'Submitted for review');
    return JSON.stringify(await writeDoc('entries', cur));
  }
  async function signEntry(id) {
    await need('eln', 3);
    const cur = await liveEntry(id);
    if (cur.status !== 'Submitted') fail('Only a submitted entry can be signed.');
    requireOtherPerson(cur, 'Submitted for review');
    cur.status = 'Signed';
    log(cur, 'Signed by reviewer');
    const fid = await savePdf(['LAB-Records', 'Chemistry', yearOf(cur.start)], cur.id + '.pdf', await entryDoc(cur, calc(cur), pdfCtx()), 'entry', cur.id);
    cur.pdfUrl = fileLink(fid);
    return JSON.stringify(await writeDoc('entries', cur));
  }
  async function reopenEntry(id, reason) {
    await need('eln', 3);
    const cur = await liveEntry(id), why = text_(reason, 300).trim();
    if (cur.status !== 'Submitted') fail('Only a submitted entry can be reopened.');
    if (!why) fail('Add the reason for reopening.');
    cur.status = 'Draft';
    cur.checks = [];
    log(cur, 'Reopened: ' + why);
    return JSON.stringify(await writeDoc('entries', cur));
  }
  async function deleteEntry(id, reason) {
    await requireAdmin();
    const cur = await getDoc('entries', id, true), why = text_(reason, 300).trim();
    if (cur.deleted) fail('This experiment is already deleted.');
    if (!why) fail('Add the reason for deleting.');
    Object.assign(cur, { deleted: true, deletedAt: nowIso(), deletedBy: me.email, deleteReason: why });
    log(cur, 'Deleted by administrator: ' + why);
    return JSON.stringify(await writeDoc('entries', cur));
  }
  async function restoreEntry(id) {
    await requireAdmin();
    const cur = await getDoc('entries', id, true);
    if (!cur.deleted) fail('This experiment is not deleted.');
    delete cur.deleted; delete cur.deletedAt; delete cur.deletedBy; delete cur.deleteReason;
    log(cur, 'Restored by administrator');
    return JSON.stringify(await writeDoc('entries', cur));
  }
  async function inBatches(items, fn, size = 15) {
    const out = [];
    for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
    return out;
  }
  async function deleteDocs(name, idsJson, reason) {
    if (DELETABLE.indexOf(name) < 0) fail('Those records cannot be deleted.');
    await requireAdmin();
    const ids = JSON.parse(idsJson) || [], why = text_(reason, 300).trim(), all = await readAll(name);
    if (!why) fail('Add the reason for deleting.');
    if (ids.length > 500) fail('Delete at most 500 records at a time.');
    const todo = ids.filter((id) => all[id] && !all[id].deleted).map((id) => clone(all[id]));
    const out = await inBatches(todo, (cur) => {
      Object.assign(cur, { deleted: true, deletedAt: nowIso(), deletedBy: me.email, deleteReason: why });
      log(cur, 'Deleted by administrator: ' + why);
      return writeDoc(name, cur);
    });
    return JSON.stringify(out);
  }
  async function restoreDocs(name, idsJson) {
    if (DELETABLE.indexOf(name) < 0) fail('Those records cannot be restored.');
    await requireAdmin();
    const ids = JSON.parse(idsJson) || [], all = await readAll(name);
    const todo = ids.filter((id) => all[id] && all[id].deleted).map((id) => clone(all[id]));
    const out = await inBatches(todo, (cur) => {
      delete cur.deleted; delete cur.deletedAt; delete cur.deletedBy; delete cur.deleteReason;
      log(cur, 'Restored by administrator');
      return writeDoc(name, cur);
    });
    return JSON.stringify(out);
  }

  /* ---------- sample requests and LIMS ---------- */
  async function createRequest(json) {
    await need('requests', 2);
    const d = JSON.parse(json), entry = await liveEntry(d.entryId);
    if (entry.status === 'Draft') fail('Submit the ELN entry before requesting analysis.');
    const known = await testCodes();
    const tests = (Array.isArray(d.tests) ? d.tests : []).filter((t) => known.indexOf(t) >= 0);
    if (!tests.length) fail('Choose at least one test.');
    if (!d.quantity) fail('Add the quantity.');
    const doc = await createNew('requests', async () => {
      const all = await readAll('requests');
      const count = Object.keys(all).filter((k) => all[k].entryId === entry.id).length;
      const r = {
        id: nextId('SR', Object.keys(all)), entryId: entry.id,
        sampleId: entry.id + '-S' + ('0' + (count + 1)).slice(-2),
        product: entry.product || entry.title, batch: entry.batch || '',
        quantity: text_(d.quantity, 100), storage: text_(d.storage, 200), tests,
        status: 'Requested', history: []
      };
      log(r, 'Request submitted');
      return r;
    });
    return JSON.stringify(doc);
  }
  async function receiveSample(requestId, condition, testsJson) {
    await need('lims', 2);
    const r = await getDoc('requests', requestId);
    if (r.status !== 'Requested') fail('This sample has already been received.');
    const given = testsJson ? JSON.parse(testsJson) : {};
    const s = await createNew('samples', async () => {
      const samples = await readAll('samples');
      const anaIds = Object.keys(samples).map((k) => samples[k].anaEntry);
      const tests = {};
      r.tests.forEach((t) => { tests[t] = cleanTest(given[t] || {}); tests[t].outcome = 'Pending'; tests[t].result = tests[t].result || ''; });
      const doc = { id: r.sampleId, requestId: r.id, entryId: r.entryId, product: r.product, batch: r.batch,
        anaEntry: nextId('ANA', anaIds), condition: text_(condition, 100), tests, approved: false, reportIssued: false, history: [] };
      log(doc, 'Sample received');
      return doc;
    });
    r.status = 'Received';
    log(r, 'Sample received');
    try { await writeDoc('requests', r); }
    catch (e) { await db.remove('samples', s.id); throw e; }
    return s.id;
  }
  async function saveSample(json) {
    await need('lims', 2);
    const d = JSON.parse(json), cur = await getDoc('samples', d.id);
    if (cur.approved) fail('These results are approved and locked.');
    checkVersion(cur, d);
    Object.keys(cur.tests).forEach((k) => { cur.tests[k] = cleanTest((d.tests || {})[k] || {}); });
    log(cur, 'Results saved');
    return JSON.stringify(await writeDoc('samples', cur));
  }
  async function approveSample(id) {
    await need('lims', 3);
    const cur = await getDoc('samples', id);
    if (sampleStatus(cur) !== 'Ready for review') fail('Complete every test before approving.');
    requireOtherPerson(cur, 'Results saved');
    cur.approved = true;
    log(cur, 'Results approved');
    return JSON.stringify(await writeDoc('samples', cur));
  }
  async function issueReport(id) {
    await need('lims', 3);
    const cur = await getDoc('samples', id);
    if (!cur.approved) fail('Approve the results before issuing the report.');
    if (cur.reportIssued) fail('The report has already been issued.');
    const entry = (await readAll('entries'))[cur.entryId] || null;
    const year = String(cur.anaEntry || '').slice(4, 8) || String(new Date().getFullYear());
    cur.reportIssued = true;
    log(cur, 'Report issued');
    const path = ['LAB-Records', 'Analytical', year];
    const names = {};
    for (const k of Object.keys(cur.tests)) names[k] = await testName(k);
    const fid = await savePdf(path, 'Sample_sheet_' + cur.id + '.pdf', await sheetDoc(cur, entry, entry ? calc(entry) : {}, names, pdfCtx()), 'sheet', cur.id);
    cur.sheetPdfUrl = fileLink(fid);
    for (const k of Object.keys(cur.tests)) {
      const t = cur.tests[k];
      const refs = [];
      if (t.fileId) refs.push([t.fileId, t.fileName || (cur.id + '_' + k + '.pdf')]);
      (t.files || []).forEach((f) => refs.push([f.ref, cur.id + '_' + k + '_' + f.name]));
      for (const [ref, nm] of refs) {
        try {
          const src = await db.fileGet(ref);
          if (src) await files.copy(src.path, path.map(keySeg).join('/') + '/' + Date.now().toString(36) + '_' + keySeg(nm));
        } catch (x) { /* a missing copy does not stop the report, as in the original */ }
      }
    }
    return JSON.stringify(await writeDoc('samples', cur));
  }

  /* ---------- files ---------- */
  /** Registers a new file and returns its upload slot. */
  async function newSlot(folder, name, mime, size, kind, ownerId) {
    if (!(Number(size) >= 0)) fail('The file size is missing.');
    if (Number(size) > cfg.MAX_FILE_BYTES) fail('That file is over 20 MB. Choose a smaller one.');
    const id = newFileId(), fname = safeName(name);
    const path = folder.map(keySeg).join('/') + '/' + id + '_' + keySeg(fname);
    await db.fileAdd({ id, path, name: fname, mime, size: Number(size) || 0, kind, owner_id: String(ownerId || ''), created_by: me.email, created_at: nowIso() });
    const slot = await files.signedUpload(path);
    return { id, name: fname, path, token: slot.token, mime };
  }
  /** Step 1 of every upload. `fn` is the original function name; `json` its arguments without the bytes.
   *  Returns the original function's result plus the upload slots the browser must fill. */
  async function prepareUpload(fn, json) {
    const d = JSON.parse(json || '{}');
    if (fn === 'uploadFile') {
      await needAnyEdit();
      const allowed = d.kind === 'scheme' ? ['image/png', 'image/jpeg'] : d.kind === 'data' ? ['application/pdf', 'image/png', 'image/jpeg'] : ['application/pdf'];
      if (allowed.indexOf(d.mime) < 0) fail('That file type is not accepted.');
      let path;
      if (d.kind === 'scheme') {
        const e = await liveEntry(d.ownerId);
        path = ['LAB-Working', 'Chemistry', yearOf(d.start || e.start), safeName(d.project || e.project || 'No project'), e.id];
      } else if (d.kind === 'data' && !(await readAll('samples'))[d.ownerId] && (await readAll('entries'))[d.ownerId]) {
        await need('eln', 2);
        const en = await liveEntry(d.ownerId);
        if (en.status !== 'Draft') fail('This entry is locked. Reopen it to attach reports.');
        path = ['LAB-Working', 'Chemistry', yearOf(en.start), safeName(en.project || 'No project'), en.id, 'Analytical reports'];
      } else {
        const s = await getDoc('samples', d.ownerId);
        path = ['LAB-Working', 'Analytical', String(s.anaEntry || '').slice(4, 8), 'Characterization', s.anaEntry, 'Raw data'];
      }
      const slot = await newSlot(path, d.name, d.mime, d.size, 'upload', d.ownerId);
      return JSON.stringify({ bucket, slots: { data: slot }, result: JSON.stringify({ fileId: slot.id, fileName: slot.name }) });
    }
    if (fn === 'uploadAsset') {
      await needAnyEdit();
      if (['application/pdf', 'image/png', 'image/jpeg'].indexOf(d.mime) < 0) fail('That file type is not accepted.');
      const year = String(new Date().getFullYear());
      const path = d.kind === 'coa' ? ['LAB-Records', 'COA', year]
        : d.kind === 'eqcert' ? ['LAB-Records', 'Equipment', safeName(d.ownerId || 'Unsorted')]
        : d.kind === 'safety' ? ['LAB-Records', 'Safety', safeName(d.ownerId || 'Unsorted')]
        : d.kind === 'procure' ? ['LAB-Records', 'Procurement', safeName(d.ownerId || 'Unsorted')]
        : d.kind === 'column' ? ['LAB-Records', 'Columns', safeName(d.ownerId || 'Unsorted')]
        : ['LAB-Working', 'Uploads', year];
      const slot = await newSlot(path, d.name, d.mime, d.size, 'asset', d.ownerId);
      return JSON.stringify({ bucket, slots: { data: slot }, result: JSON.stringify({ id: slot.id, url: fileLink(slot.id) }) });
    }
    if (fn === 'uploadStructure') {
      await need('crd', 2);
      const ext = (String(d.name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '', orig = d.folder === 'orig';
      const types = orig ? ORIG_EXT : STRUCT_EXT;
      if (!types[ext]) fail(orig ? 'Attach a PDF, Word, Excel or image file.' : 'That is not a structure file this app accepts.');
      const doc = (await readAll('ros'))[d.ownerId];
      if (!doc) fail('Save the route of synthesis first.');
      if (doc.status !== 'Draft') fail('This document is not a draft, so files cannot be added.');
      const slot = await newSlot(['LAB-Records', 'Routes of synthesis', safeName(doc.id), orig ? 'Original documents' : 'Structure files'], d.name, types[ext], d.size, 'structure', doc.id);
      return JSON.stringify({ bucket, slots: { data: slot }, result: JSON.stringify({ fileId: slot.id, fileName: slot.name }) });
    }
    if (fn === 'saveStructure') {
      await needAnyEdit();
      const e = await liveEntry(d.entryId);
      if (e.status !== 'Draft') fail('This entry is locked. Reopen it to change the drawing.');
      if (!(Number(d.mrvSize) > 0) || Number(d.mrvSize) > 5 * 1024 * 1024) fail('The drawing is empty or too large to save.');
      if (Number(d.pngSize) > cfg.MAX_FILE_BYTES) fail('The drawing image is too large.');
      const path = ['LAB-Working', 'Chemistry', yearOf(d.start || e.start), safeName(d.project || e.project || 'No project'), e.id];
      const mrv = await newSlot(path, e.id + '_reaction.mrv', 'chemical/x-mrv', d.mrvSize, 'drawing', e.id);
      const png = await newSlot(path, e.id + '_reaction.png', 'image/png', d.pngSize, 'drawing', e.id);
      return JSON.stringify({ bucket, slots: { mrv, png }, result: JSON.stringify({ mrvFileId: mrv.id, schemeFileId: png.id }) });
    }
    fail('Unknown upload.');
  }

  const signed = async (row, downloadName) => files.signedUrl(row.path, 3600, downloadName);
  async function fileRow(id) {
    if (!okId(String(id || ''))) fail('Not found.');
    const row = await db.fileGet(String(id));
    if (!row) fail('Not found.');
    return row;
  }
  /** Link to any lab file (the original's Drive folder was viewable by everyone in the company). */
  async function fileUrl(id) {
    const row = await fileRow(id);
    return signed(row);
  }
  /** Saved Marvin drawing (MRV text). The browser fetches the link. */
  async function getStructure(fileId) {
    const row = await fileRow(fileId);
    if (!/_reaction\.mrv$/.test(row.name)) fail('Drawing not found.');
    return JSON.stringify({ url: await signed(row) });
  }
  /** An entry's reaction image. Only images used by an entry, or named as a drawing, are served. */
  async function getImage(fileId) {
    const entries = await readAll('entries');
    const known = Object.keys(entries).some((k) => entries[k].schemeFileId === fileId);
    let row = null;
    try { row = await fileRow(fileId); } catch (x) { /* not found */ }
    if (!row || (!known && !/_reaction\.png$/.test(row.name))) fail('Image not found.');
    return signed(row);
  }
  /** Picture of a report page or screenshot. Only files attached to a sample or an ELN entry are served. */
  async function getAssetData(id) {
    if (!okId(String(id || ''))) fail('Not found.');
    const all = await readAll('samples');
    let known = Object.keys(all).some((sid) => Object.keys(all[sid].tests || {}).some((k) => (all[sid].tests[k].files || []).some((f) => f.ref === id || (f.previews || []).indexOf(id) >= 0)));
    if (!known) {
      const ents = await readAll('entries');
      known = Object.keys(ents).some((eid) => (ents[eid].reports || []).some((f) => f.ref === id || (f.previews || []).indexOf(id) >= 0));
    }
    if (!known) fail('Not found.');
    const row = await fileRow(id);
    if (['image/png', 'image/jpeg'].indexOf(row.mime) < 0) fail('Not an image.');
    if (row.size > 8 * 1024 * 1024) fail('The picture is too large to show.');
    return JSON.stringify({ mime: row.mime, url: await signed(row) });
  }
  /** Only files attached to a route-of-synthesis document (its stages or its original documents) are served. */
  async function getStructureFile(id) {
    await need('crd', 1);
    if (!okId(String(id || ''))) fail('Not found.');
    const all = await readAll('ros');
    let name = '';
    const find = (list) => (list || []).some((f) => { if (f.ref === id) { name = f.name; return true; } return false; });
    Object.keys(all).some((k) => find(all[k].origFiles) || (all[k].stages || []).some((s) => find(s.files)));
    if (!name) fail('Not found.');
    const row = await fileRow(id);
    return JSON.stringify({ name, url: await signed(row) });
  }

  /* ---------- patents and publications for a product CAS number ---------- */
  async function getJson(url) {
    try { return await fetchJson(url); } catch (e) { return null; }
  }
  async function litFetch(cas, name) {
    const out = { cas, at: nowIso(), src: 'PubChem and Europe PMC', cid: '', name: '', mf: '', mw: '', patents: [], papers: [], totalPatents: 0, totalPapers: 0 };
    const pc = await getJson('https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/' + encodeURIComponent(cas) + '/property/Title,MolecularFormula,MolecularWeight/JSON');
    const p = pc && pc.PropertyTable && pc.PropertyTable.Properties && pc.PropertyTable.Properties[0];
    if (p) { out.cid = String(p.CID || ''); out.name = String(p.Title || ''); out.mf = String(p.MolecularFormula || ''); out.mw = p.MolecularWeight ? String(p.MolecularWeight) : ''; }
    const nm = String(out.name || name || '').replace(/["()]/g, '').trim();
    const terms = '"' + cas + '"' + (nm ? ' OR "' + nm + '"' : '');
    const base = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=lite&pageSize=15&query=';
    const list = (j) => (j && j.resultList && j.resultList.result ? j.resultList.result : []);
    let [pat, pub] = await Promise.all([
      getJson(base + encodeURIComponent('(' + terms + ') AND SRC:PAT')),
      getJson(base + encodeURIComponent('(' + terms + ') AND (synthesis OR preparation OR "process development") NOT SRC:PAT'))
    ]);
    if (pub && !Number(pub.hitCount)) pub = await getJson(base + encodeURIComponent('(' + terms + ') NOT SRC:PAT'));
    if (!pc && !pat && !pub) fail('PubChem and Europe PMC did not respond. Try again later.');
    out.totalPatents = pat ? Number(pat.hitCount) || 0 : 0;
    out.totalPapers = pub ? Number(pub.hitCount) || 0 : 0;
    out.patents = list(pat).slice(0, 15).map((r) => ({ id: text_(r.id, 40), title: text_(r.title, 400), who: text_(r.authorString, 200), year: text_(r.pubYear, 8), url: 'https://europepmc.org/article/PAT/' + encodeURIComponent(r.id || '') }));
    out.papers = list(pub).slice(0, 15).map((r) => ({ id: text_(r.id, 40), title: text_(r.title, 400), who: text_(r.authorString, 200), journal: text_(r.journalTitle, 200), year: text_(r.pubYear, 8),
      url: r.doi ? 'https://doi.org/' + String(r.doi) : 'https://europepmc.org/article/' + encodeURIComponent(r.source || 'MED') + '/' + encodeURIComponent(r.id || '') }));
    return out;
  }
  async function litSearch(json) {
    await need('crd', 1);
    const d = JSON.parse(json), cas = String(d.cas || '').trim();
    if (!/^\d{2,7}-\d{2}-\d$/.test(cas)) fail('That is not a CAS number.');
    let r = d.force ? null : await db.litGet(cas, 6 * 3600 * 1000);
    if (!r) { r = await litFetch(cas, d.name); try { await db.litPut(cas, r); } catch (e) { /* cache is optional */ } }
    let version = null;
    if (d.id) {
      const doc = (await readAll('ros'))[d.id];
      if (doc && !doc.deleted && String(doc.cas || '').trim() === cas) {
        const x = clone(doc); x.lit = r;
        try { version = (await writeDoc('ros', x)).version; } catch (e) { /* someone saved meanwhile: the page keeps the result */ }
      }
    }
    return JSON.stringify({ lit: r, version });
  }

  /* ---------- shared records ---------- */
  async function putDoc(name, json) {
    if (GENERIC.indexOf(name) < 0) fail('That record type cannot be saved here.');
    const d = JSON.parse(json);
    if (!d || !/^[\w.:@+-]{1,80}$/.test(String(d.id || ''))) fail('The record has no valid ID.');
    const all = await readAll(name);
    const cur = all[d.id] ? clone(all[d.id]) : null;
    if (cur && cur.deleted) fail(d.id + ' was deleted by an administrator.');
    if (d.deleted) fail('Records are deleted from Administration.');
    if (APPEND_ONLY.indexOf(name) >= 0) {
      if (cur) fail('Log lines cannot be changed.');
      d.uid = me.email; d.at = nowIso(); d.version = 0;
    } else if (cur) {
      checkVersion(cur, d);
      if (name === 'ros' && cur.lit && !d.lit) d.lit = cur.lit;
    } else {
      d.version = 0;
    }
    const st = await settings();
    if (name === 'config' && d.id !== 'settings') {
      if ((st.admins || []).indexOf(me.email) < 0) fail('Only an administrator can change the settings.');
    } else if (name === 'config') {
      const admins = (cur && cur.admins) || [];
      if (admins.length && admins.indexOf(me.email) < 0) fail('Only an administrator can change the settings.');
      if (!admins.length && JSON.stringify(d.admins || []) !== JSON.stringify([me.email])) fail('Make yourself the administrator first.');
      if (!(d.admins || []).length) fail('Keep at least one administrator.');
    }
    if (name === 'calcs') { if (await level('ard', me.email) < 2 && await level('crd', me.email) < 2) await need('ard', 2); }
    else if (ACC_COLL[name]) await need(ACC_COLL[name], 2);
    if (name === 'coas' && d.status === 'Issued' && (!cur || cur.status !== 'Issued')) await need('coa', 3);
    if ((name === 'sops' || name === 'moas' || name === 'ros') && d.status === 'Effective' && (!cur || cur.status !== 'Effective')) await need(ACC_COLL[name], 3);
    if ((name === 'sops' || name === 'moas' || name === 'ros') && d.status === 'Obsolete' && cur && cur.status !== 'Obsolete') await need(ACC_COLL[name], 3);
    if (name === 'procure' && (d.status === 'Approved' || d.status === 'Rejected') && (!cur || cur.status !== d.status)) await need('procure', 3);
    if (name === 'coas' && cur) {
      if (cur.status === 'Superseded') fail('This certificate has been replaced and is locked.');
      if (cur.status === 'Issued' && d.status !== 'Superseded') fail('This certificate is issued and locked. Make a revision instead.');
      if (d.status === 'Issued' && cur.status === 'Draft') {
        const s = (await readAll('samples'))[d.sampleId];
        if (s && !s.approved) fail('Approve the sample results before issuing the certificate.');
      }
    }
    if (name === 'procure') {
      d.requestedBy = cur ? cur.requestedBy : me.email;
      const was = cur ? cur.status : 'Draft';
      if (d.status === 'Approved' && was !== 'Approved') {
        if (was !== 'Submitted') fail('Only a submitted request can be approved.');
        if (cur.requestedBy === me.email) fail('Someone other than the requester must approve.');
        d.decidedBy = me.email;
      }
      if (d.status === 'Rejected' && was !== 'Rejected') { if (was !== 'Submitted') fail('Only a submitted request can be rejected.'); d.decidedBy = me.email; }
      if (/Closed|Cancelled|Rejected/.test(was) && d.status !== was) fail('This request is ' + String(was).toLowerCase() + ' and can no longer be changed.');
    }
    if ((name === 'sops' || name === 'moas' || name === 'ros') && cur) {
      const allowed = { 'Draft': ['Draft', 'In review'], 'In review': ['Draft', 'Effective'], 'Effective': ['Superseded', 'Obsolete'] }[cur.status] || [];
      if (allowed.indexOf(d.status) < 0) fail('This document is ' + String(cur.status).toLowerCase() + ' and can no longer be changed that way.');
    }
    if (cur) d.version = cur.version;
    return JSON.stringify(await writeDoc(name, d));
  }

  /** Reserves the next free ID (or a given one) for two minutes, so two people can't get the same number. */
  async function reserveId(name, prefix, fixed) {
    if (GENERIC.indexOf(name) < 0) fail('That record type cannot be created here.');
    const ids = Object.keys(await readAll(name)).concat(await db.heldIds(name));
    const id = fixed ? String(fixed) : nextId(String(prefix).replace(/[^A-Z]/g, ''), ids);
    if (ids.indexOf(id) >= 0) fail('busy');
    if (!(await db.reserve(name, id, 120000))) fail('busy');
    return id;
  }

  /* ---------- final PDFs ---------- */
  function pdfCtx() {
    return {
      address: addressLines,
      testName,
      image: async (id) => {
        try {
          const row = await db.fileGet(id);
          if (!row || ['image/png', 'image/jpeg'].indexOf(row.mime) < 0) return null;
          const bytes = await files.download(row.path);
          return { mime: row.mime, bytes };
        } catch (x) { return null; }
      }
    };
  }
  async function savePdf(path, name, def, kind, ownerId) {
    const bytes = await buildPdf(def);
    const id = newFileId(), fname = safeName(name);
    const key = path.map(keySeg).join('/') + '/' + id + '_' + keySeg(fname);
    await files.put(key, bytes, 'application/pdf');
    await db.fileAdd({ id, path: key, name: fname, mime: 'application/pdf', size: bytes.length, kind, owner_id: String(ownerId || ''), created_by: me.email, created_at: nowIso() });
    return id;
  }

  return {
    getState, createEntry, saveEntry, submitEntry, signEntry, reopenEntry, deleteEntry, restoreEntry, deleteDocs, restoreDocs,
    createRequest, receiveSample, saveSample, approveSample, issueReport,
    prepareUpload, fileUrl, getStructure, getImage, getAssetData, getStructureFile, litSearch, putDoc, reserveId
  };
}

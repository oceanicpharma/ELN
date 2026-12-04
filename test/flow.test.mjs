// End-to-end checks of the v2 server logic on an in-memory database and file store.
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { makeApi } from '../lib/core.mjs';
import { memoryDb, memoryFiles } from './memory-adapters.mjs';

const db = memoryDb(), files = memoryFiles();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
let litCalls = 0;
const fetchJson = async (url) => {
  litCalls++;
  if (url.includes('pubchem')) return { PropertyTable: { Properties: [{ CID: 2244, Title: 'Aspirin', MolecularFormula: 'C9H8O4', MolecularWeight: '180.16' }] } };
  if (url.includes('SRC%3APAT') && !url.includes('NOT%20SRC')) return { hitCount: 2, resultList: { result: [{ id: 'WO123', title: 'Process for aspirin', authorString: 'Acme', pubYear: '2020' }] } };
  return { hitCount: 1, resultList: { result: [{ id: '999', source: 'MED', title: 'Synthesis of aspirin', authorString: 'Doe J', journalTitle: 'J Chem', pubYear: '2019', doi: '10.1/x' }] } };
};
// a fresh API per call, as each web request gets in production (the read cache lives for one request)
const as = (email, extra = {}) => new Proxy({}, { get: (_, fn) => (...a) => makeApi({ db, files, user: { email }, origin: 'https://eln.test', fetchJson, config: { ENFORCE_INDEPENDENT_REVIEW: true, ...extra } })[fn](...a) });
const A = as('priya@oceanicpharmachem.com'), B = as('rahul@oceanicpharmachem.com'), C = as('anita@oceanicpharmachem.com'), V = as('viewer@oceanicpharmachem.com');
const P = JSON.parse, J = JSON.stringify;
const rejects = async (p, re) => assert.rejects(p, (e) => { if (!re.test(e.message)) console.error('  got:', e.message); return re.test(e.message); });
async function upload(api, fn, meta, bytesByKey) {
  const p = P(await api.prepareUpload(fn, J(meta)));
  for (const k of Object.keys(p.slots)) {
    assert.match(p.slots[k].id, /^[\w-]{10,}$/, 'file ids pass the original ID check');
    files.store.set(p.slots[k].path, Buffer.from(bytesByKey[k]));
  }
  return P(p.result);
}

/* ---- empty start: everyone has full access until an admin turns on access control ---- */
let st = P(await A.getState());
assert.equal(st.me.email, 'priya@oceanicpharmachem.com');
for (const c of ['entries', 'inventory', 'config', 'ros', 'collog']) assert.deepEqual(st[c], {});
await rejects(A.putDoc('config', J({ id: 'settings', admins: ['someone@else.com'] })), /Make yourself the administrator first/);
let settings = P(await A.putDoc('config', J({ id: 'settings', admins: ['priya@oceanicpharmachem.com'], checks: ['a', 'b'], tests: [{ code: 'KF', name: 'Water by KF', enabled: true }, { code: 'GCMS', enabled: false }] })));
assert.equal(settings.version, 1);
await rejects(B.putDoc('config', J({ ...settings })), /Only an administrator can change the settings/);
await rejects(A.putDoc('config', J({ ...settings, version: 0 })), /Someone else changed this record/);

/* ---- ELN entry with upload, drawing, submit, sign ---- */
let e = P(await A.createEntry());
assert.match(e.id, /^CHEM-\d{4}-0001$/);
const sch = await upload(A, 'uploadFile', { kind: 'scheme', ownerId: e.id, project: 'OPX/12', start: '2026-12-03', name: 'scheme 1.png', mime: 'image/png', size: PNG.length }, { data: PNG });
assert.ok(sch.fileId && sch.fileName === 'scheme 1.png');
assert.match(db.files_rows.get(sch.fileId).path, /^LAB-Working\/Chemistry\/2026\/OPX_12\/CHEM-\d{4}-0001\//);
await rejects(A.prepareUpload('uploadFile', J({ kind: 'scheme', ownerId: e.id, name: 'x.pdf', mime: 'application/pdf', size: 10 })), /not accepted/);
await rejects(A.prepareUpload('uploadFile', J({ kind: 'data', ownerId: e.id, name: 'x.pdf', mime: 'application/pdf', size: 30e6 })), /over 20 MB/);
const rep = await upload(A, 'uploadFile', { kind: 'data', ownerId: e.id, name: 'HPLC.png', mime: 'image/png', size: PNG.length }, { data: PNG });
assert.match(db.files_rows.get(rep.fileId).path, /Analytical_reports/);
const drw = await upload(A, 'saveStructure', { entryId: e.id, project: 'OPX/12', start: '2026-12-03', mrvSize: 20, pngSize: PNG.length }, { mrv: '<cml>mrv</cml>', png: PNG });
assert.ok(drw.mrvFileId && drw.schemeFileId);
assert.equal(P(await A.getStructure(drw.mrvFileId)).url.startsWith('/__files/'), true);
await rejects(A.getStructure(sch.fileId), /Drawing not found/);
assert.match(await A.getImage(drw.schemeFileId), /^\/__files\//);          // named as a drawing
Object.assign(e, { title: 'Suzuki coupling', project: 'OPX/12', start: '2026-12-03', productMw: '250', actualYield: '2.0', product: 'OPX-12A', batch: 'B1',
  schemeFileId: sch.fileId, reactionSmiles: 'CC>>CC', conclusion: 'Worked well. Yield ≥ 80% → good.',
  reagents: [{ material: 'Aryl bromide', mw: '200', mass: '2.0', assay: '100', lot: 'L1' }, { material: 'Boronic acid', vol: '10', molar: '1.2' }],
  steps: [{ type: 'In-process check', step: 'Stir 2 h', ipcMethod: 'TLC', ipcResult: 'SM absent', dev: true, devNote: 'Ran 10 min long' }],
  reports: [{ id: 'r1', name: 'HPLC.png', mime: 'image/png', tech: 'HPLC', ref: rep.fileId }, { id: 'r2', name: 'bad', ref: '../x' }] });
e = P(await A.saveEntry(J(e)));
assert.equal(e.reports.length, 1, 'unsafe file reference dropped');
assert.equal(await A.getImage(sch.fileId), '/__files/' + encodeURIComponent(db.files_rows.get(sch.fileId).path));
assert.equal(P(await A.getAssetData(rep.fileId)).mime, 'image/png');
await rejects(A.getAssetData(sch.fileId), /Not found/);                    // not attached as a report
await rejects(A.submitEntry(J(e)), /all the checks/);                       // settings ask for 2 checks
e.checks = [true, true];
e = P(await A.submitEntry(J(e)));
await rejects(A.signEntry(e.id), /different person/);
e = P(await B.signEntry(e.id));
assert.equal(e.status, 'Signed');
assert.match(e.pdfUrl, /^https:\/\/eln\.test\/f\/[\w-]{10,}$/);
const pdfId = decodeURIComponent(e.pdfUrl.split('/f/')[1]);
const pdfRow = db.files_rows.get(pdfId);
assert.match(pdfRow.path, /^LAB-Records\/Chemistry\/2026\//);
const pdfBytes = files.store.get(pdfRow.path);
assert.match(pdfBytes.slice(0, 5).toString(), /%PDF-/);
assert.ok(pdfBytes.length > 3000, 'entry PDF with images');
assert.match(await A.fileUrl(pdfId), /^\/__files\//);

/* ---- request, receive, results with report pictures, approve, issue ---- */
await rejects(A.createRequest(J({ entryId: e.id, tests: ['GCMS'], quantity: '1' })), /at least one test/);   // GCMS turned off
const r = P(await A.createRequest(J({ entryId: e.id, tests: ['HPLC', 'KF'], quantity: '50 mg' })));
const sid = await C.receiveSample(r.id, 'Good', J({ HPLC: { method: 'M-01', outcome: 'Pass', result: 'x' } }));
let smp = P(await C.getState()).samples[sid];
assert.equal(smp.tests.HPLC.outcome, 'Pending'); assert.equal(smp.tests.HPLC.method, 'M-01');
const raw = await upload(C, 'uploadFile', { kind: 'data', ownerId: sid, name: 'run.png', mime: 'image/png', size: PNG.length }, { data: PNG });
assert.match(db.files_rows.get(raw.fileId).path, /Characterization\/ANA-\d{4}-0001\/Raw_data/);
smp.tests.HPLC = { ...smp.tests.HPLC, result: '99.1%', outcome: 'Pass', files: [{ id: 'a', name: 'run.png', mime: 'image/png', ref: raw.fileId }] };
smp.tests.KF = { ...smp.tests.KF, result: '0.1%', outcome: 'Pass', reps: [{ w: '1', v: '2', ug: '3' }] };
smp = P(await C.saveSample(J(smp)));
assert.equal(P(await C.getAssetData(raw.fileId)).mime, 'image/png');
await rejects(C.approveSample(sid), /different person/);
smp = P(await B.approveSample(sid));
smp = P(await B.issueReport(sid));
assert.match(smp.sheetPdfUrl, /\/f\//);
assert.ok([...files.store.keys()].some((k) => k.startsWith('LAB-Records/Analytical/') && k.endsWith('run.png')), 'report copied to records');

/* ---- shared records: inventory, append-only logs, IDs, documents, procurement, COA ---- */
const invId = await A.reserveId('inventory', 'CHM', '');
assert.match(invId, /^CHM-\d{4}-0001$/);
assert.equal(await A.reserveId('inventory', 'CHM', ''), invId.replace(/0001$/, '0002'), 'held IDs are skipped');
await rejects(B.reserveId('inventory', 'CHM', invId), /busy/);
let inv = P(await A.putDoc('inventory', J({ id: invId, name: 'Acetone', cas: '67-64-1', lot: 'L9', qty: 1000 })));
inv = P(await A.putDoc('inventory', J({ ...inv, qty: 900 })));
assert.equal(inv.version, 2);
const use = P(await A.putDoc('usage', J({ id: invId + '_u1', container: invId, type: 'use', amount: 100 })));
assert.equal(use.uid, 'priya@oceanicpharmachem.com');
await rejects(A.putDoc('usage', J({ ...use, amount: 5 })), /Log lines cannot be changed/);
await rejects(A.putDoc('entries', J({ id: 'x' })), /cannot be saved here/);
await rejects(A.putDoc('inventory', J({ id: 'bad id!' })), /no valid ID/);
let sop = P(await A.putDoc('sops', J({ id: 'SOP-1', title: 'Weighing', status: 'Draft' })));
sop = P(await A.putDoc('sops', J({ ...sop, status: 'In review' })));
sop = P(await A.putDoc('sops', J({ ...sop, status: 'Effective' })));
await rejects(A.putDoc('sops', J({ ...sop, status: 'Draft' })), /can no longer be changed that way/);
let pr = P(await B.putDoc('procure', J({ id: 'PR-1', item: 'THF', status: 'Submitted' })));
assert.equal(pr.requestedBy, 'rahul@oceanicpharmachem.com');
await rejects(B.putDoc('procure', J({ ...pr, status: 'Approved' })), /Someone other than the requester/);
pr = P(await A.putDoc('procure', J({ ...pr, status: 'Approved' })));
assert.equal(pr.decidedBy, 'priya@oceanicpharmachem.com');
let coa = P(await A.putDoc('coas', J({ id: 'COA-1', sampleId: sid, status: 'Draft' })));
coa = P(await A.putDoc('coas', J({ ...coa, status: 'Issued' })));
await rejects(A.putDoc('coas', J({ ...coa, note: 'x' })), /issued and locked/);
const asset = await upload(A, 'uploadAsset', { kind: 'coa', ownerId: 'COA-1', name: 'COA-1.pdf', mime: 'application/pdf', size: 5 }, { data: '%PDF-' });
assert.match(asset.url, /^https:\/\/eln\.test\/f\//); assert.match(db.files_rows.get(asset.id).path, /^LAB-Records\/COA\//);

/* ---- routes of synthesis: structure files and literature search ---- */
let ros = P(await A.putDoc('ros', J({ id: 'ROS-1', title: 'Aspirin route', cas: '50-78-2', status: 'Draft' })));
const sf = await upload(A, 'uploadStructure', { ownerId: 'ROS-1', name: 'step1.cdx', folder: '', size: 4 }, { data: 'CDX!' });
assert.equal(db.files_rows.get(sf.fileId).mime, 'chemical/x-cdx');
await rejects(A.prepareUpload('uploadStructure', J({ ownerId: 'ROS-1', name: 'x.exe', size: 1 })), /not a structure file/);
await rejects(A.getStructureFile(sf.fileId), /Not found/);                  // not yet on a stage
ros = P(await A.putDoc('ros', J({ ...ros, stages: [{ files: [{ ref: sf.fileId, name: 'step1.cdx' }] }] })));
assert.equal(P(await A.getStructureFile(sf.fileId)).name, 'step1.cdx');
let lit = P(await A.litSearch(J({ id: 'ROS-1', cas: '50-78-2', name: 'aspirin' })));
assert.equal(lit.lit.name, 'Aspirin'); assert.equal(lit.lit.patents.length, 1); assert.equal(lit.lit.papers[0].url, 'https://doi.org/10.1/x');
assert.equal(lit.version, ros.version + 1);
const calls = litCalls;
lit = P(await A.litSearch(J({ cas: '50-78-2' })));
assert.equal(litCalls, calls, 'second search served from the cache');
await rejects(A.litSearch(J({ cas: 'abc' })), /not a CAS number/);
ros = P(await A.getState()).ros['ROS-1'];
const ros2 = P(await A.putDoc('ros', J({ ...ros, lit: undefined, title: 'Aspirin route v2' })));
assert.equal(ros2.lit.name, 'Aspirin', 'saved search result is kept');

/* ---- access control: roles limit modules, hidden modules are not sent ---- */
await A.putDoc('team', J({ id: 'TM-1', name: 'Rahul' }));
await A.putDoc('config', J({ id: 'access', enforce: true, defRole: '', users: [{ id: 'viewer@oceanicpharmachem.com', role: 'Analyst', active: true }, { id: 'rahul@oceanicpharmachem.com', role: 'Chemist', active: true }],
  roles: { Analyst: { eln: 1, lims: 1, inventory: 1, team: 0 }, Chemist: { eln: 2, requests: 2, inventory: 2, team: 1 } } }));
st = P(await V.getState());
assert.deepEqual(st.team, {}, 'team hidden from a role without access'); assert.ok(st.entries[e.id]);
await rejects(V.createEntry(), /only viewing ELN entries/);
await rejects(V.putDoc('inventory', J({ id: 'CHM-X', name: 'x' })), /only viewing Chemical inventory/);
await rejects(V.prepareUpload('uploadAsset', J({ kind: 'coa', name: 'x.pdf', mime: 'application/pdf', size: 1 })), /view-only/);
await rejects(as('stranger@x.com').createEntry(), /no access to ELN entries/);
const e2 = P(await B.createEntry());
await rejects(B.signEntry(e2.id), /editing but not approving/);
assert.ok(Object.keys(P(await B.getState()).team).length === 1);

/* ---- administrator delete and restore ---- */
await rejects(B.deleteDocs('inventory', J([invId]), 'dup'), /Only an administrator/);
await rejects(A.deleteDocs('inventory', J([invId]), ''), /reason/);
let del = P(await A.deleteDocs('inventory', J([invId, 'nope']), 'Duplicate'));
assert.equal(del.length, 1); assert.equal(del[0].deleted, true);
await rejects(A.putDoc('inventory', J({ ...del[0] })), /deleted by an administrator/);
del = P(await A.restoreDocs('inventory', J([invId])));
assert.equal(del[0].deleted, undefined);
const de = P(await A.deleteDocs('entries', J([e2.id]), 'Test entry'));
await rejects(B.saveEntry(J(de[0])), /deleted by an administrator/);

/* ---- audit trail and a big state stays small when gzipped ---- */
assert.ok(db.audit_rows.length > 30); assert.ok(db.audit_rows.every((a) => a.by_email && a.snapshot && a.version >= 1));
const big = await A.getState();
console.log('getState bytes:', big.length, 'gzipped:', zlib.gzipSync(big).length);
console.log('All v2 workflow checks passed.', 'records:', [...Object.entries(db.tables)].map(([k, m]) => k + '=' + m.size).join(' '), '| files:', db.files_rows.size, '| audit:', db.audit_rows.length);

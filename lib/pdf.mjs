/** Final PDFs (signed ELN entry and issued sample sheet), same content as the Apps Script v2 HTML. */
import PdfPrinter from 'pdfmake';

const printer = new PdfPrinter({
  Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' }
});
const INK = '#16302F', LINE = '#CFE1DD', HEAD = '#E7F1EF', MUTE = '#555555';
const s = (v) => String(v == null ? '' : v);
// Standard PDF fonts only cover Latin-1; swap the common symbols chemists type.
const SUBS = { '≤': '<=', '≥': '>=', '→': '->', '−': '-', '≈': '~', '≠': '!=', '√': 'sqrt', 'Δ': 'Delta', 'α': 'alpha', 'β': 'beta', 'γ': 'gamma', 'λ': 'lambda', 'δ': 'delta', '×': 'x', '°': ' deg', 'µ': 'u', 'μ': 'u', '±': '+/-', '–': '-', '—': '-', '‘': "'", '’': "'", '“': '"', '”': '"', '…': '...' };
const t = (v) => s(v).replace(/[^\x00-\xFF]/g, (ch) => SUBS[ch] !== undefined ? SUBS[ch] : (ch === '°' ? ch : '?'));

function table(heads, rows, small) {
  return {
    table: { headerRows: 1, widths: heads.map(() => '*'),
      body: [heads.map((h) => ({ text: t(h), bold: true, fillColor: HEAD })), ...rows.map((r) => r.map((c) => ({ text: t(c) })))] },
    layout: { hLineColor: () => LINE, vLineColor: () => LINE, paddingLeft: () => 4, paddingRight: () => 4, paddingTop: () => 3, paddingBottom: () => 3 },
    fontSize: small ? 7.5 : 9, margin: [0, 0, 0, 6]
  };
}
const h2 = (x) => ({ text: t(x), bold: true, fontSize: 12, margin: [0, 10, 0, 4] });
const h3 = (x) => ({ text: t(x), bold: true, fontSize: 10, margin: [0, 6, 0, 2] });
const dataUrl = (mime, bytes) => 'data:' + mime + ';base64,' + Buffer.from(bytes).toString('base64');

async function page(title, content, ctx) {
  const lines = await ctx.address();
  return {
    pageSize: 'A4', pageMargins: [36, 36, 36, 46],
    defaultStyle: { font: 'Helvetica', fontSize: 9, color: INK },
    info: { title: t(title), creator: 'Oceanic Lab Workflow' },
    footer: (cur, total) => ({ text: t(title) + '  ·  page ' + cur + ' of ' + total + '  ·  generated ' + new Date().toISOString(), fontSize: 7, color: MUTE, margin: [36, 16, 36, 0] }),
    content: [
      { stack: lines.map((l, i) => ({ text: t(l), bold: i === 0 })), alignment: 'right', fontSize: 8, lineHeight: 1.2, margin: [0, 0, 0, 6] },
      { text: t(title), fontSize: 18, bold: true, margin: [0, 0, 0, 8] },
      ...content
    ]
  };
}
const historyTable = (doc) => [h2('Activity'), table(['When', 'Who', 'Action'], (doc.history || []).map((x) => [x.at, x.email, x.action]))];

/** Pictures (uploaded images, or page pictures made from PDFs), capped like the original: 24 pictures, 12 MB. */
async function pictures(groups, ctx) {
  const out = [];
  let total = 0, count = 0;
  for (const [heading, list] of groups) {
    const items = [];
    for (const [ref, caption] of list) {
      if (count >= 24 || total > 12 * 1024 * 1024) break;
      const img = await ctx.image(ref);
      if (!img) continue;
      total += img.bytes.length; count++;
      items.push({ stack: [{ image: dataUrl(img.mime, img.bytes), fit: [523, 400] }, { text: t(caption), fontSize: 7.5, color: MUTE, margin: [0, 2, 0, 0] }], unbreakable: true, margin: [0, 4, 0, 4] });
    }
    if (items.length) out.push(h3(heading), ...items);
  }
  return out;
}

async function schemeImg(e, ctx) {
  const m = /^data:image\/(png|jpeg);base64,/.exec(e.reactionSvg || '');
  if (m) return [h2('Reaction scheme'), { image: e.reactionSvg, fit: [523, 260] }];
  if (!e.schemeFileId) return [];
  const img = await ctx.image(e.schemeFileId);
  return img ? [h2('Reaction scheme'), { image: dataUrl(img.mime, img.bytes), fit: [523, 260] }] : [];
}

export async function entryDoc(e, c, ctx) {
  const lim = c.lim;
  const steps = (e.steps || []).filter((x) => x.step || x.obs || x.type || x.time).map((x, i) => {
    let obs = x.obs || '';
    if (x.type === 'In-process check' && (x.ipcMethod || x.ipcResult || x.ipcOut)) obs += (obs ? '\n' : '') + 'IPC: ' + [x.ipcMethod, x.ipcResult, x.ipcOut].filter(Boolean).join(', ');
    if (x.dev) obs += (obs ? '\n' : '') + 'DEVIATION: ' + (x.devNote || 'not described');
    return [String(i + 1), x.type, x.time, x.dur, x.temp, x.step, obs];
  });
  const groups = {};
  (e.reports || []).forEach((f) => { const k = f.tech || 'Other'; (groups[k] = groups[k] || []).push(f); });
  const reportPics = [], pdfOnly = [];
  Object.keys(groups).forEach((k) => {
    const list = [];
    groups[k].forEach((f) => {
      const pics = /^image\//.test(f.mime) ? [[f.ref, f.caption || f.name]] : (f.previews || []).map((p, i) => [p, (f.caption || f.name) + ', page ' + (i + 1)]);
      if (!pics.length) pdfOnly.push({ text: t(f.name + ' (PDF kept in the experiment folder)'), fontSize: 8 });
      list.push(...pics);
    });
    reportPics.push([k, list]);
  });
  const pics = await pictures(reportPics, ctx);
  return page('ELN entry ' + e.id, [
    table(['Field', 'Entry'], [['Title', e.title], ['Project', e.project], ['Chemist', e.chemist], ['Start', e.start], ['Objective', e.objective], ['Safety notes', e.safety]]),
    ...(await schemeImg(e, ctx)),
    ...(e.reactionSmiles ? [{ text: t('Reaction SMILES: ' + e.reactionSmiles), fontSize: 8, margin: [0, 4, 0, 0] }] : []),
    h2('Compounds'), table(['Compound', 'Role', 'SMILES'], (e.compounds || []).map((x) => [x.name, x.role, x.smiles])),
    h2('Reagents'), table(['Material', 'MW (g/mol)', 'Volume (mL)', 'Conc. (M)', 'Density (g/mL)', 'Mass (g)', 'Assay (%)', 'mmol', 'Equiv', 'Basis', 'Lot no.'], (e.reagents || []).map((r, i) => {
      const m = c.rows[i], v = parseFloat(r.vol), M = parseFloat(r.molar), dn = parseFloat(r.dens);
      const basis = v > 0 && M > 0 ? r.vol + ' mL x ' + r.molar + ' M = ' + (v * M).toFixed(1) + ' mmol' : v > 0 && dn > 0 ? r.vol + ' mL x ' + r.dens + ' g/mL' : r.mass ? 'Weighed' : '';
      return [r.material, r.mw, r.vol || '', r.molar || '', r.dens || '', r.mass, r.assay || '', m == null ? '' : m.toFixed(1), m != null && lim ? (m / lim).toFixed(2) : '', basis, r.lot];
    }), true),
    h2('Procedure and observations'), table(['No.', 'Type', 'Time', 'Duration', 'Temp (C)', 'Step performed', 'Observation'], steps, true),
    ...(e.conclusion ? [h2('Summary and conclusion'), { text: t(e.conclusion) }] : []),
    h2('Yield'), table(['Product', 'Batch', 'Actual (g)', 'Theoretical (g)', 'Percent'], [[e.product, e.batch, e.actualYield, c.theo == null ? '' : c.theo.toFixed(2), c.pct == null ? '' : c.pct.toFixed(1) + '%']]),
    ...(pics.length || pdfOnly.length ? [h2('Analytical reports'), ...pdfOnly, ...pics] : []),
    ...historyTable(e)
  ], ctx);
}

export async function sheetDoc(smp, e, c, names, ctx) {
  const lim = e && e.reagents ? e.reagents[e.limiting || 0] : null;
  const groups = Object.keys(smp.tests || {}).map((k) => {
    const x = smp.tests[k], pics = [];
    (x.files || []).forEach((f) => {
      if (/^image\//.test(f.mime)) pics.push([f.ref, f.caption || f.name]);
      else (f.previews || []).forEach((p, i) => pics.push([p, (f.caption || f.name) + ', page ' + (i + 1)]));
    });
    return [names[k] || k, pics];
  });
  const pics = await pictures(groups, ctx);
  return page('Sample sheet ' + smp.id, [
    table(['Product', 'Batch', 'Project', 'Request'], [[smp.product, smp.batch, e ? e.project : '', smp.requestId]]),
    h2('Synthesis'), table(['ELN entry', 'Chemist', 'Scale', 'Yield'], [[smp.entryId, e ? e.chemist : '', lim ? lim.mass + ' g ' + lim.material : '', e ? e.actualYield + ' g, ' + (c.pct == null ? '' : c.pct.toFixed(1) + '%') : '']]),
    h2('Analytical data: ' + smp.anaEntry), table(['Test', 'Method', 'Key result', 'Limit or expected', 'Outcome', 'Report'], Object.keys(smp.tests).map((k) => {
      const x = smp.tests[k];
      return [names[k] || k, x.method, x.result, x.limit, x.outcome, [x.fileName].concat((x.files || []).map((f) => f.name)).filter(Boolean).join(', ')];
    })),
    ...(pics.length ? [h2('Analytical data: reports and spectra'), ...pics] : []),
    ...historyTable(smp)
  ], ctx);
}

export function buildPdf(def) {
  return new Promise((ok, no) => {
    const doc = printer.createPdfKitDocument(def);
    const chunks = [];
    doc.on('data', (b) => chunks.push(b));
    doc.on('end', () => ok(Buffer.concat(chunks)));
    doc.on('error', no);
    doc.end();
  });
}

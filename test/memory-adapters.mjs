// In-memory stand-ins for Supabase, used only by the tests and the local mock server.
export function memoryDb() {
  const t = {}, audit = [], files = new Map(), held = new Map(), lit = new Map();
  const tab = (n) => (t[n] = t[n] || new Map());
  const c = (o) => JSON.parse(JSON.stringify(o));
  return {
    audit_rows: audit, files_rows: files, tables: t,
    async list(n) { return [...tab(n).values()].map((r) => ({ id: r.id, doc: c(r.doc) })); },
    async get(n, id) { const r = tab(n).get(id); return r ? { id: r.id, doc: c(r.doc) } : null; },
    async insert(n, row) {
      if (tab(n).has(row.id)) { const e = new Error('dup'); e.conflict = true; throw e; }
      if (n === 'samples' && [...tab(n).values()].some((r) => r.doc.anaEntry === row.doc.anaEntry)) { const e = new Error('dup'); e.conflict = true; throw e; }
      tab(n).set(row.id, c(row));
    },
    async update(n, id, v, row) { const r = tab(n).get(id); if (!r || r.version !== v) return false; tab(n).set(id, c(row)); return true; },
    async remove(n, id) { tab(n).delete(id); },
    async audit(e) { audit.push(c(e)); },
    async heldIds(n) { const now = Date.now(); return [...held.entries()].filter(([k, x]) => k.startsWith(n + '/') && x > now).map(([k]) => k.slice(n.length + 1)); },
    async reserve(n, id, ms) { const k = n + '/' + id; if ((held.get(k) || 0) > Date.now()) return false; held.set(k, Date.now() + ms); return true; },
    async litGet(cas, maxAge) { const x = lit.get(cas); return x && Date.now() - x.at < maxAge ? c(x.data) : null; },
    async litPut(cas, data) { lit.set(cas, { data: c(data), at: Date.now() }); },
    async fileAdd(row) { if (files.has(row.id)) throw new Error('dup file'); files.set(row.id, { ...row }); },
    async fileGet(id) { return files.has(id) ? { ...files.get(id) } : null; }
  };
}
export function memoryFiles() {
  const store = new Map();
  return {
    store,
    async signedUpload(p) { return { token: 'tok:' + p }; },
    async signedUrl(p) { if (!store.has(p)) throw new Error('missing ' + p); return '/__files/' + encodeURIComponent(p); },
    async copy(a, b) { if (!store.has(a)) throw new Error('missing ' + a); store.set(b, store.get(a)); },
    async put(p, bytes) { store.set(p, Buffer.from(bytes)); },
    async download(p) { if (!store.has(p)) throw new Error('missing ' + p); return new Uint8Array(store.get(p)); }
  };
}

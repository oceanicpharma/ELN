/** Connects the server logic to Supabase.
 *  - entries, requests, samples: their own tables (unchanged from version 1)
 *  - every other record type: the shared `records` table, keyed by (collection, id)
 *  - files: the `files` registry plus the private Storage bucket */
const OWN = { entries: 1, requests: 1, samples: 1 };

export function supabaseDb(sb) {
  const check = (error) => { if (error) throw new Error('Database error: ' + error.message); };
  let recordsLoad = null;          // one read of the shared table per request, split by collection
  async function pageAll(build) {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await build().range(from, from + 999);
      check(error);
      out.push(...data);
      if (data.length < 1000) return out;
    }
  }
  const extra = (coll, row) => {
    const r = { ...row };
    if (coll === 'samples') r.ana_entry = row.doc.anaEntry || null;
    if (coll === 'requests') r.sample_id = row.doc.sampleId || null;
    return r;
  };
  return {
    async list(coll) {
      if (OWN[coll]) return pageAll(() => sb.from(coll).select('id, doc').order('id'));
      if (!recordsLoad) recordsLoad = pageAll(() => sb.from('records').select('collection, id, doc').order('collection').order('id'));
      return (await recordsLoad).filter((r) => r.collection === coll);
    },
    async get(coll, id) {
      const q = OWN[coll] ? sb.from(coll).select('id, doc').eq('id', id) : sb.from('records').select('id, doc').eq('collection', coll).eq('id', id);
      const { data, error } = await q.maybeSingle();
      check(error);
      return data;
    },
    async insert(coll, row) {
      const { error } = OWN[coll] ? await sb.from(coll).insert(extra(coll, row)) : await sb.from('records').insert({ collection: coll, ...row });
      if (error && error.code === '23505') { const e = new Error('duplicate'); e.conflict = true; throw e; }
      check(error);
    },
    async update(coll, id, prevVersion, row) {
      // Only succeeds if nobody saved in between: the version check and the write are one statement.
      const q = OWN[coll] ? sb.from(coll).update(extra(coll, row)).eq('id', id) : sb.from('records').update(row).eq('collection', coll).eq('id', id);
      const { data, error } = await q.eq('version', prevVersion).select('id');
      if (error && error.code === '23505') { const e = new Error('duplicate'); e.conflict = true; throw e; }
      check(error);
      return data.length === 1;
    },
    async remove(coll, id) {
      const q = OWN[coll] ? sb.from(coll).delete().eq('id', id) : sb.from('records').delete().eq('collection', coll).eq('id', id);
      const { error } = await q;
      check(error);
    },
    async audit(entry) {
      const { error } = await sb.from('audit_log').insert(entry);
      check(error);
    },
    async heldIds(coll) {
      const { data, error } = await sb.from('id_reservations').select('id').eq('collection', coll).gt('expires_at', new Date().toISOString());
      check(error);
      return data.map((r) => r.id);
    },
    async reserve(coll, id, ms) {
      await sb.from('id_reservations').delete().lt('expires_at', new Date().toISOString());
      const { error } = await sb.from('id_reservations').insert({ collection: coll, id, expires_at: new Date(Date.now() + ms).toISOString() });
      if (error && error.code === '23505') return false;
      check(error);
      return true;
    },
    async litGet(cas, maxAgeMs) {
      const { data, error } = await sb.from('lit_cache').select('data, at').eq('cas', cas).maybeSingle();
      check(error);
      return data && Date.now() - new Date(data.at).getTime() < maxAgeMs ? data.data : null;
    },
    async litPut(cas, data) {
      const { error } = await sb.from('lit_cache').upsert({ cas, data, at: new Date().toISOString() });
      check(error);
    },
    async fileAdd(row) {
      const { error } = await sb.from('files').insert(row);
      check(error);
    },
    async fileGet(id) {
      const { data, error } = await sb.from('files').select('*').eq('id', id).maybeSingle();
      check(error);
      return data;
    }
  };
}

export function supabaseFiles(sb, bucket) {
  const store = () => sb.storage.from(bucket);
  const check = (error) => { if (error) throw new Error('File storage error: ' + error.message); };
  return {
    async signedUpload(path) {
      const { data, error } = await store().createSignedUploadUrl(path);
      check(error);
      return { token: data.token };
    },
    async signedUrl(path, seconds, downloadName) {
      const { data, error } = await store().createSignedUrl(path, seconds || 600, downloadName ? { download: downloadName } : undefined);
      check(error);
      return data.signedUrl;
    },
    async copy(from, to) {
      const { error } = await store().copy(from, to);
      check(error);
    },
    async put(path, bytes, mime) {
      const { error } = await store().upload(path, bytes, { contentType: mime, upsert: false });
      check(error);
    },
    async download(path) {
      const { data, error } = await store().download(path);
      check(error);
      return new Uint8Array(await data.arrayBuffer());
    }
  };
}

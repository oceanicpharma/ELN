/**
 * The one server endpoint (/api). Replaces google.script.run.
 * GET  /api?config        -> public Supabase settings for the sign-in screen
 * POST /api {fn, args}    -> runs one server function as the signed-in user
 */
import { createClient } from '@supabase/supabase-js';
import { gzipSync } from 'node:zlib';
import { makeApi, UserError } from '../../lib/core.mjs';
import { supabaseDb, supabaseFiles } from '../../lib/supabase-adapters.mjs';

const env = (k, d = '') => (process.env[k] || d).trim();
const SUPABASE_URL = env('SUPABASE_URL');
const ANON_KEY = env('SUPABASE_ANON_KEY');
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const BUCKET = env('STORAGE_BUCKET', 'lab-files');
const ALLOWED_DOMAINS = env('ALLOWED_EMAIL_DOMAINS').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const ALLOWED_EMAILS = env('ALLOWED_EMAILS').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const CALLABLE = new Set(['getState', 'createEntry', 'saveEntry', 'submitEntry', 'signEntry', 'reopenEntry', 'deleteEntry', 'restoreEntry',
  'deleteDocs', 'restoreDocs', 'createRequest', 'receiveSample', 'saveSample', 'approveSample', 'issueReport',
  'prepareUpload', 'fileUrl', 'getStructure', 'getImage', 'getAssetData', 'getStructureFile', 'litSearch', 'putDoc', 'reserveId']);

function json(status, body, req) {
  const text = JSON.stringify(body);
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  // Large lab states are gzipped so they stay well under the function response limit.
  if (text.length > 3000000 && /\bgzip\b/.test((req && req.headers.get('accept-encoding')) || '')) {
    return new Response(gzipSync(text), { status, headers: { ...headers, 'content-encoding': 'gzip' } });
  }
  return new Response(text, { status, headers });
}
const allowed = (email) => (!ALLOWED_DOMAINS.length && !ALLOWED_EMAILS.length) || ALLOWED_EMAILS.includes(email) || ALLOWED_DOMAINS.includes(email.split('@')[1]);

async function fetchJson(url) {
  const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(7000) });
  if (r.status !== 200) return null;
  return r.json();
}

export default async (req) => {
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) return json(500, { error: 'The app is not set up yet. Add the Supabase settings in Netlify.' });
  const url = new URL(req.url);
  if (req.method === 'GET' && url.searchParams.has('config')) return json(200, { supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY });
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });

  const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json(401, { error: 'Sign in to use this app.' });
  const { data: auth, error: authErr } = await sb.auth.getUser(token);
  const email = auth && auth.user && auth.user.email ? auth.user.email.toLowerCase() : '';
  if (authErr || !email) return json(401, { error: 'Your sign-in has expired. Sign in again.' });
  if (!allowed(email)) return json(403, { error: `${email} does not have access to the lab app. Ask the administrator.` });

  let body;
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request.' }); }
  const fn = body && body.fn, args = Array.isArray(body && body.args) ? body.args : [];
  if (!CALLABLE.has(fn)) return json(400, { error: 'Unknown action.' });

  const api = makeApi({
    db: supabaseDb(sb), files: supabaseFiles(sb, BUCKET), user: { email }, origin: url.origin, fetchJson,
    config: { bucket: BUCKET, ENFORCE_INDEPENDENT_REVIEW: env('ENFORCE_INDEPENDENT_REVIEW') === 'true' }
  });
  try {
    return json(200, { result: await api[fn](...args) }, req);
  } catch (e) {
    if (e instanceof UserError || e instanceof SyntaxError) return json(400, { error: e.message });
    console.error(fn, e);
    return json(500, { error: 'Something went wrong on the server. Try again; if it keeps happening, tell the administrator.' });
  }
};

export const config = { path: '/api' };

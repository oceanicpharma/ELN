-- Oceanic Lab Workflow, version 2. Additive: keeps entries, requests, samples and audit_log as they are.

-- Every other record type (inventory, SOPs, equipment, projects, team, settings, ...) shares one table.
create table if not exists public.records (
  collection text not null,
  id text not null,
  summary text,
  status text,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  updated_by text,
  doc jsonb not null,
  primary key (collection, id)
);

-- Registry of stored files: the app refers to files by id, the bytes live in the lab-files bucket.
create table if not exists public.files (
  id text primary key,
  path text not null,
  name text not null,
  mime text,
  size bigint default 0,
  kind text,
  owner_id text,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists files_owner_idx on public.files (owner_id);

-- Short holds on new IDs while someone fills in a form (replaces the Apps Script lock).
create table if not exists public.id_reservations (
  collection text not null,
  id text not null,
  expires_at timestamptz not null,
  primary key (collection, id)
);

-- Cache of PubChem / Europe PMC literature searches (6 hours).
create table if not exists public.lit_cache (
  cas text primary key,
  data jsonb not null,
  at timestamptz not null default now()
);

-- Only the server function (service role) may touch these tables; the browser has no direct access.
alter table public.records enable row level security;
alter table public.files enable row level security;
alter table public.id_reservations enable row level security;
alter table public.lit_cache enable row level security;
revoke all on public.records, public.files, public.id_reservations, public.lit_cache from anon, authenticated;

-- Structure files (ChemDraw, MOL, SDF ...), Word and Excel originals are now allowed; the 20 MB limit stays.
update storage.buckets set allowed_mime_types = null, file_size_limit = 20971520 where id = 'lab-files';

-- Move the two files saved by version 1 into the registry and point entry CHEM-2026-0003 at them.
insert into public.files (id, path, name, mime, size, kind, owner_id, created_by, created_at)
select 'fmig0003scheme', o.name, 'mwncm7cb_2026-11-05-170518.jpg', 'image/jpeg', coalesce((o.metadata->>'size')::bigint, 0), 'scheme', 'CHEM-2026-0003', 'migration', o.created_at
from storage.objects o where o.bucket_id = 'lab-files' and o.name = 'LAB-Working/Chemistry/2026/test/CHEM-2026-0003/mwncm7cb_2026-11-05-170518.jpg'
on conflict (id) do nothing;
insert into public.files (id, path, name, mime, size, kind, owner_id, created_by, created_at)
select 'fmig0003entrypdf', o.name, 'CHEM-2026-0003.pdf', 'application/pdf', coalesce((o.metadata->>'size')::bigint, 0), 'entry', 'CHEM-2026-0003', 'migration', o.created_at
from storage.objects o where o.bucket_id = 'lab-files' and o.name = 'LAB-Records/Chemistry/2026/CHEM-2026-0003.pdf'
on conflict (id) do nothing;

update public.entries
set doc = (doc - 'pdfPath') || jsonb_build_object('schemeFileId', 'fmig0003scheme', 'pdfUrl', 'https://oceniceln.com/f/fmig0003entrypdf')
where id = 'CHEM-2026-0003' and doc->>'schemeFileId' like 'LAB-Working/%';

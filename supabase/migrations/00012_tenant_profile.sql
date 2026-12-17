-- PG Manager — 00012: tenant profile (photo, details, documents, consent).
--
-- One profile holds everything about a tenant; documents are files in a
-- private bucket, listed in tenant_documents with who uploaded them and when.
--   * staff (owner, or the manager of the tenant's PG) upload and read;
--   * a tenant reads their own documents;
--   * only the owner deletes a document (evidence is never silently lost);
--   * the full Aadhaar number is never stored — only the last 4 digits and,
--     after a QR check, UIDAI's reference id (tenant_aadhaar_qr, below).
-- Idempotent: safe to run twice.

alter table public.tenants
  add column if not exists photo_path text,
  add column if not exists email text not null default '',
  add column if not exists dob date,
  add column if not exists gender text not null default '',
  add column if not exists home_address text not null default '',
  add column if not exists work_or_college text not null default '',
  add column if not exists emergency_name text not null default '',
  add column if not exists emergency_phone text not null default '',
  add column if not exists aadhaar_last4 text not null default '',
  add column if not exists consent_at timestamptz,
  add column if not exists consent_by uuid references auth.users(id);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'tenants_aadhaar_last4_format') then
    alter table public.tenants add constraint tenants_aadhaar_last4_format
      check (aadhaar_last4 = '' or aadhaar_last4 ~ '^[0-9]{4}$');
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- documents
-- ---------------------------------------------------------------------------
create table if not exists public.tenant_documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  kind text not null check (kind in ('photo', 'aadhaar', 'police', 'agreement', 'other')),
  path text not null unique,          -- tenant-docs/<tenant_id>/<file>
  file_name text not null default '',
  mime_type text not null default '',
  size_bytes integer not null default 0,
  note text not null default '',
  uploaded_by uuid default auth.uid() references auth.users(id),
  created_at timestamptz not null default now()
);
create index if not exists tenant_documents_tenant_idx on public.tenant_documents (tenant_id);

alter table public.tenant_documents enable row level security;

drop policy if exists tenant_documents_select on public.tenant_documents;
create policy tenant_documents_select on public.tenant_documents
  for select using (
    is_owner() or manages_tenant(tenant_id)
    or (is_authenticated() and tenant_id = my_tenant_id())
  );
drop policy if exists tenant_documents_insert on public.tenant_documents;
create policy tenant_documents_insert on public.tenant_documents
  for insert with check (is_owner() or manages_tenant(tenant_id));
drop policy if exists tenant_documents_delete_owner on public.tenant_documents;
create policy tenant_documents_delete_owner on public.tenant_documents
  for delete using (is_owner());
-- no update policy: a document row is a fact; replace by uploading a new one

-- uploader is always the caller, never a value sent by the browser
create or replace function public.stamp_document_uploader()
returns trigger
language plpgsql as $$
begin
  if not public.is_backend() then
    new.uploaded_by := auth.uid();
  end if;
  new.created_at := now();
  return new;
end;
$$;
drop trigger if exists stamp_document_uploader on public.tenant_documents;
create trigger stamp_document_uploader
  before insert on public.tenant_documents
  for each row execute function public.stamp_document_uploader();

-- every change lands in the append-only audit trail like other entities
drop trigger if exists audit_tenant_documents_row on public.tenant_documents;
create trigger audit_tenant_documents_row
  after insert or update or delete on public.tenant_documents
  for each row execute function public.audit_row();

-- consent: stamped by the database when it is first given
create or replace function public.stamp_tenant_consent()
returns trigger
language plpgsql as $$
begin
  if new.consent_at is not null and (tg_op = 'INSERT' or old.consent_at is null) then
    new.consent_at := now();
    new.consent_by := auth.uid();
  elsif tg_op = 'UPDATE' then
    new.consent_at := old.consent_at;   -- once given, kept (withdrawal = check-out/delete)
    new.consent_by := old.consent_by;
  end if;
  return new;
end;
$$;
drop trigger if exists stamp_tenant_consent on public.tenants;
create trigger stamp_tenant_consent
  before insert or update on public.tenants
  for each row execute function public.stamp_tenant_consent();

-- ---------------------------------------------------------------------------
-- storage: private bucket tenant-docs, folder per tenant
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tenant-docs', 'tenant-docs', false, 10485760,
        array['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create or replace function public.tenant_doc_folder(p_name text)
returns uuid
language plpgsql
immutable
as $$
begin
  return nullif(split_part(p_name, '/', 1), '')::uuid;
exception when others then
  return null;
end;
$$;

drop policy if exists tenant_docs_read on storage.objects;
create policy tenant_docs_read on storage.objects
  for select using (
    bucket_id = 'tenant-docs' and public.is_authenticated() and (
      public.is_owner()
      or public.manages_tenant(public.tenant_doc_folder(name))
      or public.tenant_doc_folder(name) = public.my_tenant_id()
    )
  );
drop policy if exists tenant_docs_upload on storage.objects;
create policy tenant_docs_upload on storage.objects
  for insert with check (
    bucket_id = 'tenant-docs' and public.is_authenticated() and (
      public.is_owner() or public.manages_tenant(public.tenant_doc_folder(name))
    )
  );
drop policy if exists tenant_docs_delete_owner on storage.objects;
create policy tenant_docs_delete_owner on storage.objects
  for delete using (bucket_id = 'tenant-docs' and public.is_owner());
-- no update policy: files are never overwritten in place

-- ---------------------------------------------------------------------------
-- Aadhaar Secure QR scans: the raw QR text, so the OWNER's device can re-check
-- UIDAI's signature itself before marking verified (a manager's device saying
-- "genuine" is not trusted on its own). The Secure QR holds no full Aadhaar
-- number (only the last 4 digits inside the reference id). Kept out of the
-- boot load; fetched only when someone opens the check.
-- ---------------------------------------------------------------------------
create table if not exists public.tenant_aadhaar_qr (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  payload text not null check (payload ~ '^[0-9]+$' and length(payload) between 100 and 20000),
  reference_id text not null default '',
  scanned_by uuid default auth.uid() references auth.users(id),
  scanned_at timestamptz not null default now()
);
alter table public.tenant_aadhaar_qr enable row level security;

drop policy if exists tenant_aadhaar_qr_select on public.tenant_aadhaar_qr;
create policy tenant_aadhaar_qr_select on public.tenant_aadhaar_qr
  for select using (is_owner() or manages_tenant(tenant_id));
drop policy if exists tenant_aadhaar_qr_insert on public.tenant_aadhaar_qr;
create policy tenant_aadhaar_qr_insert on public.tenant_aadhaar_qr
  for insert with check (is_owner() or manages_tenant(tenant_id));
drop policy if exists tenant_aadhaar_qr_update on public.tenant_aadhaar_qr;
create policy tenant_aadhaar_qr_update on public.tenant_aadhaar_qr
  for update using (is_owner() or manages_tenant(tenant_id))
  with check (is_owner() or manages_tenant(tenant_id));
drop policy if exists tenant_aadhaar_qr_delete_owner on public.tenant_aadhaar_qr;
create policy tenant_aadhaar_qr_delete_owner on public.tenant_aadhaar_qr
  for delete using (is_owner());

create or replace function public.stamp_aadhaar_qr()
returns trigger
language plpgsql as $$
begin
  if not public.is_backend() then
    new.scanned_by := auth.uid();
  end if;
  new.scanned_at := now();
  return new;
end;
$$;
drop trigger if exists stamp_aadhaar_qr on public.tenant_aadhaar_qr;
create trigger stamp_aadhaar_qr
  before insert or update on public.tenant_aadhaar_qr
  for each row execute function public.stamp_aadhaar_qr();

-- ---------------------------------------------------------------------------
-- table access: signed-in users only (row rules above decide which rows);
-- never the anonymous key. Explicit because new tables are not exposed by
-- default on this project.
-- ---------------------------------------------------------------------------
revoke all on public.tenant_documents from anon;
revoke all on public.tenant_aadhaar_qr from anon;
grant select, insert, delete on public.tenant_documents to authenticated;
grant select, insert, update, delete on public.tenant_aadhaar_qr to authenticated;
grant all on public.tenant_documents to service_role;
grant all on public.tenant_aadhaar_qr to service_role;

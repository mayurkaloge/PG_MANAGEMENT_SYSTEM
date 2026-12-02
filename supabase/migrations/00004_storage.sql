-- PG Manager V2 — D1: meter-photo storage.
-- Photos live in Supabase Storage; only the path lands in readings.photo_url.
-- Bucket is private: staff read everything, a tenant reads/uploads only their
-- own room's folder (named by tenant id), path convention:
--   meter-photos/{tenant_id}/{room_id}/{yyyy-mm}-{timestamp}.jpg

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'meter-photos',
  'meter-photos',
  false,
  10485760, -- 10 MiB per photo
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Helpers over the storage object path.
create or replace function public.meter_photo_tenant_folder(p_name text)
returns uuid
language sql
immutable
as $$
  -- first path segment is the tenant id; null for anything else
  select nullif(split_part(p_name, '/', 1), '')::uuid
$$;

-- Staff (owner or manager) may read every meter photo.
create policy meter_photos_staff_read on storage.objects
  for select
  using (
    bucket_id = 'meter-photos' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  );

-- Staff may also insert/update on behalf of review flows.
create policy meter_photos_staff_write on storage.objects
  for insert
  with check (
    bucket_id = 'meter-photos' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  );

create policy meter_photos_staff_update on storage.objects
  for update
  using (
    bucket_id = 'meter-photos' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  )
  with check (
    bucket_id = 'meter-photos' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  );

-- A tenant touches only their own folder.
create policy meter_photos_tenant_read on storage.objects
  for select
  using (
    bucket_id = 'meter-photos' and public.is_authenticated()
    and public.meter_photo_tenant_folder(name) = public.my_tenant_id()
  );

create policy meter_photos_tenant_upload on storage.objects
  for insert
  with check (
    bucket_id = 'meter-photos' and public.is_authenticated()
    and public.meter_photo_tenant_folder(name) = public.my_tenant_id()
  );

-- Tenants never update or delete photo evidence; staff never delete either
-- (readings rejection keeps the photo as evidence). No delete policies at all.

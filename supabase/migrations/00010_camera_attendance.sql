-- PG Manager V2 — OD-3 D1: camera attendance, headcount, consent profiles.
--
-- The spec's boundary invariants, enforced here (the database, not the UI,
-- is the enforcement point):
--   * one open attendance event per tenant per day — a queue replay, a double
--     confirm or a webhook retry can never double-mark (the 00006
--     pending_payments one-open pattern)
--   * attendance is human-gated: only the review-confirm or manual-tap path
--     writes; the match RPC never writes attendance itself
--   * consent is revocable and revocation is a deletion: revoked_at set, the
--     embedding zeroed, the reference object deleted — the path meter-photos
--     never had
--   * biometric exclusion is absolute: the embedding never lands in the audit
--     trail (a redacting trigger replaces the generic audit_row() on
--     tenant_face_profiles — to_jsonb(new) would copy all 128 floats), and
--     face data lives outside the exported store (client side:
--     COLLECTION_TABLE / blankDB exclusions, asserted in tests)
--   * headcount has no consent surface: it stores a number, no image, no
--     identity — tenants read none of it
--   * alerts are opt-in and inert: rules default disabled, every fired alert
--     logs with a one-open dedupe index per (rule, subject, day) so a noisy
--     camera cannot spam WhatsApp

-- ---------------------------------------------------------------------------
-- attendance_events — tenant attendance, one OPEN event per tenant/day
-- ---------------------------------------------------------------------------

create table if not exists public.attendance_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  local_date date not null,
  method text not null default 'manual'
    check (method in ('face', 'manual')),
  status text not null default 'open'
    check (status in ('open', 'reversed')),
  match_score double precision
    check (match_score is null or (match_score >= 0 and match_score <= 1)),
  captured_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists attendance_events_tenant_idx on public.attendance_events (tenant_id);
create index if not exists attendance_events_date_idx on public.attendance_events (local_date);

-- One OPEN event per tenant/day: the idempotency guard behind double-mark
-- rejection. Open means not yet reversed; a reversed day can be re-marked.
create unique index if not exists attendance_events_one_open
  on public.attendance_events (tenant_id, local_date) where status = 'open';

create or replace trigger touch_attendance_events_updated_at before update on public.attendance_events
  for each row execute function public.touch_updated_at();

create or replace trigger audit_attendance_events_row
  after insert or update or delete on public.attendance_events
  for each row execute function public.audit_row();

-- ---------------------------------------------------------------------------
-- headcount_events — people-in-frame counts, no image, no identity
-- ---------------------------------------------------------------------------

create table if not exists public.headcount_events (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references public.properties(id) on delete cascade,
  captured_count integer not null check (captured_count >= 0),
  in_frame_limit integer,          -- sample size behind the count (confidence)
  captured_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists headcount_events_prop_idx on public.headcount_events (property_id);

create or replace trigger touch_headcount_events_updated_at before update on public.headcount_events
  for each row execute function public.touch_updated_at();

create or replace trigger audit_headcount_events_row
  after insert or update or delete on public.headcount_events
  for each row execute function public.audit_row();

-- ---------------------------------------------------------------------------
-- tenant_face_profiles — one row per CONSENTING tenant (the only biometric-
-- adjacent store; excluded from every export/snapshot/audit surface)
-- ---------------------------------------------------------------------------

create table if not exists public.tenant_face_profiles (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null unique references public.tenants(id) on delete cascade,
  embedding double precision[]
    check (embedding is null or array_length(embedding, 1) = 128),
  reference_photo_path text not null default '',  -- {tenant_id}/{ts}.jpg in face-reference
  consent_given_at timestamptz,
  consent_basis text not null default '',
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace trigger touch_tenant_face_profiles_updated_at before update on public.tenant_face_profiles
  for each row execute function public.touch_updated_at();

-- NOT the generic audit_row(): to_jsonb(new) would copy the 128-float
-- embedding into audit.data and make every audit read a biometric read. This
-- trigger redacts — the audit entry records THAT consent changed, never the
-- embedding itself.
create or replace function public.audit_face_profile_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action text;
begin
  v_action := case tg_op
                when 'INSERT' then 'create'
                when 'UPDATE' then 'update'
                when 'DELETE' then 'delete'
              end;
  insert into public.audit (actor, entity, entity_id, action, summary, data)
  values (
    auth.uid(),
    tg_table_name,
    coalesce(new.id, old.id),
    v_action,
    tg_table_name || ' ' || v_action,
    -- consent metadata only — never the embedding, never the photo path
    jsonb_build_object(
      'tenant_id', coalesce(new.tenant_id, old.tenant_id),
      'consent_given_at', coalesce(new.consent_given_at, old.consent_given_at),
      'consent_basis', coalesce(new.consent_basis, old.consent_basis),
      'revoked_at', coalesce(new.revoked_at, old.revoked_at)
    )
  );
  return coalesce(new, old);
end;
$$;

create or replace trigger audit_tenant_face_profiles_row
  after insert or update or delete on public.tenant_face_profiles
  for each row execute function public.audit_face_profile_row();

-- ---------------------------------------------------------------------------
-- alert_rules + alert_log — opt-in, inert by default, dedupe-enforced
-- ---------------------------------------------------------------------------

create table if not exists public.alert_rules (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null unique references public.properties(id) on delete cascade,
  stranger_after_hours_enabled boolean not null default false,
  occupancy_over_limit_enabled boolean not null default false,
  daily_summary_enabled boolean not null default false,
  quiet_start time not null default '22:00',
  quiet_end time not null default '06:00',
  occupancy_threshold integer not null default 0 check (occupancy_threshold >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace trigger touch_alert_rules_updated_at before update on public.alert_rules
  for each row execute function public.touch_updated_at();

create or replace trigger audit_alert_rules_row
  after insert or update or delete on public.alert_rules
  for each row execute function public.audit_row();

create table if not exists public.alert_log (
  id uuid primary key default gen_random_uuid(),
  rule_id uuid not null references public.alert_rules(id) on delete cascade,
  subject text not null,           -- e.g. 'unmatched-face' / 'occupancy:12'
  day date not null default current_date,
  channel text not null default 'whatsapp' check (channel in ('whatsapp')),
  template_name text not null default '',
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists alert_log_rule_idx on public.alert_log (rule_id);

-- One alert per (rule, subject, day): the dedupe guard — a noisy camera
-- firing the same rule subject all night produces exactly one send.
create unique index if not exists alert_log_one_dedupe
  on public.alert_log (rule_id, subject, day);

create or replace trigger touch_alert_log_updated_at before update on public.alert_log
  for each row execute function public.touch_updated_at();

create or replace trigger audit_alert_log_row
  after insert or update or delete on public.alert_log
  for each row execute function public.audit_row();

-- ---------------------------------------------------------------------------
-- RLS — tenants see none of the camera surfaces except their own attendance;
-- managers see their properties'; owners see all. Matches the 00003 model.
-- ---------------------------------------------------------------------------

alter table public.attendance_events enable row level security;
alter table public.headcount_events enable row level security;
alter table public.tenant_face_profiles enable row level security;
alter table public.alert_rules enable row level security;
alter table public.alert_log enable row level security;

-- attendance_events: staff of the tenant's property; the tenant themself
-- may read their own rows (same posture as rent/receipts).
drop policy if exists attendance_events_staff_select on public.attendance_events;
create policy attendance_events_staff_select on public.attendance_events
  for select using (
    public.is_owner()
    or (public.is_manager() and public.manages_tenant(attendance_events.tenant_id))
    or (public.is_authenticated() and attendance_events.tenant_id = public.my_tenant_id())
  );

drop policy if exists attendance_events_staff_insert on public.attendance_events;
create policy attendance_events_staff_insert on public.attendance_events
  for insert with check (
    public.is_owner() or public.manages_tenant(attendance_events.tenant_id)
  );

drop policy if exists attendance_events_staff_update on public.attendance_events;
create policy attendance_events_staff_update on public.attendance_events
  for update using (
    public.is_owner() or public.manages_tenant(attendance_events.tenant_id)
  ) with check (
    public.is_owner() or public.manages_tenant(attendance_events.tenant_id)
  );

-- no delete policy: attendance history is append + reverse, never erase

-- headcount_events: property-scoped staff reads; TENANTS READ NONE.
drop policy if exists headcount_events_staff_select on public.headcount_events;
create policy headcount_events_staff_select on public.headcount_events
  for select using (
    public.is_owner()
    or (public.is_manager() and headcount_events.property_id = any (public.my_property_ids()))
  );

drop policy if exists headcount_events_staff_insert on public.headcount_events;
create policy headcount_events_staff_insert on public.headcount_events
  for insert with check (
    public.is_owner()
    or (public.is_manager() and headcount_events.property_id = any (public.my_property_ids()))
  );

drop policy if exists headcount_events_staff_update on public.headcount_events;
create policy headcount_events_staff_update on public.headcount_events
  for update using (
    public.is_owner()
    or (public.is_manager() and headcount_events.property_id = any (public.my_property_ids()))
  ) with check (
    public.is_owner()
    or (public.is_manager() and headcount_events.property_id = any (public.my_property_ids()))
  );

-- tenant_face_profiles: staff of the tenant's property read (the camera view
-- needs names and scores beside the matches); the tenant reads only their own
-- row (consent state, not other tenants'). No delete policy: revocation is a
-- tombstone through the RPC, never a bare row delete.
drop policy if exists face_profiles_staff_select on public.tenant_face_profiles;
create policy face_profiles_staff_select on public.tenant_face_profiles
  for select using (
    public.is_owner()
    or (public.is_manager() and public.manages_tenant(tenant_face_profiles.tenant_id))
    or (public.is_authenticated() and tenant_face_profiles.tenant_id = public.my_tenant_id())
  );

drop policy if exists face_profiles_staff_insert on public.tenant_face_profiles;
create policy face_profiles_staff_insert on public.tenant_face_profiles
  for insert with check (
    public.is_owner() or public.manages_tenant(tenant_face_profiles.tenant_id)
  );

drop policy if exists face_profiles_staff_update on public.tenant_face_profiles;
create policy face_profiles_staff_update on public.tenant_face_profiles
  for update using (
    public.is_owner() or public.manages_tenant(tenant_face_profiles.tenant_id)
  ) with check (
    public.is_owner() or public.manages_tenant(tenant_face_profiles.tenant_id)
  );

-- alert_rules / alert_log: staff only, property-scoped. Tenants read none.
drop policy if exists alert_rules_staff_select on public.alert_rules;
create policy alert_rules_staff_select on public.alert_rules
  for select using (
    public.is_owner()
    or (public.is_manager() and alert_rules.property_id = any (public.my_property_ids()))
  );

drop policy if exists alert_rules_staff_insert on public.alert_rules;
create policy alert_rules_staff_insert on public.alert_rules
  for insert with check (
    public.is_owner()
    or (public.is_manager() and alert_rules.property_id = any (public.my_property_ids()))
  );

drop policy if exists alert_rules_staff_update on public.alert_rules;
create policy alert_rules_staff_update on public.alert_rules
  for update using (
    public.is_owner()
    or (public.is_manager() and alert_rules.property_id = any (public.my_property_ids()))
  ) with check (
    public.is_owner()
    or (public.is_manager() and alert_rules.property_id = any (public.my_property_ids()))
  );

drop policy if exists alert_log_staff_select on public.alert_log;
create policy alert_log_staff_select on public.alert_log
  for select using (
    public.is_owner()
    or (public.is_manager() and alert_log.rule_id in (
      select ar.id from public.alert_rules ar
      where ar.property_id = any (public.my_property_ids())
    ))
  );

-- no insert/update/delete policies on alert_log: the WhatsApp service writes
-- through its own role (bypasses RLS by design — the 00006 posture); staff
-- only read the log.

-- ---------------------------------------------------------------------------
-- Audit visibility: the D1 manager audit policy predates these entities —
-- extend audit_select_manager_own so a manager can read the audit rows their
-- own camera view just wrote (the 00007 readings precedent).
-- ---------------------------------------------------------------------------

drop policy if exists audit_select_manager_own on public.audit;
drop policy if exists audit_select_manager_own on public.audit;
create policy audit_select_manager_own on public.audit
  for select using (
    is_manager() and not is_owner() and (
      entity in ('staff', 'attendance', 'payrolls', 'expenses', 'bookings')
      or (entity = 'readings' and entity_id in (
            select id from public.readings
            where room_prop(room_id) = any (my_property_ids())))
      or entity_id in (
        select id from public.rent r where manages_tenant(r.tenant_id)
        union select id from public.receipts rc where manages_tenant(rc.tenant_id)
        union select id from public.complaints c where manages_tenant(c.tenant_id)
        union select id from public.meal_bookings mb where manages_tenant(mb.tenant_id)
        union select id from public.agreements ag where manages_tenant(ag.tenant_id)
        union select id from public.charges ch where manages_tenant(ch.tenant_id)
      )
      -- OD-3 camera surfaces, scoped through the tenant → room → property chain
      or (entity in ('attendance_events', 'tenant_face_profiles') and entity_id in (
        select id from public.attendance_events ae where manages_tenant(ae.tenant_id)
        union select id from public.tenant_face_profiles fp where manages_tenant(fp.tenant_id)
      ))
      -- headcount and alert entities carry the property directly
      or (entity = 'headcount_events' and entity_id in (
        select id from public.headcount_events he
        where he.property_id = any (my_property_ids())))
      or (entity in ('alert_rules', 'alert_log') and entity_id in (
        select ar.id from public.alert_rules ar
        where ar.property_id = any (my_property_ids())
        union
        select al.id from public.alert_log al
        join public.alert_rules ar on ar.id = al.rule_id
        where ar.property_id = any (my_property_ids())
      ))
    )
  );

-- ---------------------------------------------------------------------------
-- Security-definer RPCs — the audited write paths for camera data.
-- ---------------------------------------------------------------------------

-- record_attendance: the review-confirm and manual-mark path, audited via the
-- table's audit_row() trigger. Rejects a second OPEN event per tenant/day
-- (unique index + explicit re-check so the error message says what happened).
create or replace function public.record_attendance(
  p_tenant_id uuid,
  p_local_date date,
  p_method text,
  p_match_score double precision default null
)
returns public.attendance_events
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.attendance_events;
begin
  if p_method not in ('face', 'manual') then
    raise exception 'method must be face or manual';
  end if;
  if p_method = 'manual' and p_match_score is not null then
    raise exception 'a manual mark carries no match score';
  end if;

  -- authorization: owner, or the tenant's assigned manager
  if not (public.is_owner() or public.manages_tenant(p_tenant_id)) then
    raise exception 'recording attendance requires the owner or the assigned manager';
  end if;

  insert into public.attendance_events (tenant_id, local_date, method, match_score, captured_by)
  values (p_tenant_id, p_local_date, p_method, p_match_score, auth.uid())
  on conflict do nothing
  returning * into v_event;

  if v_event.id is null then
    raise exception 'an open attendance event already exists for tenant % on %',
      p_tenant_id, p_local_date;
  end if;

  return v_event;
end;
$$;

-- log_headcount: the one-tap capture — a number, never a frame.
create or replace function public.log_headcount(
  p_property_id uuid,
  p_captured_count integer,
  p_in_frame_limit integer default null
)
returns public.headcount_events
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.headcount_events;
begin
  if p_captured_count is null or p_captured_count < 0 then
    raise exception 'captured_count must be a non-negative integer';
  end if;

  if not (
    public.is_owner()
    or (public.is_manager() and p_property_id = any (public.my_property_ids()))
  ) then
    raise exception 'logging headcount requires the owner or the assigned manager';
  end if;

  insert into public.headcount_events (property_id, captured_count, in_frame_limit, captured_by)
  values (p_property_id, p_captured_count, p_in_frame_limit, auth.uid())
  returning * into v_event;

  return v_event;
end;
$$;

-- match_face: exact cosine over consenting, unrevoked profiles — no pgvector
-- (locked decision; it stays a documented upgrade path). Returns the best
-- candidate AT OR ABOVE the threshold; no candidate → zero rows (a normal,
-- expected outcome the UI shows a decline card for — never an error).
create or replace function public.match_face(
  p_embedding double precision[],
  p_threshold double precision default 0.6,
  p_limit integer default 1
)
returns table (
  tenant_id uuid,
  match_score double precision,
  reference_photo_path text
)
language sql
stable
security definer
set search_path = public
as $$
  select fp.tenant_id, s.score, fp.reference_photo_path
  from public.tenant_face_profiles fp
  cross join lateral (
    -- cosine similarity, exact scan: dot / (|a| · |b|). Profiles hold
    -- unit-normalized embeddings from the client pipeline, but the RPC does
    -- not trust that: it normalizes defensively. A zeroed (revoked-then-
    -- refilled edge) vector yields a null score and cannot match.
    select sum(a.v * b.v) / nullif(
      sqrt(sum(a.v * a.v)) * sqrt(sum(b.v * b.v)), 0) as score
    from unnest(p_embedding) with ordinality as a(v, ai)
    join unnest(fp.embedding) with ordinality as b(v, bi)
      on a.ai = bi
  ) s
  where fp.revoked_at is null
    and fp.consent_given_at is not null
    and s.score >= p_threshold
    -- staff-only: a tenant must not be able to probe consenting profiles
    -- (the camera view is manager-only; the RPC keeps the same boundary)
    and (public.is_owner() or public.manages_tenant(fp.tenant_id))
  order by s.score desc
  limit greatest(p_limit, 1);
$$;

-- set_face_consent: grant writes the profile; revoke is a DELETION —
-- revoked_at set, the embedding zeroed (a real 128-float pattern never
-- leaves the row), the reference object removed from storage. Re-revoking a
-- revoked profile is a harmless no-op (queue replays stay conflict-free).
create or replace function public.set_face_consent(
  p_tenant_id uuid,
  p_consent boolean,
  p_basis text default '',
  p_embedding double precision[] default null,
  p_reference_photo_path text default null
)
returns public.tenant_face_profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_profile public.tenant_face_profiles;
begin
  if not (public.is_owner() or public.manages_tenant(p_tenant_id)) then
    raise exception 'managing face consent requires the owner or the assigned manager';
  end if;

  if p_consent then
    if p_embedding is null or array_length(p_embedding, 1) <> 128 then
      raise exception 'granting consent requires a 128-dimension embedding';
    end if;

    insert into public.tenant_face_profiles
      (tenant_id, embedding, reference_photo_path, consent_given_at, consent_basis)
    values (p_tenant_id, p_embedding, coalesce(p_reference_photo_path, ''), now(), p_basis)
    on conflict (tenant_id) do update
      set embedding = excluded.embedding,
          reference_photo_path = excluded.reference_photo_path,
          consent_given_at = excluded.consent_given_at,
          consent_basis = excluded.consent_basis,
          revoked_at = null
    returning * into v_profile;
  else
    update public.tenant_face_profiles
       set revoked_at = now(),
           embedding = null
     where tenant_id = p_tenant_id
       and revoked_at is null
    returning * into v_profile;

    -- the deletion path meter-photos never had: remove the reference object
    -- directly from storage.objects (this function runs as the definer —
    -- postgres — which owns storage; there is deliberately NO storage delete
    -- policy for clients). A missing object deletes zero rows, not an error;
    -- an empty path (never enrolled with a photo) is skipped.
    if v_profile.id is not null and v_profile.reference_photo_path <> '' then
      delete from storage.objects
       where bucket_id = 'face-reference'
         and name = v_profile.reference_photo_path;
    end if;

    if v_profile.id is null then
      -- nothing active to revoke: return the tombstoned row if one exists,
      -- so a replayed revoke succeeds instead of surfacing a conflict
      select * into v_profile
        from public.tenant_face_profiles
       where tenant_id = p_tenant_id;
    end if;
  end if;

  return v_profile;
end;
$$;

grant execute on function
  public.record_attendance(uuid, date, text, double precision),
  public.log_headcount(uuid, integer, integer),
  public.match_face(double precision[], double precision, integer),
  public.set_face_consent(uuid, boolean, text, double precision[], text)
to authenticated;

-- ---------------------------------------------------------------------------
-- Storage: private face-reference bucket, {tenant_id}/{ts}.jpg — the 00004
-- meter-photos shape with one deliberate difference: NO delete policy. The
-- only deletion path is set_face_consent's storage.objects delete inside the
-- security definer.
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'face-reference',
  'face-reference',
  false,
  5242880,  -- 5 MiB per reference photo — one face crop is plenty
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Helper over the storage object path: first segment is the tenant id.
create or replace function public.face_reference_tenant_folder(p_name text)
returns uuid
language sql
immutable
as $$
  -- first path segment is the tenant id; null for anything else
  select nullif(split_part(p_name, '/', 1), '')::uuid
$$;

-- Staff (owner or manager) may read reference photos — the review card shows
-- the reference thumbnail beside a match.
drop policy if exists face_reference_staff_read on storage.objects;
create policy face_reference_staff_read on storage.objects
  for select
  using (
    bucket_id = 'face-reference' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  );

-- Staff may upload/update on behalf of the enrollment flow.
drop policy if exists face_reference_staff_write on storage.objects;
create policy face_reference_staff_write on storage.objects
  for insert
  with check (
    bucket_id = 'face-reference' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  );

drop policy if exists face_reference_staff_update on storage.objects;
create policy face_reference_staff_update on storage.objects
  for update
  using (
    bucket_id = 'face-reference' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  )
  with check (
    bucket_id = 'face-reference' and public.is_authenticated()
    and (public.is_owner() or public.is_manager())
  );

-- A tenant touches only their own folder (see their own reference photo).
drop policy if exists face_reference_tenant_read on storage.objects;
create policy face_reference_tenant_read on storage.objects
  for select
  using (
    bucket_id = 'face-reference' and public.is_authenticated()
    and public.face_reference_tenant_folder(name) = public.my_tenant_id()
  );

-- Tenants never upload, update or delete; staff never delete. Revocation
-- deletes through set_face_consent only.

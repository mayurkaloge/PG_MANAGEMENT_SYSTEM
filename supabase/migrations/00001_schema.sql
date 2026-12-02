-- PG Manager V2 — D1: schema migration.
-- Ports the MVP's 17 entity collections (store.js blankDB) to Postgres, plus the
-- V2 additions the spec requires: profiles, charges, reading status/photo/confidence.
--
-- MVP evidence (store.js): properties/rooms/beds/tenants/bookings/agreements/rent/
-- receipts/readings/mealsMenu/mealBookings/mealPasses/complaints/staff/attendance/
-- payrolls/expenses/audit — same shapes, snake_cased.
--
-- Locked invariants:
--   * money is plain integer rupees — no floats
--   * months are "YYYY-MM" strings; due date defaults to the 5th (store.js:199)
--   * history is append-only (see 00002_functions.sql audit trigger)
--   * the database, not the UI, enforces tenant isolation (RLS in 00003_rls.sql)

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Shared helpers (used by constraints, triggers and RLS in later migrations)
-- ---------------------------------------------------------------------------

-- Months stay "YYYY-MM" strings, exactly like the MVP.
create or replace function public.is_month(text) returns boolean
language sql immutable as $$
  select $1 ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
$$;

-- ---------------------------------------------------------------------------
-- settings — singleton row (MVP db.settings: pgName, ownerName, ownerVpa,
-- elecRate, mealPrice)
-- ---------------------------------------------------------------------------
create table public.settings (
  id integer primary key default 1 check (id = 1),
  pg_name text not null default 'My PG',
  owner_name text not null default '',
  owner_vpa text not null default '',
  elec_rate integer not null default 10,
  meal_price integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- properties / rooms / beds (store.js loadDemoData shapes)
-- ---------------------------------------------------------------------------
create table public.properties (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  address text not null default '',
  notes text not null default '',
  created_at timestamptz not null default now()
);

create table public.rooms (
  id uuid primary key default gen_random_uuid(),
  prop_id uuid not null references public.properties(id) on delete cascade,
  name text not null,
  rent integer not null default 0 check (rent >= 0),
  created_at timestamptz not null default now()
);
create index rooms_prop_id_idx on public.rooms (prop_id);

create table public.beds (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  label text not null,
  status text not null default 'vacant'
    check (status in ('vacant', 'occupied', 'maintenance')),
  rent integer check (rent is null or rent >= 0), -- null = inherit room rent (bedRent)
  created_at timestamptz not null default now(),
  unique (room_id, label)
);
create index beds_room_id_idx on public.beds (room_id);

-- ---------------------------------------------------------------------------
-- tenants (MVP: name, phone, bedId, joinedOn, status, aadhaar/police flags)
-- V2: real start/end tenancy state replaces digest string-matching.
-- ---------------------------------------------------------------------------
create table public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text not null default '',
  bed_id uuid references public.beds(id) on delete set null,
  joined_on date not null default current_date,
  checked_out_on date,            -- V2: real move-out state, not audit-text matching
  status text not null default 'active'
    check (status in ('active', 'checked_out')),
  aadhaar_status text not null default 'pending'
    check (aadhaar_status in ('pending', 'submitted', 'verified', 'rejected')),
  police_status text not null default 'pending'
    check (police_status in ('pending', 'submitted', 'verified', 'rejected')),
  aadhaar_ref text not null default '',
  police_ref text not null default '',
  notes text not null default '',
  created_at timestamptz not null default now()
);
create index tenants_bed_id_idx on public.tenants (bed_id);
create index tenants_status_idx on public.tenants (status);
-- one active tenant per bed
create unique index tenants_one_active_per_bed
  on public.tenants (bed_id) where status = 'active' and bed_id is not null;

-- ---------------------------------------------------------------------------
-- bookings / waitlist
-- ---------------------------------------------------------------------------
create table public.bookings (
  id uuid primary key default gen_random_uuid(),
  type text not null default 'enquiry'
    check (type in ('enquiry', 'waitlist', 'booking')),
  name text not null,
  phone text not null default '',
  prop_id uuid references public.properties(id) on delete set null,
  start_date date,
  rent integer check (rent is null or rent >= 0),
  status text not null default 'new'
    check (status in ('new', 'confirmed', 'converted', 'closed')),
  notes text not null default '',
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- agreements (e-signed consent records)
-- ---------------------------------------------------------------------------
create table public.agreements (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  start_date date not null,
  end_date date,
  rent integer not null default 0 check (rent >= 0),
  deposit integer not null default 0 check (deposit >= 0),
  terms text not null default '',
  signed_name text not null default '',
  signed_at timestamptz,
  method text not null default 'consent',
  consent boolean not null default false,
  created_at timestamptz not null default now()
);
create index agreements_tenant_id_idx on public.agreements (tenant_id);

-- ---------------------------------------------------------------------------
-- rent — monthly record per tenant+month.
-- MVP silently allowed duplicates (R1 §1/§5): unique (tenant_id, month) fixes it.
-- Waiver fields port as-is (waiverStatus etc.).
-- ---------------------------------------------------------------------------
create table public.rent (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  month text not null check (public.is_month(month)),
  due integer not null default 0 check (due >= 0),
  paid_amount integer not null default 0 check (paid_amount >= 0),
  status text not null default 'pending'
    check (status in ('pending', 'partial', 'paid')),
  due_date date not null,                       -- default the 5th, set by caller/job
  paid_on date,
  method text not null default '',
  waiver_status text not null default 'none'
    check (waiver_status in ('none', 'pending', 'approved', 'rejected')),
  waiver_amount integer not null default 0 check (waiver_amount >= 0),
  waiver_note text not null default '',
  notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, month)
);
create index rent_month_idx on public.rent (month);
create index rent_status_idx on public.rent (status);

-- One OPEN waiver per rent month: at most one pending/approved waiver per
-- tenant+month. Structural today (one rent row per tenant+month) but kept as an
-- explicit partial unique index so the invariant survives if waivers are ever
-- split into their own requests table.
create unique index rent_one_open_waiver
  on public.rent (tenant_id, month) where waiver_status in ('pending', 'approved');

-- ---------------------------------------------------------------------------
-- receipts — sequence-issued numbers fix the MVP's max+1 race (nextReceiptNo).
-- ---------------------------------------------------------------------------
create sequence public.receipt_no_seq start 1;
create table public.receipts (
  id uuid primary key default gen_random_uuid(),
  no text not null unique default 'RCP-' || lpad(nextval('public.receipt_no_seq')::text, 4, '0'),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  rent_id uuid not null references public.rent(id) on delete cascade,
  amount integer not null check (amount > 0),
  paid_on date not null default current_date,
  method text not null default '',
  note text not null default '',
  created_at timestamptz not null default now()
);
create index receipts_rent_id_idx on public.receipts (rent_id);
create index receipts_tenant_id_idx on public.receipts (tenant_id);

-- ---------------------------------------------------------------------------
-- readings — V2 adds the photo-pipeline state machine.
-- MVP holes fixed as hard constraints: duplicate room-month now impossible.
-- ---------------------------------------------------------------------------
create table public.readings (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  month text not null check (public.is_month(month)),
  prev integer not null default 0 check (prev >= 0),
  curr integer not null default 0,
  rate integer not null default 0 check (rate >= 0),
  -- state machine: submitted → verified | flagged → charged | rejected
  -- (00002 gate functions move state; only VERIFIED may bill — D4)
  status text not null default 'submitted'
    check (status in ('submitted', 'verified', 'flagged', 'rejected', 'charged')),
  photo_url text,                 -- Supabase Storage path (bucket meter-photos)
  confidence numeric(5, 4),       -- OCR confidence 0..1
  reviewed_by uuid,               -- profile user_id when a human disposes
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (room_id, month),
  check (curr >= prev)            -- reversed reading is unrepresentable
);

-- ---------------------------------------------------------------------------
-- charges — electricity as a real tenant line item (owner decision 2026-12-02).
-- Electricity is computed but never billed in the MVP (app.js:710–728).
-- ---------------------------------------------------------------------------
create table public.charges (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  month text not null check (public.is_month(month)),
  kind text not null default 'electricity',
  amount integer not null check (amount >= 0),
  reading_id uuid references public.readings(id) on delete set null,
  status text not null default 'applied'
    check (status in ('pending', 'applied', 'waived')),
  created_at timestamptz not null default now(),
  unique (tenant_id, month, kind)
);

-- ---------------------------------------------------------------------------
-- meals
-- ---------------------------------------------------------------------------
create table public.meals_menu (
  id uuid primary key default gen_random_uuid(),
  day text not null check (day in ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun')),
  breakfast text not null default '',
  lunch text not null default '',
  dinner text not null default '',
  unique (day)
);

create table public.meal_bookings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  date date not null,
  meal text not null check (meal in ('breakfast', 'lunch', 'dinner')),
  status text not null default 'booked' check (status in ('booked', 'cancelled')),
  created_at timestamptz not null default now(),
  unique (tenant_id, date, meal)
);

create table public.meal_passes (
  id uuid primary key default gen_random_uuid(),
  guest_name text not null,
  date date not null,
  meal text not null check (meal in ('breakfast', 'lunch', 'dinner')),
  price integer not null default 0 check (price >= 0),
  paid boolean not null default false,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- complaints
-- ---------------------------------------------------------------------------
create table public.complaints (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete set null,
  prop_id uuid references public.properties(id) on delete set null,
  title text not null,
  details text not null default '',
  priority text not null default 'low' check (priority in ('low', 'medium', 'high')),
  status text not null default 'open'
    check (status in ('open', 'in_progress', 'resolved')),
  opened_on date not null default current_date,
  resolved_on date,
  notes jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index complaints_status_idx on public.complaints (status);

-- ---------------------------------------------------------------------------
-- staff / attendance / payrolls
-- ---------------------------------------------------------------------------
create table public.staff (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  role text not null default '',
  salary integer not null default 0 check (salary >= 0),
  joined_on date not null default current_date,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.attendance (
  id uuid primary key default gen_random_uuid(),
  staff_id uuid not null references public.staff(id) on delete cascade,
  date date not null,
  status text not null default 'present'
    check (status in ('present', 'leave', 'absent')),
  created_at timestamptz not null default now(),
  unique (staff_id, date)
);

create table public.payrolls (
  id uuid primary key default gen_random_uuid(),
  staff_id uuid not null references public.staff(id) on delete cascade,
  month text not null check (public.is_month(month)),
  amount integer not null check (amount >= 0),
  paid_on date not null default current_date,
  created_at timestamptz not null default now(),
  unique (staff_id, month)
);

-- ---------------------------------------------------------------------------
-- expenses
-- ---------------------------------------------------------------------------
create table public.expenses (
  id uuid primary key default gen_random_uuid(),
  date date not null default current_date,
  category text not null default '',
  note text not null default '',
  amount integer not null check (amount >= 0),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- audit — append-only locked history. actor is a real user id now (the MVP
-- hardcoded "Owner", store.js:8). Trigger in 00002 populates it from auth.uid().
-- ---------------------------------------------------------------------------
create table public.audit (
  seq bigint generated always as identity primary key,
  ts timestamptz not null default now(),
  actor uuid,                     -- null only for system/job writes
  entity text not null,
  entity_id uuid,
  action text not null,           -- create | update | delete | payment | approval | note
  summary text not null default '',
  data jsonb,
  created_at timestamptz not null default now()
);
create index audit_entity_idx on public.audit (entity, entity_id);
create index audit_ts_idx on public.audit (ts desc);

-- ---------------------------------------------------------------------------
-- profiles — real accounts replace the MVP name-picker (R1 §4).
-- role decides reach; RLS policies in 00003 key off this row.
-- ---------------------------------------------------------------------------
create table public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'manager', 'tenant')),
  phone text not null default '',
  tenant_id uuid references public.tenants(id) on delete set null,
  property_ids uuid[] not null default '{}',  -- manager assignment
  created_at timestamptz not null default now(),
  unique (tenant_id)  -- one login per tenant record
);
create index profiles_role_idx on public.profiles (role);

-- PG Manager V2 — D3: WhatsApp service support.
-- One additive table: pending_payments holds the tenant's chat "paid" note.
-- The spec's payment-note intent records a PENDING payment only — a human
-- confirms it in the app, and the receipt issues through record_payment().
-- D1 has no home for that pending row (the MVP's confirmation path was the
-- app's "Mark paid" button straight into record_payment), so D3 adds it.
--
-- Money invariants carried over:
--   * the bot never writes to rent/receipts — confirmation is human-only
--   * money stays plain integer rupees — no floats
--   * the audit trigger appends real events; history stays append-only

create table public.pending_payments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  month text not null check (public.is_month(month)),
  amount integer check (amount is null or amount >= 0),  -- null = "paid, amount unstated"
  evidence text not null default '',  -- chat media id / UPI screenshot reference
  status text not null default 'pending'
    check (status in ('pending', 'confirmed', 'rejected')),
  created_at timestamptz not null default now()
);
create index pending_payments_tenant_idx on public.pending_payments (tenant_id);
create index pending_payments_status_idx on public.pending_payments (status);

-- One open note per tenant+month: a webhook redelivery (Meta retries on 5xx)
-- or a second "paid" message updates nothing — the reply says it's already
-- noted. This is the idempotency guard the failure posture relies on.
create unique index pending_payments_one_open
  on public.pending_payments (tenant_id, month) where status = 'pending';

-- Chat-noted payments are domain history: same append-only audit as the rest.
create trigger audit_pending_payments_row
  after insert or update or delete on public.pending_payments
  for each row execute function public.audit_row();

-- RLS: the webhook writes as service_role (bypasses RLS by design — the spec's
-- boundary puts the audit trail inside the audited paths, not the policies).
-- Staff read pending notes in the app to confirm them; nobody else sees any.
alter table public.pending_payments enable row level security;

create policy "owner reads pending payments"
  on public.pending_payments for select
  using (public.is_owner());

create policy "manager reads pending payments for assigned properties"
  on public.pending_payments for select
  using (
    exists (
      select 1
      from public.tenants t
      join public.beds b on b.id = t.bed_id
      where t.id = pending_payments.tenant_id
        and public.room_prop(b.room_id) = any (public.my_property_ids())
    )
  );

create policy "tenant reads own pending payments"
  on public.pending_payments for select
  using (public.my_tenant_id() = pending_payments.tenant_id);

-- No insert/update/delete policies: staff confirm through the app's
-- record_payment path; the pending row's own lifecycle is the service's.

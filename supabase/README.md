# Supabase backend — D1

Postgres migration for PG Manager V2 (deliverable D1 of the platform spec):
the MVP's 17 entity collections become tables with hard unique constraints,
plus the V2 additions — `profiles` (real accounts), `charges` (electricity as a
real line item), the reading state machine (`status`/`photo_url`/`confidence`),
and the `meter-photos` storage bucket.

## Files

| File | What it does |
| --- | --- |
| `migrations/00001_schema.sql` | All tables, unique constraints, check constraints, indexes |
| `migrations/00002_functions.sql` | Audit trigger (real `auth.uid()` actor), `record_payment()` (payment + receipt in one transaction), `approve_waiver()` (owner-only), reading charge gate |
| `migrations/00003_rls.sql` | Row Level Security: owner / manager / tenant policies on every table |
| `migrations/00004_storage.sql` | Private `meter-photos` bucket + storage policies (tenants reach only their own folder) |

## Applying to a Supabase project

Apply in filename order (Supabase CLI does this automatically for files in
`supabase/migrations/`):

```bash
supabase link --project-ref <ref>
supabase db push
```

No cloud credentials are hardcoded anywhere. A real Supabase project ships the
`auth` and `storage` schemas the migrations reference.

## Tests

`tests/run_tests.sh` applies the migrations to a throwaway local Postgres
database (using `tests/auth_stub.sql` to emulate Supabase's `auth`/`storage`
schemas) and runs the SQL cases in `tests/cases/`:

- `case_rls_tenant_isolation` — tenant token sees only its own rows (rent,
  receipts, complaints, meals); another tenant's rent row returns empty; anon
  sees nothing; tenant writes are denied
- `case_rls_waiver_approval` — manager cannot approve a waiver (direct edit
  or function); owner can; the approval is audited; decided waivers cannot
  reopen
- `case_payment_atomicity` — `record_payment()` writes rent + receipt
  together; a mid-function receipt failure rolls back both; sequence-issued
  receipt numbers; managers may record payments
- `case_audit_actor` — audit rows carry the real `auth.uid()` (owner and
  manager verified); the hardcoded `"Owner"` era is over; audit is append-only
- `case_unique_constraints` — duplicate room-month readings, duplicate
  tenant-month rent, duplicate attendance/payroll/meal bookings, second open
  waiver per rent month, reversed readings, and charging an unverified
  reading are all rejected by the database

Run (requires a local Postgres cluster and `psql`):

```bash
bash supabase/tests/run_tests.sh
```

The script exits non-zero if any case fails.

## Role model

- **owner** — everything, still audited; created by the operator, not self-serve
- **manager** — daily operations scoped to `profiles.property_ids`; cannot
  approve waivers, change settings, or delete history
- **tenant** — OTP login keyed to their phone number; sees only rows joined to
  their own tenant record (`profiles.tenant_id`)

The signup trigger (`handle_new_user`) gives every new auth user a `tenant`
profile by default; the owner promotes managers and links tenant profiles.

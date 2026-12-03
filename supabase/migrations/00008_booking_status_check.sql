-- OD-2 Deliverable A / Decision D2: the app's enquiry flow writes the booking
-- statuses 'contacted' and 'moved-in' (app.js "Mark contacted" and "Convert to
-- move-in"), but the 00001 CHECK allowed only new/confirmed/converted/closed —
-- both buttons failed against the real backend. App semantics win: widen the
-- constraint to the full status set the app writes. No data backfill needed —
-- the old constraint made the new values impossible to store.

alter table public.bookings drop constraint bookings_status_check;

alter table public.bookings add constraint bookings_status_check
  check (status in ('new', 'contacted', 'confirmed', 'converted', 'moved-in', 'closed'));

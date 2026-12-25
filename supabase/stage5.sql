-- Stage 5: pickup check (QR, PIN or photo ID) and staff access. Run once in the Supabase SQL editor. Safe to run again.
alter table bookings add column if not exists pin_fails int not null default 0;     -- wrong pickup PINs typed for this booking
alter table bookings add column if not exists stored_by text;                       -- who accepted the bags
alter table bookings add column if not exists returned_by text;                     -- who handed them back
alter table bookings add column if not exists return_proof text;                    -- 'qr', 'pin' or 'id'

create table if not exists partner_staff (
  id             uuid primary key default gen_random_uuid(),
  partner_id     text not null references partners(id) on delete cascade,
  name           text not null,
  invite_hash    text,                                                              -- one-time link, stored hashed
  invite_expires timestamptz,
  joined_at      timestamptz,
  last_used_at   timestamptz,
  removed_at     timestamptz,
  created_at     timestamptz not null default now()
);
create index if not exists partner_staff_partner on partner_staff (partner_id);
create unique index if not exists partner_staff_invite on partner_staff (invite_hash);
alter table partner_staff enable row level security;                                -- no policies: only the server can read it
grant all on partner_staff to service_role;
notify pgrst, 'reload schema';

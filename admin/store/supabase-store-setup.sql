-- devIndi store records: one-time Supabase setup.
-- Run this whole file in Supabase -> SQL Editor -> New query -> Run.
-- Safe to run again, and safe to run on top of the old Lemon Squeezy setup: it renames
-- the old columns and adds the new ones without losing rows.
--
-- A private copy of every Dodo Payments order, license key and refund.
-- Unlike the analytics tables, these hold customers' names and emails, so the
-- public (anon/publishable) key can NOT read or write them. Only the two Edge
-- Functions in store/functions use them, with the service-role key that
-- Supabase gives functions automatically.

-- ---- upgrade from the Lemon Squeezy version (does nothing on a fresh project) ----
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'store_orders' and column_name = 'ls_order_id') then
    alter table public.store_orders rename column ls_order_id to order_id;
    alter table public.store_orders rename column total_usd to settlement_amount;
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'store_license_keys' and column_name = 'ls_key_id') then
    alter table public.store_license_keys rename column ls_key_id to key_id;
    alter table public.store_license_keys rename column ls_order_id to order_id;
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'store_events' and column_name = 'ls_object_id') then
    alter table public.store_events rename column ls_object_id to object_id;
  end if;
end $$;

-- One row per order (Dodo calls it a payment; kept up to date as it changes, e.g. refunds).
create table if not exists public.store_orders (
  order_id            text primary key,          -- Dodo payment id (pay_...)
  status              text not null default 'unknown', -- paid | refunded | partial_refund | chargeback | ...
  test_mode           boolean not null default false,
  customer_id         text,                      -- Dodo customer id (cus_...)
  customer_name       text,
  customer_email      text,
  product_id          text,
  product_name        text,
  currency            text,
  tax                 integer,                   -- in the smallest unit (paise, cents)
  total               integer,
  settlement_amount   integer,                   -- what Dodo pays you, in settlement_currency
  settlement_currency text,
  refunded            boolean not null default false,
  refunded_at         timestamptz,
  refunded_amount     integer,
  created_at          timestamptz,
  updated_at          timestamptz,
  synced_at           timestamptz not null default now(),
  raw                 jsonb not null default '{}'::jsonb
);
alter table public.store_orders
  alter column status set default 'unknown',
  add column if not exists customer_id text,
  add column if not exists product_id text,
  add column if not exists settlement_currency text;
create index if not exists store_orders_created_idx on public.store_orders (created_at desc);
create index if not exists store_orders_email_idx on public.store_orders (lower(customer_email));

-- One row per license key. Only the short form (first and last four characters) is
-- stored, never the full key; the full key stays in Dodo.
create table if not exists public.store_license_keys (
  key_id           text primary key,             -- Dodo license key id (lic_...)
  order_id         text,                         -- the payment it came from
  key_short        text,
  status           text,                         -- active | expired | disabled
  disabled         boolean not null default false,
  activation_limit integer,
  instances_count  integer,
  product_id       text,
  customer_id      text,
  test_mode        boolean not null default false,
  created_at       timestamptz,
  expires_at       timestamptz,
  synced_at        timestamptz not null default now()
);
alter table public.store_license_keys
  add column if not exists product_id text,
  add column if not exists customer_id text,
  add column if not exists expires_at timestamptz;
create index if not exists store_license_keys_order_idx on public.store_license_keys (order_id);

-- An audit trail: every notification received and every automatic action taken.
create table if not exists public.store_events (
  id          bigint generated always as identity primary key,
  received_at timestamptz not null default now(),
  event_name  text not null,                     -- payment.succeeded, refund.succeeded, key_disable, sync, ...
  object_id   text,
  test_mode   boolean not null default false,
  outcome     text not null,                     -- ok | skipped | error
  detail      text
);
create index if not exists store_events_received_idx on public.store_events (received_at desc);
create index if not exists store_events_object_idx on public.store_events (object_id);

-- Lock them down: row level security on, and no policies, so anon/authenticated get nothing.
alter table public.store_orders enable row level security;
alter table public.store_license_keys enable row level security;
alter table public.store_events enable row level security;
revoke all on public.store_orders, public.store_license_keys, public.store_events from anon, authenticated;

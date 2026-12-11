-- ============================================================================
-- MRP Pilot — Supabase schema
-- Run once in Supabase Dashboard -> SQL Editor (see README).
-- Design rules (from mrp-launch-implementation-plan-3-5-users.md):
--   * business_id on every table; Row-Level Security on every table.
--   * Stock is NEVER edited directly. Every change goes through the
--     apply_movement() RPC: one transaction that validates on-hand at
--     commit, writes the movement row, and updates stock atomically.
--     Simultaneous users: first commit wins, second gets a clear error.
--   * Movements are idempotent on idempotency_key (double-tap / retry safe)
--     and immutable (corrections are reversing movements).
-- ============================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- businesses
create table if not exists public.businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

-- --------------------------------------------------------------- memberships
-- One row per (business, auth user). role drives RLS; pin_hash is the
-- fast-switch PIN for shared tablets, hashed server-side (never plaintext).
create table if not exists public.memberships (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null,
  role text not null check (role in ('owner','admin','parts','tech')),
  pin_hash text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, user_id)
);

-- ------------------------------------------------------- managed dropdowns
create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null, unique (business_id, name)
);
create table if not exists public.units (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null, unique (business_id, name)
);
create table if not exists public.suppliers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null, unique (business_id, name)
);
create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null, unique (business_id, name)
);

create table if not exists public.locations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  code text not null,           -- e.g. BIN-C1, printed on the bin label
  name text not null default '',
  unique (business_id, code)
);

-- --------------------------------------------------------------------- parts
create table if not exists public.parts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  part_number text not null,    -- shop's own number
  barcode text,                 -- supplier barcode, saved separately
  description text not null default '',
  category_id uuid references public.categories(id),
  unit_id uuid references public.units(id),
  supplier_id uuid references public.suppliers(id),
  cost numeric(12,2) not null default 0,
  reorder_point numeric(12,3) not null default 0,
  lead_time_days int not null default 0,
  created_at timestamptz not null default now(),
  unique (business_id, part_number),
  unique (business_id, barcode)  -- scan-to-add can never create a duplicate
);

-- ---------------------------------------------------------------------- jobs
create table if not exists public.jobs (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  number text not null,         -- job / RO number
  customer_id uuid references public.customers(id),
  status text not null default 'open' check (status in ('open','done')),
  note text not null default '',
  created_at timestamptz not null default now(),
  unique (business_id, number)
);

-- --------------------------------------------------------------------- stock
create table if not exists public.stock (
  business_id uuid not null references public.businesses(id) on delete cascade,
  part_id uuid not null references public.parts(id) on delete cascade,
  location_id uuid not null references public.locations(id) on delete cascade,
  qty numeric(12,3) not null default 0,
  primary key (part_id, location_id)
);

-- ----------------------------------------------------------------- movements
create table if not exists public.movements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  type text not null check (type in ('check_in','issue','return','transfer','count')),
  part_id uuid not null references public.parts(id),
  qty numeric(12,3) not null check (qty > 0),
  from_location_id uuid references public.locations(id),
  to_location_id uuid references public.locations(id),
  job_id uuid references public.jobs(id),
  user_id uuid not null references auth.users(id),
  idempotency_key text not null,
  note text not null default '',
  created_at timestamptz not null default now(),
  unique (business_id, idempotency_key)
);

-- Optional planned material list per job (shortage warnings).
create table if not exists public.job_lines (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  job_id uuid not null references public.jobs(id) on delete cascade,
  part_id uuid not null references public.parts(id),
  qty_planned numeric(12,3) not null default 0,
  unique (job_id, part_id)
);

-- ------------------------------------------------------------------ settings
create table if not exists public.settings (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  permissions jsonb not null default '{}'::jsonb,  -- role -> [permission,...]
  allow_negative boolean not null default false,
  default_category_id uuid references public.categories(id),
  default_unit_id uuid references public.units(id),
  updated_at timestamptz not null default now()
);

-- Scoped API keys for the future integration layer (hashed, never plaintext).
create table if not exists public.api_keys (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  label text not null,
  key_hash text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

-- ============================================================ helper functions
create or replace function public.my_role(p_business_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select role from public.memberships
  where business_id = p_business_id and user_id = auth.uid() and active
$$;

create or replace function public.is_member(p_business_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.memberships
    where business_id = p_business_id and user_id = auth.uid() and active
  )
$$;

-- Permission check honoring the settings matrix, with sane role defaults.
create or replace function public.has_permission(p_business_id uuid, p_permission text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v_role text := public.my_role(p_business_id);
  v_matrix jsonb;
begin
  if v_role is null then return false; end if;
  if v_role in ('owner','admin') then return true; end if;
  select permissions into v_matrix from public.settings where business_id = p_business_id;
  if v_matrix is not null and v_matrix ? v_role then
    return (v_matrix -> v_role) @> to_jsonb(p_permission);
  end if;
  -- Defaults mirror lib/types.ts DEFAULT_PERMISSIONS.
  if v_role = 'parts' then
    return p_permission in ('receive','issue','transfer','count','edit_parts','edit_locations','see_costs','see_reports');
  end if;
  return p_permission = 'issue';  -- tech
end $$;

-- ======================================================== movement transaction
-- The heart of simultaneous multi-user use. Called via supabase.rpc().
create or replace function public.apply_movement(
  p_business_id uuid,
  p_type text,
  p_part_id uuid,
  p_qty numeric,
  p_from_location_id uuid default null,
  p_to_location_id uuid default null,
  p_job_id uuid default null,
  p_idempotency_key text default null,
  p_note text default ''
) returns public.movements
language plpgsql security definer set search_path = public as $$
declare
  v_existing public.movements;
  v_movement public.movements;
  v_have numeric;
  v_allow_negative boolean;
  v_part_number text;
  v_loc_code text;
  v_perm text;
begin
  if not public.is_member(p_business_id) then
    raise exception 'Not a member of this business.';
  end if;
  v_perm := case p_type
    when 'check_in' then 'receive'
    when 'issue' then 'issue'
    when 'return' then 'issue'
    when 'transfer' then 'transfer'
    when 'count' then 'count'
    else null end;
  if v_perm is null or not public.has_permission(p_business_id, v_perm) then
    raise exception 'Your role cannot record a % movement.', p_type;
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'Quantity must be greater than zero.';
  end if;
  if p_type = 'issue' and p_job_id is null then
    raise exception 'Issuing requires a job.';
  end if;
  if p_type = 'transfer' and (p_from_location_id is null or p_to_location_id is null
                              or p_from_location_id = p_to_location_id) then
    raise exception 'Transfer needs two different locations.';
  end if;

  -- Idempotency: a retry with the same key returns the original movement.
  if p_idempotency_key is not null then
    select * into v_existing from public.movements
    where business_id = p_business_id and idempotency_key = p_idempotency_key;
    if found then return v_existing; end if;
  end if;

  select allow_negative into v_allow_negative
  from public.settings where business_id = p_business_id;
  v_allow_negative := coalesce(v_allow_negative, false);

  -- Lock the source stock row so simultaneous issues serialize here:
  -- first commit wins, second re-reads the new balance and is rejected.
  if p_type in ('issue','transfer') and p_from_location_id is not null then
    insert into public.stock (business_id, part_id, location_id, qty)
    values (p_business_id, p_part_id, p_from_location_id, 0)
    on conflict (part_id, location_id) do nothing;

    select qty into v_have from public.stock
    where part_id = p_part_id and location_id = p_from_location_id
    for update;

    if not v_allow_negative and coalesce(v_have,0) < p_qty then
      select part_number into v_part_number from public.parts where id = p_part_id;
      select code into v_loc_code from public.locations where id = p_from_location_id;
      raise exception 'Only % left at % for %.', coalesce(v_have,0), v_loc_code, v_part_number;
    end if;
  end if;

  -- Apply stock deltas.
  if p_type in ('check_in','return') and p_to_location_id is not null then
    insert into public.stock (business_id, part_id, location_id, qty)
    values (p_business_id, p_part_id, p_to_location_id, p_qty)
    on conflict (part_id, location_id)
    do update set qty = public.stock.qty + excluded.qty;
  elsif p_type = 'issue' and p_from_location_id is not null then
    update public.stock set qty = qty - p_qty
    where part_id = p_part_id and location_id = p_from_location_id;
  elsif p_type = 'transfer' then
    update public.stock set qty = qty - p_qty
    where part_id = p_part_id and location_id = p_from_location_id;
    insert into public.stock (business_id, part_id, location_id, qty)
    values (p_business_id, p_part_id, p_to_location_id, p_qty)
    on conflict (part_id, location_id)
    do update set qty = public.stock.qty + excluded.qty;
  elsif p_type = 'count' and p_to_location_id is not null then
    -- p_qty is the counted on-hand; set balance to it.
    insert into public.stock (business_id, part_id, location_id, qty)
    values (p_business_id, p_part_id, p_to_location_id, p_qty)
    on conflict (part_id, location_id)
    do update set qty = excluded.qty;
  end if;

  insert into public.movements (
    business_id, type, part_id, qty, from_location_id, to_location_id,
    job_id, user_id, idempotency_key, note
  ) values (
    p_business_id, p_type, p_part_id, p_qty, p_from_location_id,
    p_to_location_id, p_job_id, auth.uid(),
    coalesce(p_idempotency_key, gen_random_uuid()::text), coalesce(p_note,'')
  ) returning * into v_movement;

  return v_movement;
end $$;

-- ==================================================================== RLS
alter table public.businesses  enable row level security;
alter table public.memberships enable row level security;
alter table public.categories  enable row level security;
alter table public.units       enable row level security;
alter table public.suppliers   enable row level security;
alter table public.customers   enable row level security;
alter table public.locations   enable row level security;
alter table public.parts       enable row level security;
alter table public.jobs        enable row level security;
alter table public.stock       enable row level security;
alter table public.movements   enable row level security;
alter table public.job_lines   enable row level security;
alter table public.settings    enable row level security;
alter table public.api_keys    enable row level security;

-- Businesses: members can read their business; owner/admin can rename.
create policy businesses_read on public.businesses for select
  using (public.is_member(id));
create policy businesses_update on public.businesses for update
  using (public.my_role(id) in ('owner','admin'));

-- Memberships: members read the roster; owner/admin manage people.
-- (Guard "last active owner" in the app + a trigger can be added later.)
create policy memberships_read on public.memberships for select
  using (public.is_member(business_id));
create policy memberships_write on public.memberships for all
  using (public.has_permission(business_id, 'manage_people'))
  with check (public.has_permission(business_id, 'manage_people'));

-- Reference data + operational tables: members read; writes by permission.
-- NOTE: stock and movements have NO direct write policy on purpose —
-- all writes go through apply_movement() (security definer).
do $$
declare t text;
begin
  foreach t in array array['categories','units','suppliers','customers','locations','parts','jobs','job_lines','stock','movements','settings']
  loop
    execute format(
      'create policy %I_read on public.%I for select using (public.is_member(business_id))', t, t);
  end loop;
end $$;

create policy categories_write on public.categories for all
  using (public.has_permission(business_id, 'manage_settings'))
  with check (public.has_permission(business_id, 'manage_settings'));
create policy units_write on public.units for all
  using (public.has_permission(business_id, 'manage_settings'))
  with check (public.has_permission(business_id, 'manage_settings'));
create policy suppliers_write on public.suppliers for all
  using (public.has_permission(business_id, 'manage_settings'))
  with check (public.has_permission(business_id, 'manage_settings'));
create policy customers_write on public.customers for all
  using (public.has_permission(business_id, 'manage_settings'))
  with check (public.has_permission(business_id, 'manage_settings'));
create policy locations_write on public.locations for all
  using (public.has_permission(business_id, 'edit_locations'))
  with check (public.has_permission(business_id, 'edit_locations'));
create policy parts_write on public.parts for all
  using (public.has_permission(business_id, 'edit_parts'))
  with check (public.has_permission(business_id, 'edit_parts'));
create policy jobs_write on public.jobs for all
  using (public.has_permission(business_id, 'edit_jobs'))
  with check (public.has_permission(business_id, 'edit_jobs'));
create policy job_lines_write on public.job_lines for all
  using (public.has_permission(business_id, 'edit_jobs'))
  with check (public.has_permission(business_id, 'edit_jobs'));
create policy settings_write on public.settings for all
  using (public.has_permission(business_id, 'manage_settings'))
  with check (public.has_permission(business_id, 'manage_settings'));

-- API keys: owner/admin only, and hashes never leave via select to others.
create policy api_keys_all on public.api_keys for all
  using (public.my_role(business_id) in ('owner','admin'))
  with check (public.my_role(business_id) in ('owner','admin'));

-- Realtime: live updates to every signed-in screen. Adds every table the
-- UI renders from to the publication (idempotent — safe to re-run, and the
-- same block lives in realtime.sql for projects created before this line
-- covered all tables). Also enable Realtime for these tables in
-- Dashboard -> Database -> Replication if your project requires it.
do $$
declare t text;
begin
  foreach t in array array['stock','movements','parts','jobs','locations',
    'categories','units','suppliers','customers','memberships','settings','job_lines']
  loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;


-- ==================================================================== grants
-- RLS policies are not enough: Postgres also needs table privileges for
-- the authenticated role, or login works and the first read fails with
-- "permission denied for table memberships". (Same block as fix-grants.sql,
-- kept for projects created before this was baked in. Safe to re-run.)
grant usage on schema public to authenticated;

-- Read/write tables (RLS still restricts rows per business/role)
grant select, insert, update, delete on
  public.businesses, public.memberships, public.categories, public.units,
  public.suppliers, public.customers, public.locations, public.parts,
  public.jobs, public.job_lines, public.settings
to authenticated;

-- Stock/movements: read-only direct access; writes only via apply_movement()
grant select on public.stock, public.movements to authenticated;

-- API keys: owner/admin via RLS
grant select, insert, update, delete on public.api_keys to authenticated;

-- Functions used by policies and the app
grant execute on function public.my_role(uuid) to authenticated;
grant execute on function public.is_member(uuid) to authenticated;
grant execute on function public.has_permission(uuid, text) to authenticated;
grant execute on function public.apply_movement(uuid, text, uuid, numeric, uuid, uuid, uuid, text, text) to authenticated;

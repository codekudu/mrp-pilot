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

-- pgcrypto: Supabase installs it in the `extensions` schema. If it is
-- already installed (public or extensions) this is a no-op; the PIN
-- functions below use search_path = public, extensions so unqualified
-- crypt()/gen_salt() resolve wherever the extension lives.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------- businesses
create table if not exists public.businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

-- --------------------------------------------------------------- memberships
-- One row per person in the business. user_id links the (few) people with
-- a Supabase Auth login — typically just the owner/admin who signs the
-- shared device in. PIN-only techs have user_id null and switch identity
-- with a PIN (see pin_credentials + verify_pin below); no per-tech
-- Supabase accounts needed. role drives RLS + UI gating.
create table if not exists public.memberships (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  display_name text not null,
  role text not null check (role in ('owner','admin','parts','tech')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, user_id)
);

-- ------------------------------------------------------------ PIN credentials
-- Separate table on purpose: memberships is readable by every member
-- (roster), so the hash must not live there. This table has NO client
-- privileges at all — only the security-definer PIN functions touch it.
create table if not exists public.pin_credentials (
  membership_id uuid primary key references public.memberships(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  pin_hash text not null,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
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
  archived boolean not null default false,  -- discontinued: hidden, history kept
  archived_at timestamptz,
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
  created_by_membership_id uuid references public.memberships(id),
  created_by_name text,          -- who created it (PIN actor snapshot)
  closed_by_membership_id uuid references public.memberships(id),
  closed_by_name text,          -- who closed it out (PIN actor snapshot)
  closed_at timestamptz,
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
  user_id uuid not null references auth.users(id),  -- device session login
  actor_membership_id uuid references public.memberships(id),  -- PIN actor
  actor_name text,  -- actor display-name snapshot for the audit trail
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

create index if not exists movements_actor_idx
  on public.movements (business_id, actor_membership_id, created_at desc);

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
  if v_role = 'owner' then return true; end if;
  select permissions into v_matrix from public.settings where business_id = p_business_id;
  if v_role = 'admin' and p_permission not in ('close_jobs', 'create_jobs') then return true; end if;
  if v_matrix is not null and v_matrix ? v_role then
    return (v_matrix -> v_role) @> to_jsonb(p_permission);
  end if;
  if v_role = 'admin' then return true; end if;  -- close/create default on
  if v_role = 'parts' then
    return p_permission in ('receive','issue','transfer','count','edit_parts','create_jobs','close_jobs','edit_locations','see_costs','see_reports');
  end if;
  return p_permission in ('issue','create_jobs','close_jobs');  -- tech
end $$;

-- ============================================================ actor helpers
create or replace function public.actor_role(p_business_id uuid, p_actor_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select role from public.memberships
  where id = p_actor_id and business_id = p_business_id and active
$$;

-- Permission check for a PIN actor (not the auth session), honoring the
-- settings matrix with the same defaults as has_permission().
create or replace function public.actor_has_permission(
  p_business_id uuid, p_actor_id uuid, p_permission text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v_role text := public.actor_role(p_business_id, p_actor_id);
  v_matrix jsonb;
begin
  if v_role is null then return false; end if;
  if v_role = 'owner' then return true; end if;
  select permissions into v_matrix from public.settings where business_id = p_business_id;
  if v_role = 'admin' and p_permission not in ('close_jobs', 'create_jobs') then return true; end if;
  if v_matrix is not null and v_matrix ? v_role then
    return (v_matrix -> v_role) @> to_jsonb(p_permission);
  end if;
  if v_role = 'admin' then return true; end if;  -- close/create default on
  if v_role = 'parts' then
    return p_permission in ('receive','issue','transfer','count','edit_parts','create_jobs','close_jobs','edit_locations','see_costs','see_reports');
  end if;
  return p_permission in ('issue','create_jobs','close_jobs');  -- tech
end $$;

-- Which roster members have a PIN (never the hash itself).
create or replace function public.member_pin_status(p_business_id uuid)
returns table (membership_id uuid, has_pin boolean, locked boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_member(p_business_id) then
    raise exception 'Not a member of this business.';
  end if;
  return query
    select mb.id,
           pc.membership_id is not null,
           coalesce(pc.locked_until > now(), false)
    from public.memberships mb
    left join public.pin_credentials pc on pc.membership_id = mb.id
    where mb.business_id = p_business_id;
end $$;

-- Verify a PIN. Returns jsonb {ok, error} instead of raising, so failed
-- attempts are recorded (an exception would roll the increment back).
-- 5 wrong attempts locks that user for 5 minutes.
create or replace function public.verify_pin(
  p_business_id uuid, p_membership_id uuid, p_pin text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  v_cred public.pin_credentials;
  v_member public.memberships;
begin
  if not public.is_member(p_business_id) then
    return jsonb_build_object('ok', false, 'error', 'This device is not signed in to that business.');
  end if;
  select * into v_member from public.memberships
  where id = p_membership_id and business_id = p_business_id;
  if not found or not v_member.active then
    return jsonb_build_object('ok', false, 'error', 'That user is not active. Ask an admin.');
  end if;
  select * into v_cred from public.pin_credentials
  where membership_id = p_membership_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'No PIN set for this user yet — ask an admin to set one in Settings → People.');
  end if;
  if v_cred.locked_until is not null and v_cred.locked_until > now() then
    return jsonb_build_object('ok', false, 'error',
      'Too many wrong PINs. Try again after ' ||
      to_char(v_cred.locked_until, 'HH24:MI') || ', or ask an admin to reset the PIN.');
  end if;
  if v_cred.pin_hash = crypt(coalesce(p_pin, ''), v_cred.pin_hash) then
    update public.pin_credentials
    set failed_attempts = 0, locked_until = null, updated_at = now()
    where membership_id = p_membership_id;
    return jsonb_build_object('ok', true);
  end if;
  update public.pin_credentials
  set failed_attempts = failed_attempts + 1,
      locked_until = case when failed_attempts + 1 >= 5
                          then now() + interval '5 minutes' else locked_until end,
      updated_at = now()
  where membership_id = p_membership_id
  returning * into v_cred;
  if v_cred.failed_attempts >= 5 then
    return jsonb_build_object('ok', false, 'error',
      'Wrong PIN. Locked for 5 minutes after 5 wrong attempts.');
  end if;
  return jsonb_build_object('ok', false, 'error',
    'Wrong PIN. ' || (5 - v_cred.failed_attempts) || ' attempt(s) left before a 5-minute lock.');
end $$;

-- Set/reset a PIN. Caller (auth session) needs manage_people; only an
-- owner can set an owner's PIN.
create or replace function public.set_pin(
  p_business_id uuid, p_membership_id uuid, p_pin text)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare v_target public.memberships;
begin
  if not public.has_permission(p_business_id, 'manage_people') then
    raise exception 'Your role cannot manage people.';
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,8}$' then
    raise exception 'PIN must be 4 to 8 digits.';
  end if;
  select * into v_target from public.memberships
  where id = p_membership_id and business_id = p_business_id;
  if not found then raise exception 'User not found in this business.'; end if;
  if v_target.role = 'owner' and public.my_role(p_business_id) <> 'owner' then
    raise exception 'Only an owner can set an owner''s PIN.';
  end if;
  insert into public.pin_credentials (membership_id, business_id, pin_hash)
  values (p_membership_id, p_business_id, crypt(p_pin, gen_salt('bf')))
  on conflict (membership_id) do update
    set pin_hash = excluded.pin_hash, failed_attempts = 0,
        locked_until = null, updated_at = now();
end $$;

create or replace function public.clear_pin(
  p_business_id uuid, p_membership_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_target public.memberships;
begin
  if not public.has_permission(p_business_id, 'manage_people') then
    raise exception 'Your role cannot manage people.';
  end if;
  select * into v_target from public.memberships
  where id = p_membership_id and business_id = p_business_id;
  if not found then raise exception 'User not found in this business.'; end if;
  if v_target.role = 'owner' and public.my_role(p_business_id) <> 'owner' then
    raise exception 'Only an owner can clear an owner''s PIN.';
  end if;
  delete from public.pin_credentials where membership_id = p_membership_id;
end $$;

-- Add a PIN-only user (no Supabase Auth account). Returns membership id.
create or replace function public.create_pin_user(
  p_business_id uuid, p_display_name text, p_role text, p_pin text)
returns uuid language plpgsql security definer set search_path = public, extensions as $$
declare v_id uuid;
begin
  if not public.has_permission(p_business_id, 'manage_people') then
    raise exception 'Your role cannot manage people.';
  end if;
  if p_display_name is null or btrim(p_display_name) = '' then
    raise exception 'Name is required.';
  end if;
  if p_role not in ('owner','admin','parts','tech') then
    raise exception 'Unknown role %.', p_role;
  end if;
  if p_role = 'owner' and public.my_role(p_business_id) <> 'owner' then
    raise exception 'Only an owner can add another owner.';
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,8}$' then
    raise exception 'PIN must be 4 to 8 digits.';
  end if;
  insert into public.memberships (business_id, user_id, display_name, role)
  values (p_business_id, null, btrim(p_display_name), p_role)
  returning id into v_id;
  insert into public.pin_credentials (membership_id, business_id, pin_hash)
  values (v_id, p_business_id, crypt(p_pin, gen_salt('bf')));
  return v_id;
end $$;

-- Remove a user. PIN-only users with no movement history are deleted;
-- anyone with history (or an auth login) is deactivated + PIN cleared so
-- the audit trail keeps its names. Returns 'deleted' or 'deactivated'.
create or replace function public.remove_member(
  p_business_id uuid, p_membership_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_target public.memberships;
begin
  if not public.has_permission(p_business_id, 'manage_people') then
    raise exception 'Your role cannot manage people.';
  end if;
  select * into v_target from public.memberships
  where id = p_membership_id and business_id = p_business_id;
  if not found then raise exception 'User not found in this business.'; end if;
  if v_target.user_id is not null and v_target.user_id = auth.uid() then
    raise exception 'You cannot remove your own login.';
  end if;
  if v_target.role = 'owner' and public.my_role(p_business_id) <> 'owner' then
    raise exception 'Only an owner can remove an owner.';
  end if;
  if v_target.user_id is null
     and not exists (select 1 from public.movements
                     where actor_membership_id = p_membership_id) then
    delete from public.memberships where id = p_membership_id;
    return 'deleted';
  end if;
  delete from public.pin_credentials where membership_id = p_membership_id;
  update public.memberships set active = false where id = p_membership_id;
  return 'deactivated';
end $$;

-- Guard: last active owner can never be demoted/deactivated/deleted, and
-- only an owner can create/promote/modify an owner. SQL Editor / service
-- role (auth.uid() null) bypasses so seeding still works.
create or replace function public.guard_membership_change()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_caller_role text; v_other_owners int;
begin
  if auth.uid() is null then
    return coalesce(new, old);
  end if;
  v_caller_role := public.my_role(coalesce(new.business_id, old.business_id));
  if tg_op = 'INSERT' then
    if new.role = 'owner' and v_caller_role <> 'owner' then
      raise exception 'Only an owner can add another owner.';
    end if;
    return new;
  end if;
  if old.role = 'owner' and v_caller_role <> 'owner' then
    raise exception 'Only an owner can change an owner.';
  end if;
  if tg_op = 'UPDATE' and new.role = 'owner' and old.role <> 'owner'
     and v_caller_role <> 'owner' then
    raise exception 'Only an owner can promote someone to owner.';
  end if;
  if old.role = 'owner' and old.active
     and (tg_op = 'DELETE' or new.role <> 'owner' or not new.active) then
    select count(*) into v_other_owners from public.memberships
    where business_id = old.business_id and role = 'owner' and active
      and id <> old.id;
    if v_other_owners = 0 then
      raise exception 'The last active owner cannot be demoted, deactivated or removed.';
    end if;
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists memberships_guard on public.memberships;
create trigger memberships_guard
  before insert or update or delete on public.memberships
  for each row execute function public.guard_membership_change();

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
  p_note text default '',
  p_actor_membership_id uuid default null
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
  v_actor public.memberships;
  v_job public.jobs;
  v_outstanding numeric;
  v_part public.parts;
begin
  -- The device session must belong to the business (security boundary).
  if not public.is_member(p_business_id) then
    raise exception 'Not a member of this business.';
  end if;
  -- Resolve the actor: explicit PIN actor, else the auth user's membership.
  if p_actor_membership_id is not null then
    select * into v_actor from public.memberships
    where id = p_actor_membership_id and business_id = p_business_id;
  else
    select * into v_actor from public.memberships
    where business_id = p_business_id and user_id = auth.uid() and active
    order by created_at limit 1;
  end if;
  if not found or not v_actor.active then
    raise exception 'That user is not active in this business. Switch user and try again.';
  end if;
  v_perm := case p_type
    when 'check_in' then 'receive'
    when 'issue' then 'issue'
    when 'return' then 'issue'
    when 'transfer' then 'transfer'
    when 'count' then 'count'
    else null end;
  if v_perm is null
     or not public.actor_has_permission(p_business_id, v_actor.id, v_perm) then
    raise exception '% (%) cannot record a % movement.',
      v_actor.display_name, v_actor.role, p_type;
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'Quantity must be greater than zero.';
  end if;

  -- Idempotency before the return cap: a retry of an already-recorded
  -- return must hand back the original row, not fail the cap it used up.
  if p_idempotency_key is not null then
    select * into v_existing from public.movements
    where business_id = p_business_id and idempotency_key = p_idempotency_key;
    if found then return v_existing; end if;
  end if;

  -- The part must exist in this business. Archived (discontinued)
  -- parts can't move — except a return of one still out on a job, so
  -- stock issued before archiving can always come back.
  select * into v_part from public.parts
  where id = p_part_id and business_id = p_business_id;
  if not found then
    raise exception 'Part not found.';
  end if;
  if v_part.archived and p_type <> 'return' then
    raise exception '% is archived — ask Admin/Parts to reactivate it before moving it.',
      v_part.part_number;
  end if;

  if p_type = 'issue' and p_job_id is null then
    raise exception 'Issuing requires a job.';
  end if;
  if p_type = 'issue' and p_from_location_id is null then
    raise exception 'Pick where the part is coming from.';
  end if;
  if p_type in ('check_in','count') and p_to_location_id is null then
    raise exception 'Pick the destination location.';
  end if;
  if p_type = 'transfer' and (p_from_location_id is null or p_to_location_id is null
                              or p_from_location_id = p_to_location_id) then
    raise exception 'Transfer needs two different locations.';
  end if;

  -- A return only ever reverses an issue to a specific job. It is never
  -- a way to add stock: no job, a job from another business, a part that
  -- was never issued to that job, or more than is still out on it all
  -- fail here, whatever the client sent. New stock comes in through
  -- check_in (receive permission), not return.
  if p_type = 'return' and p_job_id is null then
    raise exception 'Returns must come from a job — open the job and return the part from there. To add new stock, use Receive into stock.';
  end if;
  if p_type in ('issue','return') then
    -- Lock the job row so simultaneous issues/returns against the same
    -- job serialize and the outstanding cap below can't be raced.
    select * into v_job from public.jobs
    where id = p_job_id and business_id = p_business_id
    for update;
    if not found then
      raise exception 'Job not found.';
    end if;
  end if;
  if p_type = 'return' then
    if p_to_location_id is null then
      raise exception 'Pick the location to put the part back into.';
    end if;
    select coalesce(sum(case type when 'issue' then qty when 'return' then -qty else 0 end), 0)
      into v_outstanding
    from public.movements
    where business_id = p_business_id and job_id = p_job_id and part_id = p_part_id
      and type in ('issue','return');
    if p_qty > v_outstanding then
      raise exception 'Only % of this part are still out on job %. You can''t return more than was issued to that job.',
        trim_scale(v_outstanding), v_job.number;
    end if;
  end if;

  select allow_negative into v_allow_negative
  from public.settings where business_id = p_business_id;
  v_allow_negative := coalesce(v_allow_negative, false);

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
    insert into public.stock (business_id, part_id, location_id, qty)
    values (p_business_id, p_part_id, p_to_location_id, p_qty)
    on conflict (part_id, location_id)
    do update set qty = excluded.qty;
  end if;

  insert into public.movements (
    business_id, type, part_id, qty, from_location_id, to_location_id,
    job_id, user_id, actor_membership_id, actor_name, idempotency_key, note
  ) values (
    p_business_id, p_type, p_part_id, p_qty, p_from_location_id,
    p_to_location_id, p_job_id, auth.uid(), v_actor.id, v_actor.display_name,
    coalesce(p_idempotency_key, gen_random_uuid()::text), coalesce(p_note,'')
  ) returning * into v_movement;

  return v_movement;
end $$;

-- ======================================================== close out jobs
-- Techs close/reopen jobs as their PIN actor; validated here, not by
-- the device login's RLS. Stamps closed_by/at for the audit trail.
create or replace function public.set_job_status(
  p_business_id uuid,
  p_job_id uuid,
  p_status text,
  p_actor_membership_id uuid
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_actor public.memberships;
  v_job public.jobs;
begin
  -- The device session must belong to the business (security boundary).
  if not public.is_member(p_business_id) then
    raise exception 'Not a member of this business.';
  end if;
  if p_status not in ('open','done') then
    raise exception 'Job status must be open or done.';
  end if;
  select * into v_actor from public.memberships
  where id = p_actor_membership_id and business_id = p_business_id;
  if not found or not v_actor.active then
    raise exception 'That user is not active in this business. Switch user and try again.';
  end if;
  if not public.actor_has_permission(p_business_id, v_actor.id, 'close_jobs') then
    raise exception '% (%) cannot close out jobs. An admin can allow it in Settings → Permission matrix.',
      v_actor.display_name, v_actor.role;
  end if;
  select * into v_job from public.jobs
  where id = p_job_id and business_id = p_business_id
  for update;
  if not found then
    raise exception 'Job not found.';
  end if;
  if p_status = 'done' then
    update public.jobs set
      status = 'done',
      closed_by_membership_id = v_actor.id,
      closed_by_name = v_actor.display_name,
      closed_at = now()
    where id = p_job_id;
  else
    update public.jobs set
      status = 'open',
      closed_by_membership_id = null,
      closed_by_name = null,
      closed_at = null
    where id = p_job_id;
  end if;
  return p_status;
end $$;

-- ========================================================== create jobs
-- Any role with create_jobs (techs included, default on) creates a job
-- by typing or scanning its code; validated against the PIN actor.
-- Duplicate number returns the existing job (created=false).
create or replace function public.create_job(
  p_business_id uuid,
  p_number text,
  p_customer_id uuid,
  p_customer_name text,
  p_note text,
  p_actor_membership_id uuid
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_actor public.memberships;
  v_job public.jobs;
  v_number text := btrim(regexp_replace(coalesce(p_number, ''), '^JOB:', '', 'i'));
  v_customer_id uuid := p_customer_id;
  v_customer_name text := left(btrim(coalesce(p_customer_name, '')), 120);
begin
  -- The device session must belong to the business (security boundary).
  if not public.is_member(p_business_id) then
    raise exception 'Not a member of this business.';
  end if;
  select * into v_actor from public.memberships
  where id = p_actor_membership_id and business_id = p_business_id;
  if not found or not v_actor.active then
    raise exception 'That user is not active in this business. Switch user and try again.';
  end if;
  if not public.actor_has_permission(p_business_id, v_actor.id, 'create_jobs') then
    raise exception '% (%) cannot create jobs. An admin can allow it in Settings → Permission matrix.',
      v_actor.display_name, v_actor.role;
  end if;
  if v_number = '' then
    raise exception 'Job number is required — type it or scan the code on the job.';
  end if;
  if length(v_number) > 64 then
    raise exception 'That job number is too long (64 characters max).';
  end if;
  if v_number ~ '[[:cntrl:]]' then
    raise exception 'That job number has characters that can''t be used — check the code and try again.';
  end if;

  -- Serialize creates of the same number so two techs scanning the same
  -- paperwork at once get one job, not a duplicate or an error.
  perform pg_advisory_xact_lock(hashtext(p_business_id::text || ':' || lower(v_number)));

  select * into v_job from public.jobs
  where business_id = p_business_id and lower(number) = lower(v_number)
  limit 1;
  if found then
    return jsonb_build_object(
      'id', v_job.id, 'number', v_job.number,
      'status', v_job.status, 'created', false);
  end if;

  if v_customer_id is not null then
    if not exists (select 1 from public.customers
                   where id = v_customer_id and business_id = p_business_id) then
      raise exception 'That customer is not in this business.';
    end if;
  elsif v_customer_name <> '' then
    select id into v_customer_id from public.customers
    where business_id = p_business_id and lower(name) = lower(v_customer_name)
    limit 1;
    if v_customer_id is null then
      insert into public.customers (business_id, name)
      values (p_business_id, v_customer_name)
      returning id into v_customer_id;
    end if;
  end if;

  insert into public.jobs (
    business_id, number, customer_id, status, note,
    created_by_membership_id, created_by_name)
  values (
    p_business_id, v_number, v_customer_id, 'open',
    left(btrim(coalesce(p_note, '')), 500), v_actor.id, v_actor.display_name)
  returning * into v_job;

  return jsonb_build_object(
    'id', v_job.id, 'number', v_job.number,
    'status', v_job.status, 'created', true);
end $$;


-- ================================================= archive / delete parts
-- Archive = discontinued: hidden from Find/pickers/reorder, stock and
-- history kept, reactivatable. Delete is only for never-used mistakes:
-- no movement history, not planned on any job, no stock on hand.
-- Both validate the PIN actor's edit_parts permission server-side.
create or replace function public.set_part_archived(
  p_business_id uuid,
  p_part_id uuid,
  p_archived boolean,
  p_actor_membership_id uuid
) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_actor public.memberships;
  v_part public.parts;
begin
  if not public.is_member(p_business_id) then
    raise exception 'Not a member of this business.';
  end if;
  select * into v_actor from public.memberships
  where id = p_actor_membership_id and business_id = p_business_id;
  if not found or not v_actor.active then
    raise exception 'That user is not active in this business. Switch user and try again.';
  end if;
  if not public.actor_has_permission(p_business_id, v_actor.id, 'edit_parts') then
    raise exception '% (%) cannot archive or reactivate parts. An admin can allow "Add / edit parts" in Settings → Permission matrix.',
      v_actor.display_name, v_actor.role;
  end if;
  select * into v_part from public.parts
  where id = p_part_id and business_id = p_business_id
  for update;
  if not found then
    raise exception 'Part not found.';
  end if;
  update public.parts set
    archived = coalesce(p_archived, false),
    archived_at = case when coalesce(p_archived, false) then now() else null end
  where id = p_part_id;
  return coalesce(p_archived, false);
end $$;

create or replace function public.delete_part(
  p_business_id uuid,
  p_part_id uuid,
  p_actor_membership_id uuid
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_actor public.memberships;
  v_part public.parts;
begin
  if not public.is_member(p_business_id) then
    raise exception 'Not a member of this business.';
  end if;
  select * into v_actor from public.memberships
  where id = p_actor_membership_id and business_id = p_business_id;
  if not found or not v_actor.active then
    raise exception 'That user is not active in this business. Switch user and try again.';
  end if;
  if not public.actor_has_permission(p_business_id, v_actor.id, 'edit_parts') then
    raise exception '% (%) cannot delete parts. An admin can allow "Add / edit parts" in Settings → Permission matrix.',
      v_actor.display_name, v_actor.role;
  end if;
  -- Lock the part row so a movement/plan landing at the same moment
  -- serializes against the checks below.
  select * into v_part from public.parts
  where id = p_part_id and business_id = p_business_id
  for update;
  if not found then
    raise exception 'Part not found.';
  end if;
  if exists (select 1 from public.movements
             where business_id = p_business_id and part_id = p_part_id) then
    raise exception '% has movement history, so it can''t be deleted — archive it instead.',
      v_part.part_number;
  end if;
  if exists (select 1 from public.job_lines
             where business_id = p_business_id and part_id = p_part_id) then
    raise exception '% is planned on a job, so it can''t be deleted — remove it from the job plan first, or archive it instead.',
      v_part.part_number;
  end if;
  if exists (select 1 from public.stock
             where business_id = p_business_id and part_id = p_part_id and qty <> 0) then
    raise exception '% still has stock on hand, so it can''t be deleted — count or transfer it out first, or archive it instead.',
      v_part.part_number;
  end if;
  delete from public.stock
  where business_id = p_business_id and part_id = p_part_id;
  delete from public.parts where id = p_part_id;
  return 'deleted';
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
alter table public.pin_credentials enable row level security;
-- pin_credentials deliberately has NO policies and NO grants (see grants
-- section): clients cannot read or write PIN hashes at all.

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
revoke all on public.pin_credentials from public, anon, authenticated;
grant execute on function public.actor_role(uuid, uuid) to authenticated;
grant execute on function public.actor_has_permission(uuid, uuid, text) to authenticated;
grant execute on function public.member_pin_status(uuid) to authenticated;
grant execute on function public.verify_pin(uuid, uuid, text) to authenticated;
grant execute on function public.set_pin(uuid, uuid, text) to authenticated;
grant execute on function public.clear_pin(uuid, uuid) to authenticated;
grant execute on function public.create_pin_user(uuid, text, text, text) to authenticated;
grant execute on function public.remove_member(uuid, uuid) to authenticated;
grant execute on function public.apply_movement(uuid, text, uuid, numeric, uuid, uuid, uuid, text, text, uuid) to authenticated;
grant execute on function public.set_job_status(uuid, uuid, text, uuid) to authenticated;
grant execute on function public.create_job(uuid, text, uuid, text, text, uuid) to authenticated;
grant execute on function public.set_part_archived(uuid, uuid, boolean, uuid) to authenticated;
grant execute on function public.delete_part(uuid, uuid, uuid) to authenticated;

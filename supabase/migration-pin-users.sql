-- ============================================================================
-- Migration: PIN user switching (shared-device model)
-- Run ONCE in Supabase Dashboard -> SQL Editor on the already-live project.
-- Idempotent — safe to re-run. Fresh projects get all of this from
-- schema.sql and do NOT need this file.
--
-- Model: one Supabase Auth login signs the device in (owner/admin). Techs
-- then switch identity with a PIN roster ("Who's working?") — no per-tech
-- Supabase accounts. PINs are bcrypt-hashed in pin_credentials, a table
-- with NO client privileges at all: hashes are never readable from the
-- browser. Verification happens only inside verify_pin() (security
-- definer) with attempt counting + lockout. Every movement is stamped
-- with the PIN actor (actor_membership_id + actor_name), validated
-- server-side in apply_movement().
-- ============================================================================

-- pgcrypto: Supabase installs it in the `extensions` schema. If it is
-- already installed (public or extensions) this is a no-op; the PIN
-- functions below use search_path = public, extensions so unqualified
-- crypt()/gen_salt() resolve wherever the extension lives.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- PIN-only users have no auth account.
alter table public.memberships alter column user_id drop not null;

-- ------------------------------------------------------------ PIN credentials
-- Separate table on purpose: memberships is readable by every member
-- (roster), so the hash must not live there.
create table if not exists public.pin_credentials (
  membership_id uuid primary key references public.memberships(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  pin_hash text not null,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.pin_credentials enable row level security;
-- No policies + no grants: clients cannot read or write this table at all.
-- Only the security-definer functions below touch it.
revoke all on public.pin_credentials from public, anon, authenticated;

-- Move any legacy memberships.pin_hash values over, then drop the column
-- so no hash is ever exposed through the roster table.
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'memberships'
      and column_name = 'pin_hash'
  ) then
    insert into public.pin_credentials (membership_id, business_id, pin_hash)
    select id, business_id, pin_hash from public.memberships
    where pin_hash is not null and pin_hash <> ''
    on conflict (membership_id) do nothing;
    alter table public.memberships drop column pin_hash;
  end if;
end $$;

-- ------------------------------------------------------------- movement actor
alter table public.movements
  add column if not exists actor_membership_id uuid references public.memberships(id);
alter table public.movements
  add column if not exists actor_name text;

-- Backfill historical movements: actor = the auth user's membership.
update public.movements m
set actor_membership_id = mb.id, actor_name = mb.display_name
from public.memberships mb
where m.actor_membership_id is null
  and mb.business_id = m.business_id and mb.user_id = m.user_id;

create index if not exists movements_actor_idx
  on public.movements (business_id, actor_membership_id, created_at desc);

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
  if v_role in ('owner','admin') then return true; end if;
  select permissions into v_matrix from public.settings where business_id = p_business_id;
  if v_matrix is not null and v_matrix ? v_role then
    return (v_matrix -> v_role) @> to_jsonb(p_permission);
  end if;
  if v_role = 'parts' then
    return p_permission in ('receive','issue','transfer','count','edit_parts','edit_locations','see_costs','see_reports');
  end if;
  return p_permission = 'issue';  -- tech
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
-- New signature with PIN actor. Drop the old 9-arg version so PostgREST
-- never sees an ambiguous overload.
drop function if exists public.apply_movement(uuid, text, uuid, numeric, uuid, uuid, uuid, text, text);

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
  if p_type = 'issue' and p_job_id is null then
    raise exception 'Issuing requires a job.';
  end if;
  if p_type = 'transfer' and (p_from_location_id is null or p_to_location_id is null
                              or p_from_location_id = p_to_location_id) then
    raise exception 'Transfer needs two different locations.';
  end if;

  if p_idempotency_key is not null then
    select * into v_existing from public.movements
    where business_id = p_business_id and idempotency_key = p_idempotency_key;
    if found then return v_existing; end if;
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

-- ==================================================================== grants
grant execute on function public.actor_role(uuid, uuid) to authenticated;
grant execute on function public.actor_has_permission(uuid, uuid, text) to authenticated;
grant execute on function public.member_pin_status(uuid) to authenticated;
grant execute on function public.verify_pin(uuid, uuid, text) to authenticated;
grant execute on function public.set_pin(uuid, uuid, text) to authenticated;
grant execute on function public.clear_pin(uuid, uuid) to authenticated;
grant execute on function public.create_pin_user(uuid, text, text, text) to authenticated;
grant execute on function public.remove_member(uuid, uuid) to authenticated;
grant execute on function public.apply_movement(uuid, text, uuid, numeric, uuid, uuid, uuid, text, text, uuid) to authenticated;

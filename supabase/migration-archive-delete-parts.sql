-- Archive + delete parts — run ONCE in Supabase SQL Editor on the live
-- project (idempotent, safe to re-run). Fresh setups get this from
-- schema.sql and don't need this file.
--
-- What it does:
--  1. parts gain archived / archived_at. Archived = discontinued:
--     hidden from Find, part pickers and reorder/high-runner reports;
--     scanning its code says it's archived (Admin/Parts can open and
--     reactivate it). Stock, movement history and job costs are kept.
--  2. set_part_archived() / delete_part() RPCs validate the PIN
--     actor's edit_parts permission server-side (owner always).
--     Delete is only for never-used mistakes: it is blocked when the
--     part has any movement history, is planned on any job, or still
--     has stock on hand — archive instead in those cases.
--  3. apply_movement() now refuses movements on archived parts,
--     except returning one still out on a job so stock issued before
--     archiving can always come back.

-- ------------------------------------------------------------------ columns
alter table public.parts
  add column if not exists archived boolean not null default false,
  add column if not exists archived_at timestamptz;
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

grant execute on function public.set_part_archived(uuid, uuid, boolean, uuid) to authenticated;
grant execute on function public.delete_part(uuid, uuid, uuid) to authenticated;

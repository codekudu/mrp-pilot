-- Returns must come from a job — run ONCE in Supabase SQL Editor on the
-- live project (idempotent, safe to re-run). Fresh setups get this from
-- schema.sql and don't need this file. Run after migration-pin-users.sql
-- (apply_movement here is the PIN-actor version).
--
-- The loophole this closes: a tech could open the Return tab and
-- "return" any part in any quantity with no job attached, adding stock
-- to inventory out of thin air.
--
-- What it does:
--  1. apply_movement() now enforces, server-side, for type='return':
--       * a job is required (no job = no return);
--       * the job must belong to this business;
--       * the part must actually have been issued to that job;
--       * quantity is capped at net outstanding for that part+job
--         (issued to the job minus already returned from it) —
--         "Only N of this part are still out on job X";
--       * a destination location is required (the app defaults it to
--         the bin the part was issued from; any bin may be chosen).
--     The job row is locked during issue/return so simultaneous
--     returns against the same job can't race past the cap. Returns
--     from a finished job are allowed (late returns are legit).
--     Adding genuinely new stock stays check_in / "Receive into
--     stock", which needs the receive permission.
--     Same pass, related holes: issue now requires a source location
--     and a job in this business; check_in/count require a destination.
--  2. Saved permission matrix: 'receive' and 'count' are removed from
--     the tech role if a saved matrix grants them. Role defaults
--     already exclude them (tech = issue/return-from-job + close_jobs;
--     receive/count are Parts/Admin) — this only cleans up a matrix
--     saved with them ticked. An admin can re-tick them in
--     Settings -> Permission matrix afterwards if truly wanted.

-- ------------------------------------------- saved permission matrix
-- Strip receive/count from the tech array only; other roles untouched.
update public.settings
set permissions = jsonb_set(
  permissions, '{tech}',
  coalesce(
    (select jsonb_agg(elem)
     from jsonb_array_elements(permissions -> 'tech') as elem
     where elem not in ('"receive"'::jsonb, '"count"'::jsonb)),
    '["issue", "close_jobs"]'::jsonb))
where permissions ? 'tech'
  and (permissions -> 'tech' @> '"receive"'::jsonb
       or permissions -> 'tech' @> '"count"'::jsonb);

-- ------------------------------------------------- movement transaction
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

grant execute on function public.apply_movement(uuid, text, uuid, numeric, uuid, uuid, uuid, text, text, uuid) to authenticated;

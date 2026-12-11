-- Techs can close out jobs — run ONCE in Supabase SQL Editor on the live
-- project (idempotent, safe to re-run). Fresh setups get this from
-- schema.sql and don't need this file.
--
-- What it does:
--  1. jobs gain closed_by_membership_id / closed_by_name / closed_at so
--     the audit trail shows who closed a job and when.
--  2. New permission 'close_jobs' (Settings → Permission matrix, label
--     "Close out / reopen jobs"), default ON for owner/admin/parts/tech.
--     Added to any saved permission matrix that predates it.
--  3. set_job_status() RPC: validates the PIN actor (active member of
--     the business + close_jobs permission) server-side, like
--     apply_movement does for stock, then flips status and stamps
--     closed-by. Direct jobs writes still need edit_jobs via RLS, so a
--     tech PIN can close a job but cannot edit job details.

-- ------------------------------------------------------------------ columns
alter table public.jobs
  add column if not exists closed_by_membership_id uuid references public.memberships(id),
  add column if not exists closed_by_name text,
  add column if not exists closed_at timestamptz;

-- ------------------------------------------------- saved permission matrix
-- Append close_jobs to each role array that exists and lacks it. An empty
-- matrix ('{}') needs nothing: role defaults below already include it.
update public.settings
set permissions = permissions || jsonb_build_object(
  'owner', coalesce(permissions -> 'owner', '[]'::jsonb) || '"close_jobs"'::jsonb)
where permissions ? 'owner' and not (permissions -> 'owner' @> '"close_jobs"'::jsonb);

update public.settings
set permissions = permissions || jsonb_build_object(
  'admin', coalesce(permissions -> 'admin', '[]'::jsonb) || '"close_jobs"'::jsonb)
where permissions ? 'admin' and not (permissions -> 'admin' @> '"close_jobs"'::jsonb);

update public.settings
set permissions = permissions || jsonb_build_object(
  'parts', coalesce(permissions -> 'parts', '[]'::jsonb) || '"close_jobs"'::jsonb)
where permissions ? 'parts' and not (permissions -> 'parts' @> '"close_jobs"'::jsonb);

update public.settings
set permissions = permissions || jsonb_build_object(
  'tech', coalesce(permissions -> 'tech', '[]'::jsonb) || '"close_jobs"'::jsonb)
where permissions ? 'tech' and not (permissions -> 'tech' @> '"close_jobs"'::jsonb);

-- ------------------------------------------- permission defaults (mirrors
-- lib/types.ts). Owner always full access. Admin keeps full access except
-- close_jobs, which follows the matrix so it can be turned off per role.
create or replace function public.has_permission(p_business_id uuid, p_permission text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v_role text := public.my_role(p_business_id);
  v_matrix jsonb;
begin
  if v_role is null then return false; end if;
  if v_role = 'owner' then return true; end if;
  select permissions into v_matrix from public.settings where business_id = p_business_id;
  if v_role = 'admin' and p_permission <> 'close_jobs' then return true; end if;
  if v_matrix is not null and v_matrix ? v_role then
    return (v_matrix -> v_role) @> to_jsonb(p_permission);
  end if;
  if v_role = 'admin' then return true; end if;  -- close_jobs default on
  if v_role = 'parts' then
    return p_permission in ('receive','issue','transfer','count','edit_parts','close_jobs','edit_locations','see_costs','see_reports');
  end if;
  return p_permission in ('issue','close_jobs');  -- tech
end $$;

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
  if v_role = 'admin' and p_permission <> 'close_jobs' then return true; end if;
  if v_matrix is not null and v_matrix ? v_role then
    return (v_matrix -> v_role) @> to_jsonb(p_permission);
  end if;
  if v_role = 'admin' then return true; end if;  -- close_jobs default on
  if v_role = 'parts' then
    return p_permission in ('receive','issue','transfer','count','edit_parts','close_jobs','edit_locations','see_costs','see_reports');
  end if;
  return p_permission in ('issue','close_jobs');  -- tech
end $$;

-- ------------------------------------------------------------- close / reopen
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

grant execute on function public.set_job_status(uuid, uuid, text, uuid) to authenticated;

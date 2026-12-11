-- Techs can create jobs by typing or scanning — run ONCE in Supabase
-- SQL Editor on the live project (idempotent, safe to re-run). Fresh
-- setups get this from schema.sql and don't need this file.
--
-- What it does:
--  1. jobs gain created_by_membership_id / created_by_name so the audit
--     trail shows which PIN user created a job (created_at exists).
--  2. New permission 'create_jobs' (Settings → Permission matrix, label
--     "Create new jobs"), default ON for owner/admin/parts/tech.
--     Added to any saved permission matrix that predates it; an admin
--     can untick it per role afterwards. 'edit_jobs' now means editing
--     job details / planning material only.
--  3. create_job() RPC: validates the PIN actor (active member of the
--     business + create_jobs permission) server-side, like
--     apply_movement/set_job_status. Job numbers are arbitrary shop
--     codes (RO numbers, names off the paperwork): preserved as typed,
--     trimmed, max 64 chars. A duplicate number returns the existing
--     job (created=false) instead of erroring, so the app can offer to
--     open/use it. Optional customer: existing id, or a name that is
--     found-or-created inside the RPC (techs have no direct write
--     access to the customers table). Direct jobs writes still need
--     edit_jobs via RLS, so a tech PIN can create + close jobs but
--     cannot edit job details.

-- ------------------------------------------------------------------ columns
alter table public.jobs
  add column if not exists created_by_membership_id uuid references public.memberships(id),
  add column if not exists created_by_name text;

-- ------------------------------------------------- saved permission matrix
-- Append create_jobs to each role array that exists and lacks it. An
-- empty matrix ('{}') needs nothing: role defaults below include it.
update public.settings
set permissions = permissions || jsonb_build_object(
  'owner', coalesce(permissions -> 'owner', '[]'::jsonb) || '"create_jobs"'::jsonb)
where permissions ? 'owner' and not (permissions -> 'owner' @> '"create_jobs"'::jsonb);

update public.settings
set permissions = permissions || jsonb_build_object(
  'admin', coalesce(permissions -> 'admin', '[]'::jsonb) || '"create_jobs"'::jsonb)
where permissions ? 'admin' and not (permissions -> 'admin' @> '"create_jobs"'::jsonb);

update public.settings
set permissions = permissions || jsonb_build_object(
  'parts', coalesce(permissions -> 'parts', '[]'::jsonb) || '"create_jobs"'::jsonb)
where permissions ? 'parts' and not (permissions -> 'parts' @> '"create_jobs"'::jsonb);

update public.settings
set permissions = permissions || jsonb_build_object(
  'tech', coalesce(permissions -> 'tech', '[]'::jsonb) || '"create_jobs"'::jsonb)
where permissions ? 'tech' and not (permissions -> 'tech' @> '"create_jobs"'::jsonb);

-- ------------------------------------------- permission defaults (mirrors
-- lib/types.ts). Owner always full access. Admin keeps full access
-- except close_jobs/create_jobs, which follow the matrix so they can
-- be turned off per role.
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

-- ------------------------------------------------------------- create job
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

grant execute on function public.create_job(uuid, text, uuid, text, text, uuid) to authenticated;

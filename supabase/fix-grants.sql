-- Fix: "permission denied for table memberships" after login.
-- RLS policies exist, but Postgres table privileges were never granted
-- to the authenticated role. Run once in Supabase SQL Editor. Safe to re-run.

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

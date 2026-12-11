-- Realtime for existing projects.
-- If you already ran schema.sql before 2026-12-11, it only added the
-- `stock` table to the Realtime publication. Run this once in
-- SQL Editor so every shared table pushes live updates to signed-in
-- screens (movements, parts, jobs, locations, lists, roster, settings).
-- Idempotent — safe to re-run; tables already in the publication are skipped.

do $$
declare t text;
begin
  foreach t in array array['stock','movements','parts','jobs','locations',
    'categories','units','suppliers','customers','memberships','settings']
  loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

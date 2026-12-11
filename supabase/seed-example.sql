-- Example first-business setup. Run AFTER schema.sql and AFTER creating
-- the owner user in Dashboard -> Authentication -> Users.
-- Replace the email and business name, then run in the SQL Editor.

with biz as (
  insert into public.businesses (name) values ('REPLACE: Friend''s Truck Repair')
  returning id
), owner_user as (
  select id from auth.users where email = 'REPLACE-owner@example.com'
)
insert into public.memberships (business_id, user_id, display_name, role)
select biz.id, owner_user.id, 'Owner', 'owner' from biz, owner_user;

-- Starter dropdown lists + settings for that business.
-- (Find the business id with: select id, name from public.businesses;)
-- insert into public.categories (business_id, name) values
--   ('<business-id>', 'Filters'), ('<business-id>', 'Brakes'),
--   ('<business-id>', 'Electrical'), ('<business-id>', 'Engine'),
--   ('<business-id>', 'Fluids');
-- insert into public.units (business_id, name) values
--   ('<business-id>', 'ea'), ('<business-id>', 'case'), ('<business-id>', 'gal');
-- insert into public.settings (business_id) values ('<business-id>');

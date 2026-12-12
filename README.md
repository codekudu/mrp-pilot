# MRP Pilot — standalone parts inventory for 3–5 users

Standalone version of the Material Inventory MRP demo, built for the
friend's-truck-repair-shop pilot: scan parts into locations and out to jobs,
one shared live dataset, simultaneous check-in/out without double-spending
stock. Plan: `../mrp-launch-implementation-plan-3-5-users.md`.

## Architecture

```
Phones / tablets / desktop (PWA, installable)
  -> Next.js app (this repo) on Vercel — HTTPS, custom domain
  -> Supabase: Postgres + Auth + Row-Level Security + Realtime
       - apply_movement() RPC = the only way stock changes
         (transactional, on-hand validated at commit, idempotent)
       - RLS: every table scoped by business_id + role permission matrix
       - Realtime pushes stock changes to every signed-in screen
```

**Two views, one app** (mirrors the Material Inventory MRP space):
- **Admin view** (desktop-first, owner/admin/parts): sidebar nav — Dashboard
  (inventory value, low stock, parts short for open jobs, high-runners),
  Parts master (search + category/supplier filters, add/edit with
  unit/category/supplier dropdowns + add-new, part detail with stock by
  location and printable QR bin label), Locations (setup + stock per
  location), Move, Jobs (planned material, shortages, cost roll-up),
  Reports (reorder, high-runners, value by category/location, job cost,
  dead stock, activity by person, movement history, CSV), Settings control
  panel (business/defaults, people & roles, permission matrix, managed
  dropdown lists with rename/merge/delete, sticky save bar).
- **Tech view** (phone-first): bottom nav with a big orange Scan button —
  Find (big search, location chips, Issue/Transfer), Move
  (few taps, qty stepper, searchable part picker), Jobs (issue, return
  from the job, and **Mark job finished** / reopen). There is no Return
  tab: a return only ever reverses a part issued to a specific job, so
  returns start from that job's "Still out on this job" list and are
  capped at what's still out on it (enforced in the database RPC, not
  just the UI). Adding new stock is **Receive into stock**, Parts/Admin
  by default. Techs always land
  here; owner/admin/parts switch with the Admin/Tech toggle in the header.
  Techs default to issue/return-from-job + creating and closing out jobs — tick
  **Transfer parts between locations** for the tech role in
  Settings → Permission matrix if they should transfer between locations;
  untick **Close out / reopen jobs** there if techs should not close jobs.
  Receive/count are Parts/Admin by default; tick them for tech only if
  techs really should add stock or adjust counts.

**Scanner:** rear camera in HD with an aiming frame and "Scanning…"
status; reads QR, Data Matrix, PDF417, Aztec, Code 128/39/93, UPC/EAN,
ITF and Codabar (native BarcodeDetector on Chrome/Android, ZXing
elsewhere), torch toggle where supported, beep/vibration on a read,
photo-of-label fallback and manual entry. Every search/picker field has
its own **Scan** button beside it, scoped to that field — part search,
part picker, barcode field, location search/pickers, job search/pickers
and the create-job number field. There is no single multi-use scan
button in the footer/sidebar; what a scan does is obvious from where
you tapped it, and a code of the wrong kind (e.g. a location label at a
part field) is pointed at the right field's Scan button instead of
being filled into the wrong field.

**Scan-driven moves:** printed QR labels carry a type prefix —
`LOC:<location code>` on every bin/shelf/truck, `PART:<part number>` on
part bin labels, and optionally `JOB:<job number>` on job paperwork
(supplier barcodes stay bare). In the move form each field — Part, Job,
Take part from, destination location — has its own Scan button, so a
move is scan beside each field in any order, set quantity, confirm
(transfer take-from and move-to are separate fields with separate Scan
buttons; rescanning a field replaces it and says so). A progress
checklist shows what's filled and what's still needed. Scanning a
location with none of the selected part warns instead of silently
switching. List pickers remain for every field. Anywhere else, scanning
a location label opens that location's stock, a job label opens that
job, a part code opens the part, and an unknown bare barcode starts
scan-to-add (edit-parts roles). Bare codes are a fallback: an exact
location code / job number / part number routes if it matches only one
kind of thing; a code matching more than one is not guessed — scan the
printed QR label. A `JOB:` code for a job that doesn't exist yet is not
an error: roles with **Create new jobs** (default on for every role,
including tech) are offered to create it on the spot, number prefilled —
job codes on paperwork can't all be pre-planned. Same offer in the move
form while issuing (creates and fills the job field; a return can't go
to a brand-new job). On the Jobs screen, a bare unknown code is also
treated as a job code and offered for creation with confirm; everywhere
else a bare unknown code stays part scan-to-add; a bare unknown code at
the move form's Job field is likewise treated as a job code. On the Jobs
tabs (Admin and Tech) the job search filters live by number/customer/note
(finished jobs included while searching); a typed or scanned term with no
match shows "No job found for '<term>'" with a **Create new job '<term>'**
button directly below the search, plus a plain **Create a job** button that
expands the form. Selecting a part in the move form's part picker closes
the result list and shows the part as a chip with Change/Clear.
Duplicate numbers offer to open/use the existing job. Old bin labels encoding the bare part number still
work. Labels print from Admin → Locations (single label per location or
**Print all location labels** sheet), from each job card (**Print job
label**), and from part detail (bin label). In the add/edit part form,
the Scan button beside the barcode field fills the barcode, and the one
beside Starting location sets that location. Buttons use plain shop
language ("Issue part to job", "Receive part into stock", "Return part
to stock") — movement history uses the matching past tense.

**Demo mode:** with no Supabase env vars set, the app runs on seeded local
data (browser localStorage), clearly labeled DEMO MODE, with the same
movement rules simulated in `lib/store.ts`. That is how you click through it
today. Demo data is per-browser — it is **not** shared between people.

## Run locally (demo mode, 2 minutes)

```bash
cd mrp-pilot
npm install
npm run dev        # http://localhost:3000
```

Sign in with the demo roster (PINs shown on screen): Mike/owner 1111,
Sarah/admin 2222, Dana/parts 3333, Alex/tech 5555, Ben/tech 6666.
Try: Parts search Scan (orange button beside the search) → type a new
barcode → scan-to-add with opening
stock; issue a part to RO-1042 as Alex; check Reports → Activity by person
as Mike; change the permission matrix in Settings.

Checks: `npm run typecheck`, `npm run build`.

## Go live: exact steps for Stephan (~45 min of clicking, ~$45/mo)

Nothing below has been done for you — accounts, payment, and domain are yours.

### 1. Supabase (database + logins) — free to start, $25/mo Pro recommended
1. supabase.com → Start your project → sign up (GitHub or email).
2. New project: name `mrp-pilot`, strong database password (save it in your
   password manager), region closest to Indiana (e.g. US East).
3. Wait for provisioning. Then **SQL Editor → New query**: paste all of
   `supabase/schema.sql`, Run. This creates tables, RLS, and the
   `apply_movement` RPC.
   - Grants for the `authenticated` role are baked into `schema.sql`, so
     fresh setups do not hit "permission denied for table memberships".
     (Older projects: run `supabase/fix-grants.sql` once.)
   - Already ran `schema.sql` before 2026-12-11? Run `supabase/realtime.sql`
     once too — it adds the movements/parts/jobs/lists tables to the
     Realtime publication so other users' screens refresh live. (Fresh
     `schema.sql` runs already include this.)
4. **Authentication → Users → Add user**: create your own login
   (email + password). This becomes the owner.
5. SQL Editor: adapt and run `supabase/seed-example.sql` (business name +
   your email) to create the business and your owner membership, then
   uncomment/run the starter dropdown lists + settings row.
6. **Project Settings → API**: copy Project URL and `anon` public key.
   (The `service_role` key is secret — never put it in the browser or git.)
7. Before real shop data goes in: upgrade to **Pro ($25/mo)** for daily
   backups / point-in-time restore. Free tier has no proper backups.

### 2. Vercel (hosting) — $0 hobby, $20/mo Pro recommended
1. vercel.com → sign up → Add New → Project.
2. Import this folder as a git repo (push `mrp-pilot/` to GitHub first), or
   deploy with the Vercel CLI (`npm i -g vercel && vercel`) from this folder.
3. **Environment Variables** (Production + Preview):
   - `NEXT_PUBLIC_SUPABASE_URL` = Project URL from step 1.6
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY` = anon key from step 1.6
   - `SUPABASE_SERVICE_ROLE_KEY` = only if/when server admin routes are added
4. Deploy. You get an `https://…vercel.app` URL immediately — camera
   scanning requires HTTPS, which Vercel provides.
5. Optional: buy a domain (~$15/yr, e.g. via Vercel Domains or Cloudflare)
   and attach it in Project → Settings → Domains.

With those two env vars set, the app runs in **live mode**: email sign-in,
shared data for everyone, movements through the RPC, realtime refresh.
The header shows a green **LIVE — shared data** badge. Without them it
runs in clearly-labeled DEMO MODE on local seeded data.

### 2b. Test live mode (10 min, before the shop's real data goes in)
1. Open the Vercel URL → sign in with the owner email/password from step 1.4.
   If you see "No business found for this login", re-run step 1.5 with your
   exact email — the membership row is what links your login to the business.
2. Add a part (Parts → Add a part, with opening stock at a location) and a
   job (Jobs → Add a job).
3. Open the same URL on a second phone, sign in as a second user (invite
   them first — step 3 below) → the part and job are already there.
4. On phone 1, issue 1 unit to the job; on phone 2 the on-hand count drops
   within a second or two (Realtime). Try issuing more than is on hand —
   you get "Only X left at …" instead of going negative.
5. Reports → Activity by person shows both users' movements by name.

**Budget: ~$45/mo** (Supabase Pro $25 + Vercel Pro $20) + ~$15/yr domain.
You can start at $0/$0 to test, but do not put the shop's real inventory on
the free database tier.

### 3. Add the pilot users (PIN switching — no per-tech accounts)
One owner/admin email login signs each **device** in. Everyone else is a
PIN user managed in the app:

1. **Existing live project? Run the PIN migration once**: Supabase →
   SQL Editor → paste all of `supabase/migration-pin-users.sql` → Run.
   (Fresh projects get this from `schema.sql` already.) Until it runs,
   the app keeps working in email-login mode and PIN actions tell you to
   run it.
2. Open the app, sign in with the owner email login.
3. **Settings → People & PINs → Add a user**: name, role, 4–8 digit PIN.
   Repeat per tech. Also **set a PIN for yourself** (owner) so the lock
   screen protects admin access.
4. Header → **Switch user / lock** → "Who's working?" roster. Each person taps
   their name and enters their PIN. Techs land in the phone Tech view;
   admin/owner PINs land in Admin view. Every movement is stamped with
   the PIN actor and validated against their role in the database.
5. Roles: `owner` / `admin` (full), `parts` (receive/count/edit parts),
   `tech` (issue, return from jobs, create + close out jobs; tick **transfer** in Settings →
   Permission matrix if techs should transfer, untick **Close out / reopen
   jobs** if they should not close jobs). Admins can rename, re-role,
   deactivate, reset/clear PINs, and remove users in Settings → People.
   Removing someone with movement history deactivates them + clears
   their PIN so reports keep their name.
6. Each phone/tablet: open the URL → **Add to Home Screen** (installs
   the PWA), allow camera. Sign the device in once with the owner/admin
   email; after that it's PIN switching only. **Sign this device out**
   (header ⋯ bottom-sheet menu / lock screen) ends the email session.

PIN security model: PINs are bcrypt-hashed in `pin_credentials`, a table
with no client privileges — hashes never reach the browser. Verification
is a security-definer RPC with lockout (5 wrong tries = 5-minute lock).
A PIN is identity for audit + role gating on a shared device, not strong
authentication: the owner email login is the security boundary, so lock/
switch between users and sign devices out when they leave the shop.
The signed-in PIN user persists across refreshes on that device (only
the membership id + last-activity time are stored locally, never the
PIN) and the app auto-locks to the PIN roster after 15 minutes of
inactivity — the device email session stays signed in underneath, so
unlocking is just a PIN. The current user's name and role are always
shown in the sticky header, including on phones.

### 4. Load the shop's data
- **Locations first**: create bins/shelves/trucks (code like `BIN-C1`),
  then Admin → Locations → **Print all location labels** and stick a
  `LOC:` QR label on every bin/shelf/truck.
- **Parts CSV import format** (import screen is stubbed — see below; today
  load via scan-to-add or SQL): one row per part-location opening balance:
  ```csv
  part_number,barcode,description,category,unit,supplier,cost,reorder_point,location_code,opening_qty
  FLT-OIL-100,012345678905,"Oil filter, spin-on",Filters,ea,NAPA,14.50,6,BIN-A1,18
  ```
- Start with the top 100–200 fast movers, not the whole catalog.
- Jobs use the shop's RO/job number; no invoicing.

## How simultaneous use stays correct

Stock is never edited directly. Every check-in/out/transfer/count is a
movement, applied by the `apply_movement` Postgres function in one
transaction: it locks the source stock row, validates on-hand at commit,
writes the immutable movement row, and updates the balance atomically.
Two techs issuing the last unit at once: first commit wins, second gets
"Only 0 left at BIN-C1 for …". Each submission carries an idempotency key,
so double-taps and Wi-Fi retries cannot duplicate a movement. Realtime
pushes the new balance to everyone else's screen. Corrections are reversing
movements with a reason — history is never rewritten.

## Backups & data ownership

- Supabase Pro: automated daily backups + point-in-time restore.
  **Test a restore once before go-live** (Dashboard → Database → Backups).
- In-app CSV export of movements anytime; full data is plain Postgres —
  `pg_dump` via the connection string in Project Settings → Database.
- No payment data is stored. Export = no lock-in; say so to the shop.

## Security checklist

- [x] HTTPS everywhere (Vercel), camera only over HTTPS
- [x] RLS on every table; business isolation + role permission matrix
- [x] Stock/movements writable only through the RPC (no direct-write policy)
- [x] Passwords handled by Supabase Auth (hashed by Supabase, never in app code)
- [x] PIN fast-switch in live mode: bcrypt hashes in `pin_credentials`
      (no client privileges), server-side verify RPC with 5-try lockout,
      movements stamped + permission-checked by PIN actor
- [x] Anon key is safe in the browser *because* RLS enforces access;
      service-role key stays server-only and out of git (`.env.local` ignored)
- [ ] Before charging anyone: business-structure / H-1B check with attorney
- [x] 15-minute inactivity auto-lock to the PIN roster (device session
      stays signed in; PIN unlocks). Device revoke list still open.

## What's wired now (Dec 10, 2026)

- **Supabase Auth login + PIN switching**: one owner/admin email login
  signs the device in (green LIVE badge); people then switch via the PIN
  roster, no per-tech accounts. Admins add/remove users and set/reset
  PINs in Settings → People. Movements stamp the PIN actor. No
  membership row → a plain-language screen telling you to run
  `seed-example.sql`. Existing projects: run
  `supabase/migration-pin-users.sql` once.
- **Shared live data**: parts, locations, stock, jobs, movements, dropdown
  lists (categories/units/suppliers/customers), roster, permission matrix,
  and settings all read from Supabase and render on the same screens.
- **Movements through the RPC only**: every check-in / issue / return /
  transfer / count calls `apply_movement` with an idempotency key; the
  RPC's "Only X left at …" rejection is shown as-is. Opening stock on a
  new part goes through the same RPC.
- **Writes through Supabase**: part/job/location/list adds, role changes,
  permission-matrix edits, business-name and settings edits all insert /
  update in Supabase (RLS enforces the role rules); after each write the
  screen re-fetches server truth.
- **Realtime**: changes on any shared table (stock, movements, parts, jobs,
  locations, lists, roster, settings) refresh every signed-in screen within
  a second or two. Run `supabase/realtime.sql` once if your project was
  created before Dec 11, 2026.
- **Returns come from jobs**: no free-standing Return tab/button. Tech
  Jobs (open and recently finished) and Admin job cards list parts still
  out on the job, each with **Return to stock** (destination defaults to
  the bin it was issued from). Admin Move keeps a Return tab, job-first:
  pick the job, then only parts still out on it can be picked/scanned.
  `apply_movement` enforces it server-side — job required, job in this
  business, quantity capped at issued-minus-returned for that part+job —
  and demo mode enforces the same rules locally. Existing projects: run
  `supabase/migration-return-requires-job.sql` once (the UI enforces the
  rules immediately; until the migration runs the old RPC would still
  accept a hand-crafted no-job return). That migration also strips
  **receive**/**count** from the tech role in any saved permission
  matrix (defaults already exclude them; re-tick in Settings if wanted).
- **Techs close out jobs**: "Mark job finished" / "Reopen job" in Tech
  Jobs and Admin Jobs, gated by the **Close out / reopen jobs** permission
  (default on for every role; Settings → Permission matrix turns it off
  per role). Closing warns if planned parts were never issued, records
  who closed it and when, and live mode validates the PIN actor in the
  `set_job_status` RPC. Existing projects: run
  `supabase/migration-tech-close-jobs.sql` once (until then closing falls
  back to the device login and the app says so).
- **PIN session persistence + inactivity lock**: refresh keeps the
  current PIN user (never silently back to the owner/device login);
  15 idle minutes locks to the roster with a plain message, warning at
  ~14 minutes. Deactivated/removed actors lock on next load. Header
  always shows the signed-in user's name + role (avatar initials,
  business name, LIVE/DEMO badge, Switch, ⋯ bottom-sheet menu for device
  sign-out — a fixed sheet inset from both screen edges, so it is fully
  in view on phones; backdrop tap / Esc / Cancel closes it).
- **Techs create jobs**: type the number on Tech → Jobs, or scan the code
  on the job (`JOB:` label anywhere, bare paperwork code on the Jobs
  screen, or while issuing in the move form) and confirm the
  scan-to-create sheet. Gated by **Create new jobs** (default on for
  every role; untick per role in Settings → Permission matrix — editing
  job details/planning material stays **Edit jobs**). Live mode validates
  the PIN actor in the `create_job` RPC and stamps who created it;
  duplicate numbers return the existing job. Existing projects: run
  `supabase/migration-tech-create-jobs.sql` once (until then creating
  falls back to the device login and the app says so).
- **Archive / delete parts**: Admin Parts rows and the part-detail
  overlay carry **Archive part** / **Reactivate part** / **Delete part**
  (Add / edit parts permission). Archived = discontinued: hidden from
  Find, move/job-planning pickers and reorder/high-runner/dead-stock
  reports, scanning its code says it's archived (Admin/Parts can open
  and reactivate; it never scan-to-adds a duplicate), while stock,
  movement history and job costs keep working — and a part still out
  on a job can still be returned. Parts list has a **Show archived**
  toggle with an Archived badge. Delete is only for never-used
  mistakes (no movements, not planned on any job, no stock on hand)
  and is blocked with the reason otherwise ("Has movement history —
  archive instead"); live mode validates the PIN actor in the
  `set_part_archived` / `delete_part` RPCs and `apply_movement`
  refuses other movements on archived parts. Existing projects: run
  `supabase/migration-archive-delete-parts.sql` once (until then the
  app still loads, and archive/delete fall back to the device login
  or tell you to run it).
- **Demo mode**: with no env vars, the app runs on seeded local data,
  labeled DEMO, with the same PIN persistence + inactivity lock.

## What's NOT done yet (honest list)

- CSV import screen with validation preview (format specified above).
- Part photos. (Location/job/part QR labels and the all-locations print sheet are done.)
- Device list/revoke for shared tablets.
- Offline scan queue (Phase 1.5 if bay Wi-Fi is weak).
- Sentry error logging + uptime check; nightly export job.
- (Done: last-active-owner guard is a database trigger.)
- Storefront integration layer (QuickBooks/Excel/Outlook/Copilot), per-seat
  billing, tenant #2 onboarding — after the pilot proves out.

## File map

```
app/            layout, page, PWA manifest, global styles
components/     App.tsx (Admin view + Tech view, PIN/email login),
                Scanner.tsx (ZXing live camera + photo fallback + manual)
lib/            types.ts (roles/permissions), seed.ts (demo data),
                store.ts (demo movement engine = RPC rules),
                supabase.ts (client, RPC call, realtime subscribe),
                live.ts (live-mode data layer: load state, membership,
                part/job adds, Settings write-through)
supabase/       schema.sql (tables, RLS, apply_movement + PIN RPCs),
                migration-pin-users.sql (one-time PIN upgrade for live
                projects), migration-tech-close-jobs.sql (one-time
                tech job close-out upgrade),
                migration-return-requires-job.sql (one-time
                return-loophole fix), migration-tech-create-jobs.sql
                (one-time tech job-creation upgrade),
                migration-archive-delete-parts.sql (one-time
                archive/delete parts upgrade),
                seed-example.sql (first
                business + owner),
                realtime.sql (one-time Realtime enable for pre-Dec-11
                projects), fix-grants.sql (older projects)
.env.example    copy to .env.local; absent = demo mode
```

# MRP Pilot — Basic Test Setup (Supabase + Vercel free tiers)
Date: 2026-12-10

IMPORTANT: The UI is now wired to Supabase (Dec 10, 2026) — with the two
env vars set, the deployed app signs in via Supabase Auth and reads/writes
shared live data (see README "What's wired now" + the live-mode test in
README §2b). This basic test still proves: (1) schema + RLS + movement RPC
work in your Supabase project, (2) the app deploys on Vercel and loads on a
phone, (3) scanner works on a real device. Do NOT paste your service_role
key anywhere in chat.

## Part 1 — Supabase (free)
1. supabase.com -> your project (create one if needed: name mrp-pilot,
   region closest to Indiana, e.g. East US; save the DB password in your
   password manager).
2. Left sidebar -> SQL Editor -> New query.
3. Open supabase/schema.sql from this project, copy ALL of it, paste, Run.
   Expect: Success. No rows returned.
   - If you ran schema.sql BEFORE 2026-12-11, also run
     supabase/realtime.sql once (adds movements/parts/jobs/lists to the
     Realtime publication so other users' screens refresh live).
4. Authentication -> Users -> Add user -> create yourself
   (email + password, Auto Confirm ON). Copy your User UID.
5. SQL Editor -> New query -> open supabase/seed-example.sql, replace the
   placeholder UID/email/business name with yours, Run.
6. Table Editor -> check businesses, memberships, parts, locations exist
   and seed rows are present.
7. Project Settings -> API -> copy:
   - Project URL  (https://xxxx.supabase.co)
   - anon public key (safe for browser; RLS protects data)
   NEVER copy/share the service_role key in chat or code.

## Part 2 — Test the movement transaction in SQL (optional, 2 min)
In SQL Editor, run a check-in then an over-issue against a seeded part
using apply_movement(...) per README examples. Over-issue must error
with "Only N left at ..." — that proves simultaneous-use protection.

## Part 3 — Vercel (free)
Option A (GitHub, recommended): push this folder to a private GitHub repo,
then vercel.com -> Add New Project -> Import repo -> Framework: Next.js
(auto-detected) -> Environment Variables:
  NEXT_PUBLIC_SUPABASE_URL = your Project URL
  NEXT_PUBLIC_SUPABASE_ANON_KEY = your anon key
-> Deploy. Open the *.vercel.app URL on your phone.
Option B (CLI): npm i -g vercel, then in this folder: vercel, follow prompts,
add env vars in Vercel dashboard, vercel --prod.

## Part 4 — Phone test checklist
- Page loads; with env vars set you see a green LIVE badge and an email
  sign-in (no PINs in live mode); without env vars, DEMO MODE + PIN 1111
- Sign in with your Supabase email login (owner)
- Tap Scan -> camera permission prompt -> scan any barcode/QR
- If live camera blocked: "Take a photo of the label" fallback works
- Add to Home Screen (PWA install) and reopen
- Live check (second phone, second user): a part added on phone 1 shows
  on phone 2; an issue on phone 1 drops the count on phone 2

## Send back to Kudu (safe items only)
- Your Vercel URL
- Confirmation schema.sql ran clean (or the exact error)
- Supabase Project URL (not keys) if you want help checking
Then: UI wiring to Supabase Auth/queries/RPC/realtime is done (Dec 10,
2026) — see README "What's wired now". Remaining before pilot load-in:
CSV import, bin-label print sheet, server-side PIN fast-switch.

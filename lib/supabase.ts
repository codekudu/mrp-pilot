import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { validateSupabaseConfig } from "./config";

/**
 * Supabase integration layer.
 *
 * When NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY are set
 * (see .env.example and README), the app talks to the shared Postgres
 * database: RLS enforces per-business/per-role access and the
 * apply_movement RPC (supabase/schema.sql) enforces transactional,
 * idempotent stock movements for simultaneous users.
 *
 * When they are absent the app runs in clearly-labeled local demo mode
 * (seeded data, lib/store.ts simulating the same movement rules).
 *
 * When they are present but malformed, supabaseConfigError explains the
 * problem and the UI shows a config-error screen. Nothing in this file
 * may throw during render/effects: createClient() throws on a bad URL,
 * and that throw used to white-screen the app on the phone.
 */
const config = validateSupabaseConfig(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
);

export const isSupabaseConfigured = config.configured;
export const supabaseConfigError = config.error;

let client: SupabaseClient | null = null;
let clientError: string | null = null;
export function getSupabase(): SupabaseClient | null {
  if (!config.configured) return null;
  if (client) return client;
  if (clientError) return null;
  try {
    client = createClient(config.url, config.anonKey);
    return client;
  } catch (e) {
    clientError = e instanceof Error ? e.message : String(e);
    return null;
  }
}

/** Call the transactional movement RPC. Server is source of truth.
 *  actorMembershipId is the PIN-switched person; the RPC validates the
 *  actor belongs to the business and may record this movement type, and
 *  stamps the movement with them (device session stays in user_id). */
export async function applyMovementRpc(args: {
  businessId: string; type: string; partId: string; qty: number;
  fromLocationId?: string | null; toLocationId?: string | null;
  jobId?: string | null; idempotencyKey: string; note?: string;
  actorMembershipId?: string | null;
}) {
  const sb = getSupabase();
  if (!sb) throw new Error("Supabase is not configured (demo mode).");
  const base = {
    p_business_id: args.businessId,
    p_type: args.type,
    p_part_id: args.partId,
    p_qty: args.qty,
    p_from_location_id: args.fromLocationId ?? null,
    p_to_location_id: args.toLocationId ?? null,
    p_job_id: args.jobId ?? null,
    p_idempotency_key: args.idempotencyKey,
    p_note: args.note ?? "",
  };
  const { data, error } = await sb.rpc("apply_movement", {
    ...base, p_actor_membership_id: args.actorMembershipId ?? null,
  });
  if (!error) return data;
  // Pre-migration project (PIN migration not run yet): the 10-arg function
  // doesn't exist. Fall back to the old signature so the live app keeps
  // working until supabase/migration-pin-users.sql is run.
  const msg = String((error as { message?: string }).message ?? "");
  const code = String((error as { code?: string }).code ?? "");
  if (code === "PGRST202" || /could not find the function|p_actor_membership_id/i.test(msg)) {
    const retry = await sb.rpc("apply_movement", base);
    if (retry.error) throw retry.error;
    return retry.data;
  }
  throw error;
}

/**
 * Subscribe to every shared table the screens render from, so any other
 * user's change (a movement, a new part/job, a list or settings edit)
 * triggers a re-fetch. The caller only needs the event as a "something
 * changed" signal — it re-reads server truth, never the payload.
 * Tables must be in the supabase_realtime publication (supabase/schema.sql
 * adds them; existing projects: run supabase/realtime.sql once).
 *
 * Never throws: realtime is a nice-to-have (manual refresh still works),
 * so any failure here — publication not set up, channel already
 * subscribed, websocket blocked — is swallowed. The channel topic gets a
 * random suffix because reusing a topic that is still subscribed makes
 * .on() throw ("cannot add postgres_changes callbacks ... after
 * subscribe()"), e.g. on sign-out/sign-in before removeChannel finishes.
 */
export function subscribeBusiness(businessId: string, onChange: () => void) {
  const sb = getSupabase();
  if (!sb) return () => {};
  try {
    const tables = ["stock", "movements", "parts", "jobs", "locations",
      "categories", "units", "suppliers", "customers", "memberships", "settings"];
    const suffix = Math.random().toString(36).slice(2, 10);
    let channel = sb.channel(`live-${businessId}-${suffix}`);
    for (const table of tables) {
      channel = channel.on("postgres_changes",
        { event: "*", schema: "public", table, filter: `business_id=eq.${businessId}` },
        () => { try { onChange(); } catch { /* refresh errors are handled by caller */ } });
    }
    channel.subscribe(() => { /* status ignored: live updates are best-effort */ });
    return () => { try { void sb.removeChannel(channel); } catch { /* ignore */ } };
  } catch {
    return () => {};
  }
}

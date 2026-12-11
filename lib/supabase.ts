import { createClient, SupabaseClient } from "@supabase/supabase-js";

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
 */
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

export const isSupabaseConfigured = Boolean(url && anonKey);

let client: SupabaseClient | null = null;
export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseConfigured) return null;
  if (!client) client = createClient(url!, anonKey!);
  return client;
}

/** Call the transactional movement RPC. Server is source of truth. */
export async function applyMovementRpc(args: {
  businessId: string; type: string; partId: string; qty: number;
  fromLocationId?: string | null; toLocationId?: string | null;
  jobId?: string | null; idempotencyKey: string; note?: string;
}) {
  const sb = getSupabase();
  if (!sb) throw new Error("Supabase is not configured (demo mode).");
  const { data, error } = await sb.rpc("apply_movement", {
    p_business_id: args.businessId,
    p_type: args.type,
    p_part_id: args.partId,
    p_qty: args.qty,
    p_from_location_id: args.fromLocationId ?? null,
    p_to_location_id: args.toLocationId ?? null,
    p_job_id: args.jobId ?? null,
    p_idempotency_key: args.idempotencyKey,
    p_note: args.note ?? "",
  });
  if (error) throw error;
  return data;
}

/** Subscribe to live stock changes so other users' screens update. */
export function subscribeStock(businessId: string, onChange: () => void) {
  const sb = getSupabase();
  if (!sb) return () => {};
  const channel = sb
    .channel(`stock-${businessId}`)
    .on("postgres_changes",
      { event: "*", schema: "public", table: "stock", filter: `business_id=eq.${businessId}` },
      onChange)
    .subscribe();
  return () => { void sb.removeChannel(channel); };
}

/**
 * Subscribe to every shared table the screens render from, so any other
 * user's change (a movement, a new part/job, a list or settings edit)
 * triggers a re-fetch. The caller only needs the event as a "something
 * changed" signal — it re-reads server truth, never the payload.
 * Tables must be in the supabase_realtime publication (supabase/schema.sql
 * adds them; existing projects: run supabase/realtime.sql once).
 */
export function subscribeBusiness(businessId: string, onChange: () => void) {
  const sb = getSupabase();
  if (!sb) return () => {};
  const tables = ["stock", "movements", "parts", "jobs", "locations",
    "categories", "units", "suppliers", "customers", "memberships", "settings"];
  let channel = sb.channel(`live-${businessId}`);
  for (const table of tables) {
    channel = channel.on("postgres_changes",
      { event: "*", schema: "public", table, filter: `business_id=eq.${businessId}` },
      onChange);
  }
  channel.subscribe();
  return () => { void sb.removeChannel(channel); };
}

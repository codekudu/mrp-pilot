import { SupabaseClient } from "@supabase/supabase-js";
import { applyMovementRpc } from "./supabase";
import { newIdempotencyKey } from "./store";
import {
  AppState, DEFAULT_PERMISSIONS, Job, ListOption, Location, Member,
  Movement, MovementType, Part, Permission, Role, StockRow,
} from "./types";

/**
 * Live-mode data layer (Supabase). Used only when env vars are set.
 *
 * Rules this layer follows:
 *  - Stock is NEVER written directly. Every stock change goes through the
 *    apply_movement RPC (see lib/supabase.ts); the UI only reads stock.
 *  - Everything else (parts, jobs, locations, dropdown lists, settings,
 *    member roles, business name) goes through plain inserts/updates and
 *    is enforced by the RLS policies in supabase/schema.sql.
 *  - After every write the caller re-fetches the whole state from the
 *    server (loadLiveState), so the screen always shows server truth —
 *    including other users' changes that arrived over Realtime.
 */

export interface LiveContext {
  businessId: string;
  /** The signed-in user, as a Member (id = auth user id). */
  member: Member;
}

const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** The signed-in user's first active membership, if any. */
export async function loadMyMembership(
  sb: SupabaseClient,
  userId: string,
): Promise<LiveContext | null> {
  const { data: rows, error } = await sb
    .from("memberships")
    .select("business_id, display_name, role, active, created_at")
    .eq("user_id", userId)
    .eq("active", true)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error) throw error;
  const row = rows?.[0];
  if (!row) return null;
  const { data: biz, error: bizError } = await sb
    .from("businesses")
    .select("name")
    .eq("id", row.business_id)
    .maybeSingle();
  if (bizError) throw bizError;
  return {
    businessId: row.business_id as string,
    member: {
      id: userId,
      name: (row.display_name as string) ?? "—",
      role: row.role as Role,
      pin: "",
      active: true,
    },
  };
}

/** Fetch the whole business dataset and map it onto the demo's AppState. */
export async function loadLiveState(
  sb: SupabaseClient,
  businessId: string,
): Promise<AppState> {
  const [bizRes, membersRes, catsRes, unitsRes, supsRes, custsRes, locsRes,
    partsRes, jobsRes, stockRes, movsRes, settingsRes] = await Promise.all([
    sb.from("businesses").select("name").eq("id", businessId).maybeSingle(),
    sb.from("memberships").select("user_id, display_name, role, active").eq("business_id", businessId).order("display_name"),
    sb.from("categories").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("units").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("suppliers").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("customers").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("locations").select("id, code, name").eq("business_id", businessId).order("code"),
    sb.from("parts").select("id, part_number, barcode, description, category_id, unit_id, supplier_id, cost, reorder_point, lead_time_days").eq("business_id", businessId).order("part_number"),
    sb.from("jobs").select("id, number, customer_id, status, note").eq("business_id", businessId).order("created_at", { ascending: false }),
    sb.from("stock").select("part_id, location_id, qty").eq("business_id", businessId),
    sb.from("movements").select("id, type, part_id, qty, from_location_id, to_location_id, job_id, user_id, idempotency_key, note, created_at").eq("business_id", businessId).order("created_at", { ascending: false }).limit(500),
    sb.from("settings").select("permissions, allow_negative, default_category_id, default_unit_id").eq("business_id", businessId).maybeSingle(),
  ]);
  for (const r of [bizRes, membersRes, catsRes, unitsRes, supsRes, custsRes, locsRes,
    partsRes, jobsRes, stockRes, movsRes, settingsRes]) {
    if (r.error) throw r.error;
  }

  const members: Member[] = (membersRes.data ?? []).map((m) => ({
    id: m.user_id as string,
    name: (m.display_name as string) ?? "—",
    role: m.role as Role,
    pin: "",
    active: m.active !== false,
  }));
  const nameByUserId = new Map(members.map((m) => [m.id, m.name]));
  const opts = (rows: unknown): ListOption[] =>
    ((rows as { id: string; name: string }[] | null) ?? []).map((o) => ({ id: o.id, name: o.name }));

  const categories = opts(catsRes.data);
  const units = opts(unitsRes.data);
  const suppliers = opts(supsRes.data);
  const customers = opts(custsRes.data);
  const locations: Location[] = ((locsRes.data as { id: string; code: string; name: string }[] | null) ?? [])
    .map((l) => ({ id: l.id, code: l.code, name: l.name ?? "" }));
  const parts: Part[] = ((partsRes.data as Record<string, unknown>[] | null) ?? []).map((p) => ({
    id: p.id as string,
    partNumber: (p.part_number as string) ?? "",
    barcode: (p.barcode as string | null) ?? "",
    description: (p.description as string) ?? "",
    categoryId: (p.category_id as string | null) ?? "",
    unitId: (p.unit_id as string | null) ?? "",
    supplierId: (p.supplier_id as string | null) ?? "",
    cost: num(p.cost),
    reorderPoint: num(p.reorder_point),
    leadTimeDays: num(p.lead_time_days),
  }));
  const jobs: Job[] = ((jobsRes.data as Record<string, unknown>[] | null) ?? []).map((j) => ({
    id: j.id as string,
    number: (j.number as string) ?? "",
    customerId: (j.customer_id as string | null) ?? "",
    status: (j.status as "open" | "done") ?? "open",
    note: (j.note as string) ?? "",
  }));
  const stock: StockRow[] = ((stockRes.data as Record<string, unknown>[] | null) ?? []).map((s) => ({
    partId: s.part_id as string,
    locationId: s.location_id as string,
    qty: num(s.qty),
  }));
  const movements: Movement[] = ((movsRes.data as Record<string, unknown>[] | null) ?? []).map((m) => ({
    id: m.id as string,
    type: m.type as MovementType,
    partId: m.part_id as string,
    qty: num(m.qty),
    fromLocationId: (m.from_location_id as string | null) ?? null,
    toLocationId: (m.to_location_id as string | null) ?? null,
    jobId: (m.job_id as string | null) ?? null,
    userId: m.user_id as string,
    userName: nameByUserId.get(m.user_id as string) ?? "—",
    idempotencyKey: (m.idempotency_key as string) ?? "",
    createdAt: (m.created_at as string) ?? "",
    note: (m.note as string) ?? "",
  }));

  const settingsRow = settingsRes.data as {
    permissions?: Record<string, string[]>;
    allow_negative?: boolean;
    default_category_id?: string | null;
    default_unit_id?: string | null;
  } | null;
  const storedPerms = settingsRow?.permissions ?? {};
  const permissions = { ...structuredClone(DEFAULT_PERMISSIONS) } as Record<Role, Permission[]>;
  for (const role of Object.keys(permissions) as Role[]) {
    if (Array.isArray(storedPerms[role]) && storedPerms[role].length > 0) {
      permissions[role] = storedPerms[role] as Permission[];
    }
  }

  return {
    businessName: (bizRes.data?.name as string) ?? "MRP Pilot",
    members, categories, units, suppliers, customers, locations, parts, stock, jobs,
    movements,
    permissions,
    allowNegative: settingsRow?.allow_negative ?? false,
    defaultCategoryId: (settingsRow?.default_category_id as string | null) ?? categories[0]?.id ?? "",
    defaultUnitId: (settingsRow?.default_unit_id as string | null) ?? units[0]?.id ?? "",
  };
}

/** Friendly message for a Supabase/PostgREST error. RPC rejections (e.g.
 *  "Only 0 left at BIN-C1 for ...") already carry the exact text. */
export function friendlyError(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as { code?: string; message?: string };
    if (err.code === "23505") {
      return "That already exists — part numbers, barcodes and location codes must be unique in this business.";
    }
    if (err.message) return err.message;
  }
  return "Something went wrong talking to the shared database. Try again.";
}

export interface NewPartInput {
  partNumber: string; barcode: string; description: string;
  categoryId: string; unitId: string; supplierId: string;
  cost: number; reorderPoint: number;
  openingQty: number; openingLocationId: string;
}

/** Insert a part; opening stock (if any) goes through the movement RPC. */
export async function liveAddPart(
  sb: SupabaseClient,
  businessId: string,
  input: NewPartInput,
): Promise<void> {
  const { data, error } = await sb.from("parts").insert({
    business_id: businessId,
    part_number: input.partNumber,
    barcode: input.barcode || null,
    description: input.description,
    category_id: input.categoryId || null,
    unit_id: input.unitId || null,
    supplier_id: input.supplierId || null,
    cost: input.cost,
    reorder_point: input.reorderPoint,
    lead_time_days: 0,
  }).select("id").single();
  if (error) throw error;
  if (input.openingQty > 0 && input.openingLocationId) {
    await applyMovementRpc({
      businessId, type: "check_in", partId: (data as { id: string }).id,
      qty: input.openingQty, toLocationId: input.openingLocationId,
      idempotencyKey: newIdempotencyKey(), note: "Opening stock",
    });
  }
}

export async function liveAddJob(
  sb: SupabaseClient,
  businessId: string,
  input: { number: string; customerId: string; note: string },
): Promise<void> {
  const { error } = await sb.from("jobs").insert({
    business_id: businessId,
    number: input.number,
    customer_id: input.customerId || null,
    status: "open",
    note: input.note,
  });
  if (error) throw error;
}

/**
 * Write-through for changes made through the Settings screen (and any other
 * setState-driven edit): compare the previous AppState with the new one and
 * persist only what changed. Stock/movements are deliberately NOT handled
 * here — they only ever change via the movement RPC. Parts/jobs are also
 * not handled here — their add flows call liveAddPart/liveAddJob directly.
 */
export async function persistStateDiff(
  sb: SupabaseClient,
  businessId: string,
  prev: AppState,
  next: AppState,
): Promise<void> {
  if (prev.businessName !== next.businessName) {
    const { error } = await sb.from("businesses").update({ name: next.businessName }).eq("id", businessId);
    if (error) throw error;
  }

  const settingsChanged =
    prev.allowNegative !== next.allowNegative ||
    prev.defaultCategoryId !== next.defaultCategoryId ||
    prev.defaultUnitId !== next.defaultUnitId ||
    JSON.stringify(prev.permissions) !== JSON.stringify(next.permissions);
  if (settingsChanged) {
    const { error } = await sb.from("settings").upsert({
      business_id: businessId,
      permissions: next.permissions,
      allow_negative: next.allowNegative,
      default_category_id: next.defaultCategoryId || null,
      default_unit_id: next.defaultUnitId || null,
    }, { onConflict: "business_id" });
    if (error) throw error;
  }

  for (const m of next.members) {
    const old = prev.members.find((x) => x.id === m.id);
    if (old && old.role !== m.role) {
      const { error } = await sb.from("memberships").update({ role: m.role })
        .eq("business_id", businessId).eq("user_id", m.id);
      if (error) throw error;
    }
  }

  const listTables: { key: "categories" | "units" | "suppliers" | "customers"; table: string }[] = [
    { key: "categories", table: "categories" },
    { key: "units", table: "units" },
    { key: "suppliers", table: "suppliers" },
    { key: "customers", table: "customers" },
  ];
  for (const { key, table } of listTables) {
    const prevIds = new Set(prev[key].map((o) => o.id));
    for (const o of next[key]) {
      if (!prevIds.has(o.id)) {
        const { error } = await sb.from(table).insert({ business_id: businessId, name: o.name });
        if (error) throw error;
      }
    }
  }

  const prevLocIds = new Set(prev.locations.map((l) => l.id));
  for (const l of next.locations) {
    if (!prevLocIds.has(l.id)) {
      const { error } = await sb.from("locations").insert({
        business_id: businessId, code: l.code, name: l.name,
      });
      if (error) throw error;
    }
  }
}

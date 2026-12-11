import { SupabaseClient } from "@supabase/supabase-js";
import { applyMovementRpc } from "./supabase";
import { newIdempotencyKey } from "./store";
import {
  ALL_PERMISSIONS, AppState, DEFAULT_PERMISSIONS, Job, ListOption, Location,
  JobLine, Member, Movement, MovementType, Part, Permission, Role, StockRow, asRole,
  deepClone,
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
  authUserId: string;
  /** The device-session login's membership (id = membership id). The
   *  active PIN actor may be a different member; see App. */
  member: Member;
}

const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

/** The signed-in user's first active membership, if any. */
export async function loadMyMembership(
  sb: SupabaseClient,
  userId: string,
): Promise<LiveContext | null> {
  const { data: rows, error } = await sb
    .from("memberships")
    .select("id, business_id, display_name, role, active, created_at")
    .eq("user_id", userId)
    .eq("active", true)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error) throw error;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || !row.business_id) return null;
  return {
    businessId: str(row.business_id),
    authUserId: userId,
    member: {
      id: str(row.id),
      name: str(row.display_name) || "—",
      role: asRole(row.role),
      pin: "",
      active: true,
      userId,
    },
  };
}


/** Movements with PIN-actor columns; falls back to the pre-migration
 *  column set so the app keeps working until migration-pin-users.sql runs. */
async function loadMovements(sb: SupabaseClient, businessId: string) {
  const cols = "id, type, part_id, qty, from_location_id, to_location_id, job_id, user_id, actor_membership_id, actor_name, idempotency_key, note, created_at";
  const res = await sb.from("movements").select(cols)
    .eq("business_id", businessId).order("created_at", { ascending: false }).limit(500);
  if (!res.error) return res;
  const msg = String((res.error as { message?: string }).message ?? "");
  if (!/actor_membership_id|actor_name/.test(msg)) return res;
  return sb.from("movements")
    .select("id, type, part_id, qty, from_location_id, to_location_id, job_id, user_id, idempotency_key, note, created_at")
    .eq("business_id", businessId).order("created_at", { ascending: false }).limit(500);
}

/** Which members have a PIN set (hashes never leave the DB). Empty map
 *  when the PIN migration has not run yet. */
async function loadPinStatus(
  sb: SupabaseClient, businessId: string,
): Promise<Map<string, boolean>> {
  try {
    const { data, error } = await sb.rpc("member_pin_status", { p_business_id: businessId });
    if (error || !Array.isArray(data)) return new Map();
    return new Map(data.map((r: { membership_id?: unknown; has_pin?: unknown }) =>
      [str(r.membership_id), r.has_pin === true]));
  } catch {
    return new Map();
  }
}

/** Jobs with created-by/closed-by columns; falls back through the
 *  pre-migration column sets so the app keeps working until
 *  migration-tech-create-jobs.sql / migration-tech-close-jobs.sql run. */
async function loadJobs(sb: SupabaseClient, businessId: string) {
  const full = await sb.from("jobs")
    .select("id, number, customer_id, status, note, created_by_membership_id, created_by_name, created_at, closed_by_membership_id, closed_by_name, closed_at")
    .eq("business_id", businessId).order("created_at", { ascending: false });
  if (!full.error) return full;
  const msg = String((full.error as { message?: string }).message ?? "");
  if (!/created_by|closed_by|closed_at/.test(msg)) return full;
  const closedOnly = await sb.from("jobs")
    .select("id, number, customer_id, status, note, closed_by_membership_id, closed_by_name, closed_at")
    .eq("business_id", businessId).order("created_at", { ascending: false });
  if (!closedOnly.error) return closedOnly;
  return sb.from("jobs").select("id, number, customer_id, status, note")
    .eq("business_id", businessId).order("created_at", { ascending: false });
}

/** Parts with archived columns; falls back to the pre-migration column
 *  set so the app keeps working until migration-archive-delete-parts.sql
 *  runs (every part then reads as active). */
async function loadParts(sb: SupabaseClient, businessId: string) {
  const cols = "id, part_number, barcode, description, category_id, unit_id, supplier_id, cost, reorder_point, lead_time_days";
  const res = await sb.from("parts").select(`${cols}, archived, archived_at`)
    .eq("business_id", businessId).order("part_number");
  if (!res.error) return res;
  const msg = String((res.error as { message?: string }).message ?? "");
  if (!/archived/.test(msg)) return res;
  return sb.from("parts").select(cols)
    .eq("business_id", businessId).order("part_number");
}

/** Fetch the whole business dataset and map it onto the demo's AppState. */
export async function loadLiveState(
  sb: SupabaseClient,
  businessId: string,
): Promise<AppState> {
  const [bizRes, membersRes, catsRes, unitsRes, supsRes, custsRes, locsRes,
    partsRes, jobsRes, stockRes, movsRes, settingsRes, jobLinesRes] = await Promise.all([
    sb.from("businesses").select("name").eq("id", businessId).maybeSingle(),
    sb.from("memberships").select("id, user_id, display_name, role, active").eq("business_id", businessId).order("display_name"),
    sb.from("categories").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("units").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("suppliers").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("customers").select("id, name").eq("business_id", businessId).order("name"),
    sb.from("locations").select("id, code, name").eq("business_id", businessId).order("code"),
    loadParts(sb, businessId),
    loadJobs(sb, businessId),
    sb.from("stock").select("part_id, location_id, qty").eq("business_id", businessId),
    loadMovements(sb, businessId),
    sb.from("settings").select("permissions, allow_negative, default_category_id, default_unit_id").eq("business_id", businessId).maybeSingle(),
    sb.from("job_lines").select("id, job_id, part_id, qty_planned").eq("business_id", businessId),
  ]);
  for (const r of [bizRes, membersRes, catsRes, unitsRes, supsRes, custsRes, locsRes,
    partsRes, jobsRes, stockRes, movsRes, settingsRes, jobLinesRes]) {
    if (r.error) throw r.error;
  }

  const pinStatus = await loadPinStatus(sb, businessId);
  const members: Member[] = (membersRes.data ?? []).map((m) => ({
    id: str(m.id),
    name: str(m.display_name) || "—",
    role: asRole(m.role),
    pin: "",
    active: m.active !== false,
    userId: (m.user_id as string | null) ?? null,
    hasPin: pinStatus.get(str(m.id)) === true,
  })).filter((m) => m.id);
  const nameByMemberId = new Map(members.map((m) => [m.id, m.name]));
  const memberByUserId = new Map(
    members.filter((m) => m.userId).map((m) => [m.userId as string, m]));
  const opts = (rows: unknown): ListOption[] =>
    (Array.isArray(rows) ? rows : [])
      .map((o) => ({ id: str((o as { id?: unknown })?.id), name: str((o as { name?: unknown })?.name) }))
      .filter((o) => o.id);

  const categories = opts(catsRes.data);
  const units = opts(unitsRes.data);
  const suppliers = opts(supsRes.data);
  const customers = opts(custsRes.data);
  const locations: Location[] = ((locsRes.data as { id: string; code: string; name: string }[] | null) ?? [])
    .map((l) => ({ id: str(l.id), code: str(l.code), name: str(l.name) })).filter((l) => l.id);
  const parts: Part[] = ((partsRes.data as Record<string, unknown>[] | null) ?? []).map((p) => ({
    id: str(p.id),
    partNumber: str(p.part_number),
    barcode: str(p.barcode),
    description: str(p.description),
    categoryId: str(p.category_id),
    unitId: str(p.unit_id),
    supplierId: str(p.supplier_id),
    cost: num(p.cost),
    reorderPoint: num(p.reorder_point),
    leadTimeDays: num(p.lead_time_days),
    archived: p.archived === true,
    archivedAt: (p.archived_at as string | null) ?? null,
  }));
  const jobs: Job[] = ((jobsRes.data as Record<string, unknown>[] | null) ?? []).map((j) => ({
    id: str(j.id),
    number: str(j.number),
    customerId: str(j.customer_id),
    status: (j.status as "open" | "done") ?? "open",
    note: str(j.note),
    createdById: (j.created_by_membership_id as string | null) ?? null,
    createdByName: str(j.created_by_name),
    createdAt: (j.created_at as string | null) ?? null,
    closedById: (j.closed_by_membership_id as string | null) ?? null,
    closedByName: str(j.closed_by_name),
    closedAt: (j.closed_at as string | null) ?? null,
  }));
  const jobLines: JobLine[] = ((jobLinesRes.data as Record<string, unknown>[] | null) ?? []).map((l) => ({
    id: str(l.id), jobId: str(l.job_id), partId: str(l.part_id), qtyPlanned: num(l.qty_planned),
  })).filter((l) => l.id && l.jobId && l.partId);
  const stock: StockRow[] = ((stockRes.data as Record<string, unknown>[] | null) ?? []).map((s) => ({
    partId: str(s.part_id),
    locationId: str(s.location_id),
    qty: num(s.qty),
  }));
  const movements: Movement[] = ((movsRes.data as Record<string, unknown>[] | null) ?? []).map((m) => ({
    id: str(m.id),
    type: (["check_in", "issue", "return", "transfer", "count"].includes(str(m.type)) ? str(m.type) : "check_in") as MovementType,
    partId: str(m.part_id),
    qty: num(m.qty),
    fromLocationId: (m.from_location_id as string | null) ?? null,
    toLocationId: (m.to_location_id as string | null) ?? null,
    jobId: (m.job_id as string | null) ?? null,
    userId: str(m.actor_membership_id) || memberByUserId.get(str(m.user_id))?.id || str(m.user_id),
    userName: str(m.actor_name)
      || nameByMemberId.get(str(m.actor_membership_id))
      || memberByUserId.get(str(m.user_id))?.name || "—",
    idempotencyKey: str(m.idempotency_key),
    createdAt: str(m.created_at),
    note: str(m.note),
  }));

  const settingsRow = settingsRes.data as {
    permissions?: Record<string, string[]>;
    allow_negative?: boolean;
    default_category_id?: string | null;
    default_unit_id?: string | null;
  } | null;
  const rawPerms = settingsRow?.permissions;
  const storedPerms: Record<string, unknown> =
    rawPerms && typeof rawPerms === "object" && !Array.isArray(rawPerms)
      ? (rawPerms as Record<string, unknown>)
      : {};
  const permissions = deepClone(DEFAULT_PERMISSIONS);
  for (const role of Object.keys(permissions) as Role[]) {
    const stored = storedPerms[role];
    if (Array.isArray(stored) && stored.length > 0) {
      const valid = stored.filter((x): x is Permission =>
        ALL_PERMISSIONS.includes(x as Permission));
      if (valid.length > 0) permissions[role] = valid;
    }
  }
  // Matrix saved before close_jobs existed: nobody has it yet, so grant
  // the new defaults (tech/parts) until the migration/settings save
  // persists it. Once any role carries it, the stored matrix rules.
  const anyCloseJobs = (Object.keys(permissions) as Role[]).some(
    (r) => Array.isArray(storedPerms[r]) && (storedPerms[r] as unknown[]).includes("close_jobs"));
  if (!anyCloseJobs && Object.keys(storedPerms).length > 0) {
    for (const r of ["parts", "tech"] as Role[]) {
      if (!permissions[r].includes("close_jobs")) permissions[r] = [...permissions[r], "close_jobs"];
    }
  }
  // Same for create_jobs (techs create jobs by typing/scanning): grant
  // the new defaults until the migration/settings save persists them.
  const anyCreateJobs = (Object.keys(permissions) as Role[]).some(
    (r) => Array.isArray(storedPerms[r]) && (storedPerms[r] as unknown[]).includes("create_jobs"));
  if (!anyCreateJobs && Object.keys(storedPerms).length > 0) {
    for (const r of ["admin", "parts", "tech"] as Role[]) {
      if (!permissions[r].includes("create_jobs")) permissions[r] = [...permissions[r], "create_jobs"];
    }
  }
  permissions.owner = [...ALL_PERMISSIONS];

  return {
    businessName: str((bizRes.data as { name?: unknown } | null)?.name) || "MRP Pilot",
    members, categories, units, suppliers, customers, locations, parts, stock, jobs, jobLines,
    movements,
    permissions,
    allowNegative: settingsRow?.allow_negative === true,
    defaultCategoryId: str(settingsRow?.default_category_id) || categories[0]?.id || "",
    defaultUnitId: str(settingsRow?.default_unit_id) || units[0]?.id || "",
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
  actorMembershipId?: string | null,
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
      actorMembershipId: actorMembershipId ?? null,
    });
  }
}

export interface CreateJobResult {
  jobId: string;
  number: string;
  /** false when the number already existed — jobId is the existing job. */
  created: boolean;
  status: "open" | "done";
  /** true when the pre-migration direct-insert fallback was used. */
  fallback: boolean;
}

/**
 * Create a job as the PIN actor via the create_job RPC: server validates
 * device membership + actor + create_jobs permission, finds-or-creates
 * the customer by name inside the RPC (techs have no customers-table
 * write access), stamps created_by, and returns the existing job
 * (created=false) instead of erroring when the number already exists.
 *
 * Pre-migration fallback: direct insert under the device login (RLS
 * edit_jobs — the device is normally signed in as owner/admin), with
 * fallback=true so the UI can tell Stephan to run
 * migration-tech-create-jobs.sql. The UI still gates on the actor's
 * create_jobs permission before calling this.
 */
export async function liveCreateJob(
  sb: SupabaseClient,
  businessId: string,
  input: {
    number: string; customerId: string; customerName: string; note: string;
    actorMembershipId: string;
  },
): Promise<CreateJobResult> {
  const { data, error } = await sb.rpc("create_job", {
    p_business_id: businessId,
    p_number: input.number,
    p_customer_id: input.customerId || null,
    p_customer_name: input.customerName || null,
    p_note: input.note,
    p_actor_membership_id: input.actorMembershipId,
  });
  if (!error) {
    const r = (data ?? {}) as Record<string, unknown>;
    return {
      jobId: str(r.id),
      number: str(r.number) || input.number,
      created: r.created === true,
      status: r.status === "done" ? "done" : "open",
      fallback: false,
    };
  }
  const msg = String((error as { message?: string }).message ?? "");
  const code = String((error as { code?: string }).code ?? "");
  if (code !== "PGRST202" && !/could not find the function/i.test(msg)) throw error;

  // --- Pre-migration fallback (device-login insert).
  let customerId = input.customerId || null;
  if (!customerId && input.customerName.trim()) {
    const name = input.customerName.trim();
    const { data: existing } = await sb.from("customers")
      .select("id, name").eq("business_id", businessId);
    const match = ((existing ?? []) as { id: string; name: string }[])
      .find((c) => c.name.toLowerCase() === name.toLowerCase());
    customerId = match?.id
      ?? await liveAddListOption(sb, businessId, "customers", name).catch(() => null);
  }
  const { data: inserted, error: insError } = await sb.from("jobs").insert({
    business_id: businessId,
    number: input.number,
    customer_id: customerId,
    status: "open",
    note: input.note,
  }).select("id, number, status").single();
  if (!insError) {
    const r = inserted as { id: string; number: string; status: string };
    return {
      jobId: str(r.id), number: str(r.number), created: true,
      status: r.status === "done" ? "done" : "open", fallback: true,
    };
  }
  // Duplicate number (unique business+number): return the existing job
  // so the UI can offer to open it instead of dead-ending.
  const { data: jobs } = await sb.from("jobs")
    .select("id, number, status").eq("business_id", businessId);
  const dup = ((jobs ?? []) as { id: string; number: string; status: string }[])
    .find((j) => j.number.toLowerCase() === input.number.toLowerCase());
  if (dup) {
    return {
      jobId: str(dup.id), number: str(dup.number), created: false,
      status: dup.status === "done" ? "done" : "open", fallback: true,
    };
  }
  throw new Error(
    "Creating jobs as a tech needs a one-time database update: run supabase/migration-tech-create-jobs.sql in the Supabase SQL Editor, then try again.");
}

/** Create a managed-dropdown entry and return its real id (add-new in forms). */
export async function liveAddListOption(
  sb: SupabaseClient,
  businessId: string,
  table: "categories" | "units" | "suppliers" | "customers",
  name: string,
): Promise<string> {
  const { data, error } = await sb.from(table)
    .insert({ business_id: businessId, name }).select("id").single();
  if (error) throw error;
  return str((data as { id: string }).id);
}

/**
 * Write-through for changes made through the screens: compare the previous
 * AppState with the new one and persist only what changed. Stock/movements
 * are deliberately NOT handled here — they only ever change via the
 * movement RPC. New parts/jobs are also not handled here — their add flows
 * call liveAddPart/liveAddJob directly (so opening stock uses the RPC).
 * Edits to existing parts/jobs/locations, managed-list rename/merge/delete,
 * member role/active, and job material lines ARE handled here.
 *
 * Order matters for merges: new list entries are inserted first, then
 * part/job foreign keys are repointed, then renamed entries update, and
 * only then are removed entries deleted (so FK constraints never bite).
 */
export async function persistStateDiff(
  sb: SupabaseClient,
  businessId: string,
  prev: AppState,
  next: AppState,
): Promise<void> {
  const must = (error: unknown) => { if (error) throw error; };

  if (prev.businessName !== next.businessName) {
    const { error } = await sb.from("businesses").update({ name: next.businessName }).eq("id", businessId);
    must(error);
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
    must(error);
  }

  for (const m of next.members) {
    const old = prev.members.find((x) => x.id === m.id);
    if (old && (old.role !== m.role || old.active !== m.active || old.name !== m.name)) {
      const { error } = await sb.from("memberships")
        .update({ role: m.role, active: m.active, display_name: m.name })
        .eq("business_id", businessId).eq("id", m.id);
      must(error);
    }
  }

  const listTables: { key: "categories" | "units" | "suppliers" | "customers"; table: string }[] = [
    { key: "categories", table: "categories" },
    { key: "units", table: "units" },
    { key: "suppliers", table: "suppliers" },
    { key: "customers", table: "customers" },
  ];
  // 1) Insert brand-new list entries. Their local temp ids are replaced by
  //    server ids on the refresh that follows; nothing may reference a temp
  //    id in the same diff (form add-new goes through liveAddListOption).
  for (const { key, table } of listTables) {
    const prevIds = new Set(prev[key].map((o) => o.id));
    for (const o of next[key]) {
      if (!prevIds.has(o.id)) {
        const { error } = await sb.from(table).insert({ business_id: businessId, name: o.name });
        must(error);
      }
    }
  }

  // 2) Part edits (includes FK repoints from a list merge). Archived is
  //    NOT written here — set_part_archived RPC owns it (actor-validated),
  //    and the column may not exist yet pre-migration. Deleted parts are
  //    likewise removed only via delete_part, never by diff omission.
  for (const part of next.parts) {
    const old = prev.parts.find((x) => x.id === part.id);
    const strip = (x: Part) => ({ ...x, archived: undefined, archivedAt: undefined });
    if (old && JSON.stringify(strip(old)) !== JSON.stringify(strip(part))) {
      const { error } = await sb.from("parts").update({
        part_number: part.partNumber,
        barcode: part.barcode || null,
        description: part.description,
        category_id: part.categoryId || null,
        unit_id: part.unitId || null,
        supplier_id: part.supplierId || null,
        cost: part.cost,
        reorder_point: part.reorderPoint,
        lead_time_days: part.leadTimeDays,
      }).eq("business_id", businessId).eq("id", part.id);
      must(error);
    }
  }

  // 3) Job edits (number/customer/note). Status/closed-by are NOT written
  //    here — set_job_status RPC owns them (actor-validated), so a tech
  //    PIN can close a job without edit_jobs and nobody bypasses the
  //    close_jobs permission through the generic diff.
  for (const job of next.jobs) {
    const old = prev.jobs.find((x) => x.id === job.id);
    if (old && JSON.stringify(old) !== JSON.stringify(job)) {
      if (old.number === job.number && old.customerId === job.customerId && old.note === job.note) continue;
      const { error } = await sb.from("jobs").update({
        number: job.number,
        customer_id: job.customerId || null,
        note: job.note,
      }).eq("business_id", businessId).eq("id", job.id);
      must(error);
    }
  }

  // 4) Job material lines: insert new, update planned qty, delete removed.
  const prevLineIds = new Set(prev.jobLines.map((l) => l.id));
  for (const line of next.jobLines) {
    const old = prev.jobLines.find((x) => x.id === line.id);
    if (!old) {
      const { error } = await sb.from("job_lines").insert({
        business_id: businessId, job_id: line.jobId, part_id: line.partId,
        qty_planned: line.qtyPlanned,
      });
      must(error);
    } else if (old.qtyPlanned !== line.qtyPlanned) {
      const { error } = await sb.from("job_lines")
        .update({ qty_planned: line.qtyPlanned })
        .eq("business_id", businessId).eq("id", line.id);
      must(error);
    }
  }
  for (const line of prev.jobLines) {
    if (!next.jobLines.some((x) => x.id === line.id)) {
      const { error } = await sb.from("job_lines").delete()
        .eq("business_id", businessId).eq("id", line.id);
      must(error);
    }
  }
  void prevLineIds;

  // 5) Locations: insert new, update code/name, delete removed. Deleting a
  //    location that stock/movements still reference fails on FK — the
  //    caller surfaces that and re-fetches server truth.
  for (const loc of next.locations) {
    const old = prev.locations.find((x) => x.id === loc.id);
    if (!old) {
      const { error } = await sb.from("locations").insert({
        business_id: businessId, code: loc.code, name: loc.name,
      });
      must(error);
    } else if (old.code !== loc.code || old.name !== loc.name) {
      const { error } = await sb.from("locations")
        .update({ code: loc.code, name: loc.name })
        .eq("business_id", businessId).eq("id", loc.id);
      must(error);
    }
  }
  for (const loc of prev.locations) {
    if (!next.locations.some((x) => x.id === loc.id)) {
      const { error } = await sb.from("locations").delete()
        .eq("business_id", businessId).eq("id", loc.id);
      must(error);
    }
  }

  // 6) List renames, then deletes (merge already repointed FKs in step 2/3).
  for (const { key, table } of listTables) {
    for (const o of next[key]) {
      const old = prev[key].find((x) => x.id === o.id);
      if (old && old.name !== o.name) {
        const { error } = await sb.from(table).update({ name: o.name })
          .eq("business_id", businessId).eq("id", o.id);
        must(error);
      }
    }
    for (const o of prev[key]) {
      if (!next[key].some((x) => x.id === o.id)) {
        const { error } = await sb.from(table).delete()
          .eq("business_id", businessId).eq("id", o.id);
        must(error);
      }
    }
  }
}

// ============================================================ PIN users
// PINs are verified/set only inside security-definer RPCs; hashes live in
// pin_credentials with no client privileges and never reach the browser.

function pinMigrationHint(e: unknown): unknown {
  const msg = String((e as { message?: string })?.message ?? "");
  const code = String((e as { code?: string })?.code ?? "");
  if (code === "PGRST202" || /could not find the function/i.test(msg)) {
    return new Error(
      "PIN users need a one-time database update: run supabase/migration-pin-users.sql in the Supabase SQL Editor, then try again.");
  }
  return e;
}

export async function liveVerifyPin(
  sb: SupabaseClient, businessId: string, membershipId: string, pin: string,
): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await sb.rpc("verify_pin", {
    p_business_id: businessId, p_membership_id: membershipId, p_pin: pin,
  });
  if (error) throw pinMigrationHint(error);
  const r = (data ?? {}) as { ok?: unknown; error?: unknown };
  return { ok: r.ok === true, error: typeof r.error === "string" ? r.error : undefined };
}

export async function liveCreatePinUser(
  sb: SupabaseClient, businessId: string,
  input: { name: string; role: Role; pin: string },
): Promise<string> {
  const { data, error } = await sb.rpc("create_pin_user", {
    p_business_id: businessId, p_display_name: input.name,
    p_role: input.role, p_pin: input.pin,
  });
  if (error) throw pinMigrationHint(error);
  return str(data);
}

export async function liveSetPin(
  sb: SupabaseClient, businessId: string, membershipId: string, pin: string,
): Promise<void> {
  const { error } = await sb.rpc("set_pin", {
    p_business_id: businessId, p_membership_id: membershipId, p_pin: pin,
  });
  if (error) throw pinMigrationHint(error);
}

export async function liveClearPin(
  sb: SupabaseClient, businessId: string, membershipId: string,
): Promise<void> {
  const { error } = await sb.rpc("clear_pin", {
    p_business_id: businessId, p_membership_id: membershipId,
  });
  if (error) throw pinMigrationHint(error);
}

/** Returns "deleted" (no history) or "deactivated" (history kept). */
export async function liveRemoveMember(
  sb: SupabaseClient, businessId: string, membershipId: string,
): Promise<string> {
  const { data, error } = await sb.rpc("remove_member", {
    p_business_id: businessId, p_membership_id: membershipId,
  });
  if (error) throw pinMigrationHint(error);
  return str(data) || "deactivated";
}

/** Close out / reopen a job as the PIN actor. Server validates the
 *  actor's close_jobs permission and stamps closed_by/at. Pre-migration
 *  fallback: direct status update under the device login (RLS edit_jobs)
 *  so closing still works; returns "fallback" so the UI can say the
 *  migration is needed for tech PINs + closed-by recording. */
export async function liveSetJobStatus(
  sb: SupabaseClient, businessId: string, jobId: string,
  status: "open" | "done", actorMembershipId: string,
): Promise<"rpc" | "fallback"> {
  const { error } = await sb.rpc("set_job_status", {
    p_business_id: businessId, p_job_id: jobId, p_status: status,
    p_actor_membership_id: actorMembershipId,
  });
  if (!error) return "rpc";
  const msg = String((error as { message?: string }).message ?? "");
  const code = String((error as { code?: string }).code ?? "");
  if (code !== "PGRST202" && !/could not find the function/i.test(msg)) throw error;
  const { error: updError } = await sb.from("jobs").update({ status })
    .eq("business_id", businessId).eq("id", jobId);
  if (updError) {
    throw new Error(
      "Closing jobs as a tech needs a one-time database update: run supabase/migration-tech-close-jobs.sql in the Supabase SQL Editor, then try again.");
  }
  return "fallback";
}

// ==================================================== archive / delete parts
// Archived = discontinued: hidden from Find/pickers/reorder, history and
// job costs keep working, reactivatable. Delete is only for never-used
// mistakes (no movements, no job plan lines, no stock on hand) — the
// delete_part RPC re-checks all of that server-side. Both RPCs validate
// the PIN actor's edit_parts permission, not just the device login.

function archiveMigrationHint(e: unknown): Error {
  return new Error(
    "Archiving/deleting parts needs a one-time database update: run supabase/migration-archive-delete-parts.sql in the Supabase SQL Editor, then try again.");
}
function isMissingRpc(e: unknown): boolean {
  const msg = String((e as { message?: string })?.message ?? "");
  const code = String((e as { code?: string })?.code ?? "");
  return code === "PGRST202" || /could not find the function/i.test(msg);
}

/** Archive or reactivate a part as the PIN actor. Pre-migration fallback:
 *  direct update under the device login (RLS edit_parts) — works once the
 *  archived column exists; before that, throws the migration hint.
 *  Returns "rpc" | "fallback" so the UI can mention the migration. */
export async function liveSetPartArchived(
  sb: SupabaseClient, businessId: string, partId: string,
  archived: boolean, actorMembershipId: string,
): Promise<"rpc" | "fallback"> {
  const { error } = await sb.rpc("set_part_archived", {
    p_business_id: businessId, p_part_id: partId, p_archived: archived,
    p_actor_membership_id: actorMembershipId,
  });
  if (!error) return "rpc";
  if (!isMissingRpc(error)) throw error;
  const { error: updError } = await sb.from("parts")
    .update({ archived, archived_at: archived ? new Date().toISOString() : null })
    .eq("business_id", businessId).eq("id", partId);
  if (updError) throw archiveMigrationHint(updError);
  return "fallback";
}

/** Permanently delete a never-used part as the PIN actor. The RPC blocks
 *  parts with movement history, job plan lines, or stock on hand.
 *  Pre-migration fallback: direct delete under the device login (stock
 *  rows cascade; FK constraints still block history/planned parts), with
 *  the client-side guard already checked by the caller. */
export async function liveDeletePart(
  sb: SupabaseClient, businessId: string, partId: string,
  actorMembershipId: string,
): Promise<"rpc" | "fallback"> {
  const { error } = await sb.rpc("delete_part", {
    p_business_id: businessId, p_part_id: partId,
    p_actor_membership_id: actorMembershipId,
  });
  if (!error) return "rpc";
  if (!isMissingRpc(error)) throw error;
  const { error: delError } = await sb.from("parts").delete()
    .eq("business_id", businessId).eq("id", partId);
  if (delError) {
    const msg = String((delError as { message?: string }).message ?? "");
    if (/foreign key|violates/i.test(msg)) {
      throw new Error(
        "That part has movement history or is planned on a job, so it can't be deleted — archive it instead.");
    }
    throw archiveMigrationHint(delError);
  }
  return "fallback";
}

import { AppState, Movement, MovementInput, deepClone } from "./types";

/**
 * Demo-mode movement engine. Mirrors the Postgres RPC in supabase/schema.sql
 * (apply_movement) rule-for-rule, so behavior Stephan clicks through locally
 * is the behavior the shared database enforces for 3-5 simultaneous users:
 *  - idempotent on idempotencyKey (double-tap / retry = no duplicate)
 *  - validates on-hand at commit; first commit wins, second is rejected
 *    with a clear message unless allowNegative is on
 *  - movement row + stock update happen together, never one without the other
 */
export type MovementResult =
  | { ok: true; state: AppState; movement: Movement; duplicate: boolean }
  | { ok: false; error: string };

function qtyAt(state: AppState, partId: string, locationId: string): number {
  return state.stock.find((s) => s.partId === partId && s.locationId === locationId)?.qty ?? 0;
}

export function onHand(state: AppState, partId: string): number {
  return state.stock.filter((s) => s.partId === partId).reduce((a, s) => a + s.qty, 0);
}

/** A part still out on a job: issued to the job minus already returned. */
export interface OutstandingLine {
  partId: string;
  outstanding: number;
  /** Location the part was most recently issued from — default return bin. */
  lastIssueFromLocationId: string | null;
}

/**
 * Parts that can legitimately be returned from a job. A return is only
 * ever the reversal of an issue to that same job, so this list (and its
 * quantities) is the hard cap on returns — in the UI, in demo mode here,
 * and in the apply_movement RPC in live mode.
 */
export function outstandingOnJob(state: AppState, jobId: string): OutstandingLine[] {
  const byPart = new Map<string, OutstandingLine>();
  // Movements are newest-first; walk oldest-first so the last issue
  // location recorded per part is the most recent one.
  for (const m of [...state.movements].reverse()) {
    if (m.jobId !== jobId || (m.type !== "issue" && m.type !== "return")) continue;
    const line = byPart.get(m.partId) ?? {
      partId: m.partId, outstanding: 0, lastIssueFromLocationId: null,
    };
    if (m.type === "issue") {
      line.outstanding += m.qty;
      if (m.fromLocationId) line.lastIssueFromLocationId = m.fromLocationId;
    } else {
      line.outstanding -= m.qty;
    }
    byPart.set(m.partId, line);
  }
  return [...byPart.values()].filter((l) => l.outstanding > 0);
}

export function outstandingQty(state: AppState, jobId: string, partId: string): number {
  return outstandingOnJob(state, jobId).find((l) => l.partId === partId)?.outstanding ?? 0;
}

export function applyMovement(state: AppState, input: MovementInput): MovementResult {
  const existing = state.movements.find((m) => m.idempotencyKey === input.idempotencyKey);
  if (existing) return { ok: true, state, movement: existing, duplicate: true };

  const part = state.parts.find((p) => p.id === input.partId);
  if (!part) return { ok: false, error: "Part not found." };
  // Archived parts are discontinued. The one movement still allowed is
  // returning one that's still out on a job, so stock can come back.
  if (part.archived && input.type !== "return") {
    return { ok: false, error: `${part.partNumber} is archived — ask Admin/Parts to reactivate it before moving it.` };
  }
  if (!(input.qty > 0)) return { ok: false, error: "Quantity must be greater than zero." };

  const from = input.fromLocationId ?? null;
  const to = input.toLocationId ?? null;
  const locCode = (id: string | null) => state.locations.find((l) => l.id === id)?.code ?? "?";

  // Validate source balance for anything that takes stock out of a location.
  if ((input.type === "issue" || input.type === "transfer") && from) {
    const have = qtyAt(state, input.partId, from);
    if (!state.allowNegative && have < input.qty) {
      return { ok: false, error: `Only ${have} left at ${locCode(from)} for ${part.partNumber}.` };
    }
  }
  if (input.type === "issue" && !input.jobId) return { ok: false, error: "Issuing requires a job." };
  if (input.type === "issue" && !from) return { ok: false, error: "Pick where the part is coming from." };
  if ((input.type === "check_in" || input.type === "count") && !to) {
    return { ok: false, error: "Pick the destination location." };
  }
  if (input.type === "return") {
    // A return reverses an issue to a specific job — it is never a way
    // to add stock. No job, or more than is still out on that job, fails.
    if (!input.jobId) {
      return { ok: false, error: "Returns must come from a job — open the job and return the part from there. To add new stock, use Receive into stock." };
    }
    const job = state.jobs.find((j) => j.id === input.jobId);
    if (!job) return { ok: false, error: "Job not found." };
    if (!to) return { ok: false, error: "Pick the location to put the part back into." };
    const outstanding = outstandingQty(state, input.jobId, input.partId);
    if (input.qty > outstanding) {
      return { ok: false, error: `Only ${outstanding} of this part are still out on job ${job.number}. You can't return more than was issued to that job.` };
    }
  }
  if (input.type === "transfer" && (!from || !to || from === to)) return { ok: false, error: "Transfer needs two different locations." };

  const next: AppState = deepClone(state);
  const bump = (locationId: string, delta: number) => {
    const row = next.stock.find((s) => s.partId === input.partId && s.locationId === locationId);
    if (row) row.qty += delta;
    else next.stock.push({ partId: input.partId, locationId, qty: delta });
  };

  switch (input.type) {
    case "check_in": if (to) bump(to, input.qty); break;
    case "return": if (to) bump(to, input.qty); break;
    case "issue": if (from) bump(from, -input.qty); break;
    case "transfer": if (from && to) { bump(from, -input.qty); bump(to, input.qty); } break;
    case "count": {
      // qty = counted on-hand at `to`; movement records the delta.
      if (to) {
        const have = qtyAt(next, input.partId, to);
        bump(to, input.qty - have);
      }
      break;
    }
  }

  const movement: Movement = {
    id: `mv-${input.idempotencyKey}`,
    type: input.type, partId: input.partId, qty: input.qty,
    fromLocationId: from, toLocationId: to, jobId: input.jobId ?? null,
    userId: input.userId, userName: input.userName,
    idempotencyKey: input.idempotencyKey,
    createdAt: new Date().toISOString(), note: input.note ?? "",
  };
  next.movements = [movement, ...next.movements];
  return { ok: true, state: next, movement, duplicate: false };
}

export function findPartByCode(state: AppState, code: string) {
  const c = code.trim().toLowerCase();
  return state.parts.find(
    (p) => (p.barcode ?? "").toLowerCase() === c || (p.partNumber ?? "").toLowerCase() === c
  );
}

export function newIdempotencyKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Why a part can or can't be permanently deleted. Delete is only for
 *  mistakes (created in error, never used): any movement history or job
 *  plan line keeps the part forever (archive instead), and stock on
 *  hand must be counted/transferred out first. Mirrors delete_part RPC. */
export interface PartDeleteGuard {
  ok: boolean;
  hasHistory: boolean;
  plannedOnJobs: number;
  stockQty: number;
  reason: string;
}
export function partDeleteGuard(state: AppState, partId: string): PartDeleteGuard {
  const hasHistory = state.movements.some((m) => m.partId === partId);
  const plannedOnJobs = state.jobLines.filter((l) => l.partId === partId).length;
  const stockQty = state.stock
    .filter((s) => s.partId === partId)
    .reduce((a, s) => a + Math.abs(s.qty), 0);
  const reason = hasHistory
    ? "Has movement history — archive instead"
    : plannedOnJobs > 0
      ? "Planned on a job — remove it from the job plan first, or archive instead"
      : stockQty !== 0
        ? "Still has stock on hand — count or transfer it out first, or archive instead"
        : "";
  return { ok: !reason, hasHistory, plannedOnJobs, stockQty, reason };
}

/** Demo-mode delete: removes the part and its zero-qty stock rows.
 *  Caller must check partDeleteGuard first (live mode: delete_part RPC
 *  re-checks server-side). */
export function deletePartFromState(state: AppState, partId: string): AppState {
  return {
    ...state,
    parts: state.parts.filter((p) => p.id !== partId),
    stock: state.stock.filter((s) => s.partId !== partId),
  };
}

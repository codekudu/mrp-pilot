import { AppState, Movement, MovementInput } from "./types";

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

export function applyMovement(state: AppState, input: MovementInput): MovementResult {
  const existing = state.movements.find((m) => m.idempotencyKey === input.idempotencyKey);
  if (existing) return { ok: true, state, movement: existing, duplicate: true };

  const part = state.parts.find((p) => p.id === input.partId);
  if (!part) return { ok: false, error: "Part not found." };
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
  if (input.type === "transfer" && (!from || !to || from === to)) return { ok: false, error: "Transfer needs two different locations." };

  const next: AppState = structuredClone(state);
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
    (p) => p.barcode.toLowerCase() === c || p.partNumber.toLowerCase() === c
  );
}

export function newIdempotencyKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

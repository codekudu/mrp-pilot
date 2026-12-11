export type Role = "owner" | "admin" | "parts" | "tech";

export const ROLES: Role[] = ["owner", "admin", "parts", "tech"];
export function asRole(v: unknown): Role {
  return ROLES.includes(v as Role) ? (v as Role) : "tech";
}

/** structuredClone is missing on older Safari (<15.4) and throwing during
 *  first render white-screens the app; JSON clone is enough for AppState. */
export function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export type Permission =
  | "receive" | "issue" | "transfer" | "count"
  | "edit_parts" | "create_jobs" | "edit_jobs" | "close_jobs" | "edit_locations"
  | "see_costs" | "see_reports" | "manage_settings" | "manage_people";

export const ALL_PERMISSIONS: Permission[] = [
  "receive", "issue", "transfer", "count",
  "edit_parts", "create_jobs", "edit_jobs", "close_jobs", "edit_locations",
  "see_costs", "see_reports", "manage_settings", "manage_people",
];

export const DEFAULT_PERMISSIONS: Record<Role, Permission[]> = {
  owner: [...ALL_PERMISSIONS],
  admin: [...ALL_PERMISSIONS],
  parts: ["receive", "issue", "transfer", "count", "edit_parts", "create_jobs", "close_jobs", "edit_locations", "see_costs", "see_reports"],
  tech: ["issue", "create_jobs", "close_jobs"],
};

export interface Member {
  /** Membership id (live) / local id (demo). Movements stamp this as actor. */
  id: string; name: string; role: Role;
  /** Demo mode only — live PINs are hashed server-side, never sent here. */
  pin: string; active: boolean;
  /** Supabase Auth user id, or null for PIN-only users. */
  userId?: string | null;
  /** Live mode: a PIN is set for this person (hash itself never leaves DB). */
  hasPin?: boolean;
}
export interface ListOption { id: string; name: string }
export interface Location { id: string; code: string; name: string }
export interface Part {
  id: string; partNumber: string; barcode: string; description: string;
  categoryId: string; unitId: string; supplierId: string;
  cost: number; reorderPoint: number; leadTimeDays: number;
  /** Archived = discontinued: hidden from Find/pickers/reorder, history
   *  kept, reactivatable. Absent on pre-archive demo data = active. */
  archived?: boolean;
  archivedAt?: string | null;
}
export interface StockRow { partId: string; locationId: string; qty: number }
export interface Job {
  id: string; number: string; customerId: string; status: "open" | "done"; note: string;
  /** Who created it (PIN actor snapshot). */
  createdById?: string | null; createdByName?: string; createdAt?: string | null;
  /** Who closed it out (PIN actor), cleared on reopen. */
  closedById?: string | null; closedByName?: string; closedAt?: string | null;
}
/** Planned material for a job (shortage warnings); issued qty comes from movements. */
export interface JobLine { id: string; jobId: string; partId: string; qtyPlanned: number }
export type MovementType = "check_in" | "issue" | "return" | "transfer" | "count";
export interface Movement {
  id: string; type: MovementType; partId: string; qty: number;
  fromLocationId: string | null; toLocationId: string | null;
  jobId: string | null; userId: string; userName: string;
  idempotencyKey: string; createdAt: string; note: string;
}

export interface AppState {
  businessName: string;
  members: Member[];
  categories: ListOption[]; units: ListOption[]; suppliers: ListOption[]; customers: ListOption[];
  locations: Location[]; parts: Part[]; stock: StockRow[]; jobs: Job[]; jobLines: JobLine[]; movements: Movement[];
  permissions: Record<Role, Permission[]>;
  allowNegative: boolean;
  defaultCategoryId: string; defaultUnitId: string;
}

export interface MovementInput {
  type: MovementType; partId: string; qty: number;
  fromLocationId?: string | null; toLocationId?: string | null;
  jobId?: string | null; userId: string; userName: string;
  idempotencyKey: string; note?: string;
  /** For type=count: qty is the counted on-hand at toLocationId. */
}

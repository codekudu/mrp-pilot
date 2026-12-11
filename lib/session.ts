import type { Member } from "./types";

/**
 * PIN session persistence for the shared-device model.
 *
 * One owner/admin email login signs the device in (live mode); people
 * then switch identity with a PIN. The PIN actor must survive a page
 * refresh — otherwise refresh silently upgrades a tech back to the
 * owner/device login, which is exactly the access bug this fixes.
 *
 * What is stored (localStorage, this device only): the actor's
 * membership id + last-activity timestamp + scope (business id, or
 * "demo"). Never the PIN. On load the actor is re-validated against
 * the roster (still exists, active, has a PIN) and the inactivity
 * window; anything else falls to the PIN lock roster.
 *
 * Honesty note: this is audit identity + role gating on a shared
 * device, not strong authentication. The control is the 15-minute
 * inactivity lock plus manual Switch user / lock; the email login
 * remains the security boundary.
 */
export const PIN_SESSION_KEY = "mrp-pilot-pin-session-v1";
export const INACTIVITY_LOCK_MS = 15 * 60 * 1000;
export const INACTIVITY_WARN_MS = 14 * 60 * 1000;

export interface PinSession {
  /** Membership id of the PIN actor. Never a PIN. */
  memberId: string;
  /** Business id in live mode, "demo" in demo mode. */
  scope: string;
  /** Epoch ms of last user activity. */
  lastActivity: number;
}

export function parsePinSession(raw: string | null): PinSession | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PinSession>;
    if (typeof v.memberId !== "string" || !v.memberId) return null;
    if (typeof v.scope !== "string" || !v.scope) return null;
    if (typeof v.lastActivity !== "number" || !Number.isFinite(v.lastActivity)) return null;
    return { memberId: v.memberId, scope: v.scope, lastActivity: v.lastActivity };
  } catch {
    return null;
  }
}

export function readPinSession(): PinSession | null {
  try {
    return parsePinSession(localStorage.getItem(PIN_SESSION_KEY));
  } catch {
    return null;
  }
}

export function writePinSession(session: PinSession): void {
  try {
    localStorage.setItem(PIN_SESSION_KEY, JSON.stringify(session));
  } catch { /* private mode etc. — session just won't persist */ }
}

export function clearPinSession(): void {
  try {
    localStorage.removeItem(PIN_SESSION_KEY);
  } catch { /* ignore */ }
}

export type RestoreDecision =
  | { kind: "actor"; member: Member; session: PinSession }
  | { kind: "bootstrap"; member: Member }
  | { kind: "lock"; reason: "inactivity" | "invalid" | "none" };

/**
 * Decide who (if anyone) is signed in when the app loads / a device
 * session resolves.
 *
 * - Valid, unexpired stored PIN actor -> restore exactly that person,
 *   even on a fresh email login. Refresh never upgrades a tech to
 *   the owner/device login.
 * - Stored actor expired (>15 min idle) -> lock roster, inactivity.
 * - Stored actor gone/deactivated/PIN cleared, or wrong scope -> lock.
 * - No stored actor: bootstrap only when nobody has a PIN yet (the
 *   device login must get in to set PINs up); once PINs exist, the
 *   lock roster is the front door, fresh email login included.
 */
export function decideRestore(opts: {
  stored: PinSession | null;
  members: Member[];
  scope: string;
  /** Live mode: PINs are server-side (hasPin flag). Demo: pin field. */
  live: boolean;
  /** Device email-login member (live bootstrap), null in demo. */
  authMember: Member | null;
  now: number;
}): RestoreDecision {
  const { stored, members, scope, live, authMember, now } = opts;
  const hasPin = (m: Member) => (live ? m.hasPin === true : !!m.pin);
  const anyPin = members.some((m) => m.active && hasPin(m));

  if (stored) {
    if (stored.scope !== scope) return { kind: "lock", reason: "invalid" };
    if (now - stored.lastActivity > INACTIVITY_LOCK_MS) {
      return { kind: "lock", reason: "inactivity" };
    }
    const member = members.find((m) => m.id === stored.memberId);
    if (!member || !member.active) return { kind: "lock", reason: "invalid" };
    // An actor entered via no-PIN bootstrap stays valid only while
    // nobody has a PIN; once PINs exist, re-entry needs a PIN.
    if (!hasPin(member) && anyPin) return { kind: "lock", reason: "invalid" };
    return { kind: "actor", member, session: stored };
  }

  if (!anyPin && authMember && authMember.active) {
    return { kind: "bootstrap", member: authMember };
  }
  return { kind: "lock", reason: "none" };
}

/** True when the idle window has passed and the app must lock. */
export function isExpired(lastActivity: number, now: number): boolean {
  return now - lastActivity > INACTIVITY_LOCK_MS;
}

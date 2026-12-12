"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Scanner from "./Scanner";
import { seedState } from "@/lib/seed";
import { applyMovement, deletePartFromState, newIdempotencyKey, onHand, outstandingOnJob, outstandingQty, partDeleteGuard } from "@/lib/store";
import { jobPayload, locationPayload, parseScannedCode, partPayload, unroutableMessage } from "@/lib/scan";
import { getSupabase, isSupabaseConfigured, subscribeBusiness, applyMovementRpc, supabaseConfigError } from "@/lib/supabase";
import {
  friendlyError, liveCreateJob, liveAddListOption, liveAddPart, loadLiveState,
  loadMyMembership, persistStateDiff, LiveContext,
  liveVerifyPin, liveCreatePinUser, liveSetPin, liveClearPin, liveRemoveMember, liveSetJobStatus,
  liveSetPartArchived, liveDeletePart,
} from "@/lib/live";
import {
  clearPinSession, decideRestore, INACTIVITY_WARN_MS, isExpired,
  PIN_SESSION_KEY, parsePinSession, readPinSession, writePinSession,
} from "@/lib/session";
import {
  ALL_PERMISSIONS, AppState, DEFAULT_PERMISSIONS, Job, ListOption, Location,
  Member, MovementType, Part, Permission, Role,
} from "@/lib/types";

/**
 * Two use cases, one app (mirrors the Material Inventory MRP space):
 *  - Admin view (desktop-first): dashboard, parts master, locations, jobs,
 *    reports, settings control panel. For owner/admin/parts roles.
 *  - Tech view (phone-first): find a part, see where it is, issue to a job,
 *    transfer, return — big targets, bottom nav, one-handed.
 * Techs always land in Tech view; other roles can switch. Data behavior is
 * unchanged: live mode writes through Supabase (movements only via RPC),
 * demo mode is local seeded data with PIN roster.
 */
type Screen = "dashboard" | "parts" | "locations" | "move" | "jobs" | "reports" | "settings" | "find";
type ViewMode = "admin" | "tech";
type LiveStatus = "checking" | "login" | "loading" | "ready" | "no-business" | "error";
type ListKey = "categories" | "units" | "suppliers" | "customers";
const LS_KEY = "mrp-pilot-demo-v1";
const LS_VIEW = "mrp-pilot-view-v1";
const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 9)}`;
const money = (n: number) => `$${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
const money2 = (n: number) => `$${(Number(n) || 0).toFixed(2)}`;
const qtyFmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000));
const initialsOf = (name: string) =>
  name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";
const roleLabel = (role: Role) => role.charAt(0).toUpperCase() + role.slice(1);

/** Plain shop language for movement types — buttons say what happens,
 *  history says what happened. Never "Submit issue" / "Record check_in". */
const MOVEMENT_BUTTON: Record<MovementType, string> = {
  issue: "Issue part to job",
  transfer: "Transfer part to location",
  return: "Return part to stock",
  check_in: "Receive part into stock",
  count: "Save counted quantity",
};
const MOVEMENT_PAST: Record<MovementType, string> = {
  issue: "Issued to job",
  transfer: "Transferred",
  return: "Returned to stock",
  check_in: "Received into stock",
  count: "Counted",
};
const PERMISSION_LABEL: Record<Permission, string> = {
  receive: "Receive parts into stock",
  issue: "Issue parts to jobs / take returns",
  transfer: "Transfer parts between locations",
  count: "Count stock",
  edit_parts: "Add / edit parts",
  create_jobs: "Create new jobs",
  edit_jobs: "Edit jobs / plan material",
  close_jobs: "Close out / reopen jobs",
  edit_locations: "Add / edit locations",
  see_costs: "See part costs",
  see_reports: "See reports",
  manage_settings: "Change settings",
  manage_people: "Add / remove people and PINs",
};

export default function App() {
  const [state, setStateRaw] = useState<AppState>(() => seedState());
  const [user, setUser] = useState<Member | null>(null);
  const [screen, setScreen] = useState<Screen>("dashboard");
  const [viewMode, setViewMode] = useState<ViewMode | null>(null);
  const [toast, setToast] = useState("");
  const [scanning, setScanning] = useState<null | { title: string; onCode: (c: string) => void }>(null);
  const [hydrated, setHydrated] = useState(false);
  const [detailPartId, setDetailPartId] = useState<string | null>(null);
  const [detailLocationId, setDetailLocationId] = useState<string | null>(null);
  const [detailJobId, setDetailJobId] = useState<string | null>(null);
  const [partFormOpen, setPartFormOpen] = useState(false);
  const [lockMessage, setLockMessage] = useState("");
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  /** Scan-to-create: a JOB: code (or bare code on the Jobs screen) that
   *  doesn't exist yet, waiting for confirm in the create-job sheet.
   *  onCreated routes after creation (open job / fill move-form field). */
  const [pendingJobCreate, setPendingJobCreate] = useState<{
    number: string; onCreated?: (job: Job) => void;
  } | null>(null);
  // Header menu is a fixed bottom sheet (see globals.css), NOT a dropdown
  // anchored to the ⋯ button — the anchored version could expand outside
  // the phone viewport. Closes on backdrop tap / Esc.
  useEffect(() => {
    if (!headerMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHeaderMenuOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [headerMenuOpen]);

  // --- Live mode (Supabase env vars set): shared data via Supabase Auth.
  const [liveStatus, setLiveStatus] = useState<LiveStatus>("checking");
  const [liveError, setLiveError] = useState("");
  const [liveCtx, setLiveCtx] = useState<LiveContext | null>(null);
  const liveCtxRef = useRef<LiveContext | null>(null);
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; }, [state]);

  const say = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(""), 6000);
  }, []);
  // --- PIN session persistence + inactivity lock (lib/session.ts).
  // The actor (membership id only, never the PIN) and last-activity
  // time persist on this device so a refresh stays signed in as the
  // same PIN user instead of defaulting to the owner/device login.
  // After 15 idle minutes the app locks to the PIN roster; the device
  // email session stays signed in underneath.
  const lastActivityRef = useRef(0);
  const lockWarnedRef = useRef(false);
  const userRef = useRef<Member | null>(null);
  useEffect(() => { userRef.current = user; }, [user]);
  const sessionScope = useCallback(
    () => liveCtxRef.current?.businessId ?? "demo", []);
  const persistActor = useCallback((member: Member) => {
    const now = Date.now();
    lastActivityRef.current = now;
    lockWarnedRef.current = false;
    writePinSession({ memberId: member.id, scope: sessionScope(), lastActivity: now });
  }, [sessionScope]);
  const lockToRoster = useCallback((message = "") => {
    clearPinSession();
    lastActivityRef.current = 0;
    lockWarnedRef.current = false;
    setLockMessage(message);
    setUser(null);
    setScanning(null);
    setDetailPartId(null);
    setDetailLocationId(null);
    setDetailJobId(null);
    setHeaderMenuOpen(false);
    setPendingJobCreate(null);
  }, []);
  const lockToRosterRef = useRef(lockToRoster);
  useEffect(() => { lockToRosterRef.current = lockToRoster; }, [lockToRoster]);

  const safeSignOut = () => {
    try { void getSupabase()?.auth.signOut().catch(() => {}); } catch { /* ignore */ }
    clearPinSession();
    lastActivityRef.current = 0;
    setLockMessage("");
    setHeaderMenuOpen(false);
    liveCtxRef.current = null;
    setLiveCtx(null);
    setUser(null);
    setDetailPartId(null);
    if (isSupabaseConfigured) setLiveStatus("login");
  };

  /** Re-read the whole business dataset from the server (server wins).
   *  Returns the fresh state so callers can route to a just-created row. */
  const refreshLive = useCallback(async (): Promise<AppState | null> => {
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (!ctx || !sb) return null;
    try {
      const fresh = await loadLiveState(sb, ctx.businessId);
      stateRef.current = fresh;
      setStateRaw(fresh);
      return fresh;
    } catch (e) {
      say(friendlyError(e));
      return null;
    }
  }, [say]);
  const refreshLiveRef = useRef(refreshLive);
  useEffect(() => { refreshLiveRef.current = refreshLive; }, [refreshLive]);

  /**
   * The single state setter for the screens. In demo mode it is plain
   * setState (persisted to localStorage below). In live mode it also
   * writes the change through to Supabase (diff-based, see lib/live.ts)
   * and then re-fetches server truth, so a failed or rejected write
   * never leaves the screen showing data the database doesn't have.
   */
  const applyState = useCallback((next: AppState) => {
    const prev = stateRef.current;
    stateRef.current = next;
    setStateRaw(next);
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (!ctx || !sb) return;
    void persistStateDiff(sb, ctx.businessId, prev, next)
      .then(() => void refreshLiveRef.current())
      .catch((e: unknown) => { say(friendlyError(e)); void refreshLiveRef.current(); });
  }, [say]);

  // Live-mode sign-in: resolve the session to a business membership.
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const sb = getSupabase();
    if (!sb) {
      setLiveError("Could not create the Supabase client. Check the env vars in Vercel, then redeploy.");
      setLiveStatus("error");
      return;
    }
    let cancelled = false;
    let loadingFor: string | null = null;
    async function handleSession(sessionUserId: string | null, freshLogin = false) {
      if (!sessionUserId) {
        loadingFor = null;
        clearPinSession();
        liveCtxRef.current = null;
        setLiveCtx(null);
        setUser(null);
        setLiveStatus("login");
        return;
      }
      if (loadingFor === sessionUserId || liveCtxRef.current?.authUserId === sessionUserId) return;
      loadingFor = sessionUserId;
      setLiveStatus("loading");
      try {
        const ctx = await loadMyMembership(sb!, sessionUserId);
        if (cancelled) return;
        if (!ctx) {
          liveCtxRef.current = null;
          setLiveCtx(null);
          setLiveStatus("no-business");
          return;
        }
        const loaded = await loadLiveState(sb!, ctx.businessId);
        if (cancelled) return;
        // Roster row for the device login (hasPin etc. from server truth).
        const authMember = loaded.members.find((m) => m.id === ctx.member.id) ?? ctx.member;
        ctx.member = authMember;
        liveCtxRef.current = ctx;
        setLiveCtx(ctx);
        setStateRaw(loaded);
        // Shared-device model: restore the persisted PIN actor when
        // valid and inside the 15-minute activity window — refresh
        // (or a fresh email login) must never silently upgrade a
        // tech to the owner/device login. Expired/invalid stored
        // actor -> PIN lock roster. Bootstrap straight in as the
        // device login only while nobody has a PIN yet.
        void freshLogin;
        const decision = decideRestore({
          stored: readPinSession(), members: loaded.members,
          scope: ctx.businessId, live: true, authMember, now: Date.now(),
        });
        if (decision.kind === "actor") {
          lastActivityRef.current = decision.session.lastActivity;
          setLockMessage("");
          setUser(decision.member);
          setScreen(decision.member.role === "tech" ? "find" : "dashboard");
        } else if (decision.kind === "bootstrap") {
          persistActor(decision.member);
          setLockMessage("");
          setUser(decision.member);
          setScreen(decision.member.role === "tech" ? "find" : "dashboard");
        } else {
          clearPinSession();
          setLockMessage(decision.reason === "inactivity"
            ? "Locked after 15 minutes of inactivity — enter your PIN."
            : "");
          setUser(null);
        }
        setLiveStatus("ready");
      } catch (e) {
        if (cancelled) return;
        loadingFor = null;
        setLiveError(friendlyError(e));
        setLiveStatus("error");
      }
    }
    sb.auth.getSession()
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) throw error;
        return handleSession(data.session?.user.id ?? null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setLiveError(friendlyError(e));
        setLiveStatus("error");
      });
    let listener: { subscription: { unsubscribe: () => void } } | null = null;
    try {
      listener = sb.auth.onAuthStateChange((event, session) => {
        void handleSession(session?.user.id ?? null, event === "SIGNED_IN").catch((e: unknown) => {
          if (!cancelled) { setLiveError(friendlyError(e)); setLiveStatus("error"); }
        });
      }).data;
    } catch { /* session check above still drives sign-in */ }
    return () => { cancelled = true; try { listener?.subscription.unsubscribe(); } catch { /* ignore */ } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live-mode realtime: any shared-table change re-fetches server truth.
  useEffect(() => {
    if (!isSupabaseConfigured || !liveCtx || liveStatus !== "ready") return;
    let timer: number | undefined;
    const unsubscribe = subscribeBusiness(liveCtx.businessId, () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refreshLiveRef.current(), 400);
    });
    return () => { window.clearTimeout(timer); unsubscribe(); };
  }, [liveCtx, liveStatus]);

  // Demo mode persistence (local only; shared data arrives with Supabase).
  useEffect(() => {
    try {
      const v = localStorage.getItem(LS_VIEW);
      if (v === "admin" || v === "tech") setViewMode(v);
    } catch { /* ignore */ }
    if (isSupabaseConfigured) { setHydrated(true); return; }
    let demoState = seedState();
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AppState>;
        const seed = seedState();
        const arr = <T,>(v: unknown, fallback: T[]): T[] => (Array.isArray(v) ? (v as T[]) : fallback);
        if (parsed && typeof parsed === "object") {
          demoState = {
            ...seed,
            businessName: typeof parsed.businessName === "string" ? parsed.businessName : seed.businessName,
            members: arr(parsed.members, seed.members),
            categories: arr(parsed.categories, seed.categories),
            units: arr(parsed.units, seed.units),
            suppliers: arr(parsed.suppliers, seed.suppliers),
            customers: arr(parsed.customers, seed.customers),
            locations: arr(parsed.locations, seed.locations),
            parts: arr(parsed.parts, seed.parts),
            stock: arr(parsed.stock, seed.stock),
            jobs: arr(parsed.jobs, seed.jobs),
            jobLines: arr(parsed.jobLines, seed.jobLines),
            movements: arr(parsed.movements, seed.movements),
            permissions: (() => {
              if (!parsed.permissions || typeof parsed.permissions !== "object") return seed.permissions;
              const merged = { ...seed.permissions, ...parsed.permissions };
              // Saved before close_jobs/create_jobs existed: grant the
              // new defaults (once any role carries one, matrix rules).
              const anyClose = Object.values(parsed.permissions).some(
                (v) => Array.isArray(v) && v.includes("close_jobs"));
              if (!anyClose) {
                for (const r of ["parts", "tech"] as Role[]) {
                  if (!merged[r].includes("close_jobs")) merged[r] = [...merged[r], "close_jobs"];
                }
              }
              const anyCreate = Object.values(parsed.permissions).some(
                (v) => Array.isArray(v) && v.includes("create_jobs"));
              if (!anyCreate) {
                for (const r of ["admin", "parts", "tech"] as Role[]) {
                  if (!merged[r].includes("create_jobs")) merged[r] = [...merged[r], "create_jobs"];
                }
              }
              return merged;
            })(),
            allowNegative: parsed.allowNegative === true,
            defaultCategoryId: typeof parsed.defaultCategoryId === "string" ? parsed.defaultCategoryId : seed.defaultCategoryId,
            defaultUnitId: typeof parsed.defaultUnitId === "string" ? parsed.defaultUnitId : seed.defaultUnitId,
          };
          setStateRaw(demoState);
        }
      }
    } catch { /* seed stands */ }
    // Demo parity: refresh restores the PIN actor inside the activity
    // window; expired/invalid falls to the lock roster.
    const decision = decideRestore({
      stored: readPinSession(), members: demoState.members, scope: "demo",
      live: false, authMember: null, now: Date.now(),
    });
    if (decision.kind === "actor") {
      lastActivityRef.current = decision.session.lastActivity;
      setUser(decision.member);
      setScreen(decision.member.role === "tech" ? "find" : "dashboard");
    } else if (decision.kind === "lock" && decision.reason !== "none") {
      clearPinSession();
      if (decision.reason === "inactivity") {
        setLockMessage("Locked after 15 minutes of inactivity — enter your PIN.");
      }
    }
    setHydrated(true);
  }, []);
  useEffect(() => {
    if (hydrated && !isSupabaseConfigured) {
      try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch { /* ignore */ }
    }
  }, [state, hydrated]);


  // Actor follows roster truth (role/name/PIN changes, deactivation).
  useEffect(() => {
    if (!user) return;
    const fresh = state.members.find((m) => m.id === user.id);
    if (!fresh || !fresh.active) {
      lockToRosterRef.current("Your user was deactivated — sign in with a PIN to continue.");
      return;
    }
    if (fresh.name !== user.name || fresh.role !== user.role || fresh.hasPin !== user.hasPin) {
      setUser(fresh);
      if (fresh.role === "tech" && user.role !== "tech") setScreen("find");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.members]);

  // Activity tracking + 15-minute inactivity lock. Any real interaction
  // (tap, key, scroll) refreshes last-activity, throttled to one
  // localStorage write per 5s. Checks run on an interval and whenever
  // the tab regains focus/visibility, so a tablet left in a bay — or a
  // tab hidden for 20 minutes — locks to the PIN roster. The device
  // email session is untouched: unlocking is just a PIN.
  useEffect(() => {
    if (!user) return;
    if (!lastActivityRef.current) lastActivityRef.current = Date.now();
    let lastWrite = 0;
    const touch = () => {
      const now = Date.now();
      lastActivityRef.current = now;
      lockWarnedRef.current = false;
      if (now - lastWrite >= 5000 && userRef.current) {
        lastWrite = now;
        writePinSession({
          memberId: userRef.current.id,
          scope: liveCtxRef.current?.businessId ?? "demo",
          lastActivity: now,
        });
      }
    };
    const check = () => {
      const now = Date.now();
      const idle = now - lastActivityRef.current;
      if (isExpired(lastActivityRef.current, now)) {
        lockToRosterRef.current("Locked after 15 minutes of inactivity — enter your PIN.");
      } else if (idle >= INACTIVITY_WARN_MS && !lockWarnedRef.current) {
        lockWarnedRef.current = true;
        say("Locking in about a minute — tap anywhere to stay signed in.");
      }
    };
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    const events: (keyof WindowEventMap)[] = ["pointerdown", "keydown", "touchstart", "scroll", "wheel"];
    for (const e of events) window.addEventListener(e, touch, { passive: true, capture: true });
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(check, 30000);
    check();
    return () => {
      for (const e of events) window.removeEventListener(e, touch, { capture: true });
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [user, say]);

  // Cross-tab sync: locking (or signing the device out) in one tab
  // locks the others; activity/actor changes in another tab are
  // adopted so an active tab isn't locked by an idle one.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== PIN_SESSION_KEY) return;
      const stored = parsePinSession(e.newValue);
      if (!stored) {
        if (userRef.current) lockToRosterRef.current("");
        return;
      }
      lastActivityRef.current = Math.max(lastActivityRef.current, stored.lastActivity);
      const current = userRef.current;
      if (current && stored.memberId !== current.id) {
        const member = stateRef.current.members.find(
          (m) => m.id === stored.memberId && m.active);
        if (member) {
          setUser(member);
          setScreen(member.role === "tech" ? "find" : "dashboard");
        }
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const can = useCallback(
    (p: Permission) => !!user && (state.permissions[user.role] ?? []).includes(p),
    [state.permissions, user],
  );
  const nameOf = useCallback(
    (list: ListOption[], id: string) => list.find((o) => o.id === id)?.name ?? "—",
    [],
  );
  const locCode = useCallback(
    (id: string | null) => state.locations.find((l) => l.id === id)?.code ?? "—",
    [state.locations],
  );

  const effectiveView: ViewMode = !user || user.role === "tech" ? "tech" : (viewMode ?? "admin");
  const switchView = (v: ViewMode) => {
    setViewMode(v);
    try { localStorage.setItem(LS_VIEW, v); } catch { /* ignore */ }
    setScreen(v === "tech" ? "find" : "dashboard");
    setDetailPartId(null);
  };

  // --- Move form state (shared by admin Move screen and tech flow)
  const [moveType, setMoveType] = useState<MovementType>("issue");
  const [movePartId, setMovePartId] = useState("");
  const [moveQty, setMoveQty] = useState(1);
  const [moveFrom, setMoveFrom] = useState("");
  const [moveTo, setMoveTo] = useState("");
  const [moveJobId, setMoveJobId] = useState("");

  const startMove = useCallback((type: MovementType, partId = "", from = "", jobId = "", to = "") => {
    setMoveType(type);
    // Set every field, never inherit leftovers from a previous move — a
    // stale job id must not silently attach to the next issue/return.
    setMovePartId(partId);
    setMoveFrom(from);
    setMoveTo(to);
    setMoveJobId(jobId);
    setMoveQty(1);
    setDetailPartId(null);
    setDetailLocationId(null);
    setDetailJobId(null);
    setScreen("move");
  }, []);

  async function doMovement(): Promise<boolean> {
    if (!user) return false;
    const part = state.parts.find((p) => p.id === movePartId);
    if (!part) { say("Choose or scan a part first."); return false; }
    if (part.archived && moveType !== "return") {
      say(`${part.partNumber} is archived — ask Admin/Parts to reactivate it before moving it.`);
      return false;
    }
    if (!(moveQty > 0)) { say("Quantity must be greater than zero."); return false; }
    if (moveType === "issue" && !moveJobId) { say("Pick the job this part is for."); return false; }
    if (moveType === "return") {
      if (!moveJobId) {
        say("Returns must come from a job — pick the job this part was issued to. To add new stock, use Receive into stock.");
        return false;
      }
      const job = state.jobs.find((j) => j.id === moveJobId);
      const outstanding = outstandingQty(state, moveJobId, movePartId);
      if (moveQty > outstanding) {
        say(`Only ${qtyFmt(outstanding)} of this part are still out on job ${job?.number ?? "?"}. You can't return more than was issued to that job.`);
        return false;
      }
    }
    if ((moveType === "issue" || moveType === "transfer") && !moveFrom) { say("Pick where the part is coming from."); return false; }
    if ((moveType === "check_in" || moveType === "return" || moveType === "transfer" || moveType === "count") && !moveTo) {
      say("Pick the destination location."); return false;
    }
    if (moveType === "transfer" && moveFrom === moveTo) { say("Transfer needs two different locations."); return false; }
    const from = moveFrom || null;
    const to = moveTo || null;
    const jobId = moveType === "issue" || moveType === "return" ? moveJobId || null : null;
    const label = `${MOVEMENT_PAST[moveType]}: ${qtyFmt(moveQty)} × ${part.partNumber}`;
    if (liveCtx) {
      try {
        await applyMovementRpc({
          businessId: liveCtx.businessId, type: moveType, partId: movePartId, qty: moveQty,
          fromLocationId: from, toLocationId: to, jobId,
          idempotencyKey: newIdempotencyKey(),
          actorMembershipId: user.id,
        });
        say(`${label} — recorded under ${user.name}.`);
        await refreshLive();
        return true;
      } catch (e) {
        say(friendlyError(e));
        return false;
      }
    }
    const result = applyMovement(state, {
      type: moveType, partId: movePartId, qty: moveQty, fromLocationId: from,
      toLocationId: to, jobId, userId: user.id, userName: user.name,
      idempotencyKey: newIdempotencyKey(),
    });
    if (!result.ok) { say(result.error); return false; }
    applyState(result.state);
    say(`${label} — recorded under ${user.name}.`);
    return true;
  }

  /**
   * Scan anywhere (no form open): the code's prefix decides — LOC: opens
   * that location's stock, JOB: opens that job, a part barcode/number
   * opens the part, an unknown bare barcode = scan-to-add. See
   * lib/scan.ts for formats and the bare-code fallback rules.
   */
  const handleScannedCode = useCallback((code: string) => {
    setScanning(null);
    const s = stateRef.current;
    const scanned = parseScannedCode(s, code);
    // Scan-to-create: a JOB: code for a job that doesn't exist yet is
    // not an error — job codes on paperwork can't all be pre-planned.
    // Offer to create it (number prefilled) if this role may create jobs.
    if (scanned.kind === "missing" && scanned.prefix === "JOB") {
      if ((s.permissions[user?.role ?? "tech"] ?? []).includes("create_jobs")) {
        setDetailPartId(null); setDetailLocationId(null); setDetailJobId(null);
        setPendingJobCreate({
          number: scanned.value,
          onCreated: (job) => setDetailJobId(job.id),
        });
      } else {
        say(`Job ${scanned.value} isn't in the system yet, and your role can't create jobs — ask Admin to allow "Create new jobs" for your role.`);
      }
      return;
    }
    const problem = unroutableMessage(scanned);
    if (problem) { say(problem); return; }
    if (scanned.kind === "location") {
      setDetailPartId(null); setDetailJobId(null);
      setDetailLocationId(scanned.location.id);
      say(`Location ${scanned.location.code} — ${scanned.location.name}.`);
    } else if (scanned.kind === "job") {
      setDetailPartId(null); setDetailLocationId(null);
      setDetailJobId(scanned.job.id);
      say(`Job ${scanned.job.number}${scanned.job.status === "done" ? " (finished)" : ""}.`);
    } else if (scanned.kind === "part" && scanned.part.archived) {
      // Archived code must never fall through to scan-to-add (duplicate).
      if ((s.permissions[user?.role ?? "tech"] ?? []).includes("edit_parts")) {
        setDetailLocationId(null); setDetailJobId(null);
        setDetailPartId(scanned.part.id);
        say(`${scanned.part.partNumber} is archived — reactivate it from the part screen if you need it again.`);
      } else {
        say(`${scanned.part.partNumber} is archived — ask Admin/Parts to reactivate it if you need it.`);
      }
    } else if (scanned.kind === "part") {
      setDetailLocationId(null); setDetailJobId(null);
      setDetailPartId(scanned.part.id);
      say(`Found ${scanned.part.partNumber} — ${scanned.part.description}.`);
    } else if ((s.permissions[user?.role ?? "tech"] ?? []).includes("edit_parts")) {
      setDetailPartId(null); setDetailLocationId(null); setDetailJobId(null);
      setScreen("parts");
      setPartFormOpen(true);
      setScanSeed({ partNumber: code.trim(), barcode: code.trim() });
      say(`New barcode ${code.trim()} — add the part details to create it.`);
    } else {
      say(`Barcode ${code.trim()} isn't in the system yet — ask Parts/Admin to add it.`);
    }
  }, [say, user]);
  const [scanSeed, setScanSeed] = useState<{ partNumber: string; barcode: string } | null>(null);

  /**
   * Field-scoped scanning: every search/picker field has its own Scan
   * button beside it, and that button opens the scanner with a handler
   * for that field only. No single multi-use footer/sidebar button —
   * what a scan does is obvious from where you tapped it.
   */
  const openScanner = useCallback((title: string, onCode: (c: string) => void) => {
    setScanning({
      title,
      onCode: (code) => { setScanning(null); onCode(code); },
    });
  }, []);

  /** Close out / reopen a job as the signed-in (PIN) user. Live mode goes
   *  through the actor-validated set_job_status RPC; demo is local. */
  const setJobStatus = useCallback(async (job: Job, status: "open" | "done") => {
    if (!user) return;
    if (status === "done") {
      const missing = plannedStillNeeded(stateRef.current, job.id);
      if (missing.length > 0 && !window.confirm(
        `Job ${job.number} still has planned parts not issued:\n` +
        missing.map((m) => `• ${m}`).join("\n") +
        `\n\nMark it finished anyway?`)) return;
    }
    const verb = status === "done" ? "finished" : "open again";
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (ctx && sb) {
      try {
        const how = await liveSetJobStatus(sb, ctx.businessId, job.id, status, user.id);
        await refreshLiveRef.current();
        say(how === "fallback"
          ? `Job ${job.number} marked ${verb}. Run supabase/migration-tech-close-jobs.sql so tech PINs can close jobs and closed-by is recorded.`
          : `Job ${job.number} marked ${verb} by ${user.name}.`);
      } catch (e) {
        say(friendlyError(e));
      }
      return;
    }
    applyState({
      ...stateRef.current,
      jobs: stateRef.current.jobs.map((j) => j.id === job.id
        ? {
            ...j, status,
            closedById: status === "done" ? user.id : null,
            closedByName: status === "done" ? user.name : "",
            closedAt: status === "done" ? new Date().toISOString() : null,
          }
        : j),
    });
    say(`Job ${job.number} marked ${verb} by ${user.name}.`);
  }, [applyState, say, user]);

  /**
   * Create a job as the signed-in (PIN) user — typed in, or from a
   * scanned job code that doesn't exist yet. Job numbers are arbitrary
   * shop codes (RO numbers, names): preserved as typed, trimmed, max 64
   * chars, no control characters. Duplicate number returns the existing
   * job (created=false) so the UI can offer to open/use it instead of
   * dead-ending. Live mode goes through the actor-validated create_job
   * RPC; demo is local with identical rules.
   */
  const createJob = useCallback(async (input: {
    number: string; customerId?: string; customerName?: string; note?: string;
  }): Promise<{ job: Job; created: boolean; fallback: boolean }> => {
    if (!user) throw new Error("Sign in with your PIN first.");
    const number = input.number.trim().replace(/^JOB:/i, "").trim();
    if (!number) throw new Error("Job number is required — type it or scan the code on the job.");
    if (number.length > 64) throw new Error("That job number is too long (64 characters max).");
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(number)) {
      throw new Error("That job number has characters that can't be used — check the code and try again.");
    }
    const note = (input.note ?? "").trim().slice(0, 500);
    const customerName = (input.customerName ?? "").trim().slice(0, 120);
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (ctx && sb) {
      const result = await liveCreateJob(sb, ctx.businessId, {
        number, customerId: input.customerId ?? "", customerName, note,
        actorMembershipId: user.id,
      });
      const fresh = await refreshLiveRef.current();
      const job = (fresh ?? stateRef.current).jobs.find((j) => j.id === result.jobId)
        ?? (fresh ?? stateRef.current).jobs.find(
          (j) => j.number.toLowerCase() === result.number.toLowerCase());
      if (!job) throw new Error(`Job ${result.number} was saved but didn't come back — refresh and check the Jobs list.`);
      return { job, created: result.created, fallback: result.fallback };
    }
    const s = stateRef.current;
    const existing = s.jobs.find((j) => j.number.toLowerCase() === number.toLowerCase());
    if (existing) return { job: existing, created: false, fallback: false };
    let customers = s.customers;
    let customerId = input.customerId ?? "";
    if (!customerId && customerName) {
      const match = customers.find((c) => c.name.toLowerCase() === customerName.toLowerCase());
      if (match) customerId = match.id;
      else {
        customerId = uid("cus");
        customers = [...customers, { id: customerId, name: customerName }];
      }
    }
    const job: Job = {
      id: uid("j"), number, customerId, status: "open", note,
      createdById: user.id, createdByName: user.name,
      createdAt: new Date().toISOString(),
    };
    applyState({ ...s, customers, jobs: [job, ...s.jobs] });
    return { job, created: true, fallback: false };
  }, [applyState, user]);

  /**
   * Archive / reactivate / delete a part (edit_parts only — UI gates,
   * RPC re-validates the PIN actor). Archive hides a discontinued part
   * from Find/pickers/reorder while history keeps working; delete is
   * only for never-used mistakes and is guarded client + server side.
   */
  const setPartArchived = useCallback(async (part: Part, archived: boolean) => {
    if (!user) return;
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (ctx && sb) {
      try {
        const how = await liveSetPartArchived(sb, ctx.businessId, part.id, archived, user.id);
        await refreshLiveRef.current();
        say((archived
          ? `${part.partNumber} archived — hidden from Find and pickers, history kept. Reactivate it from Parts → Show archived.`
          : `${part.partNumber} reactivated — it's back in Find and the pickers.`)
          + (how === "fallback"
            ? " Run supabase/migration-archive-delete-parts.sql so this is checked against the PIN user."
            : ""));
      } catch (e) { say(friendlyError(e)); }
      return;
    }
    applyState({
      ...stateRef.current,
      parts: stateRef.current.parts.map((x) => x.id === part.id
        ? { ...x, archived, archivedAt: archived ? new Date().toISOString() : null }
        : x),
    });
    say(archived
      ? `${part.partNumber} archived — hidden from Find and pickers, history kept.`
      : `${part.partNumber} reactivated.`);
  }, [applyState, say, user]);

  const deletePart = useCallback(async (part: Part): Promise<boolean> => {
    if (!user) return false;
    const guard = partDeleteGuard(stateRef.current, part.id);
    if (!guard.ok) { say(`${part.partNumber} can't be deleted: ${guard.reason}.`); return false; }
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (ctx && sb) {
      try {
        const how = await liveDeletePart(sb, ctx.businessId, part.id, user.id);
        setDetailPartId(null);
        await refreshLiveRef.current();
        say(`Part ${part.partNumber} deleted permanently.`
          + (how === "fallback"
            ? " Run supabase/migration-archive-delete-parts.sql so this is checked against the PIN user."
            : ""));
        return true;
      } catch (e) { say(friendlyError(e)); return false; }
    }
    setDetailPartId(null);
    applyState(deletePartFromState(stateRef.current, part.id));
    say(`Part ${part.partNumber} deleted permanently.`);
    return true;
  }, [applyState, say, user]);

  /** Offer scan-to-create for a job code that doesn't exist yet. */
  const requestCreateJob = useCallback((number: string, onCreated?: (job: Job) => void) => {
    setPendingJobCreate({ number, onCreated });
  }, []);

  /** Resolve a dropdown value, creating the entry first if it's add-new. */
  const resolveListOption = useCallback(async (key: ListKey, idOrNew: string, newName: string): Promise<string> => {
    if (idOrNew !== "__new") return idOrNew;
    const name = newName.trim();
    if (!name) throw new Error("Type a name for the new entry, or pick an existing one.");
    const existing = stateRef.current[key].find((o) => o.name.toLowerCase() === name.toLowerCase());
    if (existing) return existing.id;
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (ctx && sb) {
      const id = await liveAddListOption(sb, ctx.businessId, key, name);
      await refreshLiveRef.current();
      return id;
    }
    const id = uid(key.slice(0, 3));
    applyState({ ...stateRef.current, [key]: [...stateRef.current[key], { id, name }] });
    return id;
  }, [applyState]);

  const lowStock = useMemo(
    () => state.parts.filter((p) => !p.archived && onHand(state, p.id) <= p.reorderPoint),
    [state],
  );
  const inventoryValue = useMemo(
    () => state.parts.reduce((a, p) => a + onHand(state, p.id) * (Number(p.cost) || 0), 0),
    [state],
  );
  const shortages = useMemo(() => {
    const openJobIds = new Set(state.jobs.filter((j) => j.status === "open").map((j) => j.id));
    return state.jobLines
      .filter((l) => openJobIds.has(l.jobId))
      .map((l) => {
        const issued = state.movements
          .filter((m) => m.jobId === l.jobId && m.partId === l.partId && m.type === "issue")
          .reduce((a, m) => a + m.qty, 0)
          - state.movements
            .filter((m) => m.jobId === l.jobId && m.partId === l.partId && m.type === "return")
            .reduce((a, m) => a + m.qty, 0);
        const stillNeeded = Math.max(0, l.qtyPlanned - issued);
        const have = onHand(state, l.partId);
        return { line: l, issued, stillNeeded, have, short: Math.max(0, stillNeeded - have) };
      })
      .filter((x) => x.short > 0);
  }, [state]);
  const highRunners = useMemo(() => {
    const since = Date.now() - 90 * 24 * 3600 * 1000;
    const byPart = new Map<string, number>();
    for (const m of state.movements) {
      if (m.type === "issue" && new Date(m.createdAt).getTime() >= since) {
        byPart.set(m.partId, (byPart.get(m.partId) ?? 0) + m.qty);
      }
    }
    return [...byPart.entries()]
      .map(([partId, qty]) => ({ part: state.parts.find((p) => p.id === partId), qty }))
      .filter((x): x is { part: Part; qty: number } => !!x.part && !x.part.archived)
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 8);
  }, [state]);

  if (supabaseConfigError) {
    return (
      <div className="shell narrow">
        <h1>MRP Pilot</h1>
        <h2>Supabase configuration problem</h2>
        <p className="notice">{supabaseConfigError}</p>
        <p className="muted">
          In Vercel: Project → Settings → Environment Variables. The URL must be
          https://&lt;project-ref&gt;.supabase.co with no path or quotes, and the key
          must be the anon public key (Supabase → Project Settings → API) — not
          the service_role key. Env vars are baked in at build time, so redeploy
          after fixing them (Deployments → ⋯ → Redeploy).
        </p>
        <button className="btn primary" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }

  if (isSupabaseConfigured) {
    if (liveStatus === "checking" || liveStatus === "loading") {
      return <div className="shell narrow"><h1>MRP Pilot</h1><p className="muted">Loading your business…</p></div>;
    }
    if (liveStatus === "login") return <EmailLogin />;
    if (liveStatus === "no-business") {
      return (
        <div className="shell narrow">
          <h1>MRP Pilot</h1>
          <p className="badge live">LIVE — shared data</p>
          <h2>No business found for this login</h2>
          <p>
            You signed in, but no membership row links this user to a business.
            Run <code>supabase/seed-example.sql</code> with your email (see README
            step 1.5), or ask the owner to add a membership row for you, then
            sign in again.
          </p>
          <button className="btn" onClick={safeSignOut}>Sign out</button>
        </div>
      );
    }
    if (liveStatus === "error") {
      return (
        <div className="shell narrow">
          <h1>MRP Pilot</h1>
          <p className="notice">{liveError || "Could not load your business."}</p>
          <p className="muted">
            Check the phone has signal/Wi-Fi and that the Supabase project is
            running, then try again. If this mentions permission denied, run
            supabase/fix-grants.sql in the SQL Editor.
          </p>
          <div className="row">
            <button className="btn primary" onClick={() => window.location.reload()}>Try again</button>
            <button className="btn" onClick={safeSignOut}>Sign out</button>
          </div>
        </div>
      );
    }
  }

  if (!user) {
    return (
      <PinLogin
        state={state}
        live={!!liveCtx}
        authMember={liveCtx?.member ?? null}
        lockMessage={lockMessage}
        onLogin={(m) => {
          persistActor(m);
          setLockMessage("");
          setUser(m);
          setScreen(m.role === "tech" ? "find" : "dashboard");
          setDetailPartId(null);
        }}
        onVerifyPin={liveCtx ? async (m, pin) => {
          const sb = getSupabase();
          if (!sb) return { ok: false, error: "Supabase client unavailable." };
          try {
            return await liveVerifyPin(sb, liveCtx.businessId, m.id, pin);
          } catch (e) {
            return { ok: false, error: friendlyError(e) };
          }
        } : undefined}
        onSignOutDevice={liveCtx ? safeSignOut : undefined}
      />
    );
  }

  const shared = {
    state, user, can, nameOf, locCode, say, applyState, openScanner, handleScannedCode, setJobStatus,
    createJob, requestCreateJob, setPartArchived, deletePart,
    startMove, setDetailPartId, setDetailLocationId, setDetailJobId, lowStock, inventoryValue, shortages, highRunners,
    live: !!liveCtx, liveCtx, refreshLive, resolveListOption, stateRef,
  };

  return (
    <div className={`app ${effectiveView}`}>
      <header className="topbar">
        <div className="header-main">
          <span className="avatar" aria-hidden="true">{initialsOf(user.name)}</span>
          <div className="header-user">
            <strong className="header-user-name">{user.name}</strong>
            <span className="header-user-sub">
              {roleLabel(user.role)} · {state.businessName}
            </span>
          </div>
          {isSupabaseConfigured
            ? <span className="badge live" title="LIVE — shared data">LIVE</span>
            : <span className="badge" title="DEMO MODE — local data only">DEMO</span>}
        </div>
        <div className="header-actions">
          {user.role !== "tech" && (
            <div className="segmented" role="tablist" aria-label="View">
              <button className={effectiveView === "admin" ? "seg active" : "seg"} onClick={() => switchView("admin")}>Admin view</button>
              <button className={effectiveView === "tech" ? "seg active" : "seg"} onClick={() => switchView("tech")}>Tech view</button>
            </div>
          )}
          <button className="btn header-switch" onClick={() => lockToRoster()}
            title="Switch user / lock — next person enters their PIN">
            <span aria-hidden="true">⇄</span>
            <span className="hide-sm">Switch user / lock</span>
            <span className="show-sm">Switch</span>
          </button>
          {liveCtx && (
            <button className="btn header-menu-btn" aria-label="More options"
              aria-haspopup="dialog" aria-expanded={headerMenuOpen}
              onClick={() => setHeaderMenuOpen(true)}>⋯</button>
          )}
        </div>
      </header>

      {effectiveView === "admin" ? (
        <AdminShell
          {...shared}
          screen={screen} setScreen={setScreen}
          move={{ moveType, setMoveType, movePartId, setMovePartId, moveQty, setMoveQty, moveFrom, setMoveFrom, moveTo, setMoveTo, moveJobId, setMoveJobId, doMovement }}
          partFormOpen={partFormOpen} setPartFormOpen={setPartFormOpen}
          scanSeed={scanSeed} clearScanSeed={() => setScanSeed(null)} setScanSeed={setScanSeed}
        />
      ) : (
        <TechShell
          {...shared}
          screen={screen} setScreen={setScreen}
          move={{ moveType, setMoveType, movePartId, setMovePartId, moveQty, setMoveQty, moveFrom, setMoveFrom, moveTo, setMoveTo, moveJobId, setMoveJobId, doMovement }}
        />
      )}

      {detailPartId && (
        <PartDetail
          {...shared}
          partId={detailPartId}
          onClose={() => setDetailPartId(null)}
        />
      )}
      {detailLocationId && (
        <LocationDetail
          {...shared}
          locationId={detailLocationId}
          onClose={() => setDetailLocationId(null)}
        />
      )}
      {detailJobId && (
        <JobDetail
          {...shared}
          jobId={detailJobId}
          onClose={() => setDetailJobId(null)}
        />
      )}
      {headerMenuOpen && liveCtx && (
        <div className="menu-backdrop" role="presentation"
          onClick={() => setHeaderMenuOpen(false)}>
          <div className="menu-sheet" role="dialog" aria-modal="true" aria-label="More options"
            onClick={(e) => e.stopPropagation()}>
            <p className="menu-sheet-title">
              {user.name} <span className="muted">· {roleLabel(user.role)} · {state.businessName}</span>
            </p>
            <button className="menu-sheet-item danger"
              onClick={() => { setHeaderMenuOpen(false); safeSignOut(); }}>
              Sign this device out
            </button>
            <p className="menu-sheet-note">
              Ends the business email login on this device. Everyone will
              need the owner/admin login again, then their PIN. To hand
              over to the next person, use Switch instead.
            </p>
            <button className="menu-sheet-item"
              onClick={() => setHeaderMenuOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {pendingJobCreate && (
        <CreateJobSheet
          {...shared}
          initialNumber={pendingJobCreate.number}
          onClose={() => setPendingJobCreate(null)}
          onCreated={(job) => {
            const route = pendingJobCreate.onCreated;
            setPendingJobCreate(null);
            route?.(job);
          }}
        />
      )}
      {toast && <div className="toast" role="status">{toast}</div>}
      {scanning && <Scanner title={scanning.title} onCode={scanning.onCode} onClose={() => setScanning(null)} />}
    </div>
  );
}

type Shared = {
  state: AppState; user: Member; can: (p: Permission) => boolean;
  nameOf: (list: ListOption[], id: string) => string;
  locCode: (id: string | null) => string;
  say: (m: string) => void; applyState: (s: AppState) => void;
  /** Open the scanner for one specific field; onCode gets the raw code. */
  openScanner: (title: string, onCode: (c: string) => void) => void;
  /** Find-screen routing: part opens, LOC: opens location, JOB: opens job,
   *  unknown bare barcode = scan-to-add (edit-parts roles). */
  handleScannedCode: (code: string) => void;
  setJobStatus: (job: Job, status: "open" | "done") => Promise<void>;
  createJob: (input: {
    number: string; customerId?: string; customerName?: string; note?: string;
  }) => Promise<{ job: Job; created: boolean; fallback: boolean }>;
  /** Open the create-job sheet prefilled (scan-to-create). */
  requestCreateJob: (number: string, onCreated?: (job: Job) => void) => void;
  setPartArchived: (part: Part, archived: boolean) => Promise<void>;
  deletePart: (part: Part) => Promise<boolean>;
  startMove: (type: MovementType, partId?: string, from?: string, jobId?: string, to?: string) => void;
  setDetailPartId: (id: string | null) => void;
  setDetailLocationId: (id: string | null) => void;
  setDetailJobId: (id: string | null) => void;
  lowStock: Part[]; inventoryValue: number;
  shortages: { line: AppState["jobLines"][number]; issued: number; stillNeeded: number; have: number; short: number }[];
  highRunners: { part: Part; qty: number }[];
  live: boolean; liveCtx: LiveContext | null; refreshLive: () => Promise<AppState | null>;
  resolveListOption: (key: ListKey, idOrNew: string, newName: string) => Promise<string>;
  stateRef: React.RefObject<AppState>;
};
type MoveProps = {
  moveType: MovementType; setMoveType: (t: MovementType) => void;
  movePartId: string; setMovePartId: (id: string) => void;
  moveQty: number; setMoveQty: (n: number) => void;
  moveFrom: string; setMoveFrom: (id: string) => void;
  moveTo: string; setMoveTo: (id: string) => void;
  moveJobId: string; setMoveJobId: (id: string) => void;
  doMovement: () => Promise<boolean>;
};

/**
 * The one scan-button pattern, used beside every search/picker field:
 * orange, icon + "Scan", >=44px, scoped to its field via onCode.
 */
function ScanFieldButton({ openScanner, title, ariaLabel, onCode }: {
  openScanner: Shared["openScanner"]; title: string; ariaLabel: string;
  onCode: (code: string) => void;
}) {
  return (
    <button type="button" className="btn scan scan-field-btn" aria-label={ariaLabel}
      onClick={() => openScanner(title, onCode)}>
      <span aria-hidden="true">▦</span> Scan
    </button>
  );
}

/**
 * Plain message when a field's Scan button reads a different kind of
 * code than the field expects — never silently fill the wrong field.
 * Returns null when the code is the expected kind (or unknown/ambiguous,
 * which the caller handles for its field).
 */
function wrongCodeMessage(
  scanned: ReturnType<typeof parseScannedCode>,
  expected: "part" | "location" | "job",
  hint: string,
): string | null {
  if (scanned.kind === "location" && expected !== "location") {
    return `That's a location label (${scanned.location.code}) — ${hint}`;
  }
  if (scanned.kind === "job" && expected !== "job") {
    return `That's a job label (job ${scanned.job.number}) — ${hint}`;
  }
  if (scanned.kind === "part" && expected !== "part") {
    return `That's a part code (${scanned.part.partNumber}) — ${hint}`;
  }
  if (scanned.kind === "missing") {
    const kind = scanned.prefix === "LOC" ? "location" : scanned.prefix === "JOB" ? "job" : "part";
    if (kind !== expected) return `That's a ${kind} label (${scanned.value}) — ${hint}`;
  }
  return null;
}

/** Planned lines for a job that haven't been fully issued yet. */
function plannedStillNeeded(state: AppState, jobId: string): string[] {
  return state.jobLines
    .filter((l) => l.jobId === jobId)
    .map((l) => {
      const issued = state.movements
        .filter((m) => m.jobId === jobId && m.partId === l.partId && m.type === "issue")
        .reduce((a, m) => a + m.qty, 0)
        - state.movements
          .filter((m) => m.jobId === jobId && m.partId === l.partId && m.type === "return")
          .reduce((a, m) => a + m.qty, 0);
      const still = Math.max(0, l.qtyPlanned - issued);
      const part = state.parts.find((p) => p.id === l.partId);
      return still > 0 ? `${qtyFmt(still)} × ${part?.partNumber ?? "?"} still needed` : "";
    })
    .filter(Boolean);
}

// ============================================================ Admin view
function AdminShell(props: Shared & {
  screen: Screen; setScreen: (s: Screen) => void; move: MoveProps;
  partFormOpen: boolean; setPartFormOpen: (b: boolean) => void;
  scanSeed: { partNumber: string; barcode: string } | null; clearScanSeed: () => void;
  setScanSeed: (s: { partNumber: string; barcode: string } | null) => void;
}) {
  const { screen, setScreen, can } = props;
  const nav: { id: Screen; label: string; show: boolean }[] = [
    { id: "dashboard", label: "Dashboard", show: true },
    { id: "parts", label: "Parts", show: true },
    { id: "locations", label: "Locations", show: true },
    { id: "move", label: "Move parts", show: true },
    { id: "jobs", label: "Jobs", show: true },
    { id: "reports", label: "Reports", show: can("see_reports") },
    { id: "settings", label: "Settings", show: can("manage_settings") },
  ];
  const active = nav.some((n) => n.id === screen && n.show) ? screen : "dashboard";
  return (
    <div className="admin-layout">
      <aside className="sidebar">
        <nav className="side-nav" aria-label="Admin">
          {nav.filter((n) => n.show).map((n) => (
            <button key={n.id} className={active === n.id ? "side-link active" : "side-link"}
              onClick={() => setScreen(n.id)}>{n.label}</button>
          ))}
        </nav>
        <p className="muted small">
          Every search and picker field has its own Scan button beside it —
          scan a part, location (LOC:) or job (JOB:) code right where you
          need it.{" "}
          {props.live ? "Shared live data. Every stock change is a logged movement."
            : "Demo data lives in this browser only."}
        </p>
      </aside>
      <main className="content">
        {active === "dashboard" && <Dashboard {...props} />}
        {active === "parts" && <PartsAdmin {...props} />}
        {active === "locations" && <LocationsAdmin {...props} />}
        {active === "move" && (
          <>
            <h1>Move parts</h1>
            <MoveForm {...props} move={props.move} tech={false} />
            <h2>Recent part movements</h2>
            <MovementList state={props.state} locCode={props.locCode} limit={20} />
          </>
        )}
        {active === "jobs" && <JobsAdmin {...props} />}
        {active === "reports" && can("see_reports") && <Reports {...props} />}
        {active === "settings" && can("manage_settings") && <Settings {...props} />}
      </main>
    </div>
  );
}

function Dashboard(props: Shared & { setScreen: (s: Screen) => void; setPartFormOpen: (b: boolean) => void }) {
  const { state, can, lowStock, inventoryValue, shortages, highRunners } = props;
  const openJobs = state.jobs.filter((j) => j.status === "open");
  return (
    <>
      <div className="page-head">
        <h1>Dashboard</h1>
        <div className="row">
          {can("edit_parts") && <button className="btn" onClick={() => { props.setPartFormOpen(true); props.setScreen("parts"); }}>Add part</button>}
          <button className="btn primary" onClick={() => props.startMove("issue")}>Issue part to job</button>
        </div>
      </div>
      <div className="cards">
        <button className="card stat" onClick={() => props.setScreen("parts")}>
          <h3>{state.parts.filter((p) => !p.archived).length}</h3><p>Parts in system</p>
        </button>
        <button className={`card stat ${lowStock.length ? "warn" : ""}`} onClick={() => props.setScreen("reports")}>
          <h3>{lowStock.length}</h3><p>At / below reorder point</p>
        </button>
        <button className={`card stat ${shortages.length ? "warn" : ""}`} onClick={() => props.setScreen("jobs")}>
          <h3>{shortages.length}</h3><p>Parts short for open jobs</p>
        </button>
        {can("see_costs") && (
          <div className="card stat"><h3>{money(inventoryValue)}</h3><p>Inventory value on hand</p></div>
        )}
        <button className="card stat" onClick={() => props.setScreen("jobs")}>
          <h3>{openJobs.length}</h3><p>Open jobs</p>
        </button>
        <button className="card stat" onClick={() => props.setScreen("locations")}>
          <h3>{state.locations.length}</h3><p>Locations</p>
        </button>
      </div>

      <div className="two-col">
        <section className="panel">
          <h2>Low stock — reorder</h2>
          {lowStock.length === 0 ? <p className="muted">Nothing at or below its reorder point.</p> : (
            <ul className="list">
              {lowStock.slice(0, 10).map((p) => (
                <li key={p.id}>
                  <button className="linklike" onClick={() => props.setDetailPartId(p.id)}>
                    <strong>{p.partNumber}</strong>
                  </button>{" "}
                  {p.description} — <strong>{qtyFmt(onHand(state, p.id))}</strong> on hand
                  (reorder at {qtyFmt(p.reorderPoint)}, {props.nameOf(state.suppliers, p.supplierId)})
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="panel">
          <h2>Short for open jobs</h2>
          {shortages.length === 0 ? <p className="muted">Planned material for open jobs is covered by stock on hand.</p> : (
            <ul className="list">
              {shortages.slice(0, 10).map(({ line, stillNeeded, have, short }) => {
                const part = state.parts.find((p) => p.id === line.partId);
                const job = state.jobs.find((j) => j.id === line.jobId);
                return (
                  <li key={line.id}>
                    <strong>{part?.partNumber}</strong> for {job?.number}: still needs {qtyFmt(stillNeeded)},
                    only {qtyFmt(have)} on hand — <strong>short {qtyFmt(short)}</strong>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <div className="two-col">
        <section className="panel">
          <h2>High-running parts (90 days)</h2>
          {highRunners.length === 0 ? <p className="muted">No issues recorded yet.</p> : (
            <ul className="list">
              {highRunners.map(({ part, qty }) => (
                <li key={part.id}>
                  <button className="linklike" onClick={() => props.setDetailPartId(part.id)}>
                    <strong>{part.partNumber}</strong>
                  </button>{" "}
                  {part.description} — {qtyFmt(qty)} issued, {qtyFmt(onHand(state, part.id))} on hand
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="panel">
          <h2>Latest movements</h2>
          <MovementList state={state} locCode={props.locCode} limit={8} />
        </section>
      </div>
    </>
  );
}

/**
 * Archive / reactivate / delete actions for a part (edit_parts only),
 * used in the Admin Parts rows and the part-detail overlay. Confirms
 * are bottom sheets in plain shop language — delete spells out that
 * it's permanent; when delete is blocked the reason shows instead
 * ("Has movement history — archive instead").
 */
function PartArchiveDeleteActions(props: Shared & { part: Part; compact?: boolean }) {
  const { state, part } = props;
  const [confirm, setConfirm] = useState<null | "archive" | "delete">(null);
  const [busy, setBusy] = useState(false);
  if (!props.can("edit_parts")) return null;
  const guard = partDeleteGuard(state, part.id);
  const btn = props.compact ? "btn small" : "btn";
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    void fn().finally(() => { setBusy(false); setConfirm(null); });
  };
  return (
    <span className="row tight wrap" onClick={(e) => e.stopPropagation()}>
      {part.archived ? (
        <button className={`${btn} primary`} disabled={busy}
          onClick={() => run(() => props.setPartArchived(part, false))}>
          Reactivate part
        </button>
      ) : (
        <button className={btn} disabled={busy} onClick={() => setConfirm("archive")}>
          Archive part
        </button>
      )}
      <button className={`${btn} ghost danger`} disabled={!guard.ok || busy}
        title={guard.ok ? `Delete ${part.partNumber} permanently` : guard.reason}
        aria-label={guard.ok ? `Delete part ${part.partNumber}` : `Delete part ${part.partNumber} unavailable: ${guard.reason}`}
        onClick={() => setConfirm("delete")}>
        Delete part
      </button>
      {!guard.ok && !props.compact && (
        <span className="muted small">{guard.reason}.</span>
      )}
      {confirm && (
        <div className="menu-backdrop" role="presentation" onClick={() => setConfirm(null)}>
          <div className="menu-sheet" role="dialog" aria-modal="true"
            aria-label={confirm === "archive" ? `Archive part ${part.partNumber}` : `Delete part ${part.partNumber}`}
            onClick={(e) => e.stopPropagation()}>
            <p className="menu-sheet-title">
              {confirm === "archive" ? `Archive ${part.partNumber}?` : `Delete ${part.partNumber} permanently?`}
            </p>
            <p className="menu-sheet-note">
              {confirm === "archive" ? (
                <>
                  {part.partNumber} — {part.description} will be hidden from Find,
                  the part pickers and reorder lists, and scanning it will say
                  it&apos;s archived. Stock, movement history and job costs stay
                  exactly as they are, and a part still out on a job can still be
                  returned. You can reactivate it any time from Parts → Show archived.
                </>
              ) : (
                <>
                  {part.partNumber} — {part.description} has never been used
                  (no movements, not planned on any job, no stock on hand), so it
                  can be removed for good. This cannot be undone. If you might
                  need it again, archive it instead.
                </>
              )}
            </p>
            <button className={`menu-sheet-item${confirm === "delete" ? " danger" : ""}`} disabled={busy}
              onClick={() => run(() => confirm === "archive"
                ? props.setPartArchived(part, true)
                : props.deletePart(part))}>
              {busy ? "Working…"
                : confirm === "archive" ? `Archive ${part.partNumber}` : `Delete ${part.partNumber} permanently`}
            </button>
            <button className="menu-sheet-item" disabled={busy} onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

function PartsAdmin(props: Shared & {
  partFormOpen: boolean; setPartFormOpen: (b: boolean) => void;
  scanSeed: { partNumber: string; barcode: string } | null; clearScanSeed: () => void;
  setScanSeed: (s: { partNumber: string; barcode: string } | null) => void;
}) {
  const { state, can } = props;
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [supplierFilter, setSupplierFilter] = useState("");
  const [onlyLow, setOnlyLow] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const archivedCount = state.parts.filter((p) => p.archived).length;
  // Scan beside the part search: a part code searches for that part; an
  // unknown barcode starts scan-to-add; location/job labels are pointed
  // at their own screens instead of filling this search.
  const onScanPartSearch = (code: string) => {
    const scanned = parseScannedCode(props.stateRef.current, code);
    const wrong = wrongCodeMessage(scanned, "part",
      "use the Scan button beside the location or job search on those screens.");
    if (wrong) { props.say(wrong); return; }
    if (scanned.kind === "part") {
      if (scanned.part.archived) setShowArchived(true);
      setSearch(scanned.part.partNumber);
      props.say(scanned.part.archived
        ? `${scanned.part.partNumber} is archived — showing it so you can reactivate it.`
        : `Found ${scanned.part.partNumber} — ${scanned.part.description}.`);
      return;
    }
    if (scanned.kind === "ambiguous") { props.say(unroutableMessage(scanned) ?? ""); return; }
    // Unknown bare barcode / PART: label for a part not in the system.
    const value = scanned.kind === "missing" ? scanned.value : code.trim();
    if (can("edit_parts")) {
      props.setScanSeed({ partNumber: value, barcode: value });
      props.setPartFormOpen(true);
      props.say(`New barcode ${value} — add the part details to create it.`);
    } else {
      setSearch(value);
      props.say(`Barcode ${value} isn't in the system yet — ask Parts/Admin to add it.`);
    }
  };
  const rows = state.parts
    .filter((p) => showArchived || !p.archived)
    .filter((p) => !categoryFilter || p.categoryId === categoryFilter)
    .filter((p) => !supplierFilter || p.supplierId === supplierFilter)
    .filter((p) => !onlyLow || onHand(state, p.id) <= p.reorderPoint)
    .filter((p) => `${p.partNumber} ${p.barcode} ${p.description}`.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => a.partNumber.localeCompare(b.partNumber));
  return (
    <>
      <div className="page-head">
        <h1>Parts</h1>
        <div className="row">
          {can("edit_parts") && (
            <button className="btn primary" onClick={() => { props.clearScanSeed(); props.setPartFormOpen(!props.partFormOpen); }}>
              {props.partFormOpen ? "Close part form" : "Add new part"}
            </button>
          )}
        </div>
      </div>

      {props.partFormOpen && can("edit_parts") && (
        <PartForm
          {...props}
          key={props.scanSeed?.barcode ?? "new"}
          initial={props.scanSeed ? { partNumber: props.scanSeed.partNumber, barcode: props.scanSeed.barcode } : undefined}
          onDone={() => { props.setPartFormOpen(false); props.clearScanSeed(); }}
        />
      )}

      <div className="toolbar">
        <span className="scan-field grow">
          <input className="input grow" placeholder="Search or scan part…"
            aria-label="Search parts"
            value={search} onChange={(e) => setSearch(e.target.value)} />
          <ScanFieldButton openScanner={props.openScanner}
            title="Scan a part barcode" ariaLabel="Scan part barcode"
            onCode={onScanPartSearch} />
        </span>
        <select className="input" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} aria-label="Category filter">
          <option value="">All categories</option>
          {state.categories.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        <select className="input" value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)} aria-label="Supplier filter">
          <option value="">All suppliers</option>
          {state.suppliers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        <label className="check inline">
          <input type="checkbox" checked={onlyLow} onChange={(e) => setOnlyLow(e.target.checked)} /> Low only
        </label>
        <label className="check inline">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          {" "}Show archived{archivedCount ? ` (${archivedCount})` : ""}
        </label>
      </div>
      <p className="muted">
        {rows.length} of {state.parts.length} parts
        {archivedCount > 0 && !showArchived ? ` (${archivedCount} archived hidden)` : ""}.
        Tap a part for stock by location, label and edit.
        {can("edit_parts") ? " Archive a discontinued part to hide it everywhere without losing its history; delete is only for parts created by mistake and never used." : ""}
      </p>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Part</th><th>Description</th><th className="hide-sm">Category</th>
              <th className="hide-sm">Supplier</th><th>Where</th><th>On hand</th>
              {can("see_costs") && <th className="hide-sm">Cost</th>}
              {can("edit_parts") && <th>Archive / delete</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const have = onHand(state, p.id);
              const places = state.stock.filter((s) => s.partId === p.id && s.qty !== 0);
              return (
                <tr key={p.id} className="clickable" onClick={() => props.setDetailPartId(p.id)}>
                  <td>
                    <strong>{p.partNumber}</strong>
                    {p.archived && <> <span className="chip archived-chip">Archived</span></>}
                    {p.barcode && <><br /><span className="muted small">{p.barcode}</span></>}
                  </td>
                  <td>{p.description}</td>
                  <td className="hide-sm">{props.nameOf(state.categories, p.categoryId)}</td>
                  <td className="hide-sm">{props.nameOf(state.suppliers, p.supplierId)}</td>
                  <td>{places.length === 0 ? <span className="muted">—</span> : places.map((s) => (
                    <span key={s.locationId} className="chip">{props.locCode(s.locationId)} · {qtyFmt(s.qty)}</span>
                  ))}</td>
                  <td className={have <= p.reorderPoint ? "low" : ""}>
                    <strong>{qtyFmt(have)}</strong> {props.nameOf(state.units, p.unitId)}
                  </td>
                  {can("see_costs") && <td className="hide-sm">{money2(p.cost)}</td>}
                  {can("edit_parts") && (
                    <td><PartArchiveDeleteActions {...props} part={p} compact /></td>
                  )}
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={8} className="muted">No parts match. Clear the filters{archivedCount > 0 && !showArchived ? ", tick Show archived," : ""} or add the part.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Dropdown with a deliberate "+ Add new…" path that joins the managed list. */
function DropdownWithAdd({ label, options, value, onChange }: {
  label: string; options: ListOption[]; value: string;
  onChange: (idOrNew: string, newName: string) => void;
}) {
  const [newName, setNewName] = useState("");
  return (
    <label>{label}
      <select className="input" value={value} onChange={(e) => onChange(e.target.value, newName)}>
        <option value="">— none —</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        <option value="__new">+ Add new…</option>
      </select>
      {value === "__new" && (
        <input className="input" placeholder={`New ${label.toLowerCase()} name`} value={newName}
          onChange={(e) => { setNewName(e.target.value); onChange("__new", e.target.value); }} />
      )}
    </label>
  );
}

function PartForm(props: Shared & {
  initial?: Partial<Part> & { openingQty?: number; openingLocationId?: string };
  editing?: Part;
  onDone: () => void;
}) {
  const { state, say } = props;
  const editing = props.editing;
  const [form, setForm] = useState({
    partNumber: editing?.partNumber ?? props.initial?.partNumber ?? "",
    barcode: editing?.barcode ?? props.initial?.barcode ?? "",
    description: editing?.description ?? props.initial?.description ?? "",
    categoryId: editing?.categoryId ?? state.defaultCategoryId,
    unitId: editing?.unitId ?? state.defaultUnitId,
    supplierId: editing?.supplierId ?? state.suppliers[0]?.id ?? "",
    cost: editing?.cost ?? 0,
    reorderPoint: editing?.reorderPoint ?? 0,
    leadTimeDays: editing?.leadTimeDays ?? 0,
    openingQty: 0,
    openingLocationId: state.locations[0]?.id ?? "",
  });
  const [newNames, setNewNames] = useState<Record<string, string>>({});
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  // Scan beside the barcode field fills the barcode; scan beside the
  // starting-location picker sets that location. Wrong-kind codes are
  // pointed at the right field, never filled into the wrong one.
  const onScanBarcode = (code: string) => {
    const scanned = parseScannedCode(props.stateRef.current, code);
    const wrong = wrongCodeMessage(scanned, "part", editing
      ? "this field needs the part's supplier barcode."
      : "use the Scan button beside Starting location for a location label.");
    if (wrong) { say(wrong); return; }
    if (scanned.kind === "part" && scanned.part.archived && scanned.part.id !== editing?.id) {
      say(`${scanned.part.partNumber} already exists but is archived — reactivate it from Parts → Show archived instead of creating a duplicate.`);
      return;
    }
    if (scanned.kind === "ambiguous") { say(unroutableMessage(scanned) ?? ""); return; }
    // Part label (PART:...) or bare supplier barcode: store the bare value.
    const value = scanned.kind === "part" ? scanned.part.partNumber
      : scanned.kind === "missing" ? scanned.value : code.trim();
    set({ barcode: value });
    say(`Barcode set to ${value}.`);
  };
  const onScanStartingLocation = (code: string) => {
    const scanned = parseScannedCode(props.stateRef.current, code);
    const wrong = wrongCodeMessage(scanned, "location",
      "use the Scan button beside the barcode field for a part barcode.");
    if (wrong) { say(wrong); return; }
    if (scanned.kind === "location") {
      set({ openingLocationId: scanned.location.id });
      say(`Starting location set to ${scanned.location.code}.`);
      return;
    }
    if (scanned.kind === "ambiguous") { say(unroutableMessage(scanned) ?? ""); return; }
    say(`Location ${code.trim()} isn't in the system — add it on the Locations screen first, or pick from the list.`);
  };
  const [busy, setBusy] = useState(false);

  async function save() {
    if (!form.partNumber.trim()) { say("Part number is required."); return; }
    const s = props.stateRef.current;
    const dupNumber = s.parts.find((p) => p.id !== editing?.id && p.partNumber.toLowerCase() === form.partNumber.trim().toLowerCase());
    if (dupNumber) {
      say(dupNumber.archived
        ? `${dupNumber.partNumber} already exists but is archived — reactivate it from Parts → Show archived instead of creating a duplicate.`
        : "That part number already exists.");
      return;
    }
    const dupBarcode = form.barcode.trim()
      ? s.parts.find((p) => p.id !== editing?.id && p.barcode === form.barcode.trim())
      : undefined;
    if (dupBarcode) {
      say(dupBarcode.archived
        ? `That barcode belongs to ${dupBarcode.partNumber}, which is archived — reactivate it from Parts → Show archived instead of creating a duplicate.`
        : "That barcode already belongs to another part.");
      return;
    }
    setBusy(true);
    try {
      const [categoryId, unitId, supplierId] = await Promise.all([
        props.resolveListOption("categories", form.categoryId, newNames.categories ?? ""),
        props.resolveListOption("units", form.unitId, newNames.units ?? ""),
        props.resolveListOption("suppliers", form.supplierId, newNames.suppliers ?? ""),
      ]);
      const fields = {
        partNumber: form.partNumber.trim(), barcode: form.barcode.trim(),
        description: form.description.trim(), categoryId, unitId, supplierId,
        cost: Number(form.cost) || 0, reorderPoint: Number(form.reorderPoint) || 0,
        leadTimeDays: Number(form.leadTimeDays) || 0,
      };
      if (editing) {
        props.applyState({
          ...props.stateRef.current,
          parts: props.stateRef.current.parts.map((p) => p.id === editing.id ? { ...p, ...fields } : p),
        });
        say(`Part ${fields.partNumber} saved.`);
      } else if (props.live && props.liveCtx) {
        const sb = getSupabase();
        if (!sb) throw new Error("Supabase is not configured.");
        await liveAddPart(sb, props.liveCtx.businessId, {
          ...fields, openingQty: Number(form.openingQty) || 0,
          openingLocationId: form.openingLocationId,
        }, props.user.id);
        say(`Part ${fields.partNumber} added${form.openingQty ? ` with ${form.openingQty} opening stock` : ""}.`);
        await props.refreshLive();
      } else {
        const part: Part = { id: uid("p"), ...fields };
        let next: AppState = { ...props.stateRef.current, parts: [...props.stateRef.current.parts, part] };
        if (form.openingQty > 0 && form.openingLocationId) {
          const r = applyMovement(next, {
            type: "check_in", partId: part.id, qty: form.openingQty,
            toLocationId: form.openingLocationId, userId: props.user.id, userName: props.user.name,
            idempotencyKey: newIdempotencyKey(), note: "Opening stock",
          });
          if (r.ok) next = r.state; else { say(r.error); return; }
        }
        props.applyState(next);
        say(`Part ${fields.partNumber} added${form.openingQty ? ` with ${form.openingQty} opening stock` : ""}.`);
      }
      props.onDone();
    } catch (e) {
      say(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>{editing ? `Edit part ${editing.partNumber}` : "Add a new part"}</h2>
      <div className="grid">
        <label>Part number<input className="input" value={form.partNumber} onChange={(e) => set({ partNumber: e.target.value })} /></label>
        <label>Barcode (supplier)
          <span className="scan-field">
            <input className="input grow" placeholder="Type or scan barcode…"
              value={form.barcode} onChange={(e) => set({ barcode: e.target.value })} />
            <ScanFieldButton openScanner={props.openScanner}
              title="Scan supplier barcode" ariaLabel="Scan supplier barcode"
              onCode={onScanBarcode} />
          </span>
        </label>
        <label>Description<input className="input" value={form.description} onChange={(e) => set({ description: e.target.value })} /></label>
        <DropdownWithAdd label="Category" options={state.categories} value={form.categoryId}
          onChange={(id, name) => { set({ categoryId: id }); setNewNames((n) => ({ ...n, categories: name })); }} />
        <DropdownWithAdd label="Unit" options={state.units} value={form.unitId}
          onChange={(id, name) => { set({ unitId: id }); setNewNames((n) => ({ ...n, units: name })); }} />
        <DropdownWithAdd label="Supplier" options={state.suppliers} value={form.supplierId}
          onChange={(id, name) => { set({ supplierId: id }); setNewNames((n) => ({ ...n, suppliers: name })); }} />
        <label>Cost<input className="input" type="number" min="0" step="0.01" value={form.cost} onChange={(e) => set({ cost: Number(e.target.value) })} /></label>
        <label>Reorder point<input className="input" type="number" min="0" value={form.reorderPoint} onChange={(e) => set({ reorderPoint: Number(e.target.value) })} /></label>
        <label>Lead time (days)<input className="input" type="number" min="0" value={form.leadTimeDays} onChange={(e) => set({ leadTimeDays: Number(e.target.value) })} /></label>
        {!editing && (
          <>
            <label>Starting quantity on hand<input className="input" type="number" min="0" value={form.openingQty} onChange={(e) => set({ openingQty: Number(e.target.value) })} /></label>
            <label>Starting location
              <span className="scan-field">
                <select className="input grow" value={form.openingLocationId} onChange={(e) => set({ openingLocationId: e.target.value })}>
                  {state.locations.map((l) => <option key={l.id} value={l.id}>{l.code} — {l.name}</option>)}
                </select>
                <ScanFieldButton openScanner={props.openScanner}
                  title="Scan location label" ariaLabel="Scan starting location label"
                  onCode={onScanStartingLocation} />
              </span>
            </label>
          </>
        )}
      </div>
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={() => void save()}>
          {busy ? "Saving part…" : editing ? "Save part changes" : "Add part to system"}
        </button>
        <button className="btn ghost" onClick={props.onDone}>Cancel</button>
      </div>
    </section>
  );
}

function LocationsAdmin(props: Shared) {
  const { state, can, say } = props;
  const [form, setForm] = useState({ code: "", name: "" });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [labelId, setLabelId] = useState<string | null>(null);
  const [showAllLabels, setShowAllLabels] = useState(false);
  const [search, setSearch] = useState("");
  const visibleLocations = state.locations.filter((l) =>
    `${l.code} ${l.name}`.toLowerCase().includes(search.trim().toLowerCase()));
  // Scan beside the location search finds that bin; scan beside the
  // add-location code fills the code off an existing label.
  const onScanLocationSearch = (code: string) => {
    const scanned = parseScannedCode(props.stateRef.current, code);
    const wrong = wrongCodeMessage(scanned, "location",
      "use the Scan button beside the part or job search on those screens.");
    if (wrong) { say(wrong); return; }
    if (scanned.kind === "location") {
      setSearch(scanned.location.code);
      setOpenId(scanned.location.id);
      say(`Location ${scanned.location.code} — ${scanned.location.name}.`);
      return;
    }
    if (scanned.kind === "ambiguous") { say(unroutableMessage(scanned) ?? ""); return; }
    const value = scanned.kind === "missing" ? scanned.value : code.trim();
    setSearch(value);
    say(`Location ${value} isn't in the system — add it below, or check the label.`);
  };
  const onScanLocationCode = (code: string) => {
    const scanned = parseScannedCode(props.stateRef.current, code);
    const wrong = wrongCodeMessage(scanned, "location",
      "this field needs a location code, e.g. BIN-D4.");
    if (wrong) { say(wrong); return; }
    const value = (scanned.kind === "location" ? scanned.location.code
      : scanned.kind === "missing" ? scanned.value : code.trim()).toUpperCase();
    setForm((f) => ({ ...f, code: value }));
    say(scanned.kind === "location"
      ? `Location ${value} already exists — edit it from its card below instead of adding a second one.`
      : `Location code set to ${value}.`);
  };

  function saveLocation() {
    const code = form.code.trim().toUpperCase();
    if (!code) { say("Location code is required, e.g. BIN-D4."); return; }
    if (state.locations.some((l) => l.id !== editingId && l.code.toLowerCase() === code.toLowerCase())) {
      say("That location code already exists."); return;
    }
    if (editingId) {
      props.applyState({
        ...state,
        locations: state.locations.map((l) => l.id === editingId ? { ...l, code, name: form.name.trim() } : l),
      });
      say(`Location ${code} saved.`);
    } else {
      props.applyState({ ...state, locations: [...state.locations, { id: uid("loc"), code, name: form.name.trim() }] });
      say(`Location ${code} added — print its QR label below and stick it on the bin.`);
    }
    setForm({ code: "", name: "" });
    setEditingId(null);
  }

  return (
    <>
      <div className="page-head">
        <h1>Locations</h1>
        {state.locations.length > 0 && (
          <button className="btn" onClick={() => setShowAllLabels(!showAllLabels)}>
            {showAllLabels ? "Hide location labels" : "Print all location labels"}
          </button>
        )}
      </div>
      <p className="muted">
        Every location gets a QR label (<code>LOC:BIN-C1</code>). Stick it on the bin,
        then scan it with the Scan button beside any location field — the
        search below, or take-from / put-into during a move.
      </p>
      <div className="toolbar">
        <span className="scan-field grow">
          <input className="input grow" placeholder="Search or scan location…"
            aria-label="Search locations"
            value={search} onChange={(e) => setSearch(e.target.value)} />
          <ScanFieldButton openScanner={props.openScanner}
            title="Scan location label" ariaLabel="Scan location label"
            onCode={onScanLocationSearch} />
        </span>
      </div>
      {showAllLabels && (
        <section className="panel print-sheet">
          <div className="row-between no-print">
            <h2 className="no-margin">All location labels</h2>
            <button className="btn small" onClick={(e) => printContainer(e.currentTarget)}>Print sheet</button>
          </div>
          <div className="label-grid">
            {state.locations.map((loc) => (
              <PrintableLabel key={loc.id} payload={locationPayload(loc)} heading={loc.code}
                lines={[loc.name || "Location"]} />
            ))}
          </div>
        </section>
      )}
      {can("edit_locations") && (
        <section className="panel">
          <h2>{editingId ? "Edit location" : "Add a location"}</h2>
          <div className="grid">
            <label>Code (printed on the bin)
              <span className="scan-field">
                <input className="input grow" placeholder="BIN-D4" value={form.code}
                  onChange={(e) => setForm({ ...form, code: e.target.value })} />
                <ScanFieldButton openScanner={props.openScanner}
                  title="Scan location label" ariaLabel="Scan location code"
                  onCode={onScanLocationCode} />
              </span>
            </label>
            <label>Name<input className="input" placeholder="Top shelf, brake bay…" value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          </div>
          <div className="row">
            <button className="btn primary" onClick={saveLocation}>{editingId ? "Save location" : "Add location"}</button>
            {editingId && <button className="btn ghost" onClick={() => { setEditingId(null); setForm({ code: "", name: "" }); }}>Cancel</button>}
          </div>
        </section>
      )}

      <div className="cards locations">
        {visibleLocations.map((loc) => {
          const rows = state.stock.filter((s) => s.locationId === loc.id && s.qty !== 0);
          const units = rows.reduce((a, s) => a + s.qty, 0);
          const value = rows.reduce((a, s) => a + s.qty * (state.parts.find((p) => p.id === s.partId)?.cost ?? 0), 0);
          const open = openId === loc.id;
          return (
            <section key={loc.id} className="card location-card">
              <div className="row-between">
                <div>
                  <h3>{loc.code}</h3>
                  <p>{loc.name || "—"}</p>
                </div>
                <div className="loc-totals">
                  <strong>{qtyFmt(units)}</strong> units
                  {can("see_costs") && <><br />{money(value)}</>}
                </div>
              </div>
              <p className="muted">{rows.length} part{rows.length === 1 ? "" : "s"} stocked here</p>
              <div className="row">
                <button className="btn" onClick={() => setOpenId(open ? null : loc.id)}>
                  {open ? "Hide stock" : "View stock"}
                </button>
                <button className="btn" onClick={() => setLabelId(labelId === loc.id ? null : loc.id)}>
                  {labelId === loc.id ? "Hide QR label" : "Print QR label"}
                </button>
                {can("receive") && <button className="btn" onClick={() => props.startMove("check_in", "", "", "", loc.id)}>Receive into stock here</button>}
                {can("edit_locations") && (
                  <button className="btn ghost" onClick={() => { setEditingId(loc.id); setForm({ code: loc.code, name: loc.name }); window.scrollTo({ top: 0, behavior: "smooth" }); }}>
                    Edit location
                  </button>
                )}
                {can("edit_locations") && (
                  <button className="btn ghost danger" onClick={() => {
                    if (rows.length > 0) { say(`${loc.code} still holds stock — transfer or count it out before deleting.`); return; }
                    if (!window.confirm(`Delete location ${loc.code}? Movement history referencing it will block this in live mode.`)) return;
                    props.applyState({ ...state, locations: state.locations.filter((l) => l.id !== loc.id) });
                    say(`Location ${loc.code} deleted.`);
                  }}>Delete location</button>
                )}
              </div>
              {labelId === loc.id && <LocationLabel location={loc} />}
              {open && (
                rows.length === 0 ? <p className="muted">Empty.</p> : (
                  <ul className="list">
                    {rows.map((s) => {
                      const part = state.parts.find((p) => p.id === s.partId);
                      if (!part) return null;
                      return (
                        <li key={s.partId} className="row-between">
                          <span>
                            <button className="linklike" onClick={() => props.setDetailPartId(part.id)}>
                              <strong>{part.partNumber}</strong>
                            </button>{part.archived && <> <span className="chip archived-chip">Archived</span></>} {part.description}
                          </span>
                          <span className="row tight">
                            <strong>{qtyFmt(s.qty)}</strong>
                            {can("issue") && !part.archived && <button className="btn small" onClick={() => props.startMove("issue", part.id, loc.id)}>Issue to job</button>}
                            {can("transfer") && !part.archived && <button className="btn small" onClick={() => props.startMove("transfer", part.id, loc.id)}>Transfer part</button>}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )
              )}
            </section>
          );
        })}
      </div>
      {state.locations.length === 0 && <p className="muted">No locations yet — add your first bin above.</p>}
      {state.locations.length > 0 && visibleLocations.length === 0 && (
        <p className="muted">No location matches “{search}”. Clear the search or scan the bin label.</p>
      )}
    </>
  );
}

function JobsAdmin(props: Shared) {
  const { state, can } = props;
  const [showDone, setShowDone] = useState(false);
  const [search, setSearch] = useState("");
  // Strip a scanned/typed JOB: prefix so "JOB:RO-1" finds job RO-1.
  const term = search.trim().replace(/^JOB:/i, "").trim();
  const q = term.toLowerCase();
  const matchesSearch = (j: Job) => !q
    || `${j.number} ${props.nameOf(state.customers, j.customerId)} ${j.note}`.toLowerCase().includes(q);
  // Searching covers finished jobs too (cards show "finished"), so a
  // scanned old job is findable without flipping the toggle first.
  const jobs = state.jobs
    .filter((j) => q || showDone || j.status === "open")
    .filter(matchesSearch);
  const noMatch = !!q && jobs.length === 0;
  // Scan beside the job search: a known job code searches for it; an
  // unknown JOB: label (or bare paperwork code — this is the Jobs
  // screen) offers to create it, since job codes can't all be planned.
  const onScanJobSearch = (code: string) => {
    const scanned = parseScannedCode(props.stateRef.current, code);
    const wrong = wrongCodeMessage(scanned, "job",
      "use the Scan button beside the part or location search on those screens.");
    if (wrong) { props.say(wrong); return; }
    if (scanned.kind === "job") {
      if (scanned.job.status === "done") setShowDone(true);
      setSearch(scanned.job.number);
      props.say(`Job ${scanned.job.number}${scanned.job.status === "done" ? " (finished)" : ""}.`);
      return;
    }
    if (scanned.kind === "ambiguous") { props.say(unroutableMessage(scanned) ?? ""); return; }
    const value = scanned.kind === "missing" ? scanned.value : code.trim();
    // Not found: put the code in the search so the "No job found"
    // state below offers Create new job '<code>' right under it.
    setSearch(value);
    props.say(can("create_jobs")
      ? `No job found for "${value}" — tap Create new job below the search to add it.`
      : `Job ${value} isn't in the system yet, and your role can't create jobs — ask Admin to allow "Create new jobs" for your role.`);
  };
  return (
    <>
      <div className="page-head">
        <h1>Jobs</h1>
        <label className="check inline">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Show finished jobs
        </label>
      </div>
      <div className="toolbar">
        <span className="scan-field grow">
          <input className="input grow" placeholder="Search or scan job…"
            aria-label="Search jobs" maxLength={64} autoComplete="off"
            value={search} onChange={(e) => setSearch(e.target.value)} />
          <ScanFieldButton openScanner={props.openScanner}
            title="Scan the code on the job" ariaLabel="Scan job code"
            onCode={onScanJobSearch} />
        </span>
      </div>
      {noMatch && (
        <JobSearchNoMatch term={term} canCreate={can("create_jobs")}
          onClear={() => setSearch("")}
          onCreate={() => props.requestCreateJob(term, (job) => {
            setSearch(job.number);
            props.setDetailJobId(job.id);
          })} />
      )}
      {can("create_jobs") && <AddJob {...props} />}
      {jobs.length === 0 && !noMatch && <p className="muted">No {showDone ? "" : "open "}jobs yet.</p>}
      {jobs.map((job) => <JobCard key={job.id} {...props} job={job} />)}
      <p className="muted">Planned material drives the shortage warnings on the dashboard. Issued quantities come from movements, so the audit trail stays the source of truth.</p>
    </>
  );
}

function JobCard(props: Shared & { job: Job }) {
  const { state, can, job } = props;
  const [planPartId, setPlanPartId] = useState("");
  const [planQty, setPlanQty] = useState(1);
  const [showLabel, setShowLabel] = useState(false);
  const lines = state.jobLines.filter((l) => l.jobId === job.id);
  const issuedFor = (partId: string) =>
    state.movements.filter((m) => m.jobId === job.id && m.partId === partId && m.type === "issue").reduce((a, m) => a + m.qty, 0)
    - state.movements.filter((m) => m.jobId === job.id && m.partId === partId && m.type === "return").reduce((a, m) => a + m.qty, 0);
  const issuedMovements = state.movements.filter((m) => m.jobId === job.id && (m.type === "issue" || m.type === "return"));
  const cost = issuedMovements.reduce((a, m) =>
    a + (m.type === "issue" ? m.qty : -m.qty) * (state.parts.find((p) => p.id === m.partId)?.cost ?? 0), 0);

  return (
    <section className="panel">
      <div className="row-between wrap">
        <h2 className="no-margin">{job.number} <span className="muted">· {props.nameOf(state.customers, job.customerId)} · {job.note} · {job.status === "done" ? "finished" : "open"}{job.createdByName ? ` · created by ${job.createdByName}` : ""}{job.status === "done" && job.closedByName ? ` · closed by ${job.closedByName}${job.closedAt ? ` ${new Date(job.closedAt).toLocaleString()}` : ""}` : ""}</span></h2>
        <div className="row tight">
          {can("see_costs") && <span className="chip">Parts {money2(cost)}</span>}
          {can("issue") && job.status === "open" && (
            <button className="btn primary" onClick={() => props.startMove("issue", "", "", job.id)}>Issue part to this job</button>
          )}
          {can("close_jobs") && (
            <button className="btn" onClick={() => void props.setJobStatus(job, job.status === "open" ? "done" : "open")}>
              {job.status === "open" ? "Mark job finished" : "Reopen job"}
            </button>
          )}
          <button className="btn ghost" onClick={() => setShowLabel(!showLabel)}>
            {showLabel ? "Hide job label" : "Print job label"}
          </button>
        </div>
      </div>
      {showLabel && <JobLabel job={job} customerName={props.nameOf(state.customers, job.customerId)} />}

      <h3>Planned material</h3>
      {lines.length === 0 ? <p className="muted">No planned lines yet.</p> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Part</th><th>Planned</th><th>Issued</th><th>Still needed</th><th>On hand</th><th></th></tr></thead>
            <tbody>
              {lines.map((line) => {
                const part = state.parts.find((p) => p.id === line.partId);
                const issued = issuedFor(line.partId);
                const still = Math.max(0, line.qtyPlanned - issued);
                const have = part ? onHand(state, part.id) : 0;
                return (
                  <tr key={line.id}>
                    <td><strong>{part?.partNumber}</strong>{part?.archived && <> <span className="chip archived-chip">Archived</span></>} <span className="muted">{part?.description}</span></td>
                    <td>{qtyFmt(line.qtyPlanned)}</td>
                    <td>{qtyFmt(issued)}</td>
                    <td className={still > have ? "low" : ""}>{qtyFmt(still)}{still > have ? ` (short ${qtyFmt(still - have)})` : ""}</td>
                    <td>{qtyFmt(have)}</td>
                    <td className="row tight">
                      {can("issue") && job.status === "open" && part && !part.archived && (
                        <button className="btn small" onClick={() => props.startMove("issue", part.id, "", job.id)}>Issue to job</button>
                      )}
                      {can("edit_jobs") && (
                        <button className="btn small ghost danger" onClick={() =>
                          props.applyState({ ...state, jobLines: state.jobLines.filter((l) => l.id !== line.id) })
                        }>Remove from plan</button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {can("edit_jobs") && job.status === "open" && (
        <div className="toolbar">
          <PartPicker state={state} value={planPartId} onChange={setPlanPartId} placeholder="Search or scan part to plan…"
            openScanner={props.openScanner}
            onScanCode={(code) => {
              const scanned = parseScannedCode(props.stateRef.current, code);
              const wrong = wrongCodeMessage(scanned, "part",
                "this field needs a part barcode or bin label.");
              if (wrong) { props.say(wrong); return; }
              if (scanned.kind === "part" && scanned.part.archived) {
                props.say(`${scanned.part.partNumber} is archived — reactivate it from Parts → Show archived before planning it.`);
                return;
              }
              if (scanned.kind === "part") {
                setPlanPartId(scanned.part.id);
                props.say(`Part to plan set to ${scanned.part.partNumber}.`);
                return;
              }
              if (scanned.kind === "ambiguous") { props.say(unroutableMessage(scanned) ?? ""); return; }
              props.say(`Barcode ${code.trim()} isn't in the system yet — add the part on the Parts screen first.`);
            }} />
          <input className="input qty" type="number" min="0" value={planQty} aria-label="Planned quantity"
            onChange={(e) => setPlanQty(Number(e.target.value))} />
          <button className="btn" onClick={() => {
            if (!planPartId) { props.say("Pick a part to plan."); return; }
            if (!(planQty > 0)) { props.say("Planned quantity must be greater than zero."); return; }
            const existing = lines.find((l) => l.partId === planPartId);
            props.applyState({
              ...state,
              jobLines: existing
                ? state.jobLines.map((l) => l.id === existing.id ? { ...l, qtyPlanned: planQty } : l)
                : [...state.jobLines, { id: uid("jl"), jobId: job.id, partId: planPartId, qtyPlanned: planQty }],
            });
            setPlanPartId(""); setPlanQty(1);
            props.say(existing ? "Planned quantity updated." : "Part added to the job plan.");
          }}>Add part to plan</button>
        </div>
      )}

      <h3>Return parts from this job</h3>
      <OutstandingReturns {...props} job={job} />
      {issuedMovements.length > 0 && (
        <>
          <h3>Parts issued to / returned from this job</h3>
          <ul className="list">
            {issuedMovements.map((m) => (
              <li key={m.id}>
                {m.type === "issue" ? "Issued to job" : "Returned to stock"} {qtyFmt(m.qty)} ×{" "}
                {state.parts.find((p) => p.id === m.partId)?.partNumber}
                {m.fromLocationId && <> from {props.locCode(m.fromLocationId)}</>}
                {m.toLocationId && <> to {props.locCode(m.toLocationId)}</>}
                {" "}· {m.userName} · {new Date(m.createdAt).toLocaleString()}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/**
 * Scan beside a create-job number field: a JOB: label or bare paperwork
 * code fills the number (existing or not — the duplicate notice handles
 * existing). Part/location codes are pointed elsewhere. Null = no fill.
 */
function jobCodeFromScan(props: Shared, code: string): string | null {
  const scanned = parseScannedCode(props.stateRef.current, code);
  const wrong = wrongCodeMessage(scanned, "job",
    "this field needs the code on the job paperwork.");
  if (wrong) { props.say(wrong); return null; }
  if (scanned.kind === "ambiguous") { props.say(unroutableMessage(scanned) ?? ""); return null; }
  const value = scanned.kind === "job" ? scanned.job.number
    : scanned.kind === "missing" ? scanned.value : code.trim();
  props.say(`Job number set to ${value}.`);
  return value;
}

/**
 * "No job found" state directly under the job search (typed or
 * scanned): one basic button creates the job with the searched term
 * prefilled, reusing the scan-to-create sheet (customer/note optional,
 * duplicates offer the existing job).
 */
function JobSearchNoMatch({ term, canCreate, big, onCreate, onClear }: {
  term: string; canCreate: boolean; big?: boolean;
  onCreate: () => void; onClear: () => void;
}) {
  return (
    <div className="notice job-no-match" role="status">
      <p className="no-margin">No job found for &ldquo;{term}&rdquo;.</p>
      {canCreate ? (
        <button type="button" className={`btn primary${big ? " huge" : ""}`} onClick={onCreate}>
          Create new job &ldquo;{term}&rdquo;
        </button>
      ) : (
        <p className="muted small">
          Your role can&apos;t create jobs — ask Admin to allow
          &ldquo;Create new jobs&rdquo; for your role.
        </p>
      )}
      <button type="button" className="btn ghost" onClick={onClear}>Clear search</button>
    </div>
  );
}

/**
 * Create-a-job form, shared by Admin Jobs and Tech Jobs. Job numbers
 * are free text (RO numbers, names off the paperwork — they can't all
 * be pre-planned). Customer is optional: pick existing, type a new
 * name, or leave blank. A duplicate number offers to open the existing
 * job instead of dead-ending.
 */
function AddJob(props: Shared & { tech?: boolean; onCreated?: (job: Job) => void }) {
  const { state, say } = props;
  const [number, setNumber] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [newCustomer, setNewCustomer] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const duplicate = number.trim()
    ? state.jobs.find((j) => j.number.toLowerCase() === number.trim().replace(/^JOB:/i, "").trim().toLowerCase())
    : undefined;
  const submit = () => {
    if (!number.trim()) { say("Job number is required — type the code on the job."); return; }
    setBusy(true);
    void (async () => {
      try {
        const { job, created, fallback } = await props.createJob({
          number,
          customerId: customerId === "__new" ? "" : customerId,
          customerName: customerId === "__new" ? newCustomer : "",
          note,
        });
        setNumber(""); setNote(""); setCustomerId(""); setNewCustomer("");
        setOpen(false);
        say(created
          ? `Job ${job.number} created${props.user ? ` by ${props.user.name}` : ""}.`
            + (fallback ? " Run supabase/migration-tech-create-jobs.sql so tech PINs are recorded as the creator." : "")
          : `Job ${job.number} already exists — opening it instead.`);
        if (props.onCreated) props.onCreated(job);
        else if (!created) props.setDetailJobId(job.id);
      } catch (e) {
        say(friendlyError(e));
      } finally { setBusy(false); }
    })();
  };
  if (!open) {
    return (
      <button type="button" className={`btn${props.tech ? " huge" : " block"}`}
        onClick={() => setOpen(true)}>
        Create a job
      </button>
    );
  }
  return (
    <section className="panel">
      <div className="row-between wrap">
        <h2 className="no-margin">Create a job</h2>
        <button type="button" className="btn ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {props.tech && (
        <p className="muted">
          Type the job / RO number off the paperwork, or tap <strong>Scan</strong> beside
          the number field and scan the code on the job.
        </p>
      )}
      <div className="grid">
        <label>Job / RO number
          <span className="scan-field">
            <input className="input big-input grow" value={number} maxLength={64}
              onChange={(e) => setNumber(e.target.value)} placeholder="Type or scan job code…" autoComplete="off" />
            <ScanFieldButton openScanner={props.openScanner}
              title="Scan the code on the job" ariaLabel="Scan job code"
              onCode={(code) => setNumber(jobCodeFromScan(props, code) ?? number)} />
          </span>
        </label>
        <DropdownWithAdd label="Customer (optional)" options={state.customers} value={customerId}
          onChange={(id, name) => { setCustomerId(id); setNewCustomer(name); }} />
        <label>Note (optional)<input className="input" value={note} maxLength={500}
          onChange={(e) => setNote(e.target.value)} placeholder="Unit / complaint" /></label>
      </div>
      {duplicate && (
        <p className="notice">
          Job {duplicate.number} already exists ({duplicate.status === "done" ? "finished" : "open"}).{" "}
          <button type="button" className="linklike" onClick={() => props.setDetailJobId(duplicate.id)}>
            Open job {duplicate.number}
          </button>{" "}
          instead of creating a second one.
        </p>
      )}
      <button className="btn primary huge" disabled={busy || !!duplicate} onClick={submit}>
        {busy ? "Creating job…" : "Create job"}
      </button>
    </section>
  );
}

/**
 * Scan-to-create sheet: a scanned job code that doesn't exist yet.
 * Number prefilled from the scan (editable), optional customer/note,
 * confirm creates and routes via onCreated (open the job, or fill the
 * move form's job field). Duplicate offers the existing job.
 */
function CreateJobSheet(props: Shared & {
  initialNumber: string;
  onClose: () => void;
  onCreated: (job: Job) => void;
}) {
  const { state, say } = props;
  const [number, setNumber] = useState(props.initialNumber);
  const [customerId, setCustomerId] = useState("");
  const [newCustomer, setNewCustomer] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const duplicate = number.trim()
    ? state.jobs.find((j) => j.number.toLowerCase() === number.trim().replace(/^JOB:/i, "").trim().toLowerCase())
    : undefined;
  const submit = () => {
    if (!number.trim()) { say("Job number is required."); return; }
    setBusy(true);
    void (async () => {
      try {
        const { job, created, fallback } = await props.createJob({
          number,
          customerId: customerId === "__new" ? "" : customerId,
          customerName: customerId === "__new" ? newCustomer : "",
          note,
        });
        say(created
          ? `Job ${job.number} created by ${props.user.name}.`
            + (fallback ? " Run supabase/migration-tech-create-jobs.sql so tech PINs are recorded as the creator." : "")
          : `Job ${job.number} already exists — using it.`);
        props.onCreated(job);
      } catch (e) {
        say(friendlyError(e));
        setBusy(false);
      }
    })();
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={`Create job ${props.initialNumber}`}>
      <div className="sheet">
        <div className="row-between wrap">
          <h2 className="no-margin">Create job {number.trim() || props.initialNumber}?</h2>
          <button className="btn ghost" onClick={props.onClose}>Cancel ✕</button>
        </div>
        <p className="muted">
          That code isn&apos;t in the system yet. Create the job now and keep
          working — you can issue parts to it straight away.
        </p>
        <div className="grid">
          <label>Job / RO number
            <span className="scan-field">
              <input className="input big-input grow" value={number} maxLength={64}
                onChange={(e) => setNumber(e.target.value)} placeholder="Type or scan job code…" autoComplete="off" />
              <ScanFieldButton openScanner={props.openScanner}
                title="Scan the code on the job" ariaLabel="Scan job code"
                onCode={(code) => setNumber(jobCodeFromScan(props, code) ?? number)} />
            </span>
          </label>
          <DropdownWithAdd label="Customer (optional)" options={state.customers} value={customerId}
            onChange={(id, name) => { setCustomerId(id); setNewCustomer(name); }} />
          <label>Note (optional)<input className="input" value={note} maxLength={500}
            onChange={(e) => setNote(e.target.value)} placeholder="Unit / complaint" /></label>
        </div>
        {duplicate ? (
          <>
            <p className="notice">
              Job {duplicate.number} already exists ({duplicate.status === "done" ? "finished" : "open"}).
            </p>
            <button className="btn primary huge" onClick={() => props.onCreated(duplicate)}>
              Use existing job {duplicate.number}
            </button>
          </>
        ) : (
          <button className="btn primary huge" disabled={busy} onClick={submit}>
            {busy ? "Creating job…" : `Create job ${number.trim()}`}
          </button>
        )}
        <button className="btn block" onClick={props.onClose}>Not now</button>
      </div>
    </div>
  );
}

function Reports(props: Shared) {
  const { state, can, lowStock, highRunners } = props;
  const [tab, setTab] = useState("reorder");
  const [personFilter, setPersonFilter] = useState("");
  const tabs = [
    ["reorder", "Parts to reorder"], ["runners", "Most-issued parts"], ["value", "Stock value"],
    ["jobs", "Parts cost by job"], ["dead", "Slow-moving stock"], ["people", "Activity by person"],
    ["history", "Part movement history"],
  ] as const;

  const valueBy = (keyOf: (p: Part) => string, labelOf: (id: string) => string) => {
    const map = new Map<string, { qty: number; value: number }>();
    for (const s of state.stock) {
      const part = state.parts.find((p) => p.id === s.partId);
      if (!part) continue;
      const k = keyOf(part);
      const row = map.get(k) ?? { qty: 0, value: 0 };
      row.qty += s.qty;
      row.value += s.qty * (Number(part.cost) || 0);
      map.set(k, row);
    }
    return [...map.entries()].map(([id, v]) => ({ label: labelOf(id), ...v }))
      .sort((a, b) => b.value - a.value);
  };
  const deadStock = useMemo(() => {
    const since = Date.now() - 90 * 24 * 3600 * 1000;
    const moved = new Set(state.movements
      .filter((m) => new Date(m.createdAt).getTime() >= since).map((m) => m.partId));
    return state.parts.filter((p) => !p.archived && onHand(state, p.id) > 0 && !moved.has(p.id));
  }, [state]);

  return (
    <>
      <div className="page-head">
        <h1>Reports</h1>
        <div className="row">
          <button className="btn" onClick={() => downloadCsv(state)}>Download movements (CSV)</button>
          <button className="btn" onClick={() => downloadReorderCsv(state, props)}>Download reorder list (CSV)</button>
        </div>
      </div>
      <div className="tabs" role="tablist">
        {tabs.map(([id, label]) => (
          <button key={id} className={tab === id ? "btn primary" : "btn"} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      {tab === "reorder" && (
        <section className="panel">
          <h2>Reorder list ({lowStock.length})</h2>
          {lowStock.length === 0 ? <p className="muted">Nothing to reorder.</p> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Part</th><th>On hand</th><th>Reorder at</th><th>Supplier</th><th>Lead time</th></tr></thead>
              <tbody>{lowStock.map((p) => (
                <tr key={p.id} className="clickable" onClick={() => props.setDetailPartId(p.id)}>
                  <td><strong>{p.partNumber}</strong> {p.description}</td>
                  <td className="low">{qtyFmt(onHand(state, p.id))}</td>
                  <td>{qtyFmt(p.reorderPoint)}</td>
                  <td>{props.nameOf(state.suppliers, p.supplierId)}</td>
                  <td>{p.leadTimeDays ? `${p.leadTimeDays} days` : "—"}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </section>
      )}

      {tab === "runners" && (
        <section className="panel">
          <h2>Most-issued parts (last 90 days)</h2>
          {highRunners.length === 0 ? <p className="muted">No parts issued to jobs in the last 90 days.</p> : (
            <ul className="list">{highRunners.map(({ part, qty }) => (
              <li key={part.id}>
                <button className="linklike" onClick={() => props.setDetailPartId(part.id)}><strong>{part.partNumber}</strong></button>
                {" "}{part.description} — {qtyFmt(qty)} issued, {qtyFmt(onHand(state, part.id))} on hand
                {can("see_costs") && <>, {money(qty * (Number(part.cost) || 0))} issued value</>}
              </li>
            ))}</ul>
          )}
        </section>
      )}

      {tab === "value" && (
        <div className="two-col">
          <section className="panel">
            <h2>Value by category</h2>
            <ul className="list">
              {valueBy((p) => p.categoryId, (id) => props.nameOf(state.categories, id)).map((r) => (
                <li key={r.label} className="row-between"><span>{r.label}</span><span>{qtyFmt(r.qty)} units · <strong>{money(r.value)}</strong></span></li>
              ))}
            </ul>
          </section>
          <section className="panel">
            <h2>Value by location</h2>
            <ul className="list">
              {state.locations.map((loc) => {
                const rows = state.stock.filter((s) => s.locationId === loc.id);
                const value = rows.reduce((a, s) => a + s.qty * (state.parts.find((p) => p.id === s.partId)?.cost ?? 0), 0);
                const units = rows.reduce((a, s) => a + s.qty, 0);
                return (
                  <li key={loc.id} className="row-between">
                    <span><strong>{loc.code}</strong> {loc.name}</span>
                    <span>{qtyFmt(units)} units · <strong>{money(value)}</strong></span>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
      )}

      {tab === "jobs" && (
        <section className="panel">
          <h2>Job material cost</h2>
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Job</th><th>Customer</th><th>Status</th><th>Parts issued</th><th>Cost</th></tr></thead>
            <tbody>
              {state.jobs.map((job) => {
                const ms = state.movements.filter((m) => m.jobId === job.id && (m.type === "issue" || m.type === "return"));
                const qty = ms.reduce((a, m) => a + (m.type === "issue" ? m.qty : -m.qty), 0);
                const cost = ms.reduce((a, m) => a + (m.type === "issue" ? m.qty : -m.qty) * (state.parts.find((p) => p.id === m.partId)?.cost ?? 0), 0);
                return (
                  <tr key={job.id}>
                    <td><strong>{job.number}</strong> {job.note}</td>
                    <td>{props.nameOf(state.customers, job.customerId)}</td>
                    <td>{job.status}</td><td>{qtyFmt(qty)}</td><td>{money2(cost)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        </section>
      )}

      {tab === "dead" && (
        <section className="panel">
          <h2>Dead stock (on hand, no movement in 90 days)</h2>
          {deadStock.length === 0 ? <p className="muted">No dead stock by that measure.</p> : (
            <ul className="list">{deadStock.map((p) => (
              <li key={p.id}>
                <button className="linklike" onClick={() => props.setDetailPartId(p.id)}><strong>{p.partNumber}</strong></button>
                {" "}{p.description} — {qtyFmt(onHand(state, p.id))} on hand
                {can("see_costs") && <>, {money(onHand(state, p.id) * (Number(p.cost) || 0))} tied up</>}
              </li>
            ))}</ul>
          )}
        </section>
      )}

      {tab === "people" && (
        <section className="panel">
          <h2>Activity by person</h2>
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Person</th><th>Movements</th><th>Issued qty</th><th>Issued value</th><th>Jobs touched</th><th>Last active</th></tr></thead>
            <tbody>
              {state.members.map((m) => {
                const mine = state.movements.filter((x) => x.userId === m.id);
                const issued = mine.filter((x) => x.type === "issue");
                return (
                  <tr key={m.id} className="clickable" onClick={() => { setPersonFilter(m.id); setTab("history"); }}>
                    <td>{m.name} ({m.role})</td><td>{mine.length}</td>
                    <td>{qtyFmt(issued.reduce((a, x) => a + x.qty, 0))}</td>
                    <td>{money2(issued.reduce((a, x) => a + x.qty * (state.parts.find((p) => p.id === x.partId)?.cost ?? 0), 0))}</td>
                    <td>{new Set(mine.map((x) => x.jobId).filter(Boolean)).size}</td>
                    <td>{mine[0] ? new Date(mine[0].createdAt).toLocaleString() : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
          <p className="muted">Tap a person to filter movement history.</p>
        </section>
      )}

      {tab === "history" && (
        <section className="panel">
          <h2>Movement history</h2>
          <div className="toolbar">
            <select className="input" value={personFilter} onChange={(e) => setPersonFilter(e.target.value)} aria-label="Person filter">
              <option value="">Everyone</option>
              {state.members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            <button className="btn" onClick={() => downloadCsv(state)}>Download movement history (CSV)</button>
          </div>
          <MovementList
            state={personFilter ? { ...state, movements: state.movements.filter((m) => m.userId === personFilter) } : state}
            locCode={props.locCode} limit={100}
          />
        </section>
      )}
    </>
  );
}

function Settings(props: Shared) {
  const { state, say, can } = props;
  // Draft for business/defaults/permissions with a sticky save bar, so a
  // half-finished edit never writes through keystroke by keystroke.
  const [draft, setDraft] = useState(() => ({
    businessName: state.businessName,
    defaultCategoryId: state.defaultCategoryId,
    defaultUnitId: state.defaultUnitId,
    allowNegative: state.allowNegative,
    permissions: JSON.parse(JSON.stringify(state.permissions)) as AppState["permissions"],
  }));
  const dirty =
    draft.businessName !== state.businessName ||
    draft.defaultCategoryId !== state.defaultCategoryId ||
    draft.defaultUnitId !== state.defaultUnitId ||
    draft.allowNegative !== state.allowNegative ||
    JSON.stringify(draft.permissions) !== JSON.stringify(state.permissions);
  // Realtime refreshes shouldn't clobber an in-progress draft.
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!dirtyRef.current) {
      setDraft({
        businessName: state.businessName,
        defaultCategoryId: state.defaultCategoryId,
        defaultUnitId: state.defaultUnitId,
        allowNegative: state.allowNegative,
        permissions: JSON.parse(JSON.stringify(state.permissions)) as AppState["permissions"],
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.businessName, state.defaultCategoryId, state.defaultUnitId, state.allowNegative]);

  const sections = [
    ["business", "Business"], ["people", "People"], ["permissions", "Permissions"],
    ["lists", "Dropdown lists"], ["data", "Data & hosting"],
  ] as const;

  return (
    <>
      <h1>Settings</h1>
      <div className="tabs">
        {sections.map(([id, label]) => (
          <a key={id} className="btn" href={`#settings-${id}`}>{label}</a>
        ))}
      </div>

      <section className="panel" id="settings-business">
        <h2>Business</h2>
        <div className="grid">
          <label>Business name<input className="input" value={draft.businessName}
            onChange={(e) => setDraft({ ...draft, businessName: e.target.value })} /></label>
          <label>Default category for new parts
            <select className="input" value={draft.defaultCategoryId}
              onChange={(e) => setDraft({ ...draft, defaultCategoryId: e.target.value })}>
              {state.categories.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select></label>
          <label>Default unit for new parts
            <select className="input" value={draft.defaultUnitId}
              onChange={(e) => setDraft({ ...draft, defaultUnitId: e.target.value })}>
              {state.units.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select></label>
          <label className="check">
            <input type="checkbox" checked={draft.allowNegative}
              onChange={(e) => setDraft({ ...draft, allowNegative: e.target.checked })} />
            Allow issuing below zero (flagged in reports)
          </label>
        </div>
        <p className="muted">
          {props.live
            ? "Live mode: saved changes write through to Supabase and are enforced by Row-Level Security."
            : "Demo mode: settings live in this browser. Live mode enforces them in the database."}
        </p>
      </section>

      {can("manage_people") && <PeopleManager {...props} />}

      <section className="panel" id="settings-permissions">
        <div className="row-between wrap">
          <h2 className="no-margin">Permission matrix</h2>
          <button className="btn" onClick={() => {
            setDraft({ ...draft, permissions: JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS)) as AppState["permissions"] });
            say("Permissions reset to defaults — save to apply.");
          }}>Reset permissions to defaults</button>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Permission</th>{(["admin", "parts", "tech"] as Role[]).map((r) => <th key={r}>{r}</th>)}</tr></thead>
            <tbody>
              {ALL_PERMISSIONS.map((p) => (
                <tr key={p}><td>{PERMISSION_LABEL[p]}</td>
                  {(["admin", "parts", "tech"] as Role[]).map((r) => (
                    <td key={r}>
                      <input type="checkbox" aria-label={`${r}: ${PERMISSION_LABEL[p]}`}
                        checked={(draft.permissions[r] ?? []).includes(p)}
                        onChange={(e) => {
                          const perms = e.target.checked
                            ? [...(draft.permissions[r] ?? []), p]
                            : (draft.permissions[r] ?? []).filter((x) => x !== p);
                          setDraft({ ...draft, permissions: { ...draft.permissions, [r]: perms } });
                        }} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted">
          Owner always has full access. Techs default to issuing parts to jobs, returning parts
          from jobs (never more than was issued to that job) and closing out jobs. Receiving new
          stock and counting are Parts/Admin by default — tick
          <strong> Transfer parts between locations</strong> for tech if they should move parts between
          locations from the phone. {props.live
            ? "Enforced by Row-Level Security in the database, not just the UI."
            : "Live mode enforces this in the database, not just the UI."}
        </p>
      </section>

      <section id="settings-lists">
        <h2>Dropdown lists</h2>
        <p className="muted">Managed lists keep reporting clean — no “ea” vs “each” splits. Rename updates everything using it; merge folds duplicates together; delete asks for a replacement when still in use.</p>
        {(["categories", "units", "suppliers", "customers"] as ListKey[]).map((key) => (
          <ListManager key={key} {...props} listKey={key} />
        ))}
      </section>

      <section className="panel" id="settings-data">
        <h2>Data &amp; hosting</h2>
        <p className="muted">{props.live
          ? "Connected to Supabase: shared live data, RLS-enforced, stock changes only via the movement transaction. Backups: Supabase Dashboard → Database → Backups (Pro plan for daily backups)."
          : "Demo mode: data lives in this browser only. Add Supabase env vars in Vercel (see README) for shared multi-user data."}</p>
        <div className="row">
          <button className="btn" onClick={() => downloadCsv(state)}>Download movements (CSV)</button>
          <button className="btn" onClick={() => downloadPartsCsv(state, props)}>Download parts list (CSV)</button>
          {!props.live && (
            <button className="btn ghost danger" onClick={() => {
              if (!window.confirm("Reset demo data to the sample shop?")) return;
              localStorage.removeItem(LS_KEY);
              props.applyState(seedState());
              say("Demo data reset.");
            }}>Reset demo data</button>
          )}
        </div>
        <details>
          <summary>Integrations, API &amp; support</summary>
          <p className="muted">
            Excel/CSV export works today. QuickBooks, Outlook, CRM/ERP and
            Copilot/AI connections are implementation-layer setup (see the
            storefront plan) — the integration layer talks to this tool&apos;s
            API with scoped keys (api_keys table, owner/admin only). Support is
            tied to the business account; export anytime, no lock-in.
          </p>
        </details>
        <details>
          <summary>Security &amp; about this prototype</summary>
          <p className="muted">
            Live mode: one owner/admin email login signs the device in; each
            person then switches with a PIN (bcrypt-hashed in the database,
            verified server-side with lockout after 5 wrong tries — hashes
            never reach the browser). Movements are stamped with the PIN
            actor and validated against their role in the database. The
            email login is the security boundary: anyone holding an unlocked
            device session could bypass PINs via the API. The signed-in
            PIN user stays signed in across refreshes on this device and
            the app locks back to this PIN roster after 15 minutes of
            inactivity (the device stays signed in underneath — unlocking
            is just a PIN). Lock/switch between users and sign the device
            out when it leaves the shop.
            Demo mode simulates PINs on-device with visible PINs — never use
            demo mode for real shop data.
          </p>
        </details>
      </section>

      {dirty && (
        <div className="save-bar" role="region" aria-label="Unsaved settings">
          <span>You have unsaved settings changes</span>
          <div className="row tight">
            <button className="btn ghost" onClick={() => setDraft({
              businessName: state.businessName,
              defaultCategoryId: state.defaultCategoryId,
              defaultUnitId: state.defaultUnitId,
              allowNegative: state.allowNegative,
              permissions: JSON.parse(JSON.stringify(state.permissions)) as AppState["permissions"],
            })}>Discard changes</button>
            <button className="btn primary" onClick={() => {
              if (!draft.businessName.trim()) { say("Business name cannot be empty."); return; }
              props.applyState({
                ...state,
                businessName: draft.businessName.trim(),
                defaultCategoryId: draft.defaultCategoryId,
                defaultUnitId: draft.defaultUnitId,
                allowNegative: draft.allowNegative,
                permissions: { ...draft.permissions, owner: [...ALL_PERMISSIONS] },
              });
              say("Settings saved.");
            }}>Save settings</button>
          </div>
        </div>
      )}
    </>
  );
}

/** Settings → People: add/remove users + PINs. Live mode goes through
 *  security-definer RPCs (hashes never reach the browser); demo mode is
 *  local state with visible PINs. */
function PeopleManager(props: Shared) {
  const { state, say } = props;
  const [busy, setBusy] = useState(false);
  const [addForm, setAddForm] = useState({ name: "", role: "tech" as Role, pin: "" });
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});
  const owners = state.members.filter((x) => x.role === "owner" && x.active);
  const actorIsOwner = props.user.role === "owner";

  async function run(fn: () => Promise<void>, done: string) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      say(done);
      if (props.live) await props.refreshLive();
    } catch (e) {
      say(friendlyError(e));
      if (props.live) await props.refreshLive();
    } finally {
      setBusy(false);
    }
  }
  const sb = () => {
    const c = getSupabase();
    if (!c || !props.liveCtx) throw new Error("Supabase is not configured.");
    return { c, businessId: props.liveCtx.businessId };
  };
  const validPin = (pin: string) => /^[0-9]{4,8}$/.test(pin);

  async function addUser() {
    const name = addForm.name.trim();
    if (!name) { say("Name is required."); return; }
    if (!validPin(addForm.pin)) { say("PIN must be 4 to 8 digits."); return; }
    if (addForm.role === "owner" && !actorIsOwner) { say("Only an owner can add another owner."); return; }
    if (props.live) {
      await run(async () => {
        const { c, businessId } = sb();
        await liveCreatePinUser(c, businessId, { name, role: addForm.role, pin: addForm.pin });
      }, `${name} added (${addForm.role}) — they can now PIN-switch on this device.`);
    } else {
      props.applyState({
        ...state,
        members: [...state.members, {
          id: uid("m"), name, role: addForm.role, pin: addForm.pin,
          active: true, userId: null, hasPin: true,
        }],
      });
      say(`${name} added (${addForm.role}).`);
    }
    setAddForm({ name: "", role: "tech", pin: "" });
  }

  async function setPinFor(m: Member) {
    const pin = (pinInputs[m.id] ?? "").trim();
    if (!validPin(pin)) { say("PIN must be 4 to 8 digits."); return; }
    if (props.live) {
      await run(async () => {
        const { c, businessId } = sb();
        await liveSetPin(c, businessId, m.id, pin);
      }, `PIN ${m.hasPin ? "reset" : "set"} for ${m.name}.`);
    } else {
      props.applyState({ ...state, members: state.members.map((x) => x.id === m.id ? { ...x, pin, hasPin: true } : x) });
      say(`PIN set for ${m.name}.`);
    }
    setPinInputs((v) => ({ ...v, [m.id]: "" }));
  }

  async function clearPinFor(m: Member) {
    if (!window.confirm(`Clear ${m.name}'s PIN? They won't be able to PIN-switch until a new one is set.`)) return;
    if (props.live) {
      await run(async () => {
        const { c, businessId } = sb();
        await liveClearPin(c, businessId, m.id);
      }, `PIN cleared for ${m.name}.`);
    } else {
      props.applyState({ ...state, members: state.members.map((x) => x.id === m.id ? { ...x, pin: "", hasPin: false } : x) });
      say(`PIN cleared for ${m.name}.`);
    }
  }

  async function removeUser(m: Member) {
    if (!window.confirm(
      `Remove ${m.name}? If they have movement history they are deactivated and their PIN is cleared, so reports keep their name.`)) return;
    if (props.live) {
      let result = "";
      await run(async () => {
        const { c, businessId } = sb();
        result = await liveRemoveMember(c, businessId, m.id);
      }, `${m.name} removed.`);
      if (result === "deactivated") say(`${m.name} deactivated (history kept) and PIN cleared.`);
    } else {
      const hasHistory = state.movements.some((x) => x.userId === m.id);
      props.applyState({
        ...state,
        members: hasHistory
          ? state.members.map((x) => x.id === m.id ? { ...x, active: false, pin: "", hasPin: false } : x)
          : state.members.filter((x) => x.id !== m.id),
      });
      say(hasHistory ? `${m.name} deactivated (history kept).` : `${m.name} removed.`);
    }
  }

  return (
    <section className="panel" id="settings-people">
      <h2>People &amp; PINs</h2>
      <p className="muted">
        {props.live
          ? "One email login signs this device in; everyone else switches with a PIN — no Supabase account per tech. PINs are hashed in the database and verified server-side (5 wrong tries = 5-minute lock). Set a PIN for yourself too, then use Switch user / lock in the header."
          : "Demo roster with visible PINs. Live mode stores PINs hashed server-side; add/remove/PIN works the same way."}
      </p>
      <ul className="list">
        {state.members.map((m) => {
          const lastOwner = m.role === "owner" && m.active && owners.length <= 1;
          const isActor = m.id === props.user.id;
          const isDeviceLogin = !!props.liveCtx && m.id === props.liveCtx.member.id;
          return (
            <li key={m.id} className="person-row">
              <div className="row-between wrap">
                <span>
                  <input className="input slim person-name" defaultValue={m.name} aria-label={`Name for ${m.name}`}
                    onBlur={(e) => {
                      const name = e.target.value.trim();
                      if (name && name !== m.name) {
                        props.applyState({ ...state, members: state.members.map((x) => x.id === m.id ? { ...x, name } : x) });
                        say(`Renamed to ${name}.`);
                      } else {
                        e.target.value = m.name;
                      }
                    }} />
                  {!props.live && m.pin && <span className="muted"> · PIN {m.pin}</span>}
                  {props.live && <span className="muted"> · {m.hasPin ? "PIN set" : "no PIN"}</span>}
                  {m.userId && <span className="chip">email login</span>}
                  {isDeviceLogin && <span className="chip">this device</span>}
                  {!m.active && <span className="chip">inactive</span>}
                </span>
                <span className="row tight">
                  <select className="input slim" value={m.role} disabled={lastOwner || busy}
                    aria-label={`Role for ${m.name}`}
                    onChange={(e) => {
                      const role = e.target.value as Role;
                      if (role === "owner" && !actorIsOwner) { say("Only an owner can promote someone to owner."); return; }
                      props.applyState({ ...state, members: state.members.map((x) => x.id === m.id ? { ...x, role } : x) });
                      say(`${m.name} is now ${role}.`);
                    }}>
                    {(["owner", "admin", "parts", "tech"] as Role[]).map((r) => (
                      <option key={r} value={r} disabled={r === "owner" && !actorIsOwner}>{r}</option>
                    ))}
                  </select>
                  <button className="btn small" disabled={busy || lastOwner || isActor}
                    title={isActor ? "You cannot deactivate yourself" : undefined}
                    onClick={() => {
                      props.applyState({ ...state, members: state.members.map((x) => x.id === m.id ? { ...x, active: !x.active } : x) });
                      say(`${m.name} ${m.active ? "deactivated" : "reactivated"}.`);
                    }}>{m.active ? "Deactivate user" : "Reactivate user"}</button>
                  <button className="btn small ghost danger" disabled={busy || lastOwner || isActor || isDeviceLogin}
                    title={isDeviceLogin ? "This is the device email login" : isActor ? "You cannot remove yourself" : undefined}
                    onClick={() => void removeUser(m)}>Remove user</button>
                </span>
              </div>
              <div className="row tight person-pin">
                <input className="input slim" type="password" inputMode="numeric" autoComplete="off"
                  placeholder={m.hasPin || (!props.live && m.pin) ? "New PIN (4–8 digits)" : "Set PIN (4–8 digits)"}
                  value={pinInputs[m.id] ?? ""}
                  onChange={(e) => setPinInputs((v) => ({ ...v, [m.id]: e.target.value.replace(/[^0-9]/g, "").slice(0, 8) }))} />
                <button className="btn small" disabled={busy} onClick={() => void setPinFor(m)}>
                  {m.hasPin || (!props.live && m.pin) ? "Reset PIN" : "Set PIN"}
                </button>
                {(m.hasPin || (!props.live && m.pin)) && (
                  <button className="btn small ghost" disabled={busy} onClick={() => void clearPinFor(m)}>Clear PIN</button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <h3>Add a user</h3>
      <div className="grid">
        <label>Name<input className="input" placeholder="e.g. Alex" value={addForm.name}
          onChange={(e) => setAddForm({ ...addForm, name: e.target.value })} /></label>
        <label>Role
          <select className="input" value={addForm.role}
            onChange={(e) => setAddForm({ ...addForm, role: e.target.value as Role })}>
            {(["owner", "admin", "parts", "tech"] as Role[]).map((r) => (
              <option key={r} value={r} disabled={r === "owner" && !actorIsOwner}>{r}</option>
            ))}
          </select></label>
        <label>PIN (4–8 digits)
          <input className="input" type="password" inputMode="numeric" autoComplete="off"
            value={addForm.pin}
            onChange={(e) => setAddForm({ ...addForm, pin: e.target.value.replace(/[^0-9]/g, "").slice(0, 8) })} /></label>
      </div>
      <button className="btn primary" disabled={busy} onClick={() => void addUser()}>
        {busy ? "Adding user…" : "Add user with PIN"}
      </button>
      <p className="muted">
        The last active owner cannot be demoted, deactivated or removed, and
        only an owner can add/promote an owner or set an owner&apos;s PIN.
        {props.live && " Removing someone with movement history deactivates them and clears their PIN instead of deleting, so reports keep their name."}
      </p>
    </section>
  );
}


function ListManager(props: Shared & { listKey: ListKey }) {
  const { state, listKey, say } = props;
  const label = { categories: "Part categories", units: "Units", suppliers: "Suppliers", customers: "Customers" }[listKey];
  const [newName, setNewName] = useState("");
  const [rename, setRename] = useState<Record<string, string>>({});
  const [mergeTarget, setMergeTarget] = useState<Record<string, string>>({});

  const usage = (id: string): number => {
    if (listKey === "categories") return state.parts.filter((p) => p.categoryId === id).length;
    if (listKey === "units") return state.parts.filter((p) => p.unitId === id).length;
    if (listKey === "suppliers") return state.parts.filter((p) => p.supplierId === id).length;
    return state.jobs.filter((j) => j.customerId === id).length;
  };
  /** Repoint everything using fromId to toId, then drop fromId. */
  const mergeInto = (fromId: string, toId: string, verb: string) => {
    const from = state[listKey].find((o) => o.id === fromId);
    const to = state[listKey].find((o) => o.id === toId);
    if (!from || !to) return;
    const next: AppState = {
      ...state,
      parts: state.parts.map((p) => ({
        ...p,
        categoryId: listKey === "categories" && p.categoryId === fromId ? toId : p.categoryId,
        unitId: listKey === "units" && p.unitId === fromId ? toId : p.unitId,
        supplierId: listKey === "suppliers" && p.supplierId === fromId ? toId : p.supplierId,
      })),
      jobs: state.jobs.map((j) => listKey === "customers" && j.customerId === fromId ? { ...j, customerId: toId } : j),
      defaultCategoryId: listKey === "categories" && state.defaultCategoryId === fromId ? toId : state.defaultCategoryId,
      defaultUnitId: listKey === "units" && state.defaultUnitId === fromId ? toId : state.defaultUnitId,
      [listKey]: state[listKey].filter((o) => o.id !== fromId),
    };
    props.applyState(next);
    say(`${verb}: “${from.name}” → “${to.name}”.`);
  };

  return (
    <section className="panel">
      <h3>{label}</h3>
      <ul className="list">
        {state[listKey].map((o) => {
          const used = usage(o.id);
          const target = mergeTarget[o.id] ?? "";
          return (
            <li key={o.id}>
              <div className="row-between wrap">
                <span><strong>{o.name}</strong> <span className="muted">· used by {used}</span></span>
                <span className="row tight">
                  <input className="input slim" placeholder="Rename to" aria-label={`Rename ${o.name}`}
                    value={rename[o.id] ?? ""} onChange={(e) => setRename({ ...rename, [o.id]: e.target.value })} />
                  <button className="btn small" onClick={() => {
                    const name = (rename[o.id] ?? "").trim();
                    if (!name) { say("Type the new name first."); return; }
                    const clash = state[listKey].find((x) => x.id !== o.id && x.name.toLowerCase() === name.toLowerCase());
                    if (clash) { mergeInto(o.id, clash.id, "Merged (rename onto existing)"); return; }
                    props.applyState({
                      ...state,
                      [listKey]: state[listKey].map((x) => x.id === o.id ? { ...x, name } : x),
                    });
                    setRename({ ...rename, [o.id]: "" });
                    say(`Renamed to “${name}”.`);
                  }}>Save new name</button>
                </span>
              </div>
              <div className="row tight">
                <select className="input slim" value={target} aria-label={`Merge ${o.name} into`}
                  onChange={(e) => setMergeTarget({ ...mergeTarget, [o.id]: e.target.value })}>
                  <option value="">{used > 0 ? "Merge / replace with…" : "Merge into…"}</option>
                  {state[listKey].filter((x) => x.id !== o.id).map((x) => (
                    <option key={x.id} value={x.id}>{x.name}</option>
                  ))}
                </select>
                <button className="btn small" disabled={!target} onClick={() => mergeInto(o.id, target, "Merged")}>Merge into selected</button>
                <button className="btn small ghost danger" onClick={() => {
                  if (used > 0 && !target) {
                    say(`“${o.name}” is used by ${used} — pick a replacement above, then Delete entry.`);
                    return;
                  }
                  if (used > 0 && target) { mergeInto(o.id, target, "Deleted with replacement"); return; }
                  if (!window.confirm(`Delete “${o.name}” from ${label.toLowerCase()}?`)) return;
                  props.applyState({ ...state, [listKey]: state[listKey].filter((x) => x.id !== o.id) });
                  say(`Deleted “${o.name}”.`);
                }}>Delete entry</button>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="row">
        <input className="input" placeholder={`New ${label.toLowerCase().replace(/s$/, "")}`}
          value={newName} onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
        <button className="btn" onClick={add}>Add to list</button>
      </div>
    </section>
  );
  function add() {
    const name = newName.trim();
    if (!name) return;
    if (state[listKey].some((o) => o.name.toLowerCase() === name.toLowerCase())) {
      say("Already in the list."); return;
    }
    props.applyState({ ...state, [listKey]: [...state[listKey], { id: uid(listKey.slice(0, 3)), name }] });
    setNewName("");
    say(`Added “${name}”.`);
  }
}

// ============================================================ Tech view
function TechShell(props: Shared & { screen: Screen; setScreen: (s: Screen) => void; move: MoveProps }) {
  const { screen, setScreen, can } = props;
  const active: Screen = screen === "move" || screen === "jobs" ? screen : "find";
  return (
    <div className="tech-layout">
      <main className="content tech-content">
        {active === "find" && <TechFind {...props} />}
        {active === "move" && (
          <>
            <h1>{props.move.moveType === "return" ? "Return part to stock" : "Move a part"}</h1>
            <MoveForm {...props} move={props.move} tech />
          </>
        )}
        {active === "jobs" && <TechJobs {...props} />}
      </main>
      <nav className={can("receive") ? "bottom-nav" : "bottom-nav three"} aria-label="Tech">
        <button className={active === "find" ? "bottom-link active" : "bottom-link"} onClick={() => setScreen("find")}>
          <span aria-hidden>⌕</span>Find
        </button>
        <button className={active === "move" ? "bottom-link active" : "bottom-link"} onClick={() => setScreen("move")}>
          <span aria-hidden>⇄</span>Move parts
        </button>
        <button className={active === "jobs" ? "bottom-link active" : "bottom-link"} onClick={() => setScreen("jobs")}>
          <span aria-hidden>▤</span>Jobs
        </button>
        {can("receive") && (
          <button className="bottom-link" onClick={() => props.startMove("check_in")}>
            <span aria-hidden>↓</span>Receive
          </button>
        )}
      </nav>
    </div>
  );
}

function TechFind(props: Shared) {
  const { state, can } = props;
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const activeParts = state.parts.filter((p) => !p.archived);
  const results = (q
    ? activeParts.filter((p) => `${p.partNumber} ${p.barcode} ${p.description}`.toLowerCase().includes(q))
    : [...activeParts].sort((a, b) => a.partNumber.localeCompare(b.partNumber))
  ).slice(0, 30);
  return (
    <>
      <h1>Find a part</h1>
      <p className="muted">Search below, or tap <strong>Scan</strong> beside the search: a part barcode opens the part, a location label (LOC:) shows what&apos;s in that bin, a job label (JOB:) opens the job.</p>
      <span className="scan-field">
        <input className="input huge-input grow" placeholder="Search or scan part…"
          aria-label="Search parts"
          value={search} onChange={(e) => setSearch(e.target.value)} autoComplete="off" />
        <ScanFieldButton openScanner={props.openScanner}
          title="Scan a part barcode" ariaLabel="Scan part barcode"
          onCode={props.handleScannedCode} />
      </span>
      {!q && <p className="muted">Or tap a part below. Locations show where it actually is.</p>}
      <div className="tech-cards">
        {results.map((p) => {
          const places = state.stock.filter((s) => s.partId === p.id && s.qty !== 0);
          const have = onHand(state, p.id);
          return (
            <article key={p.id} className="tech-card">
              <button className="tech-card-main" onClick={() => props.setDetailPartId(p.id)}>
                <strong>{p.partNumber}</strong>
                <span>{p.description}</span>
                <span className={have <= p.reorderPoint ? "low" : "muted"}>
                  {qtyFmt(have)} {props.nameOf(state.units, p.unitId)} on hand
                  {have <= p.reorderPoint ? " · low" : ""}
                </span>
                <span className="chip-row">
                  {places.length === 0
                    ? <span className="chip empty">No stock location</span>
                    : places.map((s) => (
                      <span key={s.locationId} className="chip big-chip">
                        {props.locCode(s.locationId)} · {qtyFmt(s.qty)}
                      </span>
                    ))}
                </span>
              </button>
              <div className="tech-actions">
                {can("issue") && (
                  <button className="btn primary" onClick={() => props.startMove("issue", p.id, places[0]?.locationId ?? "")}>
                    Issue
                  </button>
                )}
                {can("transfer") && (
                  <button className="btn" onClick={() => props.startMove("transfer", p.id, places[0]?.locationId ?? "")}>
                    Transfer
                  </button>
                )}
              </div>
            </article>
          );
        })}
        {results.length === 0 && (
          <p className="notice">No part matches “{search}”. Tap Scan beside the search, or ask Parts/Admin to add it.</p>
        )}
      </div>
    </>
  );
}

/**
 * Parts still out on a job (issued minus returned), each with its own
 * Return button. This is where returns start: from the job, against a
 * part that was actually issued to it, capped at what's still out.
 * There is deliberately no free-standing "return any part" entry point.
 */
function OutstandingReturns(props: Shared & { job: Job }) {
  const { state, can, job } = props;
  const lines = outstandingOnJob(state, job.id);
  if (lines.length === 0) {
    return <p className="muted small">Nothing still out on this job — no parts to return.</p>;
  }
  return (
    <div className="outstanding">
      <span className="muted small">Still out on this job:</span>
      {lines.map((l) => {
        const part = state.parts.find((x) => x.id === l.partId);
        if (!part) return null;
        return (
          <div key={l.partId} className="row-between wrap">
            <span>
              <strong>{qtyFmt(l.outstanding)} × {part.partNumber}</strong>
              {part.archived && <> <span className="chip archived-chip">Archived</span></>}{" "}
              <span className="muted">{part.description}</span>
            </span>
            {can("issue") && (
              <button className="btn small" onClick={() =>
                props.startMove("return", part.id, "", job.id, l.lastIssueFromLocationId ?? "")}>
                Return to stock
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function TechJobs(props: Shared) {
  const { state, can } = props;
  const [labelJobId, setLabelJobId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const term = search.trim().replace(/^JOB:/i, "").trim();
  const q = term.toLowerCase();
  const matches = (j: Job) => !q
    || `${j.number} ${props.nameOf(state.customers, j.customerId)} ${j.note}`.toLowerCase().includes(q);
  const open = state.jobs.filter((j) => j.status === "open" && matches(j));
  const finishedAll = state.jobs.filter((j) => j.status === "done" && matches(j));
  const finished = finishedAll.slice(0, 10);
  const noMatch = !!q && open.length === 0 && finishedAll.length === 0;
  // Scan beside the job search: a known job code searches for it; an
  // unknown JOB: label (or bare paperwork code — this is the Jobs
  // screen) offers to create it, since job codes can't all be planned.
  const onScanJobSearch = (code: string) => {
    const scanned = parseScannedCode(props.stateRef.current, code);
    const wrong = wrongCodeMessage(scanned, "job",
      "use the Scan button beside the part search on the Find screen.");
    if (wrong) { props.say(wrong); return; }
    if (scanned.kind === "job") {
      setSearch(scanned.job.number);
      props.say(`Job ${scanned.job.number}${scanned.job.status === "done" ? " (finished)" : ""}.`);
      return;
    }
    if (scanned.kind === "ambiguous") { props.say(unroutableMessage(scanned) ?? ""); return; }
    const value = scanned.kind === "missing" ? scanned.value : code.trim();
    setSearch(value);
    props.say(can("create_jobs")
      ? `No job found for "${value}" — tap Create new job below the search to add it.`
      : `Job ${value} isn't in the system yet, and your role can't create jobs — ask Admin to allow "Create new jobs" for your role.`);
  };
  return (
    <>
      <h1>Open jobs</h1>
      <span className="scan-field">
        <input className="input huge-input grow" placeholder="Search or scan job…"
          aria-label="Search jobs" maxLength={64}
          value={search} onChange={(e) => setSearch(e.target.value)} autoComplete="off" />
        <ScanFieldButton openScanner={props.openScanner}
          title="Scan the code on the job" ariaLabel="Scan job code"
          onCode={onScanJobSearch} />
      </span>
      {noMatch && (
        <JobSearchNoMatch term={term} canCreate={can("create_jobs")} big
          onClear={() => setSearch("")}
          onCreate={() => props.requestCreateJob(term, (job) => {
            setSearch(job.number);
            props.setDetailJobId(job.id);
          })} />
      )}
      {can("create_jobs") && <AddJob {...props} tech />}
      {open.length === 0 && !noMatch && (
        <p className="muted">
          {q ? `No open jobs match “${term}”${finishedAll.length ? " — finished matches are below." : "."}` : "No open jobs."}
        </p>
      )}
      <div className="tech-cards">
        {open.map((job) => {
          const lines = state.jobLines.filter((l) => l.jobId === job.id);
          return (
            <article key={job.id} className="tech-card">
              <div className="tech-card-main static">
                <strong>{job.number}</strong>
                <span>{props.nameOf(state.customers, job.customerId)} · {job.note}{job.createdByName ? ` · created by ${job.createdByName}` : ""}</span>
                {lines.length > 0 && (
                  <span className="muted">
                    Planned: {lines.map((l) =>
                      `${qtyFmt(l.qtyPlanned)} × ${state.parts.find((p) => p.id === l.partId)?.partNumber ?? "?"}`,
                    ).join(", ")}
                  </span>
                )}
              </div>
              <OutstandingReturns {...props} job={job} />
              <div className="tech-actions">
                {can("issue") && (
                  <button className="btn primary" onClick={() => props.startMove("issue", "", "", job.id)}>
                    Issue part to {job.number}
                  </button>
                )}
                {can("close_jobs") && (
                  <button className="btn" onClick={() => void props.setJobStatus(job, "done")}>
                    Mark job finished
                  </button>
                )}
                <button className="btn ghost" onClick={() => setLabelJobId(labelJobId === job.id ? null : job.id)}>
                  {labelJobId === job.id ? "Hide job label" : "Job QR label"}
                </button>
              </div>
              {labelJobId === job.id && (
                <JobLabel job={job} customerName={props.nameOf(state.customers, job.customerId)} />
              )}
            </article>
          );
        })}
      </div>
      {finished.length > 0 && (
        <>
          <h2>Recently finished</h2>
          <div className="tech-cards">
            {finished.map((job) => (
              <article key={job.id} className="tech-card">
                <div className="tech-card-main static">
                  <strong>{job.number}</strong>
                  <span>{props.nameOf(state.customers, job.customerId)} · {job.note}</span>
                  <span className="muted">
                    Finished{job.closedByName ? ` by ${job.closedByName}` : ""}
                    {job.closedAt ? ` · ${new Date(job.closedAt).toLocaleString()}` : ""}
                  </span>
                </div>
                <OutstandingReturns {...props} job={job} />
                {can("close_jobs") && (
                  <div className="tech-actions">
                    <button className="btn" onClick={() => void props.setJobStatus(job, "open")}>
                      Reopen job
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </>
  );
}

// ============================================================ Move form
function MoveForm(props: Shared & { move: MoveProps; tech: boolean }) {
  const { state, can, move, tech } = props;
  const [busy, setBusy] = useState(false);
  const types: [MovementType, string, boolean][] = [
    ["issue", "Issue part to job", can("issue")],
    ["transfer", "Transfer part", can("transfer")],
    // Techs get no Return tab: returns start from the job (Jobs screen).
    // Admin keeps the tab, but it is job-first and capped the same way.
    ["return", "Return part to stock", !tech && can("issue")],
    ["check_in", "Receive into stock", can("receive")],
    ["count", "Count stock", can("count")],
  ];
  const visible = types.filter(([, , ok]) => ok);
  const part = state.parts.find((p) => p.id === move.movePartId);
  const places = part ? state.stock.filter((s) => s.partId === part.id) : [];
  const needsFrom = move.moveType === "issue" || move.moveType === "transfer";
  const needsTo = move.moveType !== "issue";
  const isReturn = move.moveType === "return";
  const returnJob = isReturn ? state.jobs.find((j) => j.id === move.moveJobId) : undefined;
  const returnLines = isReturn && move.moveJobId ? outstandingOnJob(state, move.moveJobId) : [];
  const returnOutstanding = isReturn && move.moveJobId && move.movePartId
    ? outstandingQty(state, move.moveJobId, move.movePartId) : 0;

  // Scan-driven move: each field has its own Scan button beside it —
  // part, job, take-from, put-into — and that button only fills its
  // field. A code of the wrong kind is pointed at the right field's
  // Scan button, never silently filled into the wrong field. Fields
  // can be scanned in any order; list pickers remain the alternative.
  const moveRef = useRef(move);
  moveRef.current = move;
  const scanCtxRef = useRef({
    state: props.state, say: props.say,
    canCreateJobs: props.can("create_jobs"), requestCreateJob: props.requestCreateJob,
    canEditParts: props.can("edit_parts"), setDetailPartId: props.setDetailPartId,
  });
  scanCtxRef.current = {
    state: props.state, say: props.say,
    canCreateJobs: props.can("create_jobs"), requestCreateJob: props.requestCreateJob,
    canEditParts: props.can("edit_parts"), setDetailPartId: props.setDetailPartId,
  };
  const [scanStatus, setScanStatus] = useState("");
  type MoveScanField = "part" | "job" | "from" | "to";
  const handleMoveScan = (code: string, expected: MoveScanField) => {
      const { state: s, say, canCreateJobs, requestCreateJob, canEditParts, setDetailPartId } = scanCtxRef.current;
      const mv = moveRef.current;
      const type = mv.moveType;
      const note = (msg: string) => { setScanStatus(msg); say(msg); };
      let scanned = parseScannedCode(s, code);
      // A bare unknown code scanned with the Job field's button is a job
      // code off the paperwork — treat it like a JOB: label.
      if (scanned.kind === "unknown" && expected === "job") {
        scanned = { kind: "missing", prefix: "JOB", value: code.trim(), raw: code.trim() };
      }
      const expectedKind = expected === "from" || expected === "to" ? "location" : expected;
      const hint = expected === "part"
        ? "use the Scan button beside the Part field for a part barcode."
        : expected === "job"
          ? "use the Scan button beside the Job field for a job label."
          : expected === "from"
            ? "use the Scan button beside Take part from for a location label."
            : "use the Scan button beside the destination location field for a location label.";
      const wrong = wrongCodeMessage(scanned, expectedKind, hint);
      if (wrong) { note(wrong); return; }
      if (scanned.kind === "unknown" && expectedKind === "location") {
        note(`Location ${code.trim()} isn't in the system — check the label, or pick the location from the list.`);
        return;
      }
      // Scan-to-create in the move form: an unknown JOB: code while
      // issuing offers to create that job and fill this form's job
      // field. A return can't go to a brand-new job (nothing was
      // issued to it), and other moves don't need a job.
      if (scanned.kind === "missing" && scanned.prefix === "JOB") {
        if (type === "return") {
          note(`Job ${scanned.value} isn't in the system, so nothing was issued to it — a return must come off the job the part was issued to.`);
        } else if (type !== "issue") {
          note(`That's job ${scanned.value} — this move doesn't need a job. Scan the part or a location label.`);
        } else if (!canCreateJobs) {
          note(`Job ${scanned.value} isn't in the system yet, and your role can't create jobs — ask Admin to allow "Create new jobs" for your role.`);
        } else {
          note(`Job ${scanned.value} isn't in the system yet — create it to issue to it.`);
          requestCreateJob(scanned.value, (job) => {
            mv.setMoveJobId(job.id);
            setScanStatus(`Job set to ${job.number}.`);
          });
        }
        return;
      }
      const problem = unroutableMessage(scanned);
      if (problem) { note(problem); return; }

      if (scanned.kind === "location") {
        const loc = scanned.location;
        const partHere = mv.movePartId
          ? s.stock.find((x) => x.partId === mv.movePartId && x.locationId === loc.id)?.qty ?? 0
          : null;
        const partName = s.parts.find((x) => x.id === mv.movePartId)?.partNumber;
        if (expected === "from") {
          if (type === "transfer" && loc.id === mv.moveTo) {
            note(`${loc.code} is already the destination — both ends of a transfer can't be the same location.`);
            return;
          }
          const replaced = mv.moveFrom && mv.moveFrom !== loc.id;
          mv.setMoveFrom(loc.id);
          note(partHere === 0
            ? `Take-from set to ${loc.code} — careful, no ${partName} in stock there. Scan another location or pick from the list.`
            : `Take-from ${replaced ? "changed to" : "set to"} ${loc.code}${partHere !== null ? ` (${qtyFmt(partHere)} here)` : ""}.`);
        } else {
          // Destination: transfer move-to, or receive/return/count put-into.
          if (type === "transfer" && loc.id === mv.moveFrom) {
            note(`${loc.code} is already the take-from location — scan the destination location.`);
            return;
          }
          const replaced = mv.moveTo && mv.moveTo !== loc.id;
          mv.setMoveTo(loc.id);
          if (type === "count" && partHere !== null) mv.setMoveQty(partHere);
          note(`${type === "count" ? "Counting at" : type === "transfer" ? "Move-to" : "Put-into"} ${replaced ? "changed to" : "set to"} ${loc.code}` +
            (type === "count" && partHere !== null ? ` — ${qtyFmt(partHere)} on hand there now, adjust if your count differs.` : "."));
        }
        return;
      }

      if (scanned.kind === "job") {
        const job = scanned.job;
        if (type !== "issue" && type !== "return") {
          note(`That's job ${job.number} — this move doesn't need a job. Scan the part or a location label.`);
          return;
        }
        if (type === "issue" && job.status === "done") {
          note(`Job ${job.number} is finished — parts can't be issued to it. Reopen it first, or scan another job.`);
          return;
        }
        const replaced = mv.moveJobId && mv.moveJobId !== job.id;
        mv.setMoveJobId(job.id);
        if (type === "return" && mv.movePartId) {
          const line = outstandingOnJob(s, job.id).find((l) => l.partId === mv.movePartId);
          if (!line) {
            const partName = s.parts.find((x) => x.id === mv.movePartId)?.partNumber;
            mv.setMovePartId(""); mv.setMoveQty(1);
            note(`Job set to ${job.number}, but ${partName} wasn't issued to it — scan a part that's still out on this job.`);
            return;
          }
          if (!mv.moveTo && line.lastIssueFromLocationId) mv.setMoveTo(line.lastIssueFromLocationId);
          note(`Job ${replaced ? "changed to" : "set to"} ${job.number} — ${qtyFmt(line.outstanding)} of this part still out on it.`);
          return;
        }
        note(`Job ${replaced ? "changed to" : "set to"} ${job.number}.`);
        return;
      }

      if (scanned.kind === "part") {
        const found = scanned.part;
        if (found.archived && type !== "return") {
          if (canEditParts) {
            note(`${found.partNumber} is archived — opening it so you can reactivate it.`);
            setDetailPartId(found.id);
          } else {
            note(`${found.partNumber} is archived — ask Admin/Parts to reactivate it if you need it.`);
          }
          return;
        }
        if (type === "return") {
          const jobId = mv.moveJobId;
          if (!jobId) {
            note("Scan the job first with the Scan button beside the Job field (or pick the job) — a return comes off the job the part was issued to.");
            return;
          }
          const line = outstandingOnJob(s, jobId).find((l) => l.partId === found.id);
          if (!line) {
            const job = s.jobs.find((j) => j.id === jobId);
            note(`${found.partNumber} wasn't issued to job ${job?.number ?? "?"} (or it's already been returned), so it can't be returned from that job.`);
            return;
          }
          mv.setMovePartId(found.id);
          if (!mv.moveTo && line.lastIssueFromLocationId) mv.setMoveTo(line.lastIssueFromLocationId);
          note(`Part set to ${found.partNumber} — ${qtyFmt(line.outstanding)} still out on this job.`);
          return;
        }
        mv.setMovePartId(found.id);
        if ((type === "issue" || type === "transfer") && !mv.moveFrom) {
          const first = s.stock.find((x) => x.partId === found.id && x.qty > 0);
          if (first) {
            mv.setMoveFrom(first.locationId);
            note(`Part set to ${found.partNumber} — taking from ${s.locations.find((l) => l.id === first.locationId)?.code ?? "?"} (scan a location label beside Take part from to change it).`);
            return;
          }
          note(`Part set to ${found.partNumber} — no stock anywhere. Scan a location label or pick one from the list.`);
          return;
        }
        if ((type === "issue" || type === "transfer") && mv.moveFrom) {
          const here = s.stock.find((x) => x.partId === found.id && x.locationId === mv.moveFrom)?.qty ?? 0;
          const fromCode = s.locations.find((l) => l.id === mv.moveFrom)?.code ?? "?";
          note(here === 0
            ? `Part set to ${found.partNumber} — careful, none in stock at ${fromCode}. Scan another location or pick from the list.`
            : `Part set to ${found.partNumber} — ${qtyFmt(here)} at ${fromCode}.`);
          return;
        }
        if (type === "count" && mv.moveTo) {
          const here = s.stock.find((x) => x.partId === found.id && x.locationId === mv.moveTo)?.qty ?? 0;
          mv.setMoveQty(here);
          note(`Part set to ${found.partNumber} — ${qtyFmt(here)} on hand at the counted location now.`);
          return;
        }
        note(`Part set to ${found.partNumber} — ${qtyFmt(onHand(s, found.id))} on hand.`);
        return;
      }

      note(`Barcode ${code.trim()} isn't in the system yet — ask Parts/Admin to add it.`);
  };
  // Keep the selected type legal for this role (e.g. tech landing on count).
  useEffect(() => {
    const returnFromJob = move.moveType === "return" && can("issue");
    if (visible.length && !returnFromJob && !visible.some(([t]) => t === move.moveType)) {
      move.setMoveType(visible[0][0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.user.role]);

  // Scan progress: what's filled, what's still needed, in plain words.
  const job = state.jobs.find((j) => j.id === move.moveJobId);
  const checklist: { label: string; done: boolean }[] = [
    { label: part ? `Part ${part.partNumber}` : "Part", done: !!part },
    ...(needsFrom ? [{ label: move.moveFrom ? `From ${props.locCode(move.moveFrom)}` : "From location", done: !!move.moveFrom }] : []),
    ...(needsTo ? [{ label: move.moveTo ? `${move.moveType === "count" ? "At" : "To"} ${props.locCode(move.moveTo)}` : move.moveType === "count" ? "Counted location" : "To location", done: !!move.moveTo }] : []),
    ...((move.moveType === "issue" || isReturn)
      ? [{ label: job ? `Job ${job.number}` : "Job", done: !!job }] : []),
  ];
  const nextNeeded = checklist.find((c) => !c.done)?.label;

  return (
    <section className="panel move-panel">
      <div className="move-types" role="tablist" aria-label="Movement type">
        {visible.map(([t, label]) => (
          <button key={t} className={move.moveType === t ? "btn primary" : "btn"}
            onClick={() => { move.setMoveType(t); setScanStatus(""); }}>{label}</button>
        ))}
      </div>
      {visible.length === 0 && <p className="notice">Your role cannot record movements. Ask Admin to check the permission matrix.</p>}

      {(move.moveType === "issue" || isReturn) && (
        <label className="field">{isReturn ? "Job this part was issued to" : "Job"}
          <span className="scan-field">
          <select className="input big-input grow" value={move.moveJobId} onChange={(e) => {
            const jobId = e.target.value;
            move.setMoveJobId(jobId);
            if (isReturn) {
              // A part picked for one job can't be returned from another.
              const line = jobId
                ? outstandingOnJob(state, jobId).find((l) => l.partId === move.movePartId)
                : undefined;
              if (!line) { move.setMovePartId(""); move.setMoveTo(""); }
              else if (line.lastIssueFromLocationId) move.setMoveTo(line.lastIssueFromLocationId);
              move.setMoveQty(1);
            }
          }}>
            <option value="">{isReturn ? "Choose the job first…" : "Choose a job…"}</option>
            {state.jobs
              .filter((j) => isReturn || j.status === "open")
              .map((j) => (
                <option key={j.id} value={j.id}>
                  {j.number} — {props.nameOf(state.customers, j.customerId)} {j.note}
                  {j.status === "done" ? " (finished)" : ""}
                </option>
              ))}
          </select>
          <ScanFieldButton openScanner={props.openScanner}
            title="Scan the code on the job" ariaLabel="Scan job code"
            onCode={(code) => handleMoveScan(code, "job")} />
          </span>
          {isReturn ? (
            <span className="muted small">
              Returns only reverse parts issued to this job — you can&apos;t return
              more than is still out on it. Adding new stock? Use Receive into stock.
            </span>
          ) : can("create_jobs") ? (
            <span className="muted small">
              Job not listed? Tap <strong>Scan</strong> beside this field and scan the
              code on the job — if it isn&apos;t in the system yet, you can create it on the spot.
            </span>
          ) : null}
        </label>
      )}

      {/* div, not label: a <label> around the picker re-focuses the
          search input when a result is tapped (label activation),
          which reopened the result list right after selecting. */}
      <div className="field"><span>{isReturn ? "Part still out on this job" : "Part"}</span>
        <PartPicker state={state} value={move.movePartId} big={tech}
          openScanner={props.openScanner}
          onScanCode={(code) => handleMoveScan(code, "part")}
          restrictPartIds={isReturn ? returnLines.map((l) => l.partId) : null}
          placeholder={isReturn && !move.moveJobId
            ? "Pick the job first…"
            : isReturn ? "Search or scan a part still out on this job…" : undefined}
          emptyText={isReturn
            ? (move.moveJobId
              ? "Nothing is still out on this job, so nothing can be returned from it."
              : "Pick the job first — returns come off a job.")
            : undefined}
          onChange={(id) => {
            move.setMovePartId(id);
            if (isReturn) {
              const line = returnLines.find((l) => l.partId === id);
              if (line?.lastIssueFromLocationId) move.setMoveTo(line.lastIssueFromLocationId);
              move.setMoveQty(1);
              return;
            }
            const first = state.stock.find((s) => s.partId === id && s.qty > 0);
            if (first && needsFrom) move.setMoveFrom(first.locationId);
          }} />
      </div>
      {isReturn && part && returnJob && (
        <p className="muted">
          {qtyFmt(returnOutstanding)} × {part.partNumber} still out on job {returnJob.number}
          {" "}— you can return up to {qtyFmt(returnOutstanding)}.
        </p>
      )}
      <div className="scan-progress" role="status">
        <span className="chip-row">
          {checklist.map((c) => (
            <span key={c.label} className={c.done ? "chip done-chip" : "chip empty"}>
              {c.done ? "✓ " : ""}{c.label}
            </span>
          ))}
        </span>
        <span className="muted small">
          {scanStatus || (nextNeeded
            ? `Tap Scan beside the ${nextNeeded.toLowerCase()} field, or pick it from the list. Fields can be filled in any order.`
            : "Everything's filled in — check the quantity, then confirm below.")}
        </span>
      </div>
      {part && (
        <p className="muted">
          {part.description} · {qtyFmt(onHand(state, part.id))} {props.nameOf(state.units, part.unitId)} on hand
          {places.filter((s) => s.qty !== 0).map((s) => (
            <span key={s.locationId} className="chip">{props.locCode(s.locationId)} · {qtyFmt(s.qty)}</span>
          ))}
        </p>
      )}

      <div className="field">
        <span>{move.moveType === "count" ? "How many did you count here?" : "How many parts?"}</span>
        <div className="qty-stepper">
          <button className="btn qty-btn" aria-label="Decrease quantity"
            onClick={() => move.setMoveQty(Math.max(1, move.moveQty - 1))}>−</button>
          <input className="input qty-input" type="number" min="0" inputMode="decimal" value={move.moveQty}
            onChange={(e) => move.setMoveQty(Number(e.target.value))} />
          <button className="btn qty-btn" aria-label="Increase quantity"
            onClick={() => move.setMoveQty(
              isReturn && returnOutstanding > 0
                ? Math.min(returnOutstanding, move.moveQty + 1)
                : move.moveQty + 1)}>+</button>
        </div>
      </div>

      {needsFrom && (
        <label className="field">Take part from
          <span className="scan-field">
            <select className="input big-input grow" value={move.moveFrom} onChange={(e) => move.setMoveFrom(e.target.value)}>
              <option value="">Choose or scan the location it is in now…</option>
              {state.locations.map((l) => {
                const qty = part ? state.stock.find((s) => s.partId === part.id && s.locationId === l.id)?.qty ?? 0 : null;
                return <option key={l.id} value={l.id}>{l.code} — {l.name}{qty !== null ? ` (${qtyFmt(qty)} here)` : ""}</option>;
              })}
            </select>
            <ScanFieldButton openScanner={props.openScanner}
              title="Scan take-from location label" ariaLabel="Scan take-from location label"
              onCode={(code) => handleMoveScan(code, "from")} />
          </span>
        </label>
      )}
      {needsTo && (
        <label className="field">{move.moveType === "transfer" ? "Move part to" : move.moveType === "count" ? "Location you counted" : isReturn ? "Put part back into" : "Put part into"}
          <span className="scan-field">
            <select className="input big-input grow" value={move.moveTo} onChange={(e) => move.setMoveTo(e.target.value)}>
              <option value="">Choose or scan the location…</option>
              {state.locations.map((l) => (
                <option key={l.id} value={l.id}>{l.code} — {l.name}</option>
              ))}
            </select>
            <ScanFieldButton openScanner={props.openScanner}
              title="Scan destination location label" ariaLabel="Scan destination location label"
              onCode={(code) => handleMoveScan(code, "to")} />
          </span>
        </label>
      )}
      <button className="btn primary huge" disabled={busy || visible.length === 0} onClick={() => {
        setBusy(true);
        void move.doMovement().finally(() => setBusy(false));
      }}>
        {busy ? "Saving…" : MOVEMENT_BUTTON[move.moveType]}
      </button>
      <p className="muted small">
        Saved under {props.user.name}. If someone took the last one first, you&apos;ll see exactly how many are left.
      </p>
    </section>
  );
}

/**
 * Searchable part picker — a 200-part <select> is unusable on a phone.
 * Selecting a part (tap or scan) closes the list immediately and shows
 * the selected part as a chip with Change/Clear, so the rest of the
 * form isn't buried under a stale result list. The list also closes
 * on outside tap and Esc. Item taps use onMouseDown preventDefault so
 * focus never bounces back into the search input (whose onFocus would
 * reopen the list — the bug when this sat inside a <label>).
 */
function PartPicker({ state, value, onChange, placeholder, big, restrictPartIds, emptyText, openScanner, onScanCode }: {
  state: AppState; value: string; onChange: (id: string) => void;
  placeholder?: string; big?: boolean;
  /** When set, only these parts can be picked (returns: still out on job). */
  restrictPartIds?: string[] | null;
  emptyText?: string;
  /** Scan button beside the search field, scoped to this picker. */
  openScanner?: Shared["openScanner"];
  onScanCode?: (code: string) => void;
}) {
  const selected = state.parts.find((p) => p.id === value);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  // Archived parts are never pickable — except on a return, where the
  // restricted list is parts still out on the job and must come back.
  const pool = restrictPartIds
    ? state.parts.filter((p) => restrictPartIds.includes(p.id))
    : state.parts.filter((p) => !p.archived);
  const results = (q
    ? pool.filter((p) => `${p.partNumber} ${p.barcode} ${p.description}`.toLowerCase().includes(q))
    : pool
  ).slice(0, 12);

  const close = () => { setOpen(false); setQuery(""); };
  const pick = (id: string) => {
    onChange(id);
    close();
    inputRef.current?.blur();
  };

  // Close on outside tap / Esc while the list is open.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open ]);

  // Opening via Change focuses the search so typing filters at once.
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const scanButton = openScanner && onScanCode && (
    <ScanFieldButton openScanner={openScanner}
      title="Scan a part barcode" ariaLabel="Scan part barcode"
      onCode={(code) => { close(); onScanCode(code); }} />
  );

  return (
    <span className="picker" ref={rootRef}>
      {selected && !open ? (
        <span className="scan-field">
          <span className={`picker-selected grow${big ? " big" : ""}`} role="status">
            <strong>{selected.partNumber}</strong>
            <span className="muted"> {selected.description}</span>
            <span className="picker-selected-actions">
              <button type="button" className="btn small"
                onClick={() => { setQuery(""); setOpen(true); }}>Change</button>
              <button type="button" className="btn small ghost" aria-label="Clear selected part"
                onClick={() => pick("")}>Clear ✕</button>
            </span>
          </span>
          {scanButton}
        </span>
      ) : (
        <span className="scan-field">
          <input
            ref={inputRef}
            className={`input grow ${big ? "huge-input" : ""}`}
            placeholder={selected
              ? `${selected.partNumber} — ${selected.description}`
              : (placeholder ?? "Search or scan part…")}
            aria-label="Search parts"
            value={open ? query : ""}
            onFocus={() => { setOpen(true); setQuery(""); }}
            onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
            autoComplete="off"
          />
          {scanButton}
        </span>
      )}
      {open && (
        <span className="picker-list">
          {results.map((p) => (
            <button key={p.id} type="button" className="picker-item"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(p.id)}>
              <strong>{p.partNumber}</strong> {p.description}
              <span className="muted"> · {qtyFmt(onHand(state, p.id))} on hand
                {state.stock.filter((s) => s.partId === p.id && s.qty !== 0)
                  .map((s) => ` · ${state.locations.find((l) => l.id === s.locationId)?.code ?? "?"} ${qtyFmt(s.qty)}`).join("")}
              </span>
            </button>
          ))}
          {results.length === 0 && <span className="picker-item muted">{emptyText ?? "No parts match — tap Scan beside the search instead."}</span>}
          <button type="button" className="picker-item muted"
            onMouseDown={(e) => e.preventDefault()}
            onClick={close}>Close</button>
        </span>
      )}
    </span>
  );
}

// ============================================================ Location / job detail (scan targets)
/** Opened by scanning a LOC: label (or bare location code) from anywhere. */
function LocationDetail(props: Shared & { locationId: string; onClose: () => void }) {
  const { state, can } = props;
  const [showLabel, setShowLabel] = useState(false);
  const loc = state.locations.find((l) => l.id === props.locationId);
  if (!loc) {
    return (
      <div className="overlay" role="dialog" aria-label="Location">
        <div className="sheet">
          <p className="notice">That location no longer exists.</p>
          <button className="btn" onClick={props.onClose}>Close</button>
        </div>
      </div>
    );
  }
  const rows = state.stock.filter((x) => x.locationId === loc.id && x.qty !== 0);
  const units = rows.reduce((a, x) => a + x.qty, 0);
  return (
    <div className="overlay" role="dialog" aria-label={`Location ${loc.code}`}>
      <div className="sheet wide">
        <div className="row-between wrap">
          <h2 className="no-margin">{loc.code}</h2>
          <button className="btn ghost" onClick={props.onClose}>Close ✕</button>
        </div>
        <p>{loc.name || "Location"} · <strong>{qtyFmt(units)}</strong> units · {rows.length} part{rows.length === 1 ? "" : "s"} stocked here</p>
        <div className="row">
          {can("receive") && (
            <button className="btn primary" onClick={() => props.startMove("check_in", "", "", "", loc.id)}>
              Receive part into {loc.code}
            </button>
          )}
          {can("count") && (
            <button className="btn" onClick={() => props.startMove("count", "", "", "", loc.id)}>
              Count stock here
            </button>
          )}
          <button className="btn ghost" onClick={() => setShowLabel(!showLabel)}>
            {showLabel ? "Hide QR label" : "Print QR label"}
          </button>
        </div>
        {showLabel && <LocationLabel location={loc} />}
        <h3>Stock in {loc.code}</h3>
        {rows.length === 0 ? <p className="muted">Empty — nothing stocked here right now.</p> : (
          <ul className="list">
            {rows.map((row) => {
              const part = state.parts.find((x) => x.id === row.partId);
              if (!part) return null;
              return (
                <li key={row.partId} className="row-between wrap">
                  <span>
                    <button className="linklike" onClick={() => { props.onClose(); props.setDetailPartId(part.id); }}>
                      <strong>{part.partNumber}</strong>
                    </button>{part.archived && <> <span className="chip archived-chip">Archived</span></>} {part.description} — <strong>{qtyFmt(row.qty)}</strong>
                  </span>
                  <span className="row tight">
                    {can("issue") && !part.archived && <button className="btn small primary" onClick={() => props.startMove("issue", part.id, loc.id)}>Issue to job</button>}
                    {can("transfer") && !part.archived && <button className="btn small" onClick={() => props.startMove("transfer", part.id, loc.id)}>Transfer part</button>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <p className="muted small">
          Tip: during a move, scanning this location&apos;s label fills the
          take-from / put-into field — you don&apos;t have to pick it from a list.
        </p>
      </div>
    </div>
  );
}

/** Opened by scanning a JOB: label (or bare job number) from anywhere. */
function JobDetail(props: Shared & { jobId: string; onClose: () => void }) {
  const { state, can } = props;
  const [showLabel, setShowLabel] = useState(false);
  const job = state.jobs.find((j) => j.id === props.jobId);
  if (!job) {
    return (
      <div className="overlay" role="dialog" aria-label="Job">
        <div className="sheet">
          <p className="notice">That job no longer exists.</p>
          <button className="btn" onClick={props.onClose}>Close</button>
        </div>
      </div>
    );
  }
  const lines = state.jobLines.filter((l) => l.jobId === job.id);
  return (
    <div className="overlay" role="dialog" aria-label={`Job ${job.number}`}>
      <div className="sheet wide">
        <div className="row-between wrap">
          <h2 className="no-margin">{job.number}</h2>
          <button className="btn ghost" onClick={props.onClose}>Close ✕</button>
        </div>
        <p>
          {props.nameOf(state.customers, job.customerId)}{job.note ? ` · ${job.note}` : ""}
          {" "}· {job.status === "done"
            ? `finished${job.closedByName ? ` by ${job.closedByName}` : ""}`
            : "open"}
        </p>
        {lines.length > 0 && (
          <>
            <h3>Planned material</h3>
            <ul className="list">
              {lines.map((l) => {
                const part = state.parts.find((x) => x.id === l.partId);
                return (
                  <li key={l.id}>
                    {qtyFmt(l.qtyPlanned)} × <strong>{part?.partNumber ?? "?"}</strong>{part?.archived && <> <span className="chip archived-chip">Archived</span></>} {part?.description}
                    {part && <span className="muted"> · {qtyFmt(onHand(state, part.id))} on hand</span>}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <h3>Return parts from this job</h3>
        <OutstandingReturns {...props} job={job} />
        <div className="row">
          {can("issue") && job.status === "open" && (
            <button className="btn primary" onClick={() => props.startMove("issue", "", "", job.id)}>
              Issue part to {job.number}
            </button>
          )}
          {can("close_jobs") && (
            <button className="btn" onClick={() => void props.setJobStatus(job, job.status === "open" ? "done" : "open")}>
              {job.status === "open" ? "Mark job finished" : "Reopen job"}
            </button>
          )}
          <button className="btn ghost" onClick={() => setShowLabel(!showLabel)}>
            {showLabel ? "Hide job label" : "Print job label"}
          </button>
        </div>
        {showLabel && <JobLabel job={job} customerName={props.nameOf(state.customers, job.customerId)} />}
      </div>
    </div>
  );
}

// ============================================================ Part detail
function PartDetail(props: Shared & { partId: string; onClose: () => void }) {
  const { state, can } = props;
  const [editing, setEditing] = useState(false);
  const part = state.parts.find((p) => p.id === props.partId);
  if (!part) {
    return (
      <div className="overlay" role="dialog" aria-label="Part">
        <div className="sheet">
          <p className="notice">That part no longer exists.</p>
          <button className="btn" onClick={props.onClose}>Close</button>
        </div>
      </div>
    );
  }
  const places = state.stock.filter((s) => s.partId === part.id);
  const history = state.movements.filter((m) => m.partId === part.id).slice(0, 12);
  return (
    <div className="overlay" role="dialog" aria-label={`Part ${part.partNumber}`}>
      <div className="sheet wide">
        <div className="row-between wrap">
          <h2 className="no-margin">{part.partNumber}</h2>
          <button className="btn ghost" onClick={props.onClose}>Close ✕</button>
        </div>
        <p>{part.description}{part.archived && <> <span className="chip archived-chip">Archived</span></>}</p>
        {part.archived && (
          <p className="notice">
            This part is archived (discontinued) — hidden from Find, the part
            pickers and reorder lists. Its stock and history are kept, and it
            can still be returned from a job it was issued to.
            {can("edit_parts") ? " Reactivate it below to use it again." : " Ask Admin/Parts to reactivate it if you need it."}
          </p>
        )}
        <p className="muted">
          {props.nameOf(state.categories, part.categoryId)} · {props.nameOf(state.suppliers, part.supplierId)}
          {part.barcode && <> · barcode {part.barcode}</>}
          {" "}· reorder at {qtyFmt(part.reorderPoint)}
          {part.leadTimeDays ? ` · lead time ${part.leadTimeDays} days` : ""}
          {can("see_costs") && <> · cost {money2(part.cost)}</>}
        </p>
        <p className="big-total">
          {qtyFmt(onHand(state, part.id))} {props.nameOf(state.units, part.unitId)} on hand
          {onHand(state, part.id) <= part.reorderPoint && <span className="low"> · low stock</span>}
        </p>

        <h3>Stock by location</h3>
        {places.filter((s) => s.qty !== 0).length === 0
          ? <p className="muted">No stock anywhere. Receive it into a location.</p>
          : (
            <ul className="list">
              {places.filter((s) => s.qty !== 0).map((s) => {
                const loc = state.locations.find((l) => l.id === s.locationId);
                return (
                  <li key={s.locationId} className="row-between wrap">
                    <span><strong>{loc?.code}</strong> {loc?.name} — <strong>{qtyFmt(s.qty)}</strong></span>
                    <span className="row tight">
                      {can("issue") && !part.archived && <button className="btn small primary" onClick={() => props.startMove("issue", part.id, s.locationId)}>Issue to job</button>}
                      {can("transfer") && !part.archived && <button className="btn small" onClick={() => props.startMove("transfer", part.id, s.locationId)}>Transfer part</button>}
                      {can("count") && !part.archived && <button className="btn small" onClick={() => props.startMove("count", part.id)}>Count stock</button>}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        <div className="row">
          {can("receive") && !part.archived && <button className="btn" onClick={() => props.startMove("check_in", part.id)}>Receive into stock</button>}
          <span className="muted small">Returning a part? Open its job under Jobs — returns come off that job.</span>
          {can("edit_parts") && (
            <button className="btn" onClick={() => setEditing(!editing)}>{editing ? "Close part editor" : "Edit part"}</button>
          )}
        </div>

        {editing && can("edit_parts") && (
          <PartForm {...props} editing={part} onDone={() => setEditing(false)} />
        )}

        {can("edit_parts") && (
          <section className="panel">
            <h3>{part.archived ? "Reactivate or delete this part" : "Archive or delete this part"}</h3>
            <p className="muted small">
              Archive a discontinued part to hide it from Find, pickers and
              reorder lists without losing stock or history. Delete is only
              for a part created by mistake and never used — no movements,
              not planned on any job, no stock on hand.
            </p>
            <PartArchiveDeleteActions {...props} part={part} />
          </section>
        )}

        <BinLabel part={part} locations={places.filter((s) => s.qty !== 0)
          .map((s) => state.locations.find((l) => l.id === s.locationId)).filter((l): l is Location => !!l)} />

        <h3>Recent movements for this part</h3>
        {history.length === 0 ? <p className="muted">No movements yet.</p> : (
          <ul className="list">
            {history.map((m) => (
              <li key={m.id}>
                <strong>{MOVEMENT_PAST[m.type]}</strong> {qtyFmt(m.qty)}
                {m.fromLocationId && <> from {props.locCode(m.fromLocationId)}</>}
                {m.toLocationId && <> to {props.locCode(m.toLocationId)}</>}
                {m.jobId && <> {m.type === "return" ? "from job" : "for"} {state.jobs.find((j) => j.id === m.jobId)?.number}</>}
                {" "}· {m.userName} · {new Date(m.createdAt).toLocaleString()}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Print only the label panel / sheet the button sits in. */
function printContainer(el: HTMLElement) {
  const box = el.closest(".label-panel, .print-sheet") ?? el.parentElement;
  if (!box) { window.print(); return; }
  box.classList.add("printing");
  const done = () => box.classList.remove("printing");
  window.addEventListener("afterprint", done, { once: true });
  window.print();
  window.setTimeout(done, 1000);
}

function QrCode({ payload, label }: { payload: string; label: string }) {
  const [cells, setCells] = useState<{ size: number; dark: boolean[] } | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { QRCodeWriter, BarcodeFormat } = await import("@zxing/library");
        const matrix = new QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, 0, 0, new Map());
        const size = matrix.getWidth();
        const dark: boolean[] = [];
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) dark.push(matrix.get(x, y));
        }
        if (!cancelled) setCells({ size, dark });
      } catch { /* label still prints with text */ }
    })();
    return () => { cancelled = true; };
  }, [payload]);
  if (!cells) return <div className="qr qr-pending" aria-hidden />;
  return (
    <svg className="qr" viewBox={`0 0 ${cells.size} ${cells.size}`} role="img" aria-label={label}>
      <rect width={cells.size} height={cells.size} fill="#fff" />
      {cells.dark.map((d, i) => d ? (
        <rect key={i} x={i % cells.size} y={Math.floor(i / cells.size)} width="1" height="1" fill="#000" />
      ) : null)}
    </svg>
  );
}

/** One printable QR label: code, big heading, detail lines, payload text. */
function PrintableLabel({ payload, heading, lines }: {
  payload: string; heading: string; lines: string[];
}) {
  return (
    <div className="print-label">
      <QrCode payload={payload} label={`QR code ${payload}`} />
      <div>
        <strong className="label-part">{heading}</strong>
        {lines.filter(Boolean).map((l, i) => <div key={i}>{l}</div>)}
        <div className="muted small">{payload}</div>
      </div>
    </div>
  );
}

/** Location QR label (LOC:<code>) — stick it on the bin/shelf/truck. */
function LocationLabel({ location }: { location: Location }) {
  return (
    <section className="panel label-panel">
      <div className="row-between">
        <h3 className="no-margin">Location label</h3>
        <button className="btn small" onClick={(e) => printContainer(e.currentTarget)}>Print label</button>
      </div>
      <PrintableLabel payload={locationPayload(location)} heading={location.code}
        lines={[location.name || "Location"]} />
      <p className="muted small">
        Stick it on the bin. Scanning it opens this location&apos;s stock, and
        during a move it fills the take-from / put-into location.
      </p>
    </section>
  );
}

/** Job QR label (JOB:<number>) — optional, for the RO paperwork / vehicle. */
function JobLabel({ job, customerName }: { job: Job; customerName: string }) {
  return (
    <section className="panel label-panel">
      <div className="row-between">
        <h3 className="no-margin">Job label</h3>
        <button className="btn small" onClick={(e) => printContainer(e.currentTarget)}>Print label</button>
      </div>
      <PrintableLabel payload={jobPayload(job)} heading={job.number}
        lines={[customerName, job.note, job.status === "done" ? "Finished" : "Open job"]} />
      <p className="muted small">
        Optional: stick it on the job paperwork. Scanning it opens this job,
        and during an issue/return it fills the job field.
      </p>
    </section>
  );
}

/**
 * Printable QR bin label for a part. Encodes PART:<part number> so the
 * scanner routes it as a part even if the number resembles a location
 * or job code. Older labels encoding the bare part number still scan
 * fine (bare-code fallback in lib/scan.ts).
 */
function BinLabel({ part, locations }: { part: Part; locations: Location[] }) {
  return (
    <section className="panel label-panel">
      <div className="row-between">
        <h3 className="no-margin">Bin label</h3>
        <button className="btn small" onClick={(e) => printContainer(e.currentTarget)}>Print label</button>
      </div>
      <PrintableLabel payload={partPayload(part)} heading={part.partNumber}
        lines={[
          part.description,
          locations.map((l) => l.code).join(" · "),
          part.barcode,
        ]} />
      <p className="muted small">Stick it on the bin — scanning it opens this part, or picks it during a move.</p>
    </section>
  );
}

function MovementList({ state, locCode, limit }: {
  state: AppState; locCode: (id: string | null) => string; limit: number;
}) {
  if (state.movements.length === 0) {
    return <p className="muted">No movements yet. Scan a part to record the first one.</p>;
  }
  return (
    <ul className="list">
      {state.movements.slice(0, limit).map((m) => (
        <li key={m.id}>
          <strong>{MOVEMENT_PAST[m.type as MovementType] ?? m.type}</strong> {qtyFmt(m.qty)} ×{" "}
          {state.parts.find((p) => p.id === m.partId)?.partNumber}
          {m.fromLocationId && <> from {locCode(m.fromLocationId)}</>}
          {m.toLocationId && <> to {locCode(m.toLocationId)}</>}
          {m.jobId && <> {m.type === "return" ? "from job" : "for"} {state.jobs.find((j) => j.id === m.jobId)?.number}</>}
          {" "}· {m.userName} · {new Date(m.createdAt).toLocaleString()}
        </li>
      ))}
    </ul>
  );
}

// ============================================================ Login
function EmailLogin() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit() {
    const sb = getSupabase();
    if (!sb) { setError("Supabase client unavailable — check the Vercel env vars and redeploy."); return; }
    setBusy(true);
    setError("");
    try {
      const { error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
      if (error) setError(error.message);
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="shell narrow">
      <h1>MRP Pilot</h1>
      <p className="badge live">LIVE — shared data</p>
      <h2>Sign in</h2>
      <p className="muted">
        This signs the <strong>device</strong> in — use the owner/admin login
        once on the shop tablet. After that, each person switches with their
        own PIN on the &ldquo;Who&apos;s working?&rdquo; screen; techs need no
        email account, and every movement is stamped with who did it.
      </p>
      <div className="grid">
        <label>Email<input className="input" type="email" autoComplete="username" value={email}
          onChange={(e) => setEmail(e.target.value)} placeholder="you@shop.com" /></label>
        <label>Password<input className="input" type="password" autoComplete="current-password" value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} /></label>
      </div>
      <button className="btn primary huge" disabled={busy || !email.trim() || !password} onClick={() => void submit()}>
        {busy ? "Signing in…" : "Sign this device in"}
      </button>
      {error && <p className="notice">{error}</p>}
      <p className="muted">Techs don&apos;t need this login — ask an admin to add you in Settings → People with a PIN. This email login is the owner/admin device sign-in.</p>
    </div>
  );
}

function PinLogin({ state, live, authMember, lockMessage, onLogin, onVerifyPin, onSignOutDevice }: {
  state: AppState;
  live: boolean;
  authMember: Member | null;
  lockMessage?: string;
  onLogin: (m: Member) => void;
  onVerifyPin?: (m: Member, pin: string) => Promise<{ ok: boolean; error?: string }>;
  onSignOutDevice?: () => void;
}) {
  const [picked, setPicked] = useState<Member | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const roster = state.members.filter((m) => m.active);
  const pickedNeedsPin = !!picked && (!live || picked.hasPin);
  const pickedNoPin = !!picked && live && !picked.hasPin;
  const pickedIsAuth = !!picked && !!authMember && picked.id === authMember.id;

  async function submit() {
    if (!picked || busy) return;
    if (live && !picked.hasPin) {
      // Bootstrap path: the device login itself may enter without a PIN
      // until an admin sets one. PIN-only users must have a PIN set.
      if (pickedIsAuth) onLogin(picked);
      else setError("No PIN set for this user yet — ask an admin to set one in Settings → People.");
      return;
    }
    if (!pin) { setError("Enter your PIN."); return; }
    if (!live) {
      if (pin === picked.pin) onLogin(picked);
      else setError("Wrong PIN.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await onVerifyPin?.(picked, pin);
      if (r?.ok) onLogin(picked);
      else setError(r?.error ?? "Wrong PIN.");
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
      setPin("");
    }
  }

  return (
    <div className="shell narrow">
      <h1>{state.businessName}</h1>
      {live
        ? <p className="badge live">LIVE — shared data · device signed in{authMember ? ` as ${authMember.name}` : ""}</p>
        : <p className="badge">DEMO MODE — local seeded data. PINs shown for click-through.</p>}
      <h2>Who&apos;s working?</h2>
      {lockMessage && <p className="notice" role="status">{lockMessage}</p>}
      <div className="cards">
        {roster.map((m) => (
          <button key={m.id} className={picked?.id === m.id ? "card selected" : "card"}
            onClick={() => { setPicked(m); setPin(""); setError(""); }}>
            <h3>{m.name}</h3>
            <p>{m.role}{m.role === "tech" ? " · phone flow" : " · admin"}
              {!live && <> · PIN {m.pin}</>}
              {live && (m.hasPin ? " · PIN set" : " · no PIN yet")}
            </p>
          </button>
        ))}
        {roster.length === 0 && <p className="muted">No active users. An admin needs to add people in Settings → People.</p>}
      </div>
      {picked && pickedNoPin && !pickedIsAuth && (
        <p className="notice">No PIN set for {picked.name} yet — an admin sets it in Settings → People, then they can switch in here.</p>
      )}
      {picked && (pickedNeedsPin || pickedIsAuth) && (
        <div className="row">
          {pickedNeedsPin && (
            <input className="input huge-input" type="password" inputMode="numeric" autoComplete="off"
              placeholder={`PIN for ${picked.name}`}
              value={pin} onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, "").slice(0, 8))}
              onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} />
          )}
          <button className="btn primary huge" disabled={busy} onClick={() => void submit()}>
            {busy ? "Checking PIN…" : pickedNeedsPin ? `Start work as ${picked.name}` : `Continue as ${picked.name}`}
          </button>
        </div>
      )}
      {picked && pickedNoPin && pickedIsAuth && (
        <p className="muted">You can continue without a PIN until one is set — set PINs for everyone (including yourself) in Settings → People so the lock screen protects admin access.</p>
      )}
      {error && <p className="notice">{error}</p>}
      {live && onSignOutDevice && (
        <p><button className="btn ghost" onClick={onSignOutDevice}>Sign out this device</button></p>
      )}
    </div>
  );
}

// ============================================================ CSV export
function saveCsv(filename: string, rows: string[][]) {
  const text = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
function downloadCsv(state: AppState) {
  const rows = [["created_at", "type", "part_number", "qty", "from", "to", "job", "user"]];
  for (const m of state.movements) {
    rows.push([
      m.createdAt, MOVEMENT_PAST[m.type] ?? m.type,
      state.parts.find((p) => p.id === m.partId)?.partNumber ?? m.partId,
      String(m.qty),
      state.locations.find((l) => l.id === m.fromLocationId)?.code ?? "",
      state.locations.find((l) => l.id === m.toLocationId)?.code ?? "",
      state.jobs.find((j) => j.id === m.jobId)?.number ?? "",
      m.userName,
    ]);
  }
  saveCsv("movements.csv", rows);
}
function downloadReorderCsv(state: AppState, props: Shared) {
  const rows = [["part_number", "description", "on_hand", "reorder_point", "supplier", "lead_time_days"]];
  for (const p of props.lowStock) {
    rows.push([p.partNumber, p.description, String(onHand(state, p.id)),
      String(p.reorderPoint), props.nameOf(state.suppliers, p.supplierId), String(p.leadTimeDays)]);
  }
  saveCsv("reorder.csv", rows);
}
function downloadPartsCsv(state: AppState, props: Shared) {
  const rows = [["part_number", "barcode", "description", "category", "unit", "supplier", "cost", "reorder_point", "on_hand", "archived"]];
  for (const p of state.parts) {
    rows.push([p.partNumber, p.barcode, p.description,
      props.nameOf(state.categories, p.categoryId), props.nameOf(state.units, p.unitId),
      props.nameOf(state.suppliers, p.supplierId), String(p.cost),
      String(p.reorderPoint), String(onHand(state, p.id)), p.archived ? "yes" : ""]);
  }
  saveCsv("parts.csv", rows);
}

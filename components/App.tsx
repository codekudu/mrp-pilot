"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Scanner from "./Scanner";
import { seedState } from "@/lib/seed";
import { applyMovement, findPartByCode, newIdempotencyKey, onHand } from "@/lib/store";
import { getSupabase, isSupabaseConfigured, subscribeBusiness, applyMovementRpc } from "@/lib/supabase";
import {
  friendlyError, liveAddJob, liveAddPart, loadLiveState, loadMyMembership,
  persistStateDiff, LiveContext,
} from "@/lib/live";
import {
  ALL_PERMISSIONS, AppState, ListOption, Member, MovementType, Part, Permission, Role,
} from "@/lib/types";

type Screen = "home" | "parts" | "move" | "jobs" | "reports" | "settings";
type LiveStatus = "checking" | "login" | "loading" | "ready" | "no-business" | "error";
const LS_KEY = "mrp-pilot-demo-v1";
const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 9)}`;

export default function App() {
  const [state, setStateRaw] = useState<AppState>(() => seedState());
  const [user, setUser] = useState<Member | null>(null);
  const [screen, setScreen] = useState<Screen>("home");
  const [toast, setToast] = useState("");
  const [scanning, setScanning] = useState<null | { title: string; onCode: (c: string) => void }>(null);
  const [hydrated, setHydrated] = useState(false);

  // --- Live mode (Supabase env vars set): shared data via Supabase Auth.
  const [liveStatus, setLiveStatus] = useState<LiveStatus>("checking");
  const [liveError, setLiveError] = useState("");
  const [liveCtx, setLiveCtx] = useState<LiveContext | null>(null);
  const liveCtxRef = useRef<LiveContext | null>(null);
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; }, [state]);

  const say = (msg: string) => { setToast(msg); window.setTimeout(() => setToast(""), 5000); };

  /** Re-read the whole business dataset from the server (server wins). */
  const refreshLive = useCallback(async () => {
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (!ctx || !sb) return;
    try {
      setStateRaw(await loadLiveState(sb, ctx.businessId));
    } catch (e) {
      say(friendlyError(e));
    }
  }, []);
  const refreshLiveRef = useRef(refreshLive);
  useEffect(() => { refreshLiveRef.current = refreshLive; }, [refreshLive]);

  /**
   * The single state setter for the screens. In demo mode it is plain
   * setState (persisted to localStorage below). In live mode it also
   * writes the change through to Supabase (diff-based, see lib/live.ts)
   * and then re-fetches server truth, so a failed or rejected write
   * never leaves the screen showing data the database doesn't have.
   */
  function applyState(next: AppState) {
    const prev = stateRef.current;
    stateRef.current = next;
    setStateRaw(next);
    const ctx = liveCtxRef.current;
    const sb = getSupabase();
    if (!ctx || !sb) return;
    void persistStateDiff(sb, ctx.businessId, prev, next)
      .then(() => void refreshLiveRef.current())
      .catch((e: unknown) => { say(friendlyError(e)); void refreshLiveRef.current(); });
  }

  // Live-mode sign-in: resolve the session to a business membership.
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const sb = getSupabase();
    if (!sb) return;
    let cancelled = false;
    let loadingFor: string | null = null;
    async function handleSession(sessionUserId: string | null) {
      if (!sessionUserId) {
        loadingFor = null;
        liveCtxRef.current = null;
        setLiveCtx(null);
        setUser(null);
        setLiveStatus("login");
        return;
      }
      if (loadingFor === sessionUserId || liveCtxRef.current?.member.id === sessionUserId) return;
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
        liveCtxRef.current = ctx;
        setLiveCtx(ctx);
        setUser(ctx.member);
        setStateRaw(await loadLiveState(sb!, ctx.businessId));
        if (cancelled) return;
        setLiveStatus("ready");
      } catch (e) {
        if (cancelled) return;
        loadingFor = null;
        setLiveError(friendlyError(e));
        setLiveStatus("error");
      }
    }
    void sb.auth.getSession().then(({ data }) => { if (!cancelled) void handleSession(data.session?.user.id ?? null); });
    const { data: listener } = sb.auth.onAuthStateChange((_event, session) => {
      void handleSession(session?.user.id ?? null);
    });
    return () => { cancelled = true; listener.subscription.unsubscribe(); };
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
    if (isSupabaseConfigured) { setHydrated(true); return; }
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) setStateRaw(JSON.parse(raw) as AppState);
    } catch { /* seed stands */ }
    setHydrated(true);
  }, []);
  useEffect(() => {
    if (hydrated && !isSupabaseConfigured) {
      try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch { /* ignore */ }
    }
  }, [state, hydrated]);

  const can = (p: Permission) => !!user && (state.permissions[user.role] ?? []).includes(p);
  const nameOf = (list: ListOption[], id: string) => list.find((o) => o.id === id)?.name ?? "—";
  const locCode = (id: string | null) => state.locations.find((l) => l.id === id)?.code ?? "—";

  async function doMovement(type: MovementType, partId: string, qty: number,
    from: string | null, to: string | null, jobId: string | null) {
    if (!user) return;
    const part = state.parts.find((p) => p.id === partId);
    if (liveCtx) {
      // Live mode: the RPC is the only way stock changes. It validates
      // on-hand at commit and rejects with "Only X left at ..." when
      // another user took the last units first.
      try {
        await applyMovementRpc({
          businessId: liveCtx.businessId, type, partId, qty,
          fromLocationId: from, toLocationId: to, jobId,
          idempotencyKey: newIdempotencyKey(),
        });
        say(`${type.replace("_", " ")}: ${qty} × ${part?.partNumber ?? ""} recorded for ${user.name}.`);
        await refreshLive();
      } catch (e) {
        say(friendlyError(e));
      }
      return;
    }
    const result = applyMovement(state, {
      type, partId, qty, fromLocationId: from, toLocationId: to, jobId,
      userId: user.id, userName: user.name, idempotencyKey: newIdempotencyKey(),
    });
    if (!result.ok) { say(result.error); return; }
    applyState(result.state);
    say(`${type.replace("_", " ")}: ${qty} × ${part?.partNumber ?? ""} recorded for ${user.name}.`);
  }

  /** Scan anywhere: known code opens the part flow, unknown code = scan-to-add. */
  function handleScannedCode(code: string) {
    setScanning(null);
    const part = findPartByCode(state, code);
    if (part) { setScreen("move"); say(`Found ${part.partNumber} — ${part.description}. Pick the movement below.`); setMovePartId(part.id); }
    else {
      setNewPart({ partNumber: code, barcode: code, description: "", categoryId: state.defaultCategoryId, unitId: state.defaultUnitId, supplierId: state.suppliers[0]?.id ?? "", cost: 0, reorderPoint: 0, openingQty: 0, openingLocationId: state.locations[0]?.id ?? "" });
      setScreen("parts");
      say(`New barcode ${code} — add the part details to create it.`);
    }
  }

  // --- Move screen state
  const [moveType, setMoveType] = useState<MovementType>("issue");
  const [movePartId, setMovePartId] = useState("");
  const [moveQty, setMoveQty] = useState(1);
  const [moveFrom, setMoveFrom] = useState("");
  const [moveTo, setMoveTo] = useState("");
  const [moveJobId, setMoveJobId] = useState("");

  // --- New part state (also used by scan-to-add)
  const [newPart, setNewPart] = useState({
    partNumber: "", barcode: "", description: "", categoryId: "", unitId: "",
    supplierId: "", cost: 0, reorderPoint: 0, openingQty: 0, openingLocationId: "",
  });
  const [partSearch, setPartSearch] = useState("");
  const [supplierFilter, setSupplierFilter] = useState("");

  const lowStock = useMemo(
    () => state.parts.filter((p) => onHand(state, p.id) <= p.reorderPoint),
    [state]
  );
  const inventoryValue = useMemo(
    () => state.parts.reduce((a, p) => a + onHand(state, p.id) * p.cost, 0),
    [state]
  );

  // --- Live-mode screens (before the PIN login, which is demo-only) ---
  if (isSupabaseConfigured) {
    if (liveStatus === "checking" || liveStatus === "loading") {
      return (
        <div className="shell narrow">
          <h1>MRP Pilot</h1>
          <p className="muted">Loading your business…</p>
        </div>
      );
    }
    if (liveStatus === "login") {
      return <EmailLogin />;
    }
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
          <button className="btn" onClick={() => void getSupabase()?.auth.signOut()}>Sign out</button>
        </div>
      );
    }
    if (liveStatus === "error") {
      return (
        <div className="shell narrow">
          <h1>MRP Pilot</h1>
          <p className="notice">{liveError || "Could not load your business."}</p>
          <button className="btn" onClick={() => void getSupabase()?.auth.signOut()}>Sign out and try again</button>
        </div>
      );
    }
  }

  if (!user) return <PinLogin state={state} onLogin={(m) => { setUser(m); setScreen("home"); }} />;

  const nav: { id: Screen; label: string; show: boolean }[] = [
    { id: "home", label: "Home", show: true },
    { id: "parts", label: "Parts", show: true },
    { id: "move", label: "Move", show: true },
    { id: "jobs", label: "Jobs", show: true },
    { id: "reports", label: "Reports", show: can("see_reports") },
    { id: "settings", label: "Settings", show: can("manage_settings") },
  ];

  return (
    <div className="shell">
      <header className="topbar">
        <div>
          <strong>{state.businessName}</strong>
          {isSupabaseConfigured
            ? <span className="badge live">LIVE — shared data</span>
            : <span className="badge">DEMO MODE — local data only</span>}
        </div>
        <div className="row">
          <span className="muted">{user.name} · {user.role}</span>
          <button className="btn ghost" onClick={() => {
            if (liveCtx) void getSupabase()?.auth.signOut();
            setUser(null);
          }}>{liveCtx ? "Sign out" : "Switch / lock"}</button>
        </div>
      </header>

      <nav className="nav">
        {nav.filter((n) => n.show).map((n) => (
          <button key={n.id} className={screen === n.id ? "btn primary" : "btn"} onClick={() => setScreen(n.id)}>{n.label}</button>
        ))}
        <button className="btn scan" onClick={() => setScanning({ title: "Scan a part", onCode: handleScannedCode })}>Scan</button>
      </nav>

      {toast && <p className="toast" role="status">{toast}</p>}

      {screen === "home" && (
        <main>
          <div className="cards">
            <div className="card"><h3>{state.parts.length}</h3><p>Parts</p></div>
            <div className="card"><h3>{lowStock.length}</h3><p>At / below reorder point</p></div>
            {can("see_costs") && <div className="card"><h3>${inventoryValue.toLocaleString(undefined, { maximumFractionDigits: 0 })}</h3><p>Inventory value</p></div>}
            <div className="card"><h3>{state.jobs.filter((j) => j.status === "open").length}</h3><p>Open jobs</p></div>
          </div>
          <h2>Low stock</h2>
          {lowStock.length === 0 ? <p className="muted">Nothing low.</p> : (
            <ul className="list">{lowStock.map((p) => (
              <li key={p.id}><strong>{p.partNumber}</strong> {p.description} — {onHand(state, p.id)} on hand (reorder at {p.reorderPoint})</li>
            ))}</ul>
          )}
          <h2>Latest movements</h2>
          <MovementList state={state} locCode={locCode} limit={8} />
        </main>
      )}

      {screen === "parts" && (
        <main>
          <div className="row">
            <input className="input" placeholder="Search part number, barcode, description" value={partSearch} onChange={(e) => setPartSearch(e.target.value)} />
            <select className="input" value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)}>
              <option value="">All suppliers</option>
              {state.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <button className="btn scan" onClick={() => setScanning({ title: "Scan to add a part", onCode: handleScannedCode })}>Scan to add</button>
          </div>
          <table className="table">
            <thead><tr><th>Part</th><th>Description</th><th>Category</th><th>Supplier</th><th>On hand</th>{can("see_costs") && <th>Cost</th>}</tr></thead>
            <tbody>
              {state.parts
                .filter((p) => !supplierFilter || p.supplierId === supplierFilter)
                .filter((p) => `${p.partNumber} ${p.barcode} ${p.description}`.toLowerCase().includes(partSearch.toLowerCase()))
                .map((p) => (
                  <tr key={p.id}>
                    <td><strong>{p.partNumber}</strong><br /><span className="muted">{p.barcode}</span></td>
                    <td>{p.description}</td>
                    <td>{nameOf(state.categories, p.categoryId)}</td>
                    <td>{nameOf(state.suppliers, p.supplierId)}</td>
                    <td>{onHand(state, p.id)} {nameOf(state.units, p.unitId)}</td>
                    {can("see_costs") && <td>${p.cost.toFixed(2)}</td>}
                  </tr>
                ))}
            </tbody>
          </table>

          {can("edit_parts") && (
            <section className="panel">
              <h2>Add a part</h2>
              <div className="grid">
                <label>Part number<input className="input" value={newPart.partNumber} onChange={(e) => setNewPart({ ...newPart, partNumber: e.target.value })} /></label>
                <label>Barcode<input className="input" value={newPart.barcode} onChange={(e) => setNewPart({ ...newPart, barcode: e.target.value })} /></label>
                <label>Description<input className="input" value={newPart.description} onChange={(e) => setNewPart({ ...newPart, description: e.target.value })} /></label>
                <label>Category<select className="input" value={newPart.categoryId || state.defaultCategoryId} onChange={(e) => setNewPart({ ...newPart, categoryId: e.target.value })}>{state.categories.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
                <label>Unit<select className="input" value={newPart.unitId || state.defaultUnitId} onChange={(e) => setNewPart({ ...newPart, unitId: e.target.value })}>{state.units.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
                <label>Supplier<select className="input" value={newPart.supplierId} onChange={(e) => setNewPart({ ...newPart, supplierId: e.target.value })}>{state.suppliers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
                <label>Cost<input className="input" type="number" min="0" step="0.01" value={newPart.cost} onChange={(e) => setNewPart({ ...newPart, cost: Number(e.target.value) })} /></label>
                <label>Reorder point<input className="input" type="number" min="0" value={newPart.reorderPoint} onChange={(e) => setNewPart({ ...newPart, reorderPoint: Number(e.target.value) })} /></label>
                <label>Opening stock<input className="input" type="number" min="0" value={newPart.openingQty} onChange={(e) => setNewPart({ ...newPart, openingQty: Number(e.target.value) })} /></label>
                <label>Opening location<select className="input" value={newPart.openingLocationId} onChange={(e) => setNewPart({ ...newPart, openingLocationId: e.target.value })}>{state.locations.map((l) => <option key={l.id} value={l.id}>{l.code} — {l.name}</option>)}</select></label>
              </div>
              <button className="btn primary" onClick={() => {
                if (!newPart.partNumber.trim()) { say("Part number is required."); return; }
                if (newPart.barcode && state.parts.some((p) => p.barcode === newPart.barcode)) { say("That barcode already belongs to another part."); return; }
                const part: Part = {
                  id: uid("p"), partNumber: newPart.partNumber.trim(), barcode: newPart.barcode.trim(),
                  description: newPart.description.trim(),
                  categoryId: newPart.categoryId || state.defaultCategoryId,
                  unitId: newPart.unitId || state.defaultUnitId,
                  supplierId: newPart.supplierId || state.suppliers[0]?.id || "",
                  cost: newPart.cost, reorderPoint: newPart.reorderPoint, leadTimeDays: 0,
                };
                if (liveCtx) {
                  // Live mode: insert the part row, then opening stock via
                  // the movement RPC — never a direct stock write.
                  const sb = getSupabase();
                  if (!sb) { say("Supabase is not configured."); return; }
                  void liveAddPart(sb, liveCtx.businessId, {
                    partNumber: part.partNumber, barcode: part.barcode,
                    description: part.description, categoryId: part.categoryId,
                    unitId: part.unitId, supplierId: part.supplierId,
                    cost: part.cost, reorderPoint: part.reorderPoint,
                    openingQty: newPart.openingQty, openingLocationId: newPart.openingLocationId,
                  }).then(async () => {
                    setNewPart({ partNumber: "", barcode: "", description: "", categoryId: "", unitId: "", supplierId: "", cost: 0, reorderPoint: 0, openingQty: 0, openingLocationId: "" });
                    say(`Part ${part.partNumber} added${newPart.openingQty ? ` with ${newPart.openingQty} opening stock` : ""}.`);
                    await refreshLive();
                  }).catch((e: unknown) => say(friendlyError(e)));
                  return;
                }
                let next: AppState = { ...state, parts: [...state.parts, part] };
                if (newPart.openingQty > 0 && newPart.openingLocationId) {
                  const r = applyMovement(next, {
                    type: "check_in", partId: part.id, qty: newPart.openingQty,
                    toLocationId: newPart.openingLocationId, userId: user.id, userName: user.name,
                    idempotencyKey: newIdempotencyKey(), note: "Opening stock",
                  });
                  if (r.ok) next = r.state;
                }
                applyState(next);
                setNewPart({ partNumber: "", barcode: "", description: "", categoryId: "", unitId: "", supplierId: "", cost: 0, reorderPoint: 0, openingQty: 0, openingLocationId: "" });
                say(`Part ${part.partNumber} added${newPart.openingQty ? ` with ${newPart.openingQty} opening stock` : ""}.`);
              }}>Add part</button>
            </section>
          )}
        </main>
      )}

      {screen === "move" && (
        <main>
          <h2>Check parts in / out</h2>
          <div className="row">
            {([
              ["issue", "Issue to job", can("issue")],
              ["check_in", "Check in", can("receive")],
              ["return", "Return", can("issue")],
              ["transfer", "Transfer", can("transfer")],
              ["count", "Count", can("count")],
            ] as [MovementType, string, boolean][]).filter(([, , ok]) => ok).map(([t, label]) => (
              <button key={t} className={moveType === t ? "btn primary" : "btn"} onClick={() => setMoveType(t)}>{label}</button>
            ))}
            <button className="btn scan" onClick={() => setScanning({
              title: "Scan part for movement",
              onCode: (code) => {
                setScanning(null);
                const part = findPartByCode(state, code);
                if (part) { setMovePartId(part.id); say(`Selected ${part.partNumber}.`); }
                else handleScannedCode(code);
              },
            })}>Scan part</button>
          </div>
          <div className="grid">
            <label>Part<select className="input" value={movePartId} onChange={(e) => setMovePartId(e.target.value)}>
              <option value="">Choose a part…</option>
              {state.parts.map((p) => <option key={p.id} value={p.id}>{p.partNumber} — {p.description} ({onHand(state, p.id)} on hand)</option>)}
            </select></label>
            <label>{moveType === "count" ? "Counted qty on hand" : "Quantity"}<input className="input" type="number" min="0" value={moveQty} onChange={(e) => setMoveQty(Number(e.target.value))} /></label>
            {(moveType === "issue" || moveType === "transfer") && (
              <label>From location<select className="input" value={moveFrom} onChange={(e) => setMoveFrom(e.target.value)}>
                <option value="">Choose…</option>
                {state.locations.map((l) => <option key={l.id} value={l.id}>{l.code} — {l.name}</option>)}
              </select></label>
            )}
            {(moveType === "check_in" || moveType === "return" || moveType === "transfer" || moveType === "count") && (
              <label>{moveType === "transfer" ? "To location" : "Location"}<select className="input" value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
                <option value="">Choose…</option>
                {state.locations.map((l) => <option key={l.id} value={l.id}>{l.code} — {l.name}</option>)}
              </select></label>
            )}
            {moveType === "issue" && (
              <label>Job<select className="input" value={moveJobId} onChange={(e) => setMoveJobId(e.target.value)}>
                <option value="">Choose a job…</option>
                {state.jobs.filter((j) => j.status === "open").map((j) => <option key={j.id} value={j.id}>{j.number} — {j.note}</option>)}
              </select></label>
            )}
          </div>
          <button className="btn primary" onClick={() => {
            if (!movePartId) { say("Choose or scan a part first."); return; }
            doMovement(moveType, movePartId, moveQty,
              moveFrom || null, moveTo || null, moveType === "issue" ? moveJobId || null : null);
          }}>Record movement</button>
          <h2>Recent movements</h2>
          <MovementList state={state} locCode={locCode} limit={15} />
        </main>
      )}

      {screen === "jobs" && (
        <main>
          <h2>Jobs</h2>
          <ul className="list">
            {state.jobs.map((j) => {
              const lines = state.movements.filter((m) => m.jobId === j.id && m.type === "issue");
              const cost = lines.reduce((a, m) => a + m.qty * (state.parts.find((p) => p.id === m.partId)?.cost ?? 0), 0);
              return (
                <li key={j.id}>
                  <strong>{j.number}</strong> · {nameOf(state.customers, j.customerId)} · {j.note} · {j.status}
                  {can("see_costs") && <> · parts issued ${cost.toFixed(2)}</>}
                  <ul>{lines.map((m) => <li key={m.id}>{m.qty} × {state.parts.find((p) => p.id === m.partId)?.partNumber} by {m.userName}</li>)}</ul>
                </li>
              );
            })}
          </ul>
          {can("edit_jobs") && <AddJob state={state} onAdd={async (number, customerId, note) => {
            if (liveCtx) {
              const sb = getSupabase();
              if (!sb) return "Supabase is not configured.";
              try {
                await liveAddJob(sb, liveCtx.businessId, { number, customerId, note });
                await refreshLive();
                return null;
              } catch (e) { return friendlyError(e); }
            }
            applyState({ ...state, jobs: [...state.jobs, { id: uid("j"), number, customerId, status: "open", note }] });
            return null;
          }} say={say} />}
        </main>
      )}

      {screen === "reports" && can("see_reports") && (
        <main>
          <h2>Activity by person</h2>
          <table className="table">
            <thead><tr><th>Person</th><th>Movements</th><th>Issued qty</th><th>Issued value</th><th>Jobs touched</th><th>Last active</th></tr></thead>
            <tbody>
              {state.members.map((m) => {
                const mine = state.movements.filter((x) => x.userId === m.id);
                const issued = mine.filter((x) => x.type === "issue");
                return (
                  <tr key={m.id}>
                    <td>{m.name} ({m.role})</td><td>{mine.length}</td>
                    <td>{issued.reduce((a, x) => a + x.qty, 0)}</td>
                    <td>${issued.reduce((a, x) => a + x.qty * (state.parts.find((p) => p.id === x.partId)?.cost ?? 0), 0).toFixed(2)}</td>
                    <td>{new Set(mine.map((x) => x.jobId).filter(Boolean)).size}</td>
                    <td>{mine[0] ? new Date(mine[0].createdAt).toLocaleString() : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <h2>Reorder list</h2>
          <ul className="list">{lowStock.map((p) => <li key={p.id}><strong>{p.partNumber}</strong> — {onHand(state, p.id)} on hand, reorder at {p.reorderPoint}, supplier {nameOf(state.suppliers, p.supplierId)}</li>)}</ul>
          <button className="btn" onClick={() => downloadCsv(state)}>Download movements CSV</button>
        </main>
      )}

      {screen === "settings" && can("manage_settings") && (
        <Settings state={state} setState={applyState} say={say} can={can} live={isSupabaseConfigured} />
      )}

      {scanning && <Scanner title={scanning.title} onCode={scanning.onCode} onClose={() => setScanning(null)} />}
    </div>
  );
}

function EmailLogin() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit() {
    const sb = getSupabase();
    if (!sb) return;
    setBusy(true);
    setError("");
    const { error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (error) setError(error.message);
    // On success the auth listener in App loads the business.
  }
  return (
    <div className="shell narrow">
      <h1>MRP Pilot</h1>
      <p className="badge live">LIVE — shared data</p>
      <h2>Sign in</h2>
      <p className="muted">
        Each person signs in with their own Supabase login (the email the owner
        invited). No shared accounts, so the audit trail shows who did what.
        PIN fast-switch is not available in live mode — see README.
      </p>
      <div className="grid">
        <label>Email<input className="input" type="email" autoComplete="username" value={email}
          onChange={(e) => setEmail(e.target.value)} placeholder="you@shop.com" /></label>
        <label>Password<input className="input" type="password" autoComplete="current-password" value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} /></label>
      </div>
      <button className="btn primary" disabled={busy || !email.trim() || !password} onClick={() => void submit()}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
      {error && <p className="notice">{error}</p>}
      <p className="muted">No login yet? Ask the owner to invite you (Supabase Dashboard → Authentication → Users → Invite user), then have them add your membership row — README step 3.</p>
    </div>
  );
}

function PinLogin({ state, onLogin }: { state: AppState; onLogin: (m: Member) => void }) {
  const [picked, setPicked] = useState<Member | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="shell narrow">
      <h1>{state.businessName}</h1>
      {!isSupabaseConfigured && <p className="badge">DEMO MODE — local seeded data. PINs shown for click-through; live mode (with Supabase env vars set) uses email login instead — no PIN fast-switch yet.</p>}
      <h2>Who&apos;s working?</h2>
      <div className="cards">
        {state.members.filter((m) => m.active).map((m) => (
          <button key={m.id} className={picked?.id === m.id ? "card selected" : "card"} onClick={() => { setPicked(m); setPin(""); setError(""); }}>
            <h3>{m.name}</h3><p>{m.role}{!isSupabaseConfigured && <> · PIN {m.pin}</>}</p>
          </button>
        ))}
      </div>
      {picked && (
        <div className="row">
          <input className="input" type="password" inputMode="numeric" placeholder={`PIN for ${picked.name}`}
            value={pin} onChange={(e) => setPin(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />
          <button className="btn primary" onClick={submit}>Sign in</button>
        </div>
      )}
      {error && <p className="notice">{error}</p>}
    </div>
  );
  function submit() {
    if (!picked) return;
    if (pin === picked.pin) onLogin(picked);
    else setError("Wrong PIN.");
  }
}

function MovementList({ state, locCode, limit }: { state: AppState; locCode: (id: string | null) => string; limit: number }) {
  if (state.movements.length === 0) return <p className="muted">No movements yet. Scan a part to record the first one.</p>;
  return (
    <ul className="list">
      {state.movements.slice(0, limit).map((m) => (
        <li key={m.id}>
          <strong>{m.type.replace("_", " ")}</strong> {m.qty} × {state.parts.find((p) => p.id === m.partId)?.partNumber}
          {m.fromLocationId && <> from {locCode(m.fromLocationId)}</>}
          {m.toLocationId && <> to {locCode(m.toLocationId)}</>}
          {m.jobId && <> for {state.jobs.find((j) => j.id === m.jobId)?.number}</>}
          {" "}· {m.userName} · {new Date(m.createdAt).toLocaleString()}
        </li>
      ))}
    </ul>
  );
}

function AddJob({ state, onAdd, say }: {
  state: AppState;
  /** Adds the job (Supabase insert in live mode, local in demo). Returns an error message or null. */
  onAdd: (number: string, customerId: string, note: string) => Promise<string | null>;
  say: (m: string) => void;
}) {
  const [number, setNumber] = useState("");
  const [customerId, setCustomerId] = useState(state.customers[0]?.id ?? "");
  const [note, setNote] = useState("");
  return (
    <section className="panel">
      <h2>Add a job</h2>
      <div className="grid">
        <label>Job / RO number<input className="input" value={number} onChange={(e) => setNumber(e.target.value)} placeholder="RO-1044" /></label>
        <label>Customer<select className="input" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>{state.customers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
        <label>Note<input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></label>
      </div>
      <button className="btn primary" onClick={() => {
        if (!number.trim()) { say("Job number is required."); return; }
        void onAdd(number.trim(), customerId, note).then((err) => {
          if (err) { say(err); return; }
          setNumber(""); setNote(""); say(`Job ${number} added.`);
        });
      }}>Add job</button>
    </section>
  );
}

function Settings({ state, setState, say, can, live }: {
  state: AppState; setState: (s: AppState) => void; say: (m: string) => void; can: (p: Permission) => boolean;
  /** Live mode: every setState writes through to Supabase, so the business
   *  name is edited as a draft and saved on blur (not per keystroke). */
  live: boolean;
}) {
  const lists: { key: "categories" | "units" | "suppliers" | "customers"; label: string }[] = [
    { key: "categories", label: "Part categories" }, { key: "units", label: "Units" },
    { key: "suppliers", label: "Suppliers" }, { key: "customers", label: "Customers" },
  ];
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [nameDraft, setNameDraft] = useState(state.businessName);
  useEffect(() => { setNameDraft(state.businessName); }, [state.businessName]);
  const [locDraft, setLocDraft] = useState({ code: "", name: "" });
  return (
    <main>
      <h2>Settings</h2>
      <section className="panel">
        <h3>Business</h3>
        <div className="grid">
          <label>Business name<input className="input"
            value={live ? nameDraft : state.businessName}
            onChange={(e) => { if (live) setNameDraft(e.target.value); else setState({ ...state, businessName: e.target.value }); }}
            onBlur={() => { if (live && nameDraft.trim() && nameDraft !== state.businessName) setState({ ...state, businessName: nameDraft.trim() }); }}
          /></label>
          <label>Default category<select className="input" value={state.defaultCategoryId} onChange={(e) => setState({ ...state, defaultCategoryId: e.target.value })}>{state.categories.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
          <label>Default unit<select className="input" value={state.defaultUnitId} onChange={(e) => setState({ ...state, defaultUnitId: e.target.value })}>{state.units.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
          <label className="check"><input type="checkbox" checked={state.allowNegative} onChange={(e) => setState({ ...state, allowNegative: e.target.checked })} /> Allow issuing below zero (flagged in reports)</label>
        </div>
      </section>

      {can("manage_people") && (
        <section className="panel">
          <h3>People &amp; roles</h3>
          <ul className="list">
            {state.members.map((m) => (
              <li key={m.id} className="row-between">
                <span>{m.name}</span>
                <select className="input slim" value={m.role} disabled={m.role === "owner"} onChange={(e) => {
                  const role = e.target.value as Role;
                  setState({ ...state, members: state.members.map((x) => x.id === m.id ? { ...x, role } : x) });
                  say(`${m.name} is now ${role}.`);
                }}>
                  {(["owner", "admin", "parts", "tech"] as Role[]).map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </li>
            ))}
          </ul>
          <p className="muted">{live
            ? "Invite by email via Supabase Auth (Dashboard → Authentication → Users), then add the membership row — README step 3. There is no PIN fast-switch in live mode yet."
            : "Production: invite by email via Supabase Auth, PINs hashed server-side. The last active owner cannot be removed (enforced in schema.sql)."}</p>
        </section>
      )}

      <section className="panel">
        <h3>Permission matrix</h3>
        <table className="table">
          <thead><tr><th>Permission</th>{(["admin", "parts", "tech"] as Role[]).map((r) => <th key={r}>{r}</th>)}</tr></thead>
          <tbody>
            {ALL_PERMISSIONS.map((p) => (
              <tr key={p}><td>{p.replace(/_/g, " ")}</td>
                {(["admin", "parts", "tech"] as Role[]).map((r) => (
                  <td key={r}><input type="checkbox" checked={state.permissions[r].includes(p)} onChange={(e) => {
                    const perms = e.target.checked
                      ? [...state.permissions[r], p]
                      : state.permissions[r].filter((x) => x !== p);
                    setState({ ...state, permissions: { ...state.permissions, [r]: perms } });
                  }} /></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted">Owner always has full access. {live
          ? "These are enforced by Row-Level Security in the database, not just the UI — changing a role here changes what that person can actually do."
          : "In production these are enforced by Row-Level Security, not just the UI."}</p>
      </section>

      {lists.map(({ key, label }) => (
        <section className="panel" key={key}>
          <h3>{label}</h3>
          <ul className="list">{state[key].map((o) => <li key={o.id}>{o.name}</li>)}</ul>
          <div className="row">
            <input className="input" placeholder={`New ${label.toLowerCase().replace(/s$/, "")}`}
              value={draft[key] ?? ""} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
            <button className="btn" onClick={() => {
              const name = (draft[key] ?? "").trim();
              if (!name) return;
              if (state[key].some((o) => o.name.toLowerCase() === name.toLowerCase())) { say("Already in the list."); return; }
              setState({ ...state, [key]: [...state[key], { id: uid(key.slice(0, 3)), name }] });
              setDraft({ ...draft, [key]: "" });
            }}>Add</button>
          </div>
        </section>
      ))}

      {can("edit_locations") && (
        <section className="panel">
          <h3>Locations</h3>
          <ul className="list">{state.locations.map((l) => <li key={l.id}><strong>{l.code}</strong> — {l.name}</li>)}</ul>
          <div className="row">
            <input className="input" placeholder="Code, e.g. BIN-D4" value={locDraft.code}
              onChange={(e) => setLocDraft({ ...locDraft, code: e.target.value })} />
            <input className="input" placeholder="Name, e.g. Top shelf" value={locDraft.name}
              onChange={(e) => setLocDraft({ ...locDraft, name: e.target.value })} />
            <button className="btn" onClick={() => {
              const code = locDraft.code.trim().toUpperCase();
              if (!code) { say("Location code is required."); return; }
              if (state.locations.some((l) => l.code.toLowerCase() === code.toLowerCase())) { say("That location code already exists."); return; }
              setState({ ...state, locations: [...state.locations, { id: uid("loc"), code, name: locDraft.name.trim() }] });
              setLocDraft({ code: "", name: "" });
              say(`Location ${code} added.`);
            }}>Add</button>
          </div>
        </section>
      )}

      <section className="panel">
        <h3>Data</h3>
        <p className="muted">{isSupabaseConfigured
          ? "Connected to Supabase: shared live data, RLS-enforced."
          : "Demo mode: data lives in this browser only. Add Supabase env vars (see README) for shared multi-user data."}</p>
        <button className="btn" onClick={() => downloadCsv(state)}>Export movements CSV</button>{" "}
        {!isSupabaseConfigured && (
          <button className="btn ghost" onClick={() => { localStorage.removeItem(LS_KEY); setState(seedState()); say("Demo data reset."); }}>Reset demo data</button>
        )}
      </section>
    </main>
  );
}

function downloadCsv(state: AppState) {
  const rows = [["created_at", "type", "part_number", "qty", "from", "to", "job", "user"].join(",")];
  for (const m of state.movements) {
    rows.push([
      m.createdAt, m.type,
      state.parts.find((p) => p.id === m.partId)?.partNumber ?? m.partId,
      String(m.qty),
      state.locations.find((l) => l.id === m.fromLocationId)?.code ?? "",
      state.locations.find((l) => l.id === m.toLocationId)?.code ?? "",
      state.jobs.find((j) => j.id === m.jobId)?.number ?? "",
      m.userName,
    ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
  }
  const url = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url; a.download = "movements.csv"; a.click();
  URL.revokeObjectURL(url);
}

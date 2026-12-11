/**
 * Validation for the Supabase env vars, kept pure (no imports) so it can be
 * unit-tested outside Next.js. This exists because createClient() THROWS on
 * a malformed URL ("Invalid supabaseUrl: Must be a valid HTTP or HTTPS
 * URL"), and an uncaught throw in an effect white-screens the whole app —
 * which is exactly what happened when the env vars were first added in
 * Vercel. Bad config must produce a readable screen, never a crash and
 * never a silent fall-back to demo mode.
 */
export interface SupabaseConfig {
  /** True only when both vars are present AND valid. */
  configured: boolean;
  /** Human-readable problem when vars are present but wrong; null otherwise. */
  error: string | null;
  url: string;
  anonKey: string;
}

/** Trim whitespace and one layer of surrounding quotes (common paste error). */
function clean(v: string | undefined): string {
  let s = (v ?? "").trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** Decode a JWT payload without verifying it (role check only). */
function jwtRole(key: string): string | null {
  const parts = key.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = typeof atob === "function"
      ? atob(padded)
      : Buffer.from(padded, "base64").toString("utf8");
    const payload = JSON.parse(json) as { role?: unknown };
    return typeof payload.role === "string" ? payload.role : null;
  } catch {
    return null;
  }
}

export function validateSupabaseConfig(
  rawUrl: string | undefined,
  rawKey: string | undefined,
): SupabaseConfig {
  const url = clean(rawUrl);
  const anonKey = clean(rawKey);
  const bad = (error: string): SupabaseConfig => ({ configured: false, error, url, anonKey });

  if (!url && !anonKey) return { configured: false, error: null, url, anonKey }; // demo mode
  if (!url) return bad("NEXT_PUBLIC_SUPABASE_ANON_KEY is set in Vercel but NEXT_PUBLIC_SUPABASE_URL is missing. Add both, then redeploy.");
  if (!anonKey) return bad("NEXT_PUBLIC_SUPABASE_URL is set in Vercel but NEXT_PUBLIC_SUPABASE_ANON_KEY is missing. Add both, then redeploy.");

  // Swapped fields are the classic paste error: a JWT in the URL box.
  if (url.split(".").length === 3 && !url.includes("://") && !url.includes("supabase.co")) {
    return bad("NEXT_PUBLIC_SUPABASE_URL looks like a key, not a URL — the two values may be swapped. The URL must look like https://<project-ref>.supabase.co");
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return bad(`NEXT_PUBLIC_SUPABASE_URL is not a valid URL. It must look like https://<project-ref>.supabase.co (with https://, no quotes). Fix it in Vercel → Settings → Environment Variables, then redeploy.`);
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    return bad("NEXT_PUBLIC_SUPABASE_URL must start with https:// (e.g. https://<project-ref>.supabase.co). Fix it in Vercel, then redeploy.");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return bad(`NEXT_PUBLIC_SUPABASE_URL must be just the project origin with no path — remove "${parsed.pathname}" so it looks like https://<project-ref>.supabase.co, then redeploy.`);
  }
  if (parsed.search || parsed.hash) {
    return bad("NEXT_PUBLIC_SUPABASE_URL must not contain a query string or # fragment — it should look like https://<project-ref>.supabase.co. Fix it in Vercel, then redeploy.");
  }

  const role = jwtRole(anonKey);
  if (role === "service_role") {
    return bad("NEXT_PUBLIC_SUPABASE_ANON_KEY contains the service_role key. Never ship that key to a browser — replace it with the anon public key (Supabase → Project Settings → API), redeploy, and rotate the service_role key since it was exposed.");
  }
  const looksLikeJwt = anonKey.split(".").length === 3 && anonKey.length > 40;
  const looksPublishable = anonKey.startsWith("sb_publishable_");
  if (!looksLikeJwt && !looksPublishable) {
    return bad("NEXT_PUBLIC_SUPABASE_ANON_KEY doesn't look like a Supabase anon key. Copy the anon public key from Supabase → Project Settings → API, paste it with no quotes, then redeploy.");
  }

  return { configured: true, error: null, url: parsed.origin, anonKey };
}

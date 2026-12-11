"use client";

/** Route-level error boundary (Next.js) — readable screen, never a blank page. */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="shell narrow">
      <h1>MRP Pilot</h1>
      <h2>Something went wrong loading the app</h2>
      <p className="notice">{error.message || "Unexpected error."}</p>
      <p className="muted">Your data in Supabase is safe — this is only the screen failing to load.</p>
      <div className="row">
        <button className="btn primary" onClick={reset}>Try again</button>
        <button className="btn" onClick={() => window.location.reload()}>Reload page</button>
      </div>
    </div>
  );
}

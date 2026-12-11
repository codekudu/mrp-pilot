"use client";
import React from "react";

/**
 * Last line of defence: the app must never white-screen. Any unexpected
 * render/effect error lands here with a readable message and a way out,
 * instead of Next.js's bare "client-side exception" page.
 */
export default class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    // Keep it in the console for debugging; the screen shows the message.
    console.error("MRP Pilot crashed:", error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="shell narrow">
        <h1>MRP Pilot</h1>
        <h2>Something went wrong loading the app</h2>
        <p className="notice">{this.state.error.message || String(this.state.error)}</p>
        <p className="muted">
          Your data in Supabase is safe — this is only the screen failing to load.
          Try again; if it keeps happening, clear this site&apos;s saved data
          (below) and sign in fresh.
        </p>
        <div className="row">
          <button className="btn primary" onClick={() => this.setState({ error: null })}>
            Try again
          </button>
          <button className="btn" onClick={() => window.location.reload()}>
            Reload page
          </button>
          <button
            className="btn ghost"
            onClick={() => {
              try {
                localStorage.removeItem("mrp-pilot-demo-v1");
                // Supabase auth tokens live under sb-*-auth-token keys.
                Object.keys(localStorage)
                  .filter((k) => k.startsWith("sb-"))
                  .forEach((k) => localStorage.removeItem(k));
              } catch { /* ignore */ }
              window.location.reload();
            }}
          >
            Clear saved data &amp; reload
          </button>
        </div>
      </div>
    );
  }
}

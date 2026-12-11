"use client";
import { useEffect, useRef, useState } from "react";

/**
 * Barcode scanner, same approach proven in the Muse demo:
 *  1. Live rear camera via ZXing (@zxing/browser) — QR, Code 128/39,
 *     UPC, EAN, Data Matrix, PDF417 (ZXing defaults cover these).
 *  2. Photo-of-label fallback: capture="environment" opens the phone's
 *     own camera app; ZXing decodes the still image. Covers in-app
 *     webviews / iOS permission quirks that block live getUserMedia.
 *  3. Manual entry.
 */
export default function Scanner({
  title, onCode, onClose,
}: {
  title: string;
  onCode: (code: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string>("");
  const [manual, setManual] = useState("");
  const doneRef = useRef(false);

  const finish = (code: string) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCode(code.trim());
  };

  useEffect(() => {
    let controls: { stop: () => void } | undefined;
    let cancelled = false;
    (async () => {
      try {
        const { BrowserMultiFormatReader } = await import("@zxing/browser");
        const reader = new BrowserMultiFormatReader();
        if (!videoRef.current) return;
        controls = await reader.decodeFromVideoDevice(undefined, videoRef.current, (result) => {
          if (result) finish(result.getText());
        });
        if (cancelled) controls.stop();
      } catch {
        if (!cancelled) setError("Live camera unavailable here. Take a photo of the label instead, or type the code. On iPhone, also check Settings → Camera permission for this app/browser.");
      }
    })();
    return () => { cancelled = true; controls?.stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function decodePhoto(file: File) {
    try {
      const { BrowserMultiFormatReader } = await import("@zxing/browser");
      const reader = new BrowserMultiFormatReader();
      const url = URL.createObjectURL(file);
      try {
        const result = await reader.decodeFromImageUrl(url);
        finish(result.getText());
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      setError("Couldn't read a barcode in that photo. Get closer, fill the frame with the label, and try again.");
    }
  }

  return (
    <div className="overlay" role="dialog" aria-label={title}>
      <div className="sheet">
        <div className="row-between">
          <h2>{title}</h2>
          <button className="btn ghost" onClick={onClose}>Close</button>
        </div>
        <video ref={videoRef} className="scan-video" muted playsInline />
        {error && <p className="notice">{error}</p>}
        <label className="btn primary block">
          Take a photo of the label
          <input
            type="file" accept="image/*" capture="environment" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void decodePhoto(f); }}
          />
        </label>
        <div className="row">
          <input
            className="input" placeholder="Type part number or barcode"
            value={manual} onChange={(e) => setManual(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && manual.trim()) finish(manual); }}
          />
          <button className="btn" disabled={!manual.trim()} onClick={() => finish(manual)}>Use code</button>
        </div>
      </div>
    </div>
  );
}

"use client";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Barcode / QR scanner.
 *
 * Why the old one felt like "just a camera": it used ZXing defaults —
 * a low-resolution stream (only facingMode was requested), a decode
 * attempt every 500 ms, no TRY_HARDER hint, no explicit format list,
 * and no on-screen feedback that scanning was even happening. Small
 * 2D codes (QR bin labels, Data Matrix) rarely decoded at that size.
 *
 * Now:
 *  1. We own the camera stream: rear camera, HD (ideal 1920×1080),
 *     continuous focus where supported, with graceful fallbacks.
 *  2. Native BarcodeDetector when the browser has it (Chrome/Android —
 *     fast, hardware-assisted); otherwise ZXing with an explicit
 *     format list (QR, Data Matrix, PDF417, Aztec, Code 128/39/93,
 *     UPC, EAN, ITF, Codabar, RSS) + TRY_HARDER, attempting ~7×/sec.
 *  3. Aiming reticle + "Scanning…" status so it's obvious it's working,
 *     torch toggle when the device supports it, and beep + vibration +
 *     a green "Found it" flash on success.
 *  4. Photo-of-label fallback (phone's own camera app) decoded with the
 *     same format list, plus manual entry.
 */

type ScanStatus = "starting" | "scanning" | "found" | "error";

const NATIVE_FORMATS = [
  "qr_code", "data_matrix", "pdf417", "aztec",
  "code_128", "code_39", "code_93", "codabar", "itf",
  "ean_13", "ean_8", "upc_a", "upc_e",
];

interface NativeDetector {
  detect: (source: CanvasImageSource) => Promise<Array<{ rawValue: string; format: string }>>;
}
interface NativeDetectorCtor {
  new (options?: { formats?: string[] }): NativeDetector;
  getSupportedFormats?: () => Promise<string[]>;
}

async function makeZxingReader() {
  const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] =
    await Promise.all([import("@zxing/browser"), import("@zxing/library")]);
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [
    BarcodeFormat.QR_CODE,
    BarcodeFormat.DATA_MATRIX,
    BarcodeFormat.PDF_417,
    BarcodeFormat.AZTEC,
    BarcodeFormat.CODE_128,
    BarcodeFormat.CODE_39,
    BarcodeFormat.CODE_93,
    BarcodeFormat.CODABAR,
    BarcodeFormat.ITF,
    BarcodeFormat.EAN_13,
    BarcodeFormat.EAN_8,
    BarcodeFormat.UPC_A,
    BarcodeFormat.UPC_E,
    BarcodeFormat.RSS_14,
    BarcodeFormat.RSS_EXPANDED,
  ]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  return new BrowserMultiFormatReader(hints, {
    delayBetweenScanAttempts: 150,
    delayBetweenScanSuccess: 300,
  });
}

async function openRearCamera(): Promise<MediaStream> {
  const attempts: MediaStreamConstraints[] = [
    {
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30 },
        // Continuous autofocus keeps small 2D codes sharp; ignored where unsupported.
        advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet],
      },
    },
    {
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    },
    { audio: false, video: { facingMode: { ideal: "environment" } } },
    { audio: false, video: true },
  ];
  let lastError: unknown;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      lastError = e;
      const name = (e as DOMException)?.name;
      // Permission / no-camera errors won't fix themselves with weaker constraints.
      if (name === "NotAllowedError" || name === "NotFoundError" || name === "NotReadableError") throw e;
    }
  }
  throw lastError;
}

function cameraErrorMessage(e: unknown): string {
  const name = (e as DOMException)?.name;
  if (name === "NotAllowedError") {
    return "Camera permission was blocked. Allow camera access for this site in your browser settings, then tap Try camera again — or take a photo of the label below.";
  }
  if (name === "NotFoundError") {
    return "No camera found on this device. Take a photo of the label below, or type the code.";
  }
  if (name === "NotReadableError") {
    return "The camera is busy in another app. Close that app, then tap Try camera again — or take a photo of the label below.";
  }
  return "Live camera unavailable here. Take a photo of the label below, or type the code.";
}

function beep() {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 1568;
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.2);
    window.setTimeout(() => void ctx.close().catch(() => undefined), 300);
  } catch { /* sound is a nicety, never block the scan */ }
}

export default function Scanner({
  title, onCode, onClose,
}: {
  title: string;
  onCode: (code: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const controlsRef = useRef<{ stop: () => void } | null>(null);
  const timerRef = useRef<number | null>(null);
  const doneRef = useRef(false);
  const [status, setStatus] = useState<ScanStatus>("starting");
  const [error, setError] = useState("");
  const [foundCode, setFoundCode] = useState("");
  const [manual, setManual] = useState("");
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const stopCamera = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try { controlsRef.current?.stop(); } catch { /* already stopped */ }
    controlsRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const finish = useCallback((code: string) => {
    const clean = code.trim();
    if (!clean || doneRef.current) return;
    doneRef.current = true;
    stopCamera();
    setFoundCode(clean);
    setStatus("found");
    try { navigator.vibrate?.(90); } catch { /* ignore */ }
    beep();
    // Brief success flash so the tech knows it read, then hand the code over.
    window.setTimeout(() => onCode(clean), 500);
  }, [onCode, stopCamera]);

  useEffect(() => {
    let cancelled = false;
    doneRef.current = false;
    setStatus("starting");
    setError("");
    setTorchOn(false);
    setTorchSupported(false);

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw Object.assign(new Error("no camera api"), { name: "NotFoundError" });
        }
        const stream = await openRearCamera();
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0];
        const caps = (track?.getCapabilities?.() ?? {}) as { torch?: boolean };
        if (!cancelled) setTorchSupported(Boolean(caps.torch));

        const video = videoRef.current;
        if (!video) { stopCamera(); return; }
        video.srcObject = stream;
        await video.play().catch(() => undefined);
        if (cancelled) { stopCamera(); return; }
        setStatus("scanning");

        // Prefer the native detector (Chrome/Android): fast and reliable
        // for QR/Data Matrix/PDF417/Aztec + 1D. ZXing covers iOS/Safari.
        const NativeCtor = (window as unknown as { BarcodeDetector?: NativeDetectorCtor }).BarcodeDetector;
        if (NativeCtor) {
          try {
            let formats = NATIVE_FORMATS;
            if (NativeCtor.getSupportedFormats) {
              const supported = await NativeCtor.getSupportedFormats();
              const usable = NATIVE_FORMATS.filter((f) => supported.includes(f));
              if (usable.length) formats = usable;
            }
            const detector = new NativeCtor({ formats });
            const tick = async () => {
              if (cancelled || doneRef.current) return;
              try {
                if (video.readyState >= 2) {
                  const hits = await detector.detect(video);
                  if (hits.length && hits[0].rawValue) { finish(hits[0].rawValue); return; }
                }
              } catch { /* a bad frame is normal; keep scanning */ }
              if (!cancelled && !doneRef.current) timerRef.current = window.setTimeout(tick, 120);
            };
            void tick();
            return;
          } catch { /* fall through to ZXing */ }
        }

        const reader = await makeZxingReader();
        if (cancelled || doneRef.current) { stopCamera(); return; }
        controlsRef.current = await reader.decodeFromStream(stream, video, (result) => {
          if (result) finish(result.getText());
          // Non-decodes arrive here as errors every attempt — expected, ignore.
        });
        if (cancelled) stopCamera();
      } catch (e) {
        if (!cancelled && !doneRef.current) {
          setStatus("error");
          setError(cameraErrorMessage(e));
        }
      }
    })();

    return () => { cancelled = true; stopCamera(); };
  }, [attempt, finish, stopCamera]);

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  }

  async function decodePhoto(file: File) {
    setPhotoBusy(true);
    setError("");
    try {
      // Native detector on the still image first, ZXing as the fallback.
      const NativeCtor = (window as unknown as { BarcodeDetector?: NativeDetectorCtor }).BarcodeDetector;
      if (NativeCtor && "createImageBitmap" in window) {
        try {
          const bitmap = await createImageBitmap(file);
          const hits = await new NativeCtor({ formats: NATIVE_FORMATS }).detect(bitmap);
          bitmap.close?.();
          if (hits.length && hits[0].rawValue) { finish(hits[0].rawValue); return; }
        } catch { /* fall through to ZXing */ }
      }
      const reader = await makeZxingReader();
      const url = URL.createObjectURL(file);
      try {
        const result = await reader.decodeFromImageUrl(url);
        finish(result.getText());
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      setError("Couldn't read a code in that photo. Get closer, fill the frame with the label, keep it flat and well lit, then try again.");
    } finally {
      setPhotoBusy(false);
    }
  }

  return (
    <div className="overlay" role="dialog" aria-label={title}>
      <div className="sheet">
        <div className="row-between">
          <h2 className="no-margin">{title}</h2>
          <button className="btn ghost" onClick={() => { stopCamera(); onClose(); }}>Cancel</button>
        </div>
        <p className="muted scan-help">
          Point the camera at a barcode or QR code. Hold steady — it reads on its own, no button to press.
        </p>

        <div className="scan-frame">
          <video ref={videoRef} className="scan-video" muted playsInline autoPlay />
          <div className={`scan-reticle ${status === "found" ? "found" : ""}`} aria-hidden>
            <span className="corner tl" /><span className="corner tr" />
            <span className="corner bl" /><span className="corner br" />
            {status === "scanning" && <span className="scan-line" />}
          </div>
          <div className="scan-status" role="status">
            {status === "starting" && "Starting camera…"}
            {status === "scanning" && "Scanning… line the code up inside the frame"}
            {status === "found" && `✓ Found it: ${foundCode}`}
            {status === "error" && "Camera not available"}
          </div>
        </div>

        {error && <p className="notice">{error}</p>}

        <div className="row">
          {torchSupported && status === "scanning" && (
            <button className="btn" onClick={() => void toggleTorch()}>
              {torchOn ? "Turn torch off" : "Turn torch on"}
            </button>
          )}
          {status === "error" && (
            <button className="btn primary" onClick={() => setAttempt((a) => a + 1)}>
              Try camera again
            </button>
          )}
        </div>

        <label className="btn primary block">
          {photoBusy ? "Reading photo…" : "Take a photo of the label instead"}
          <input
            type="file" accept="image/*" capture="environment" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void decodePhoto(f); e.target.value = ""; }}
          />
        </label>
        <div className="row">
          <input
            className="input" placeholder="Or type the part number / barcode"
            value={manual} onChange={(e) => setManual(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && manual.trim()) finish(manual); }}
          />
          <button className="btn" disabled={!manual.trim()} onClick={() => finish(manual)}>Use this code</button>
        </div>
      </div>
    </div>
  );
}

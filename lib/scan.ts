import { AppState, Job, Location, Part } from "./types";
import { findPartByCode } from "./store";

/**
 * Scanned-code formats. Printed QR labels carry a type prefix so the
 * scanner always knows what it is looking at:
 *   LOC:<location code>   e.g. LOC:BIN-C1   (location labels)
 *   JOB:<job number>      e.g. JOB:RO-1042  (job labels, optional)
 *   PART:<part number>    e.g. PART:FLT-OIL-100 (part bin labels)
 * Supplier barcodes stay bare, exactly as printed by the supplier.
 *
 * Bare codes (typed in, old bin labels that encoded just the part
 * number, a location code read off the shelf) still work as a fallback:
 * a bare code that matches exactly one kind of thing routes to it. A
 * bare code matching more than one kind (say a part number that is also
 * a location code) is ambiguous and is NOT guessed — the user is told
 * to scan the printed QR label, whose prefix settles it.
 */
export type ScannedCode =
  | { kind: "location"; location: Location; raw: string }
  | { kind: "job"; job: Job; raw: string }
  | { kind: "part"; part: Part; raw: string }
  /** Prefixed label whose target isn't in the system (deleted/typo). */
  | { kind: "missing"; prefix: "LOC" | "JOB" | "PART"; value: string; raw: string }
  /** Bare code matching more than one kind of thing. */
  | { kind: "ambiguous"; matches: string[]; raw: string }
  /** Bare code matching nothing — treated as an unknown part barcode. */
  | { kind: "unknown"; raw: string };

export const locationPayload = (loc: Location) => `LOC:${loc.code}`;
export const jobPayload = (job: Job) => `JOB:${job.number}`;
export const partPayload = (part: Part) => `PART:${part.partNumber}`;

export function parseScannedCode(state: AppState, code: string): ScannedCode {
  const raw = code.trim();
  const m = /^(LOC|JOB|PART):(.+)$/i.exec(raw);
  if (m) {
    const prefix = m[1].toUpperCase() as "LOC" | "JOB" | "PART";
    const value = m[2].trim();
    const lower = value.toLowerCase();
    if (prefix === "LOC") {
      const location = state.locations.find((l) => l.code.toLowerCase() === lower);
      return location ? { kind: "location", location, raw } : { kind: "missing", prefix, value, raw };
    }
    if (prefix === "JOB") {
      const job = state.jobs.find((j) => j.number.toLowerCase() === lower);
      return job ? { kind: "job", job, raw } : { kind: "missing", prefix, value, raw };
    }
    const part = findPartByCode(state, value);
    return part ? { kind: "part", part, raw } : { kind: "missing", prefix, value, raw };
  }

  const lower = raw.toLowerCase();
  const part = findPartByCode(state, raw);
  const location = state.locations.find((l) => l.code.toLowerCase() === lower);
  const job = state.jobs.find((j) => j.number.toLowerCase() === lower);
  const matches = [
    part ? `part ${part.partNumber}` : "",
    location ? `location ${location.code}` : "",
    job ? `job ${job.number}` : "",
  ].filter(Boolean);
  if (matches.length > 1) return { kind: "ambiguous", matches, raw };
  if (part) return { kind: "part", part, raw };
  if (location) return { kind: "location", location, raw };
  if (job) return { kind: "job", job, raw };
  return { kind: "unknown", raw };
}

/** Plain-language message for codes that can't be routed. */
export function unroutableMessage(scanned: ScannedCode): string | null {
  switch (scanned.kind) {
    case "missing":
      return scanned.prefix === "LOC"
        ? `Location ${scanned.value} isn't in the system — check the label, or ask Admin to add that location.`
        : scanned.prefix === "JOB"
          ? `Job ${scanned.value} isn't in the system yet — check the label, or ask Admin to allow creating jobs for your role.`
          : `Part ${scanned.value} isn't in the system yet — ask Parts/Admin to add it.`;
    case "ambiguous":
      return `"${scanned.raw}" matches more than one thing (${scanned.matches.join(", ")}). Scan the printed QR label instead so it's clear which one you mean.`;
    default:
      return null;
  }
}

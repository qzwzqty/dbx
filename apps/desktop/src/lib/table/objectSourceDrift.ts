import type { ObjectSourceKind } from "@/types/database";

export interface ObjectSourceBaseline {
  /** Stable fingerprint of the normalized raw source read from the database. */
  fingerprint: string;
  objectType?: ObjectSourceKind;
  signature?: string;
}

export interface ObjectSourceDriftState {
  state: "changed" | "deleted";
  latestSource?: string;
  latestObjectType?: ObjectSourceKind;
  checkedAt: number;
}

export interface ObjectSourceSaveBlock {
  latestSource?: string;
  latestObjectType?: ObjectSourceKind;
  deleted: boolean;
  checkedAt: number;
}

/**
 * Mirrors the backend `normalize_content` rule: LF line endings and trailing
 * whitespace stripped per line. Used to compare a loaded source baseline with
 * a fresh database read without false positives from CRLF or trailing spaces.
 */
export function normalizeObjectSourceForComparison(source: string): string {
  let normalized = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.endsWith("\n")) normalized = normalized.slice(0, -1);
  return normalized
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n");
}

export function objectSourceContentChanged(baseline: string, current: string): boolean {
  return normalizeObjectSourceForComparison(baseline) !== normalizeObjectSourceForComparison(current);
}

/** Stable, compact fingerprint of normalized source; persists in open-tab state. */
export function objectSourceFingerprint(source: string): string {
  const normalized = normalizeObjectSourceForComparison(source);
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= BigInt(normalized.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `${normalized.length}:${hash.toString(16).padStart(16, "0")}`;
}

export function objectSourceMatchesBaseline(baseline: Pick<ObjectSourceBaseline, "fingerprint">, current: string): boolean {
  return baseline.fingerprint === objectSourceFingerprint(current);
}

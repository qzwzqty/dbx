import type { ObjectSourceKind } from "@/types/database";

export interface ObjectSourceBaseline {
  /** Raw object source as read from the database. */
  source: string;
  objectType: ObjectSourceKind;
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

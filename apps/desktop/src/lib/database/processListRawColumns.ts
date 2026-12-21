import type { QueryResult } from "@/types/database";
import type { ProcessColumn, ProcessRow } from "./processListDrivers";

const RAW_COLUMN_KEY_PREFIX = "__dbx_raw_col_";

export interface RawSessionColumnPlan {
  columns: ProcessColumn[];
  entries: { index: number; key: string }[];
}

function rawColumnKey(index: number): string {
  return `${RAW_COLUMN_KEY_PREFIX}${index}`;
}

function normalizeRawCell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return value.toISOString();
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return String(value);
    return serialized.length > 20_000 ? `${serialized.slice(0, 20_000)}…` : serialized;
  } catch {
    return String(value);
  }
}

/**
 * Build display columns for every raw result column not already represented by
 * a mapped session column. Used so engine-specific session fields such as
 * Oracle's OSUSER/PROCESS/TERMINAL or PostgreSQL's wait_event_type remain visible.
 */
export function createRawSessionColumnPlan(result: QueryResult | null | undefined, skipNames: readonly string[] = []): RawSessionColumnPlan {
  if (!result || !Array.isArray(result.columns)) return { columns: [], entries: [] };
  const skip = new Set(skipNames.map((name) => name.toLowerCase()));
  const columns: ProcessColumn[] = [];
  const entries: { index: number; key: string }[] = [];
  result.columns.forEach((rawName, index) => {
    const name = String(rawName);
    if (skip.has(name.toLowerCase())) return;
    const key = rawColumnKey(index);
    const type = result.column_types?.[index]?.trim();
    columns.push({ key, labelKey: "", label: name, type: type || undefined, mono: true, wide: true });
    entries.push({ index, key });
  });
  return { columns, entries };
}

export function attachRawSessionFields(row: ProcessRow, rawRow: readonly unknown[], plan: RawSessionColumnPlan): ProcessRow {
  for (const entry of plan.entries) {
    row[entry.key] = normalizeRawCell(rawRow[entry.index]);
  }
  return row;
}

export function withRawSessionColumns(baseColumns: ProcessColumn[], result: QueryResult | null | undefined, skipNames: readonly string[] = []): ProcessColumn[] {
  return [...baseColumns, ...createRawSessionColumnPlan(result, skipNames).columns];
}

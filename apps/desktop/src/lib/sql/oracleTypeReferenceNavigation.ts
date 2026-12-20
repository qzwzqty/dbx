/**
 * Oracle PL/SQL `%TYPE` attribute references (`table.column%TYPE`,
 * `schema.table.column%TYPE`).
 *
 * In a declaration section there is no SQL statement for the completion parser to
 * find a referenced table in, so Ctrl/Cmd+click only sees a two-part
 * `qualifier.name` and resolves neither the table nor the column. The `%TYPE`
 * suffix identifies the qualifier as a table (or view/synonym) and the last part
 * as one of its columns.
 */

import type { SqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";
import { isSqlIdentifierPart } from "@/lib/sql/sqlIdentifierCharacters";

export interface OracleTypeReferenceTable {
  name: string;
  quoted: boolean;
  schema?: string;
  schemaQuoted?: boolean;
}

export interface OracleTypeReference {
  table: OracleTypeReferenceTable;
  column: { name: string; quoted: boolean };
  /** Which part of the qualified identifier the click landed on. */
  clicked: "table" | "column" | "schema";
}

function topLevelDotPositions(source: string, start: number, end: number): number[] {
  const dots: number[] = [];
  let index = start;
  while (index < end) {
    const ch = source[index];
    if (ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      index += 1;
      while (index < end) {
        if (source[index] === close) {
          if (source[index + 1] === close) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (ch === ".") dots.push(index);
    index += 1;
  }
  return dots;
}

function attributeNameAfter(source: string, end: number): string | null {
  let index = end;
  while (index < source.length && /\s/.test(source[index] ?? "")) index += 1;
  if (source[index] !== "%") return null;
  index += 1;
  while (index < source.length && /\s/.test(source[index] ?? "")) index += 1;
  const start = index;
  while (index < source.length && isSqlIdentifierPart(source[index])) index += 1;
  return index > start ? source.slice(start, index).toUpperCase() : null;
}

/** Parse a click on `table.column%TYPE` / `schema.table.column%TYPE`; null elsewhere. */
export function parseOracleTypeReferenceAt(options: { source: string; position: number; identity: SqlObjectNavigationIdentity; dialectId: string }): OracleTypeReference | null {
  const { source, position, identity, dialectId } = options;
  if (dialectId !== "oracle") return null;
  const parts = identity.parts;
  if (parts.length < 2 || parts.length > 3) return null;
  if (attributeNameAfter(source, identity.end) !== "TYPE") return null;

  const dots = topLevelDotPositions(source, identity.start, identity.end);
  if (dots.length !== parts.length - 1) return null;
  const clickedIndex = dots.filter((dot) => dot < position).length;

  const columnPart = parts[parts.length - 1]!;
  if (parts.length === 2) {
    const tablePart = parts[0]!;
    return {
      table: { name: tablePart.value, quoted: tablePart.quoted },
      column: { name: columnPart.value, quoted: columnPart.quoted },
      clicked: clickedIndex === 0 ? "table" : "column",
    };
  }

  const schemaPart = parts[0]!;
  const tablePart = parts[1]!;
  return {
    table: { name: tablePart.value, quoted: tablePart.quoted, schema: schemaPart.value, schemaQuoted: schemaPart.quoted },
    column: { name: columnPart.value, quoted: columnPart.quoted },
    clicked: clickedIndex === 0 ? "schema" : clickedIndex === 1 ? "table" : "column",
  };
}

/**
 * Anchored type references in local declaration sections:
 * - Oracle / PostgreSQL PL/pgSQL: `table.column%TYPE` (`schema.table.column%TYPE`)
 * - MariaDB: `TYPE OF table.column`
 * - DB2 SQL PL: `ANCHOR DATA TYPE TO table.column` / `ANCHOR table.column`
 *
 * In a declaration section there is no SQL statement for the completion parser to
 * find a referenced table in, so Ctrl/Cmd+click only sees a qualified
 * `qualifier.name` and resolves neither the table nor the column. The anchor
 * syntax identifies the qualifier as a table (or view/synonym) and the last part
 * as one of its columns.
 */

import type { SqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";
import { isSqlIdentifierPart } from "@/lib/sql/sqlIdentifierCharacters";
import { localDeclarationDialectId } from "@/lib/sql/localDeclarationModel";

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

/** Words immediately before `start`, nearest last, up to `max` words. */
function precedingWords(source: string, start: number, max = 5): string[] {
  const words: string[] = [];
  let index = start;
  while (words.length < max) {
    while (index > 0 && /\s/.test(source[index - 1] ?? "")) index -= 1;
    const end = index;
    while (index > 0 && isSqlIdentifierPart(source[index - 1])) index -= 1;
    if (index === end) break;
    words.unshift(source.slice(index, end).toLowerCase());
  }
  return words;
}

function hasPrecedingAnchorSyntax(words: string[], dialectId: string): boolean {
  const last = words[words.length - 1];
  if (dialectId === "mysql") {
    // MariaDB `TYPE OF table.column`; `ROW TYPE OF table` has a single part and is
    // handled as a record declaration instead.
    return last === "of" && words[words.length - 2] === "type" && words[words.length - 3] !== "row";
  }
  if (dialectId === "db2") {
    // `ANCHOR table.column`, `ANCHOR DATA TYPE TO table.column` (and the optional `COLUMN`).
    const suffix = last === "column" ? words.slice(0, -1) : words;
    const end = suffix[suffix.length - 1];
    if (end === "anchor") return true;
    return end === "to" && suffix[suffix.length - 2] === "type" && suffix[suffix.length - 3] === "data" && suffix[suffix.length - 4] === "anchor";
  }
  return false;
}

/** Parse a click on an anchored type reference (`%TYPE`, MariaDB `TYPE OF`, DB2 `ANCHOR`); null elsewhere. */
export function parseAnchoredTypeReferenceAt(options: { source: string; position: number; identity: SqlObjectNavigationIdentity; dialectId: string; databaseType?: string }): OracleTypeReference | null {
  const { source, position, identity, dialectId, databaseType } = options;
  const effectiveDialect = localDeclarationDialectId(dialectId, databaseType);
  if (effectiveDialect !== "oracle" && effectiveDialect !== "postgres" && effectiveDialect !== "mysql" && effectiveDialect !== "db2") return null;
  const parts = identity.parts;
  if (parts.length < 2 || parts.length > 3) return null;

  const percentType = (effectiveDialect === "oracle" || effectiveDialect === "postgres") && attributeNameAfter(source, identity.end) === "TYPE";
  if (!percentType && !hasPrecedingAnchorSyntax(precedingWords(source, identity.start), effectiveDialect)) return null;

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

/** Parse a click on `table.column%TYPE` / `schema.table.column%TYPE`; null elsewhere. */
export function parsePercentTypeReferenceAt(options: { source: string; position: number; identity: SqlObjectNavigationIdentity; dialectId: string; databaseType?: string }): OracleTypeReference | null {
  return parseAnchoredTypeReferenceAt(options);
}

/** Backwards-compatible alias. */
export const parseOracleTypeReferenceAt = parsePercentTypeReferenceAt;

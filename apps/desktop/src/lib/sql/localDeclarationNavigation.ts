/**
 * Ctrl/Cmd+click navigation for local declarations inside stored routines
 * (parameters, variables, constants, cursors, exceptions and local types).
 *
 * This is a lightweight symbol model rather than a full PSI: one token pass builds the
 * scope tree and records each declaration with its name span. Lookup starts at the
 * innermost scope containing the click and walks outward, matching DataGrip's scope-chain
 * resolution: a declaration is visible only inside its own scope, inner scopes shadow outer
 * ones, and unquoted names follow each dialect's case-folding rule.
 */

import type { SqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";
import { findLocalDeclaration, localDeclarationDialectId, type LocalDeclarationNavigation, type LocalRowFieldReference, type LocalScope } from "@/lib/sql/localDeclarationModel";
import { isOracleAttributeReferenceAt, parseOracleLocalDeclarations } from "@/lib/sql/oracleLocalDeclarations";
import { parseMysqlLocalDeclarations } from "@/lib/sql/mysqlLocalDeclarations";
import { parseSqlServerLocalDeclarations } from "@/lib/sql/sqlServerLocalDeclarations";
import { parsePostgresLocalDeclarations } from "@/lib/sql/postgresLocalDeclarations";
import { parseDb2LocalDeclarations } from "@/lib/sql/db2LocalDeclarations";

export type { LocalDeclaration, LocalDeclarationKind, LocalDeclarationNavigation, LocalRowFieldReference, LocalRowTypeReference } from "@/lib/sql/localDeclarationModel";

const cache = new Map<string, LocalScope[]>();
const MAX_CACHE_ENTRIES = 6;

function cachedScopes(dialectId: string, source: string): LocalScope[] {
  const key = `${dialectId}:${source}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  let scopes: LocalScope[];
  switch (dialectId) {
    case "oracle":
      scopes = parseOracleLocalDeclarations(source);
      break;
    case "mysql":
      scopes = parseMysqlLocalDeclarations(source);
      break;
    case "sqlserver":
      scopes = parseSqlServerLocalDeclarations(source);
      break;
    case "postgres":
      scopes = parsePostgresLocalDeclarations(source);
      break;
    case "db2":
      scopes = parseDb2LocalDeclarations(source);
      break;
    default:
      scopes = [];
      break;
  }
  cache.set(key, scopes);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return scopes;
}

/**
 * The base identifier of a qualified name at `position`: for `lr_row.attribute1` a click on
 * `lr_row` resolves to the local record variable, while a click on the field itself does not.
 */
function localReferenceNameAt(position: number, identity: SqlObjectNavigationIdentity): { name: string; quoted: boolean } | null {
  if (identity.parts.length === 1) return { name: identity.name, quoted: identity.nameQuoted };
  const first = identity.parts[0];
  if (!first) return null;
  const firstEnd = identity.start + (first.quoted ? first.value.length + 2 : first.value.length);
  if (position >= identity.start && position < firstEnd) return { name: first.value, quoted: first.quoted };
  return null;
}

/**
 * Resolve a bare or qualified local identifier click to a routine-local declaration in the
 * current document. Returns null for unsupported dialects, attribute references
 * (`x%ROWTYPE`), record-field clicks and clicks on a declaration itself.
 */
export function resolveLocalDeclarationNavigation(options: { source: string; position: number; identity: SqlObjectNavigationIdentity; dialectId: string; databaseType?: string }): LocalDeclarationNavigation | null {
  const { source, position, identity, dialectId, databaseType } = options;
  const localDialectId = localDeclarationDialectId(dialectId, databaseType);
  if (localDialectId !== "oracle" && localDialectId !== "mysql" && localDialectId !== "sqlserver" && localDialectId !== "postgres" && localDialectId !== "db2") return null;
  if ((localDialectId === "oracle" || localDialectId === "postgres") && isOracleAttributeReferenceAt(source, position)) return null;
  const reference = localReferenceNameAt(position, identity);
  if (!reference) return null;

  const scopes = cachedScopes(localDialectId, source);
  return findLocalDeclaration(scopes, position, reference, localDialectId);
}

/**
 * Resolve a field click on a `%ROWTYPE` record (`lr_row.enable_flag`, PostgreSQL
 * `r_order.status`) to the table whose columns the record mirrors, so the caller can
 * open that column's metadata panel. Returns null when the base identifier is not a
 * `%ROWTYPE` record or the click is on the record name itself.
 */
export function resolveLocalRowFieldReference(options: { source: string; position: number; identity: SqlObjectNavigationIdentity; dialectId: string; databaseType?: string }): LocalRowFieldReference | null {
  const { source, position, identity, dialectId, databaseType } = options;
  const localDialectId = localDeclarationDialectId(dialectId, databaseType);
  if (localDialectId !== "oracle" && localDialectId !== "postgres" && localDialectId !== "mysql" && localDialectId !== "db2") return null;
  if (identity.parts.length !== 2) return null;
  const [recordPart, fieldPart] = identity.parts;
  if (!recordPart || !fieldPart) return null;
  const recordEnd = identity.start + (recordPart.quoted ? recordPart.value.length + 2 : recordPart.value.length);
  // The click must be on the field part, not on the record name.
  if (position < recordEnd + 1) return null;

  const scopes = cachedScopes(localDialectId, source);
  const navigation = findLocalDeclaration(scopes, position, { name: recordPart.value, quoted: recordPart.quoted }, localDialectId);
  if (!navigation?.declaration.rowType) return null;
  return {
    record: navigation.declaration,
    rowType: navigation.declaration.rowType,
    field: { name: fieldPart.value, quoted: fieldPart.quoted },
  };
}

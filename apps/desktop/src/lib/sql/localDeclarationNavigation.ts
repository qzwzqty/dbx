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
import { findLocalDeclaration, type LocalDeclarationNavigation, type LocalScope } from "@/lib/sql/localDeclarationModel";
import { isOracleAttributeReferenceAt, parseOracleLocalDeclarations } from "@/lib/sql/oracleLocalDeclarations";
import { parseMysqlLocalDeclarations } from "@/lib/sql/mysqlLocalDeclarations";
import { parseSqlServerLocalDeclarations } from "@/lib/sql/sqlServerLocalDeclarations";
import { parsePostgresLocalDeclarations } from "@/lib/sql/postgresLocalDeclarations";

export type { LocalDeclaration, LocalDeclarationKind, LocalDeclarationNavigation } from "@/lib/sql/localDeclarationModel";

const cache = new Map<string, LocalScope[]>();
const MAX_CACHE_ENTRIES = 4;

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
export function resolveLocalDeclarationNavigation(options: { source: string; position: number; identity: SqlObjectNavigationIdentity; dialectId: string }): LocalDeclarationNavigation | null {
  const { source, position, identity, dialectId } = options;
  if (dialectId !== "oracle" && dialectId !== "mysql" && dialectId !== "sqlserver" && dialectId !== "postgres") return null;
  if (dialectId === "oracle" && isOracleAttributeReferenceAt(source, position)) return null;
  const reference = localReferenceNameAt(position, identity);
  if (!reference) return null;

  const scopes = cachedScopes(dialectId, source);
  return findLocalDeclaration(scopes, position, reference, dialectId);
}

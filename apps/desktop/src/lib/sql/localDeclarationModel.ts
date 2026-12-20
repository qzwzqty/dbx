import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenIsIdentifier, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";

export type LocalDeclarationKind = "parameter" | "variable" | "constant" | "cursor" | "exception" | "type" | "subprogram" | "label" | "loop_variable" | "self";

/** Oracle `table%ROWTYPE` / `schema.table%ROWTYPE` reference attached to a declaration. */
export interface LocalRowTypeReference {
  table: string;
  tableQuoted: boolean;
  schema?: string;
  schemaQuoted?: boolean;
}

export interface LocalDeclaration {
  /** Unquoted identifier text, case preserved. */
  name: string;
  quoted: boolean;
  kind: LocalDeclarationKind;
  nameSpan: { start: number; end: number };
  /** For Oracle `%ROWTYPE` records: the table whose columns the record mirrors. */
  rowType?: LocalRowTypeReference;
}

export interface LocalScope {
  /** Scope flavour (routine, block, package, ...), dialect-specific. */
  kind?: string;
  start: number;
  end: number;
  parent?: LocalScope;
  declarations: LocalDeclaration[];
  /** SQL Server batch-scoped variables must be declared before the reference. */
  requireDeclaredBefore?: boolean;
}

export interface LocalDeclarationNavigation {
  declaration: LocalDeclaration;
  nameSpan: { start: number; end: number };
}

/** A field click on a `%ROWTYPE` record: `record.field`. */
export interface LocalRowFieldReference {
  record: LocalDeclaration;
  rowType: LocalRowTypeReference;
  field: { name: string; quoted: boolean };
}

export function identifierName(token: SqlSemanticToken): string {
  return token.kind === "quoted_identifier" ? unquoteSqlSemanticIdentifier(token) : token.text;
}

export function identifierDeclaration(token: SqlSemanticToken, kind: LocalDeclarationKind): LocalDeclaration {
  return {
    name: identifierName(token),
    quoted: token.kind === "quoted_identifier",
    kind,
    nameSpan: { start: token.span.start, end: token.span.end },
  };
}

/**
 * Read `[schema.]table` at `startIndex` (at most two parts). Returns the table identity and
 * the index just past it, so callers can inspect a dialect-specific type anchor.
 */
export function readTableReference(tokens: readonly SqlSemanticToken[], startIndex: number): { reference: LocalRowTypeReference; next: number } | undefined {
  const parts: SqlSemanticToken[] = [];
  let index = startIndex;
  const first = tokens[index];
  if (!tokenIsIdentifier(first)) return undefined;
  parts.push(first);
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) {
    parts.push(tokens[index + 1]!);
    index += 2;
  }
  const table = parts[parts.length - 1]!;
  const schema = parts.length === 2 ? parts[0]! : undefined;
  return {
    reference: {
      table: identifierName(table),
      tableQuoted: table.kind === "quoted_identifier",
      ...(schema ? { schema: identifierName(schema), schemaQuoted: schema.kind === "quoted_identifier" } : {}),
    },
    next: index,
  };
}

/**
 * Read `[schema.]table%ROWTYPE` starting at `startIndex` (Oracle, PostgreSQL PL/pgSQL).
 * Returns the table identity so a field click on the record can resolve column metadata.
 */
export function readRowTypeReference(tokens: readonly SqlSemanticToken[], startIndex: number): LocalRowTypeReference | undefined {
  const parsed = readTableReference(tokens, startIndex);
  if (!parsed) return undefined;
  if (tokens[parsed.next]?.text !== "%") return undefined;
  const attribute = tokens[parsed.next + 1];
  if (attribute?.kind !== "word" || attribute.normalized !== "rowtype") return undefined;
  return parsed.reference;
}

export function containsPosition(span: { start: number; end: number }, position: number): boolean {
  return position >= span.start && position <= span.end;
}

export function normalizeLocalName(name: string, quoted: boolean, dialectId: string): string {
  if (dialectId === "oracle" || dialectId === "db2") return quoted ? name : name.toUpperCase();
  if (dialectId === "postgres") return quoted ? name : name.toLowerCase();
  return name.toLowerCase();
}

/**
 * DB2 has no semantic dialect adapter of its own and resolves to "generic"; pick its
 * local-declaration parser from the connection's database type instead. OSCAR and Xugu
 * also resolve to "generic" but use Oracle-compatible PL/SQL.
 */
export function localDeclarationDialectId(dialectId: string, databaseType?: string): string {
  if (databaseType === "db2") return "db2";
  if (databaseType === "oscar" || databaseType === "xugu") return "oracle";
  return dialectId;
}

export function findLocalDeclaration(scopes: readonly LocalScope[], position: number, reference: { name: string; quoted: boolean }, dialectId: string): LocalDeclarationNavigation | null {
  let innermost: LocalScope | undefined;
  for (const scope of scopes) {
    if (!containsPosition(scope, position)) continue;
    if (!innermost || scope.end - scope.start < innermost.end - innermost.start) innermost = scope;
  }
  if (!innermost) return null;

  const referenceName = normalizeLocalName(reference.name, reference.quoted, dialectId);
  for (let scope: LocalScope | undefined = innermost; scope; scope = scope.parent) {
    for (const declaration of scope.declarations) {
      if (normalizeLocalName(declaration.name, declaration.quoted, dialectId) !== referenceName) continue;
      if (containsPosition(declaration.nameSpan, position)) return null;
      if (scope.requireDeclaredBefore && declaration.nameSpan.start > position) continue;
      return { declaration, nameSpan: declaration.nameSpan };
    }
  }
  return null;
}

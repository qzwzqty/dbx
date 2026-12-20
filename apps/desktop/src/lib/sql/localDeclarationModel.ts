import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";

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

export function containsPosition(span: { start: number; end: number }, position: number): boolean {
  return position >= span.start && position <= span.end;
}

export function normalizeLocalName(name: string, quoted: boolean, dialectId: string): string {
  if (dialectId === "oracle" || dialectId === "db2") return quoted ? name : name.toUpperCase();
  if (dialectId === "postgres") return quoted ? name : name.toLowerCase();
  return name.toLowerCase();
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

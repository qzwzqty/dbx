/**
 * MySQL / MariaDB stored-routine local declaration scopes.
 *
 * Parameters live in the routine scope; `DECLARE` variables, cursors and conditions live
 * in the `BEGIN ... END` block that declares them.
 */

import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { identifierDeclaration, normalizeLocalName, readTableReference, type LocalDeclaration, type LocalDeclarationKind, type LocalScope } from "@/lib/sql/localDeclarationModel";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";

type ScopeKind = "script" | "routine" | "block" | "case";

interface Scope extends LocalScope {
  kind: ScopeKind;
  depth: number;
  parent?: Scope;
}

const OTHER_CREATE_OBJECTS = new Set(["table", "view", "trigger", "event", "database", "schema", "index", "user", "role"]);
const PARAMETER_MODIFIERS = new Set(["in", "out", "inout"]);
const HANDLER_ACTIONS = new Set(["continue", "exit", "undo"]);

function isMysqlIdentifier(token: SqlSemanticToken | undefined): token is SqlSemanticToken {
  if (!token) return false;
  if (token.kind === "word") return !token.text.startsWith("@");
  return token.kind === "quoted_identifier" && token.quote === "`";
}

function parseParameterList(tokens: readonly SqlSemanticToken[], openIndex: number, declarations: LocalDeclaration[]): number {
  const openDepth = tokens[openIndex]!.depth;
  let index = openIndex + 1;
  let expectName = true;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === openDepth && token.text === ")") return index + 1;
    if (token.depth === openDepth + 1) {
      if (token.text === ",") {
        expectName = true;
      } else if (expectName) {
        if (token.kind === "word" && PARAMETER_MODIFIERS.has(token.normalized)) {
          // IN / OUT / INOUT modifier before the parameter name.
        } else if (isMysqlIdentifier(token)) {
          declarations.push(identifierDeclaration(token, "parameter"));
          expectName = false;
        }
      }
    }
    index += 1;
  }
  return index;
}

function parseRoutineHeader(tokens: readonly SqlSemanticToken[], createIndex: number): { next: number; parameters: LocalDeclaration[] } | null {
  let index = createIndex + 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.text === ";") return null;
    if (token.depth === 0 && token.kind === "word") {
      if (token.normalized === "procedure" || token.normalized === "function") break;
      if (OTHER_CREATE_OBJECTS.has(token.normalized)) return null;
    }
    index += 1;
  }
  if (index >= tokens.length) return null;
  index += 1;
  if (!isMysqlIdentifier(tokens[index])) return null;
  index += 1;
  if (tokens[index]?.text === "." && isMysqlIdentifier(tokens[index + 1])) index += 2;

  const parameters: LocalDeclaration[] = [];
  if (tokens[index]?.text === "(") {
    index = parseParameterList(tokens, index, parameters);
  }
  return { next: index, parameters };
}

function skipToSemicolon(tokens: readonly SqlSemanticToken[], startIndex: number): number {
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.text === ";") return index + 1;
  }
  return tokens.length;
}

function parseDeclareStatement(tokens: readonly SqlSemanticToken[], declareIndex: number, scope: Scope): number {
  const next = tokens[declareIndex + 1];
  const afterNext = tokens[declareIndex + 2];
  if (next?.kind === "word" && HANDLER_ACTIONS.has(next.normalized) && afterNext?.kind === "word" && afterNext.normalized === "handler") {
    return skipToSemicolon(tokens, declareIndex + 1);
  }

  const names: SqlSemanticToken[] = [];
  let index = declareIndex + 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!isMysqlIdentifier(token)) break;
    names.push(token);
    index += 1;
    if (tokens[index]?.text !== ",") break;
    index += 1;
  }
  const typeToken = tokens[index];
  const typeWord = typeToken?.kind === "word" ? typeToken.normalized : "";
  let kind: LocalDeclarationKind = "variable";
  if (typeWord === "cursor") kind = "cursor";
  else if (typeWord === "condition") kind = "exception";
  if (names.length > 0 && (kind === "variable" || names.length === 1)) {
    // MariaDB `DECLARE rec ROW TYPE OF table;` — the record mirrors the table's columns.
    // `ROW TYPE OF cursor` mirrors a cursor, not a table, so it carries no column metadata.
    const rowType = kind === "variable" ? readMariadbRowType(tokens, index, scope) : undefined;
    for (const name of names) {
      const declaration = identifierDeclaration(name, kind);
      if (rowType) declaration.rowType = rowType;
      scope.declarations.push(declaration);
    }
  }
  return skipToSemicolon(tokens, index);
}

/** `ROW TYPE OF [schema.]table` starting at `index` (MariaDB 10.3+). */
function readMariadbRowType(tokens: readonly SqlSemanticToken[], index: number, scope: Scope): LocalDeclaration["rowType"] {
  const row = tokens[index];
  const type = tokens[index + 1];
  const of = tokens[index + 2];
  if (row?.kind !== "word" || row.normalized !== "row") return undefined;
  if (type?.kind !== "word" || type.normalized !== "type") return undefined;
  if (of?.kind !== "word" || of.normalized !== "of") return undefined;
  const reference = readTableReference(tokens, index + 3);
  if (!reference) return undefined;
  const cursorTarget = scope.declarations.some((declaration) => declaration.kind === "cursor" && normalizeLocalName(declaration.name, declaration.quoted, "mysql") === normalizeLocalName(reference.reference.table, reference.reference.tableQuoted, "mysql") && !reference.reference.schema);
  return cursorTarget ? undefined : reference.reference;
}

function parseRoutineTokens(tokens: readonly SqlSemanticToken[], start: number, end: number): LocalScope[] {
  const scopes: LocalScope[] = [];
  const script: Scope = { kind: "script", depth: -1, start, end, declarations: [] };
  scopes.push(script);
  const stack: Scope[] = [script];

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const top = stack[stack.length - 1]!;
    const word = token.kind === "word" && tokens[index - 1]?.text !== "." ? token.normalized : "";

    if (top.kind === "script") {
      if (word === "create" && token.depth === 0) {
        const header = parseRoutineHeader(tokens, index);
        if (header) {
          const routine: Scope = { kind: "routine", depth: 0, start: token.span.start, end, parent: script, declarations: header.parameters };
          scopes.push(routine);
          stack.push(routine);
          index = header.next;
          continue;
        }
      }
      index += 1;
      continue;
    }

    if (word === "declare" && token.depth === 0 && (top.kind === "block" || top.kind === "routine")) {
      index = parseDeclareStatement(tokens, index, top);
      continue;
    }
    if (word === "begin" && token.depth === 0) {
      const block: Scope = { kind: "block", depth: 0, start: token.span.start, end, parent: top, declarations: [] };
      scopes.push(block);
      stack.push(block);
      index += 1;
      continue;
    }
    if (word === "case") {
      const caseScope: Scope = { kind: "case", depth: token.depth, start: token.span.start, end: token.span.end, parent: top, declarations: [] };
      scopes.push(caseScope);
      stack.push(caseScope);
      index += 1;
      continue;
    }
    if (word === "end") {
      const suffix = tokens[index + 1];
      const suffixWord = suffix?.kind === "word" ? suffix.normalized : "";
      if (suffixWord === "if" || suffixWord === "loop" || suffixWord === "while" || suffixWord === "repeat") {
        index += 2;
        continue;
      }
      if (suffixWord === "case") {
        if (top.kind === "case" && top.depth === token.depth) {
          stack.pop();
          top.end = suffix!.span.end;
        }
        index += 2;
        continue;
      }
      if (top.kind === "case" && top.depth === token.depth) {
        stack.pop();
        top.end = token.span.end;
        index += 1;
        continue;
      }
      if (top.kind === "block" && top.depth === token.depth) {
        stack.pop();
        top.end = token.span.end;
        const parent = stack[stack.length - 1];
        if (parent?.kind === "routine") {
          stack.pop();
          parent.end = token.span.end;
        }
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (token.text === ";" && token.depth === 0 && top.kind === "routine") {
      // Single-statement routine body (`RETURN expr;`) has no BEGIN ... END.
      stack.pop();
      top.end = token.span.end;
      index += 1;
      continue;
    }
    index += 1;
  }

  return scopes;
}

export function parseMysqlLocalDeclarations(source: string): LocalScope[] {
  const scopes: LocalScope[] = [];
  // A DELIMITER script (e.g. `DELIMITER $$`) would make `$$` look like a dollar-quoted
  // string to the tokenizer, so isolate each statement with the MySQL-aware splitter first.
  const ranges = splitSqlStatementRanges(source, "mysql");
  for (const range of ranges) {
    const slice = source.slice(range.from, range.to);
    if (!/\b(?:procedure|function)\b/i.test(slice)) continue;
    const tokens = tokenizeSqlSemantic(slice, "mysql", { mysqlDoubleQuoteIsString: true })
      .filter((token) => token.kind !== "comment")
      .map((token) => ({ ...token, span: { start: token.span.start + range.from, end: token.span.end + range.from } }));
    scopes.push(...parseRoutineTokens(tokens, range.from, range.to));
  }
  return scopes;
}

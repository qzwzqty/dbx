/**
 * DB2 SQL PL local declaration scopes.
 *
 * Routine parameters, compound-statement `DECLARE` items (variables, cursors, conditions,
 * handlers), labelled blocks, and the implicit variable of a `FOR v AS ... DO` loop.
 */

import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenIsIdentifier, tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { identifierDeclaration, normalizeLocalName, readTableReference, type LocalDeclaration, type LocalDeclarationKind, type LocalScope } from "@/lib/sql/localDeclarationModel";

type ScopeKind = "script" | "routine" | "block" | "loop" | "case";

interface Scope extends LocalScope {
  kind: ScopeKind;
  parent?: Scope;
}

const OTHER_CREATE_OBJECTS = new Set(["table", "view", "trigger", "index", "schema", "database", "sequence", "alias", "type", "variable"]);
const PARAMETER_MODIFIERS = new Set(["in", "out", "inout"]);
const HANDLER_ACTIONS = new Set(["continue", "exit", "undo"]);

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
          // parameter mode prefix
        } else if (tokenIsIdentifier(token)) {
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
  if (tokens[index]?.kind === "word" && tokens[index]!.normalized === "or" && tokens[index + 1]?.kind === "word" && tokens[index + 1]!.normalized === "replace") index += 2;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.text === ";") return null;
    if (token.depth === 0 && token.kind === "word") {
      if (token.normalized === "procedure" || token.normalized === "function" || token.normalized === "method") break;
      if (OTHER_CREATE_OBJECTS.has(token.normalized)) return null;
    }
    index += 1;
  }
  if (index >= tokens.length) return null;
  index += 1;
  if (!tokenIsIdentifier(tokens[index])) return null;
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) index += 2;

  const parameters: LocalDeclaration[] = [];
  if (tokens[index]?.text === "(") index = parseParameterList(tokens, index, parameters);
  return { next: index, parameters };
}

function skipToSemicolon(tokens: readonly SqlSemanticToken[], startIndex: number): number {
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.text === ";") return index + 1;
  }
  return tokens.length;
}

/**
 * Skip a compound statement (`BEGIN ... END`) or a single statement up to its `;`.
 * Returns the index just after the construct.
 */
function skipStatement(tokens: readonly SqlSemanticToken[], startIndex: number): number {
  const first = tokens[startIndex];
  if (!first) return tokens.length;
  if (!(first.kind === "word" && first.normalized === "begin")) return skipToSemicolon(tokens, startIndex);
  let depth = 0;
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth !== 0 || token.kind !== "word") continue;
    const word = token.normalized;
    if (word === "begin" || word === "if" || word === "while" || word === "loop" || word === "repeat" || word === "for" || word === "case") {
      depth += 1;
      continue;
    }
    if (word !== "end") continue;
    const next = tokens[index + 1];
    const nextWord = next?.kind === "word" ? next.normalized : "";
    if (nextWord === "if" || nextWord === "while" || nextWord === "loop" || nextWord === "repeat" || nextWord === "for" || nextWord === "case") {
      index += 1;
      depth -= 1;
      if (depth === 0) return index + 1;
      continue;
    }
    depth -= 1;
    if (depth === 0) {
      let cursor = index + 1;
      if (tokenIsIdentifier(tokens[cursor]) && tokens[cursor + 1]?.text === ";") cursor += 2;
      else if (tokens[cursor]?.text === ";") cursor += 1;
      return cursor;
    }
  }
  return tokens.length;
}

function parseDeclareStatement(tokens: readonly SqlSemanticToken[], declareIndex: number, scope: Scope): number {
  const next = tokens[declareIndex + 1];
  const afterNext = tokens[declareIndex + 2];
  if (next?.kind === "word" && HANDLER_ACTIONS.has(next.normalized) && afterNext?.kind === "word" && afterNext.normalized === "handler") {
    // `DECLARE CONTINUE HANDLER FOR ... <statement>`: a single statement or `BEGIN ... END`.
    let cursor = declareIndex + 3;
    while (cursor < tokens.length) {
      const token = tokens[cursor]!;
      if (token.depth === 0 && token.kind === "word" && token.normalized === "begin") break;
      if (token.depth === 0 && token.text === ";") return cursor + 1;
      cursor += 1;
    }
    if (cursor < tokens.length) return skipStatement(tokens, cursor);
    return tokens.length;
  }

  const names: SqlSemanticToken[] = [];
  let index = declareIndex + 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!tokenIsIdentifier(token)) break;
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
    // `DECLARE rec ANCHOR ROW OF table;` / `ANCHOR DATA TYPE TO ROW OF table`.
    const rowType = kind === "variable" ? readDb2AnchorRow(tokens, index, scope) : undefined;
    for (const name of names) {
      const declaration = identifierDeclaration(name, kind);
      if (rowType) declaration.rowType = rowType;
      scope.declarations.push(declaration);
    }
  }
  return skipToSemicolon(tokens, index);
}

/**
 * `ANCHOR ROW [OF] [schema.]table` or `ANCHOR DATA TYPE TO ROW [OF] [schema.]table`
 * starting at `index`. Column anchors (`ANCHOR DATA TYPE TO table.column`) are not row types.
 */
function readDb2AnchorRow(tokens: readonly SqlSemanticToken[], index: number, scope: Scope): LocalDeclaration["rowType"] {
  const word = (offset: number) => {
    const token = tokens[index + offset];
    return token?.kind === "word" ? token.normalized : "";
  };
  if (word(0) !== "anchor") return undefined;
  let cursor = 1;
  if (word(1) === "data" && word(2) === "type" && word(3) === "to") cursor = 4;
  if (word(cursor) !== "row") return undefined;
  cursor += 1;
  if (word(cursor) === "of") cursor += 1;
  const reference = readTableReference(tokens, index + cursor);
  if (!reference) return undefined;
  // `ANCHOR ROW OF cursor` mirrors a cursor, not a table.
  const cursorTarget = scope.declarations.some((declaration) => declaration.kind === "cursor" && normalizeLocalName(declaration.name, declaration.quoted, "db2") === normalizeLocalName(reference.reference.table, reference.reference.tableQuoted, "db2") && !reference.reference.schema);
  return cursorTarget ? undefined : reference.reference;
}

export function parseDb2LocalDeclarations(source: string): LocalScope[] {
  const tokens = tokenizeSqlSemantic(source, "generic").filter((token) => token.kind !== "comment");
  const scopes: Scope[] = [];
  const script: Scope = { kind: "script", start: 0, end: source.length, declarations: [] };
  scopes.push(script);
  const stack: Scope[] = [script];

  let pendingLoopVar: SqlSemanticToken | undefined;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const top = stack[stack.length - 1]!;
    const word = token.kind === "word" ? token.normalized : "";

    if (top.kind === "script") {
      if (word === "create" && token.depth === 0) {
        const header = parseRoutineHeader(tokens, index);
        if (header) {
          const routine: Scope = { kind: "routine", start: token.span.start, end: source.length, parent: script, declarations: header.parameters };
          scopes.push(routine);
          stack.push(routine);
          index = header.next;
          continue;
        }
      }
      index += 1;
      continue;
    }

    if (top.kind === "case") {
      if (word === "end" && token.depth === 0) {
        const next = tokens[index + 1];
        if (next?.kind === "word" && next.normalized === "case") {
          top.end = next.span.end;
          stack.pop();
          index += 2;
          continue;
        }
      }
      index += 1;
      continue;
    }

    if (word === "declare" && token.depth === 0 && top.kind === "block") {
      index = parseDeclareStatement(tokens, index, top);
      continue;
    }
    if (word === "begin" && token.depth === 0) {
      const block: Scope = { kind: "block", start: token.span.start, end: source.length, parent: top, declarations: [] };
      scopes.push(block);
      stack.push(block);
      // `BEGIN ATOMIC` is the routine body; `ATOMIC` is not a statement on its own.
      index += tokens[index + 1]?.kind === "word" && tokens[index + 1]!.normalized === "atomic" ? 2 : 1;
      continue;
    }
    if (word === "case" && token.depth === 0) {
      const caseScope: Scope = { kind: "case", start: token.span.start, end: token.span.end, parent: top, declarations: [] };
      scopes.push(caseScope);
      stack.push(caseScope);
      index += 1;
      continue;
    }
    if (word === "for" && token.depth === 0) {
      const variable = tokens[index + 1];
      const asKeyword = tokens[index + 2];
      if (tokenIsIdentifier(variable) && asKeyword?.kind === "word" && asKeyword.normalized === "as") {
        pendingLoopVar = variable;
      }
      index += 1;
      continue;
    }
    if (word === "do" && token.depth === 0) {
      const declarations = pendingLoopVar ? [identifierDeclaration(pendingLoopVar, "loop_variable")] : [];
      pendingLoopVar = undefined;
      const loop: Scope = { kind: "loop", start: token.span.start, end: source.length, parent: top, declarations };
      scopes.push(loop);
      stack.push(loop);
      index += 1;
      continue;
    }
    if (word === "end" && token.depth === 0) {
      const next = tokens[index + 1];
      const nextWord = next?.kind === "word" ? next.normalized : "";
      if (nextWord === "if" || nextWord === "while" || nextWord === "loop" || nextWord === "repeat" || nextWord === "for") {
        if (nextWord === "loop" || nextWord === "for") {
          if (top.kind === "loop") {
            stack.pop();
            top.end = next!.span.end;
          }
        }
        index += 2;
        continue;
      }
      if (nextWord === "case") {
        index += 2;
        continue;
      }
      if (top.kind === "block" || top.kind === "loop") {
        stack.pop();
        top.end = token.span.end;
        const parent = stack[stack.length - 1];
        if (parent?.kind === "routine") {
          stack.pop();
          parent.end = token.span.end;
        }
        let cursor = index + 1;
        if (tokenIsIdentifier(tokens[cursor]) && tokens[cursor + 1]?.text === ";") cursor += 2;
        else if (tokens[cursor]?.text === ";") cursor += 1;
        index = cursor;
        continue;
      }
      index += 1;
      continue;
    }
    index += 1;
  }

  return scopes;
}

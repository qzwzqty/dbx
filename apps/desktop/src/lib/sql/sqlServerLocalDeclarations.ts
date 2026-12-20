/**
 * T-SQL local declaration scopes.
 *
 * SQL Server variables are batch-scoped: `DECLARE @x` is visible from the declaration
 * onward to the end of the current `GO` batch. Routine parameters (`@p`) are visible in
 * the routine's batch as well.
 */

import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { identifierDeclaration, type LocalDeclaration, type LocalScope } from "@/lib/sql/localDeclarationModel";

const BOUNDARY_KEYWORDS = new Set(["alter", "begin", "create", "declare", "delete", "drop", "end", "exec", "execute", "go", "if", "insert", "merge", "print", "raiserror", "return", "select", "set", "throw", "update", "while", "with"]);

function isVariableToken(token: SqlSemanticToken | undefined): token is SqlSemanticToken {
  return !!token && token.kind === "word" && /^@[A-Za-z_@$#][\w@$#]*$/u.test(token.text) && !token.text.startsWith("@@");
}

function tokenStartsLine(source: string, position: number): boolean {
  const lineStart = source.lastIndexOf("\n", Math.max(0, position - 1)) + 1;
  return source.slice(lineStart, position).trim().length === 0;
}

/** Offsets of `GO` batch separators (line `GO` or `GO n`). */
function batchStarts(source: string): number[] {
  const starts = [0];
  const tokens = tokenizeSqlSemantic(source, "sqlserver");
  for (const token of tokens) {
    if (token.kind !== "word" || token.normalized !== "go") continue;
    const lineStart = source.lastIndexOf("\n", token.span.start - 1) + 1;
    const lineEndIndex = source.indexOf("\n", token.span.end);
    const lineEnd = lineEndIndex < 0 ? source.length : lineEndIndex;
    if (/^\s*go(?:\s+\d+)?\s*$/i.test(source.slice(lineStart, lineEnd))) {
      starts.push(lineEndIndex < 0 ? lineEnd : lineEnd + 1);
    }
  }
  return starts;
}

function parseRoutineParameters(tokens: readonly SqlSemanticToken[], declarations: LocalDeclaration[]): void {
  for (let index = 0; index < tokens.length; index += 1) {
    const start = tokens[index];
    if (start?.kind !== "word" || (start.normalized !== "create" && start.normalized !== "alter")) continue;
    let routineIndex = index + 1;
    if (start.normalized === "create" && tokens[routineIndex]?.kind === "word" && tokens[routineIndex]!.normalized === "or" && tokens[routineIndex + 1]?.kind === "word" && tokens[routineIndex + 1]!.normalized === "alter") {
      routineIndex += 2;
    }
    const routine = tokens[routineIndex];
    if (routine?.kind !== "word" || !["proc", "procedure", "function"].includes(routine.normalized)) continue;

    if (routine.normalized === "function") {
      const openingIndex = tokens.findIndex((token, tokenIndex) => tokenIndex > routineIndex && token.kind === "punctuation" && token.text === "(" && token.depth === routine.depth);
      if (openingIndex < 0) continue;
      const openingDepth = tokens[openingIndex]!.depth;
      let expectParameter = true;
      for (let parameterIndex = openingIndex + 1; parameterIndex < tokens.length; parameterIndex += 1) {
        const token = tokens[parameterIndex]!;
        if (token.depth === openingDepth && token.text === ")") break;
        if (token.depth === openingDepth + 1) {
          if (token.text === ",") {
            expectParameter = true;
          } else if (expectParameter && isVariableToken(token)) {
            declarations.push(identifierDeclaration(token, "parameter"));
            expectParameter = false;
          }
        }
      }
      continue;
    }

    // Procedure: parameters follow the routine name up to AS. Skip `[schema.]name`
    // first — the name may be schema-qualified (`dbo.find_customer`) or bare.
    let parameterIndex = routineIndex + 1;
    if (!tokens[parameterIndex] || (tokens[parameterIndex]!.kind !== "word" && tokens[parameterIndex]!.kind !== "quoted_identifier")) continue;
    parameterIndex += 1;
    if (tokens[parameterIndex]?.text === ".") {
      parameterIndex += 1;
      if (!tokens[parameterIndex] || (tokens[parameterIndex]!.kind !== "word" && tokens[parameterIndex]!.kind !== "quoted_identifier")) continue;
      parameterIndex += 1;
    }
    if (isVariableToken(tokens[parameterIndex])) {
      declarations.push(identifierDeclaration(tokens[parameterIndex]!, "parameter"));
      parameterIndex += 1;
    }
    let expectParameter = false;
    for (; parameterIndex < tokens.length; parameterIndex += 1) {
      const token = tokens[parameterIndex]!;
      if (token.depth === 0 && token.kind === "word" && token.normalized === "as") break;
      if (token.depth === 0 && token.text === ";") break;
      if (token.text === ",") {
        expectParameter = true;
        continue;
      }
      if (expectParameter && isVariableToken(token)) {
        declarations.push(identifierDeclaration(token, "parameter"));
        expectParameter = false;
      }
    }
  }
}

function parseDeclare(tokens: readonly SqlSemanticToken[], declareIndex: number, source: string, declarations: LocalDeclaration[]): number {
  const declarationDepth = tokens[declareIndex]!.depth;
  let expectVariable = true;
  for (let index = declareIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth < declarationDepth || (token.depth === declarationDepth && token.text === ";")) return index + 1;
    if (token.depth === declarationDepth && token.kind === "word" && BOUNDARY_KEYWORDS.has(token.normalized) && tokenStartsLine(source, token.span.start)) {
      return index;
    }
    if (expectVariable) {
      if (isVariableToken(token)) {
        const next = tokens[index + 1];
        if (next && next.text !== "," && next.text !== ";") declarations.push(identifierDeclaration(token, "variable"));
        expectVariable = false;
      }
    } else if (token.depth === declarationDepth && token.text === ",") {
      expectVariable = true;
    }
  }
  return tokens.length;
}

export function parseSqlServerLocalDeclarations(source: string): LocalScope[] {
  const starts = batchStarts(source);
  const scopes: LocalScope[] = [];
  const allTokens = tokenizeSqlSemantic(source, "sqlserver");
  for (let batchIndex = 0; batchIndex < starts.length; batchIndex += 1) {
    const start = starts[batchIndex]!;
    const end = batchIndex + 1 < starts.length ? starts[batchIndex + 1]! : source.length;
    const tokens = allTokens.filter((token) => token.span.start >= start && token.span.end <= end && token.kind !== "comment" && token.kind !== "string");
    const declarations: LocalDeclaration[] = [];
    parseRoutineParameters(tokens, declarations);
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.kind !== "word" || token.normalized !== "declare") continue;
      index = parseDeclare(tokens, index, source, declarations) - 1;
    }
    scopes.push({ start, end, declarations, requireDeclaredBefore: true });
  }
  return scopes;
}

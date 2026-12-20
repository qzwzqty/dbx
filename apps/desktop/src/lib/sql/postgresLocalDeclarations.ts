/**
 * PostgreSQL PL/pgSQL local declaration scopes.
 *
 * Function/procedure parameters and `DECLARE` blocks inside dollar-quoted (or plain
 * string) routine bodies. Positions are absolute document offsets. `table%ROWTYPE`
 * records carry their table identity so field clicks can open column metadata.
 */

import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { identifierDeclaration, readRowTypeReference, type LocalDeclaration, type LocalScope } from "@/lib/sql/localDeclarationModel";

const ROUTINE_KEYWORDS = new Set(["function", "procedure"]);

function offsetTokens(tokens: readonly SqlSemanticToken[], offset: number): SqlSemanticToken[] {
  return tokens.map((token) => ({ ...token, span: { start: token.span.start + offset, end: token.span.end + offset } }));
}

function isIdentifierToken(token: SqlSemanticToken | undefined): token is SqlSemanticToken {
  return !!token && (token.kind === "word" || token.kind === "quoted_identifier");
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
        if (token.kind === "word" && ["in", "out", "inout", "variadic"].includes(token.normalized)) {
          // parameter mode prefix
        } else if (isIdentifierToken(token)) {
          declarations.push(identifierDeclaration(token, "parameter"));
          expectName = false;
        }
      }
    }
    index += 1;
  }
  return index;
}

function skipToSemicolon(tokens: readonly SqlSemanticToken[], startIndex: number): number {
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.text === ";") return index + 1;
  }
  return tokens.length;
}

function parseDeclarationSection(tokens: readonly SqlSemanticToken[], startIndex: number, scope: LocalScope): number {
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.kind === "word" && (token.normalized === "begin" || token.normalized === "end")) return index;
    if (token.depth !== 0) {
      index += 1;
      continue;
    }
    if (token.kind === "word" && token.normalized === "cursor") {
      const name = tokens[index + 1];
      if (isIdentifierToken(name)) scope.declarations.push(identifierDeclaration(name, "cursor"));
      index = skipToSemicolon(tokens, index + 1);
      continue;
    }
    if (isIdentifierToken(token)) {
      const next = tokens[index + 1];
      if (next && isIdentifierToken(next)) {
        const isConstant = next.kind === "word" && next.normalized === "constant";
        const declaration = identifierDeclaration(token, isConstant ? "constant" : "variable");
        // `r_row table%ROWTYPE;` — remember the table so `r_row.column` can resolve metadata.
        const typeStart = isConstant ? index + 2 : index + 1;
        const rowType = readRowTypeReference(tokens, typeStart);
        if (rowType) declaration.rowType = rowType;
        scope.declarations.push(declaration);
        index = skipToSemicolon(tokens, index + 1);
        continue;
      }
    }
    index += 1;
  }
  return index;
}

/**
 * Walk a PL/pgSQL block body until its matching `END`, adding nested `DECLARE`/`BEGIN`
 * scopes. `depth` tracks nested `BEGIN`/`END` pairs; `CASE ... END` is skipped by its
 * terminator keyword.
 */
function parseBlockBody(tokens: readonly SqlSemanticToken[], startIndex: number, scope: LocalScope, scopes: LocalScope[], endOffset: number): number {
  let index = startIndex;
  let depth = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth > 0) {
      index += 1;
      continue;
    }
    const word = token.kind === "word" ? token.normalized : "";
    if (word === "begin") {
      depth += 1;
      index += 1;
      continue;
    }
    if (word === "declare") {
      const nested: LocalScope = { start: token.span.start, end: endOffset, parent: scope, declarations: [] };
      scopes.push(nested);
      index = parseDeclarationSection(tokens, index + 1, nested);
      if (tokens[index]?.kind === "word" && tokens[index]!.normalized === "begin") {
        const bodyScope: LocalScope = { start: tokens[index]!.span.start, end: endOffset, parent: nested, declarations: [] };
        scopes.push(bodyScope);
        index = parseBlockBody(tokens, index + 1, bodyScope, scopes, endOffset);
      }
      continue;
    }
    if (word === "end") {
      const next = tokens[index + 1];
      const nextWord = next?.kind === "word" ? next.normalized : "";
      if (nextWord === "if" || nextWord === "loop" || nextWord === "case") {
        index += 2;
        continue;
      }
      if (depth === 0) {
        scope.end = token.span.end;
        return index + 1;
      }
      depth -= 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  return index;
}

function findQuotedBody(token: SqlSemanticToken | undefined): { content: string; offset: number } | null {
  if (!token || token.kind !== "string") return null;
  // Dollar-quoted bodies: `$$ ... $$` / `$tag$ ... $tag$`.
  if (token.quote?.startsWith("$")) {
    const marker = token.quote;
    const contentStart = token.span.start + marker.length;
    const contentEnd = token.span.end - marker.length;
    if (contentEnd < contentStart) return null;
    return { content: token.text.slice(marker.length, token.text.length - marker.length), offset: contentStart };
  }
  // Single-quoted bodies: `AS ' ... '` — read the inner content verbatim.
  if (token.quote === "'") {
    const contentStart = token.span.start + 1;
    const contentEnd = token.span.end - 1;
    if (contentEnd < contentStart) return null;
    return { content: token.text.slice(1, -1).replaceAll("''", "'"), offset: contentStart };
  }
  return null;
}

function parseRoutineBody(token: SqlSemanticToken, bodyToken: SqlSemanticToken, bodyOffset: number, bodyContent: string, parameters: LocalDeclaration[], scopes: LocalScope[]): void {
  const routine: LocalScope = { start: token.span.start, end: bodyToken.span.end, declarations: parameters };
  scopes.push(routine);
  const bodyTokens = offsetTokens(
    tokenizeSqlSemantic(bodyContent, "postgres").filter((bodyTokenItem) => bodyTokenItem.kind !== "comment"),
    bodyOffset,
  );
  let index = 0;
  while (index < bodyTokens.length) {
    const current = bodyTokens[index]!;
    if (current.depth > 0) {
      index += 1;
      continue;
    }
    const word = current.kind === "word" ? current.normalized : "";
    if (word === "declare") {
      const scope: LocalScope = { start: current.span.start, end: bodyToken.span.end, parent: routine, declarations: [] };
      scopes.push(scope);
      index = parseDeclarationSection(bodyTokens, index + 1, scope);
      if (bodyTokens[index]?.kind === "word" && bodyTokens[index]!.normalized === "begin") {
        const bodyScope: LocalScope = { start: bodyTokens[index]!.span.start, end: bodyToken.span.end, parent: scope, declarations: [] };
        scopes.push(bodyScope);
        index = parseBlockBody(bodyTokens, index + 1, bodyScope, scopes, bodyToken.span.end);
      }
      continue;
    }
    if (word === "begin") {
      const block: LocalScope = { start: current.span.start, end: bodyToken.span.end, parent: routine, declarations: [] };
      scopes.push(block);
      index = parseBlockBody(bodyTokens, index + 1, block, scopes, bodyToken.span.end);
      continue;
    }
    index += 1;
  }
}

export function parsePostgresLocalDeclarations(source: string): LocalScope[] {
  const tokens = tokenizeSqlSemantic(source, "postgres").filter((token) => token.kind !== "comment");
  const scopes: LocalScope[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== "word" || token.depth !== 0) continue;
    if (token.normalized !== "create" && token.normalized !== "function" && token.normalized !== "procedure") continue;

    let routineIndex = index;
    if (token.normalized === "create") {
      routineIndex = index + 1;
      while (routineIndex < tokens.length) {
        const current = tokens[routineIndex]!;
        if (current.depth === 0 && current.kind === "word" && ROUTINE_KEYWORDS.has(current.normalized)) break;
        if (current.depth === 0 && current.text === ";") {
          routineIndex = tokens.length;
          break;
        }
        routineIndex += 1;
      }
      if (routineIndex >= tokens.length) continue;
    } else if (!ROUTINE_KEYWORDS.has(token.normalized)) {
      continue;
    }

    let cursor = routineIndex + 1;
    if (!isIdentifierToken(tokens[cursor])) continue;
    cursor += 1;
    if (tokens[cursor]?.text === "." && isIdentifierToken(tokens[cursor + 1])) cursor += 2;

    const parameters: LocalDeclaration[] = [];
    if (tokens[cursor]?.text === "(") cursor = parseParameterList(tokens, cursor, parameters);

    // Find the routine body: AS $$...$$ or AS '...' followed by LANGUAGE plpgsql (or BEGIN ATOMIC).
    let bodyToken: SqlSemanticToken | undefined;
    for (let scan = cursor; scan < tokens.length; scan += 1) {
      const current = tokens[scan]!;
      if (current.depth === 0 && current.kind === "word" && current.normalized === "as") {
        bodyToken = tokens[scan + 1];
        break;
      }
      if (current.depth === 0 && current.text === ";") break;
    }

    const dollarBody = findQuotedBody(bodyToken);
    if (!dollarBody) continue;
    parseRoutineBody(token, bodyToken!, dollarBody.offset, dollarBody.content, parameters, scopes);
  }
  return scopes;
}

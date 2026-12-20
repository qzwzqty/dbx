/**
 * PL/SQL (Oracle and Oracle-compatible) local declaration scopes.
 *
 * One token pass builds the scope tree (package / type body / routine / block / trigger /
 * cursor / loop / case) and records each declaration with its name span: parameters,
 * variables, constants, cursors, exceptions, local types, nested subprograms, labels,
 * implicit FOR-loop variables, trigger REFERENCING aliases and the implicit SELF of a
 * type-body member routine.
 */

import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenIsIdentifier, tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { identifierDeclaration, identifierName, type LocalDeclaration, type LocalDeclarationKind, type LocalRowTypeReference, type LocalScope } from "@/lib/sql/localDeclarationModel";

type ScopeKind = "script" | "package" | "type_body" | "routine" | "block" | "trigger" | "cursor" | "case" | "loop";
type ScopeState = "declaration" | "body";

interface Scope extends LocalScope {
  kind: ScopeKind;
  parent?: Scope;
}

interface ScopeFrame {
  scope: Scope;
  state: ScopeState;
}

const DECLARATION_MODIFIERS = new Set(["member", "static", "constructor", "overriding", "map", "order", "final", "instantiable"]);
const ROUTINE_HEADER_KEYWORDS = new Set(["is", "as", "authid", "return", "deterministic", "pipelined", "result_cache", "parallel_enable", "sharing", "accessible", "language", "external", "mle", "default", "using", "aggregate", "relies_on"]);
const EXTERNAL_BODY_KEYWORDS = new Set(["language", "external", "mle"]);

/**
 * Skip a declaration item up to its terminating `;`. Stops early at a block boundary
 * (BEGIN/END/PROCEDURE/FUNCTION) so an incomplete declaration never swallows the body,
 * while `CASE ... END` inside an initializer or cursor query stays balanced.
 */
function skipToSemicolonOrBoundary(tokens: readonly SqlSemanticToken[], startIndex: number): { next: number; found: boolean } {
  let caseDepth = 0;
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth !== 0) continue;
    if (token.text === ";") return { next: index + 1, found: true };
    if (token.kind !== "word") continue;
    const word = token.normalized;
    if (word === "case") {
      caseDepth += 1;
      continue;
    }
    if (word === "end") {
      const nextWord = tokens[index + 1]?.kind === "word" ? tokens[index + 1]!.normalized : "";
      if (nextWord === "case") {
        caseDepth = Math.max(0, caseDepth - 1);
        index += 1;
        continue;
      }
      if (caseDepth > 0) {
        caseDepth -= 1;
        continue;
      }
      return { next: index, found: false };
    }
    if (caseDepth === 0 && (word === "begin" || word === "procedure" || word === "function")) {
      return { next: index, found: false };
    }
  }
  return { next: tokens.length, found: false };
}

/**
 * Read `[schema.]table%ROWTYPE` starting at `startIndex`. Returns the table identity so a
 * field click on the record can resolve the table's column metadata.
 */
function readRowTypeReference(tokens: readonly SqlSemanticToken[], startIndex: number): LocalRowTypeReference | undefined {
  const parts: SqlSemanticToken[] = [];
  let index = startIndex;
  const first = tokens[index];
  if (!tokenIsIdentifier(first)) return undefined;
  parts.push(first);
  index += 1;
  while (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) {
    parts.push(tokens[index + 1]!);
    index += 2;
  }
  if (parts.length > 2) return undefined;
  if (tokens[index]?.text !== "%") return undefined;
  const attribute = tokens[index + 1];
  if (attribute?.kind !== "word" || attribute.normalized !== "rowtype") return undefined;

  const table = parts[parts.length - 1]!;
  const schema = parts.length === 2 ? parts[0]! : undefined;
  return {
    table: identifierName(table),
    tableQuoted: table.kind === "quoted_identifier",
    ...(schema ? { schema: identifierName(schema), schemaQuoted: schema.kind === "quoted_identifier" } : {}),
  };
}

/** Read `name [IN|OUT|IN OUT|NOCOPY] type ...` items until the matching `)`. */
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
      } else if (expectName && tokenIsIdentifier(token)) {
        declarations.push(identifierDeclaration(token, "parameter"));
        expectName = false;
      }
    }
    index += 1;
  }
  return index;
}

type RoutineHeaderResult = { kind: "invalid" } | { kind: "forward"; next: number; nameToken: SqlSemanticToken } | { kind: "implemented"; next: number; nameToken: SqlSemanticToken; parameters: LocalDeclaration[] };

function parseRoutineHeader(tokens: readonly SqlSemanticToken[], startIndex: number): RoutineHeaderResult {
  let index = startIndex + 1;
  const name = tokens[index];
  if (!tokenIsIdentifier(name)) return { kind: "invalid" };
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) index += 2;

  const parameters: LocalDeclaration[] = [];
  if (tokens[index]?.text === "(") {
    index = parseParameterList(tokens, index, parameters);
  }

  const next = tokens[index];
  if (!next) return { kind: "invalid" };
  if (next.text !== ";" && next.text !== "(" && !(next.kind === "word" && ROUTINE_HEADER_KEYWORDS.has(next.normalized))) {
    return { kind: "invalid" };
  }

  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === 0) {
      if (token.kind === "word" && (token.normalized === "is" || token.normalized === "as")) {
        // `RETURN SELF AS RESULT` is a constructor header clause, not the body opener.
        const afterKeyword = tokens[index + 1];
        if (afterKeyword?.kind === "word" && afterKeyword.normalized === "result") {
          index += 2;
          continue;
        }
        index += 1;
        const bodyWord = tokens[index];
        if (bodyWord?.kind === "word" && EXTERNAL_BODY_KEYWORDS.has(bodyWord.normalized)) {
          const end = skipToSemicolonOrBoundary(tokens, index);
          return { kind: "forward", next: end.found ? end.next : end.next + 1, nameToken: name };
        }
        return { kind: "implemented", next: index, nameToken: name, parameters };
      }
      if (token.text === ";") return { kind: "forward", next: index + 1, nameToken: name };
    }
    index += 1;
  }
  return { kind: "invalid" };
}
/** `PACKAGE [BODY] name ... IS|AS` → index after IS/AS, or null when this is not a package header. */
function parsePackageHeader(tokens: readonly SqlSemanticToken[], startIndex: number): number | null {
  let index = startIndex + 1;
  if (tokens[index]?.kind === "word" && tokens[index]!.normalized === "body") index += 1;
  if (!tokenIsIdentifier(tokens[index])) return null;
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) index += 2;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === 0) {
      if (token.kind === "word" && (token.normalized === "is" || token.normalized === "as")) return index + 1;
      if (token.text === ";") return null;
    }
    index += 1;
  }
  return null;
}

/** `TYPE BODY name IS|AS` → name (database-folded) and index after IS/AS. */
function parseTypeBodyHeader(tokens: readonly SqlSemanticToken[], startIndex: number): { next: number; typeName: string } | null {
  let index = startIndex + 1;
  if (!(tokens[index]?.kind === "word" && tokens[index]!.normalized === "body")) return null;
  index += 1;
  const name = tokens[index];
  if (!tokenIsIdentifier(name)) return null;
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) index += 2;
  const typeName = name.kind === "quoted_identifier" ? identifierName(name) : identifierName(name).toUpperCase();
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === 0) {
      if (token.kind === "word" && (token.normalized === "is" || token.normalized === "as")) return { next: index + 1, typeName };
      if (token.text === ";") return null;
    }
    index += 1;
  }
  return null;
}

/** `TYPE name AS OBJECT (attr type, ...)` → object attributes (not member methods). */
function parseTypeSpecAttributes(tokens: readonly SqlSemanticToken[], startIndex: number): { typeName: string; declarations: LocalDeclaration[] } | null {
  let index = startIndex + 1;
  if (!tokenIsIdentifier(tokens[index])) return null;
  if (tokens[index]!.kind === "word" && tokens[index]!.normalized === "body") return null;
  const name = tokens[index]!;
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) index += 2;
  let isObject = false;
  let openIndex = -1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === 0) {
      if (token.kind === "word" && (token.normalized === "is" || token.normalized === "as")) {
        index += 1;
        continue;
      }
      if (token.kind === "word" && token.normalized === "object") {
        isObject = true;
        index += 1;
        continue;
      }
      if (isObject && token.text === "(") {
        openIndex = index;
        break;
      }
      if (token.text === ";") return null;
    }
    index += 1;
  }
  if (openIndex < 0) return null;
  const openDepth = tokens[openIndex]!.depth;
  const declarations: LocalDeclaration[] = [];
  let expectItemStart = true;
  let skipMemberRoutine = false;
  for (let cursor = openIndex + 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor]!;
    if (token.depth === openDepth && token.text === ")") break;
    if (token.depth !== openDepth + 1) continue;
    if (token.text === ",") {
      expectItemStart = true;
      skipMemberRoutine = false;
      continue;
    }
    if (skipMemberRoutine) continue;
    if (token.kind === "word" && ["member", "static", "constructor", "overriding", "map", "order", "final", "pragma", "not", "instantiable"].includes(token.normalized)) {
      // A member method declaration owns no attribute; skip it up to the next comma.
      if (token.normalized === "member" || token.normalized === "static" || token.normalized === "constructor" || token.normalized === "overriding" || token.normalized === "map" || token.normalized === "order") {
        skipMemberRoutine = true;
      }
      continue;
    }
    if (!expectItemStart) continue;
    expectItemStart = false;
    if (tokenIsIdentifier(token)) declarations.push(identifierDeclaration(token, "variable"));
  }
  const typeName = name.kind === "quoted_identifier" ? identifierName(name) : identifierName(name).toUpperCase();
  return { typeName, declarations };
}

/** `TRIGGER name ... [REFERENCING NEW AS alias OLD AS alias] ... DECLARE|BEGIN` */
function parseTriggerHeader(tokens: readonly SqlSemanticToken[], startIndex: number): { next: number; state: ScopeState; declarations: LocalDeclaration[] } | null {
  let index = startIndex + 1;
  if (!tokenIsIdentifier(tokens[index])) return null;
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) index += 2;
  const declarations: LocalDeclaration[] = [];
  let referencing = false;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.kind === "word") {
      if (token.normalized === "declare") return { next: index + 1, state: "declaration", declarations };
      if (token.normalized === "begin") return { next: index + 1, state: "body", declarations };
      if (token.normalized === "referencing") {
        referencing = true;
        index += 1;
        continue;
      }
      if (referencing && (token.normalized === "new" || token.normalized === "old")) {
        let cursor = index + 1;
        if (tokens[cursor]?.kind === "word" && tokens[cursor]!.normalized === "as") cursor += 1;
        const alias = tokens[cursor];
        if (tokenIsIdentifier(alias)) {
          declarations.push(identifierDeclaration(alias, "variable"));
          index = cursor + 1;
          continue;
        }
      }
    }
    if (token.depth === 0 && token.text === ";") return null;
    index += 1;
  }
  return null;
}

export function parseOracleLocalDeclarations(source: string): LocalScope[] {
  const tokens = tokenizeSqlSemantic(source, "oracle").filter((token) => token.kind !== "comment");
  const scopes: Scope[] = [];
  const rootScope: Scope = { kind: "script", start: 0, end: source.length, declarations: [] };
  const stack: ScopeFrame[] = [{ scope: rootScope, state: "body" }];

  // Collect object type attributes up front so a type body in the same document can
  // resolve unqualified attribute references in its member methods.
  const typeAttributes = new Map<string, LocalDeclaration[]>();
  for (let scan = 0; scan < tokens.length; scan += 1) {
    const token = tokens[scan]!;
    if (token.depth !== 0 || token.kind !== "word" || token.normalized !== "type") continue;
    const spec = parseTypeSpecAttributes(tokens, scan);
    if (spec) typeAttributes.set(spec.typeName, spec.declarations);
  }

  const currentDeclarationScope = (): Scope => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const frame = stack[index]!;
      if (frame.scope.kind !== "case") return frame.scope;
    }
    return rootScope;
  };

  const pushScope = (kind: ScopeKind, state: ScopeState, start: number, declarations: LocalDeclaration[] = []) => {
    const scope: Scope = { kind, start, end: source.length, parent: currentDeclarationScope(), declarations };
    scopes.push(scope);
    stack.push({ scope, state });
  };

  const pushCase = (token: SqlSemanticToken) => {
    const scope: Scope = { kind: "case", start: token.span.start, end: token.span.end, parent: currentDeclarationScope(), declarations: [] };
    stack.push({ scope, state: "body" });
  };

  const pushRoutine = (start: number, header: Extract<RoutineHeaderResult, { kind: "implemented" } | { kind: "forward" }>, parent: Scope) => {
    // Nested subprograms are local names of their enclosing routine/block/type body.
    // Package members are left to the package navigation (spec declaration opens the body).
    if (parent.kind !== "package" && parent.kind !== "script") {
      parent.declarations.push(identifierDeclaration(header.nameToken, "subprogram"));
    }
    if (header.kind !== "implemented") return;
    const declarations = [...header.parameters];
    if (parent.kind === "type_body") {
      declarations.push({ name: "SELF", quoted: false, kind: "self", nameSpan: header.nameToken.span });
    }
    pushScope("routine", "declaration", start, declarations);
  };

  const handleEnd = (index: number): number => {
    const next = tokens[index + 1];
    const nextWord = next?.kind === "word" ? next.normalized : "";
    if (nextWord === "if") return index + 2;
    if (nextWord === "loop") {
      let cursor = index + 2;
      if (tokenIsIdentifier(tokens[cursor]) && tokens[cursor + 1]?.text === ";") cursor += 2;
      else if (tokens[cursor]?.text === ";") cursor += 1;
      const top = stack[stack.length - 1]!;
      if (top.scope.kind === "loop") {
        top.scope.end = tokens[cursor - 1]?.span.end ?? tokens[index]!.span.end;
        stack.pop();
      }
      return cursor;
    }
    const top = stack[stack.length - 1]!;
    if (nextWord === "case") {
      if (top.scope.kind === "case") {
        top.scope.end = next!.span.end;
        stack.pop();
      }
      return index + 2;
    }
    if (top.scope.kind === "case") {
      top.scope.end = tokens[index]!.span.end;
      stack.pop();
      return index + 1;
    }
    if (top.scope.kind === "script") return index + 1;
    const popped = stack.pop()!;
    let cursor = index + 1;
    if (tokenIsIdentifier(tokens[cursor]) && tokens[cursor + 1]?.text === ";") cursor += 2;
    else if (tokens[cursor]?.text === ";") cursor += 1;
    else cursor = index + 1;
    popped.scope.end = tokens[cursor - 1]?.span.end ?? tokens[index]!.span.end;
    return cursor;
  };

  let pendingLoopVar: SqlSemanticToken | undefined;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth > 0) {
      index += 1;
      continue;
    }
    const top = stack[stack.length - 1]!;
    const word = token.kind === "word" ? token.normalized : "";

    // `<<label>>` precedes a block or loop and is visible inside it.
    if (token.text === "<" && tokens[index + 1]?.text === "<" && tokenIsIdentifier(tokens[index + 2]) && tokens[index + 3]?.text === ">" && tokens[index + 4]?.text === ">") {
      top.scope.declarations.push(identifierDeclaration(tokens[index + 2]!, "label"));
      index += 5;
      continue;
    }

    if (word === "case") {
      pushCase(token);
      index += 1;
      continue;
    }
    if (word === "end") {
      index = handleEnd(index);
      continue;
    }
    if (word === "begin") {
      if (top.state === "declaration") top.state = "body";
      else pushScope("block", "body", token.span.start);
      index += 1;
      continue;
    }
    if (word === "declare") {
      pushScope("block", "declaration", token.span.start);
      index += 1;
      continue;
    }
    if (top.scope.kind === "case") {
      index += 1;
      continue;
    }

    if (top.scope.kind === "script") {
      if (word === "package") {
        const next = parsePackageHeader(tokens, index);
        if (next !== null) {
          pushScope("package", "declaration", token.span.start);
          index = next;
          continue;
        }
      } else if (word === "type") {
        const body = parseTypeBodyHeader(tokens, index);
        if (body) {
          pushScope("type_body", "declaration", token.span.start, typeAttributes.get(body.typeName) ?? []);
          index = body.next;
          continue;
        }
      } else if (word === "procedure" || word === "function") {
        const header = parseRoutineHeader(tokens, index);
        if (header.kind === "implemented") {
          pushScope("routine", "declaration", token.span.start, header.parameters);
          index = header.next;
          continue;
        }
        if (header.kind === "forward") {
          index = header.next;
          continue;
        }
      } else if (word === "trigger") {
        const trigger = parseTriggerHeader(tokens, index);
        if (trigger) {
          pushScope("trigger", trigger.state, token.span.start, trigger.declarations);
          index = trigger.next;
          continue;
        }
      }
      index += 1;
      continue;
    }

    if (top.state === "declaration") {
      if (word === "procedure" || word === "function") {
        const header = parseRoutineHeader(tokens, index);
        if (header.kind === "implemented" || header.kind === "forward") {
          pushRoutine(token.span.start, header, top.scope);
          index = header.next;
          continue;
        }
        index += 1;
        continue;
      }
      if (word === "type" || word === "subtype") {
        const name = tokens[index + 1];
        const skipped = skipToSemicolonOrBoundary(tokens, index + 2);
        if (tokenIsIdentifier(name) && skipped.found) {
          top.scope.declarations.push(identifierDeclaration(name, "type"));
          index = skipped.next;
        } else {
          index += 1;
        }
        continue;
      }
      if (word === "cursor") {
        const name = tokens[index + 1];
        if (tokenIsIdentifier(name)) {
          let cursor = index + 2;
          const parameters: LocalDeclaration[] = [];
          if (tokens[cursor]?.text === "(") cursor = parseParameterList(tokens, cursor, parameters);
          const skipped = skipToSemicolonOrBoundary(tokens, cursor);
          if (skipped.found) {
            top.scope.declarations.push(identifierDeclaration(name, "cursor"));
            if (parameters.length > 0) {
              scopes.push({
                kind: "cursor",
                start: token.span.start,
                end: tokens[skipped.next - 1]!.span.end,
                parent: top.scope,
                declarations: parameters,
              });
            }
            index = skipped.next;
            continue;
          }
        }
        index += 1;
        continue;
      }
      if (word === "pragma") {
        const skipped = skipToSemicolonOrBoundary(tokens, index + 1);
        index = skipped.found ? skipped.next : index + 1;
        continue;
      }
      if (DECLARATION_MODIFIERS.has(word)) {
        index += 1;
        continue;
      }
      if (tokenIsIdentifier(token)) {
        const next = tokens[index + 1];
        if (!next || !tokenIsIdentifier(next)) {
          index += 1;
          continue;
        }
        const skipped = skipToSemicolonOrBoundary(tokens, index + 1);
        if (!skipped.found) {
          index += 1;
          continue;
        }
        let kind: LocalDeclarationKind = "variable";
        if (next.kind === "word" && next.normalized === "exception") kind = "exception";
        else if (next.kind === "word" && next.normalized === "constant") kind = "constant";
        const declaration = identifierDeclaration(token, kind);
        // `lr_row table%ROWTYPE;` / `lr_row schema.table%ROWTYPE;` — remember the table so
        // `lr_row.column` can resolve the column's metadata.
        const typeStart = kind === "constant" ? index + 2 : index + 1;
        const rowType = readRowTypeReference(tokens, typeStart);
        if (rowType) declaration.rowType = rowType;
        top.scope.declarations.push(declaration);
        index = skipped.next;
        continue;
      }
    }

    // Body: implicit FOR-loop variable (`FOR i IN 1..10 LOOP`, `FOR rec IN cursor LOOP`)
    // and FORALL loop variable (`FORALL i IN ...`).
    if ((word === "for" || word === "forall") && top.state === "body") {
      const variable = tokens[index + 1];
      const inKeyword = tokens[index + 2];
      if (tokenIsIdentifier(variable) && inKeyword?.kind === "word" && inKeyword.normalized === "in") {
        if (word === "forall") {
          top.scope.declarations.push(identifierDeclaration(variable, "loop_variable"));
        } else {
          pendingLoopVar = variable;
        }
      }
      index += 1;
      continue;
    }
    if (word === "loop" && top.state === "body") {
      const declarations = pendingLoopVar ? [identifierDeclaration(pendingLoopVar, "loop_variable")] : [];
      pendingLoopVar = undefined;
      pushScope("loop", "body", token.span.start, declarations);
      index += 1;
      continue;
    }

    index += 1;
  }

  return scopes;
}

/**
 * Package-level declarations (variables, constants, types, exceptions, cursors) from a
 * package specification or body. Nested routine locals and subprogram headers are excluded.
 */
export function oraclePackageDeclarations(source: string): LocalDeclaration[] {
  const scopes = parseOracleLocalDeclarations(source);
  const declarations: LocalDeclaration[] = [];
  for (const scope of scopes) {
    if (scope.kind !== "package") continue;
    for (const declaration of scope.declarations) {
      if (declaration.kind === "subprogram") continue;
      declarations.push(declaration);
    }
  }
  return declarations;
}

/**
 * `%TYPE` / `%ROWTYPE` / `%FOUND` and the like are Oracle attribute references: the word
 * after `%` names an attribute, never a local declaration. A click on the base identifier
 * before `%` (e.g. `cur%FOUND` on `cur`) is still a normal cursor reference.
 */
export function isOracleAttributeReferenceAt(source: string, position: number): boolean {
  let index = position;
  while (index > 0 && /[A-Za-z0-9_$#\p{ID_Continue}]/u.test(source[index - 1] ?? "")) index -= 1;
  return source[index - 1] === "%";
}

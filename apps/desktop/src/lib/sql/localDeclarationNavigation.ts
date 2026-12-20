/**
 * Ctrl/Cmd+click navigation for PL/SQL local declarations (parameters, variables,
 * constants, cursors, exceptions and local types).
 *
 * This is a lightweight symbol model rather than a full PSI: one token pass builds the
 * scope tree (package / routine / block / trigger / cursor) and records each declaration
 * with its name span. Lookup starts at the innermost scope containing the click and walks
 * outward, matching DataGrip's scope-chain resolution: a declaration is visible only inside
 * its own scope, inner scopes shadow outer ones, and Oracle folds unquoted names to upper
 * case.
 */

import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenIsIdentifier, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import type { SqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";

export type LocalDeclarationKind = "parameter" | "variable" | "constant" | "cursor" | "exception" | "type";

export interface LocalDeclaration {
  /** Unquoted identifier text, case preserved. */
  name: string;
  quoted: boolean;
  kind: LocalDeclarationKind;
  nameSpan: { start: number; end: number };
}

export interface LocalDeclarationNavigation {
  declaration: LocalDeclaration;
  nameSpan: { start: number; end: number };
}

type ScopeKind = "script" | "package" | "routine" | "block" | "trigger" | "cursor" | "case";
type ScopeState = "declaration" | "body";

interface Scope {
  kind: ScopeKind;
  start: number;
  end: number;
  parent?: Scope;
  declarations: LocalDeclaration[];
}

interface ScopeFrame {
  scope: Scope;
  state: ScopeState;
}

const DECLARATION_MODIFIERS = new Set(["member", "static", "constructor", "overriding", "map", "order", "final", "instantiable"]);
const ROUTINE_HEADER_KEYWORDS = new Set(["is", "as", "authid", "return", "deterministic", "pipelined", "result_cache", "parallel_enable", "sharing", "accessible", "language", "external", "mle", "default", "using", "aggregate"]);
const EXTERNAL_BODY_KEYWORDS = new Set(["language", "external", "mle"]);

function identifierName(token: SqlSemanticToken): string {
  return token.kind === "quoted_identifier" ? unquoteSqlSemanticIdentifier(token) : token.text;
}

function identifierDeclaration(token: SqlSemanticToken, kind: LocalDeclarationKind): LocalDeclaration {
  return {
    name: identifierName(token),
    quoted: token.kind === "quoted_identifier",
    kind,
    nameSpan: { start: token.span.start, end: token.span.end },
  };
}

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

type RoutineHeaderResult = { kind: "invalid" } | { kind: "forward"; next: number } | { kind: "implemented"; next: number; parameters: LocalDeclaration[] };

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
        index += 1;
        const bodyWord = tokens[index];
        if (bodyWord?.kind === "word" && EXTERNAL_BODY_KEYWORDS.has(bodyWord.normalized)) {
          const end = skipToSemicolonOrBoundary(tokens, index);
          return { kind: "forward", next: end.found ? end.next : end.next + 1 };
        }
        return { kind: "implemented", next: index, parameters };
      }
      if (token.text === ";") return { kind: "forward", next: index + 1 };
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

/** `TRIGGER name ... DECLARE|BEGIN` → state and index after the body opener, or null. */
function parseTriggerHeader(tokens: readonly SqlSemanticToken[], startIndex: number): { next: number; state: ScopeState } | null {
  let index = startIndex + 1;
  if (!tokenIsIdentifier(tokens[index])) return null;
  index += 1;
  if (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) index += 2;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.kind === "word") {
      if (token.normalized === "declare") return { next: index + 1, state: "declaration" };
      if (token.normalized === "begin") return { next: index + 1, state: "body" };
    }
    if (token.depth === 0 && token.text === ";") return null;
    index += 1;
  }
  return null;
}

function parseLocalDeclarations(source: string): Scope[] {
  const tokens = tokenizeSqlSemantic(source, "oracle").filter((token) => token.kind !== "comment");
  const scopes: Scope[] = [];
  const rootScope: Scope = { kind: "script", start: 0, end: source.length, declarations: [] };
  const stack: ScopeFrame[] = [{ scope: rootScope, state: "body" }];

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

  const handleEnd = (index: number): number => {
    const next = tokens[index + 1];
    const nextWord = next?.kind === "word" ? next.normalized : "";
    if (nextWord === "if" || nextWord === "loop") return index + 2;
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

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.depth > 0) {
      index += 1;
      continue;
    }
    const top = stack[stack.length - 1]!;
    const word = token.kind === "word" ? token.normalized : "";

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
          pushScope("trigger", trigger.state, token.span.start);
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
        if (header.kind === "implemented") {
          pushScope("routine", "declaration", token.span.start, header.parameters);
          index = header.next;
          continue;
        }
        if (header.kind === "forward") {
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
        top.scope.declarations.push(identifierDeclaration(token, kind));
        index = skipped.next;
        continue;
      }
    }

    index += 1;
  }

  return scopes;
}

let lastParsedLocalDeclarations: { source: string; scopes: Scope[] } | undefined;

function cachedLocalDeclarations(source: string): Scope[] {
  if (lastParsedLocalDeclarations?.source === source) return lastParsedLocalDeclarations.scopes;
  const scopes = parseLocalDeclarations(source);
  lastParsedLocalDeclarations = { source, scopes };
  return scopes;
}

function containsPosition(span: { start: number; end: number }, position: number): boolean {
  return position >= span.start && position <= span.end;
}

/**
 * `%TYPE` / `%ROWTYPE` / `%FOUND` and the like are Oracle attribute references: the word
 * after `%` names an attribute, never a local declaration. A click on the base identifier
 * before `%` (e.g. `cur%FOUND` on `cur`) is still a normal cursor reference.
 */
function isAttributeReferenceAt(source: string, position: number): boolean {
  let index = position;
  while (index > 0 && /[A-Za-z0-9_$#\p{ID_Continue}]/u.test(source[index - 1] ?? "")) index -= 1;
  return source[index - 1] === "%";
}

/**
 * The base identifier of a qualified name at `position`: for `lr_row.attribute1` a click on
 * `lr_row` resolves to the local record variable, while a click on the field itself does not.
 */
function localReferenceNameAt(source: string, position: number, identity: SqlObjectNavigationIdentity): { name: string; quoted: boolean } | null {
  if (identity.parts.length === 1) return { name: identity.name, quoted: identity.nameQuoted };
  const first = identity.parts[0];
  if (!first) return null;
  const firstEnd = identity.start + (first.quoted ? first.value.length + 2 : first.value.length);
  if (position >= identity.start && position < firstEnd) return { name: first.value, quoted: first.quoted };
  return null;
}

/**
 * Resolve a bare or qualified local identifier click to a PL/SQL local declaration in the
 * current document. Returns null for non-Oracle dialects, attribute references (`x%ROWTYPE`),
 * record-field clicks and clicks on a declaration itself.
 */
export function resolveLocalDeclarationNavigation(options: { source: string; position: number; identity: SqlObjectNavigationIdentity; dialectId: string }): LocalDeclarationNavigation | null {
  const { source, position, identity, dialectId } = options;
  if (dialectId !== "oracle") return null;
  if (isAttributeReferenceAt(source, position)) return null;
  const reference = localReferenceNameAt(source, position, identity);
  if (!reference) return null;

  const scopes = cachedLocalDeclarations(source);
  let innermost: Scope | undefined;
  for (const scope of scopes) {
    if (!containsPosition(scope, position)) continue;
    if (!innermost || scope.end - scope.start < innermost.end - innermost.start) innermost = scope;
  }
  if (!innermost) return null;

  const referenceName = reference.quoted ? reference.name : reference.name.toUpperCase();
  for (let scope: Scope | undefined = innermost; scope; scope = scope.parent) {
    for (const declaration of scope.declarations) {
      const storedName = declaration.quoted ? declaration.name : declaration.name.toUpperCase();
      if (storedName !== referenceName) continue;
      if (containsPosition(declaration.nameSpan, position)) return null;
      return { declaration, nameSpan: declaration.nameSpan };
    }
  }
  return null;
}

import type { Dialect, DialectOptions } from "sql-formatter/dist/esm/dialect.js";
import type { AstNode, ParenthesisNode, StatementNode } from "sql-formatter/dist/esm/parser/ast.js";
import type { SqlFormatterParamTypes } from "../sqlFormatterConfig";

export interface DataGripParenthesisBreaks {
  /** A line break followed the opening parenthesis. */
  breakAfterOpen: boolean;
  /** `commaBreaks[i]`: the source put a line break after top-level comma `i`. */
  commaBreaks: boolean[];
}

export interface DataGripAst {
  statements: StatementNode[];
  nodeCount: number;
}

export const dataGripParenthesisBreaks = new WeakMap<ParenthesisNode, DataGripParenthesisBreaks>();

export function getDataGripParenthesisBreaks(node: ParenthesisNode): DataGripParenthesisBreaks | undefined {
  return dataGripParenthesisBreaks.get(node);
}

let parserModulePromise: Promise<typeof import("sql-formatter/dist/esm/parser/createParser.js")> | null = null;
let dialectModulePromise: Promise<typeof import("sql-formatter/dist/esm/dialect.js")> | null = null;

async function parserModule() {
  parserModulePromise ??= import("sql-formatter/dist/esm/parser/createParser.js");
  return parserModulePromise;
}

async function dialectModule() {
  dialectModulePromise ??= import("sql-formatter/dist/esm/dialect.js");
  return dialectModulePromise;
}

export async function parseDataGripAst(sql: string, dialectOptions: DialectOptions, paramTypes: SqlFormatterParamTypes | null): Promise<DataGripAst> {
  const [{ createParser }, { createDialect }] = await Promise.all([parserModule(), dialectModule()]);
  const dialect: Dialect = createDialect(dialectOptions);
  const statements = createParser(dialect.tokenizer).parse(sql, (paramTypes ?? {}) as Record<string, unknown>);
  annotateParenthesisBreaks(statements, sql, dialect, (paramTypes ?? {}) as Record<string, unknown>);
  return { statements, nodeCount: countAstNodes(statements) };
}

function annotateParenthesisBreaks(statements: StatementNode[], sql: string, dialect: Dialect, paramTypes: Record<string, unknown>): void {
  const tokens = dialect.tokenizer.tokenize(sql, paramTypes);
  const breaksByOrder: DataGripParenthesisBreaks[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].type !== "OPEN_PAREN") continue;
    let depth = 1;
    const commaBreaks: boolean[] = [];
    let closeIndex = -1;
    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      const tokenValue = tokens[cursor];
      if (tokenValue.type === "OPEN_PAREN") depth += 1;
      else if (tokenValue.type === "CLOSE_PAREN") {
        depth -= 1;
        if (depth === 0) {
          closeIndex = cursor;
          break;
        }
      } else if (tokenValue.type === "COMMA" && depth === 1) {
        commaBreaks.push(hasLineBreakBefore(tokens[cursor + 1]));
      }
    }
    if (closeIndex < 0) continue;
    breaksByOrder.push({ breakAfterOpen: hasLineBreakBefore(tokens[index + 1]), commaBreaks });
  }

  const parenthesisNodes = collectParenthesisNodes(statements);
  if (parenthesisNodes.length !== breaksByOrder.length) return;
  parenthesisNodes.forEach((node, index) => dataGripParenthesisBreaks.set(node, breaksByOrder[index]));
}

function hasLineBreakBefore(token: { precedingWhitespace?: string } | undefined): boolean {
  return /[\r\n]/.test(token?.precedingWhitespace ?? "");
}

function collectParenthesisNodes(statements: StatementNode[]): ParenthesisNode[] {
  const nodes: ParenthesisNode[] = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const node = value as AstNode | StatementNode;
    switch (node.type) {
      case "parenthesis":
        if (node.openParen === "(") nodes.push(node);
        visit(node.children);
        return;
      case "statement":
        visit(node.children);
        return;
      case "clause":
      case "set_operation":
        visit(node.children);
        return;
      case "function_call":
        visit(node.parenthesis);
        return;
      case "parameterized_data_type":
        visit(node.parenthesis);
        return;
      case "array_subscript":
        visit(node.array);
        visit(node.parenthesis);
        return;
      case "property_access":
        visit(node.object);
        visit(node.property);
        return;
      case "between_predicate":
        visit(node.expr1);
        visit(node.expr2);
        return;
      case "case_expression":
        visit(node.expr);
        visit(node.clauses);
        return;
      case "case_when":
        visit(node.condition);
        visit(node.result);
        return;
      case "case_else":
        visit(node.result);
        return;
      case "limit_clause":
        visit(node.offset);
        visit(node.count);
        return;
      default:
        return;
    }
  };
  visit(statements);
  return nodes;
}

function countAstNodes(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countAstNodes(item), 0);
  const record = value as Record<string, unknown>;
  let count = typeof record.type === "string" ? 1 : 0;
  for (const [key, child] of Object.entries(record)) {
    if (key === "leadingComments" || key === "trailingComments" || key === "precedingWhitespace") continue;
    count += countAstNodes(child);
  }
  return count;
}

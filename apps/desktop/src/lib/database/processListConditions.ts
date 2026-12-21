import type { DatabaseType } from "@/types/database";

const NO_AS_ALIAS_TYPES = new Set<DatabaseType>(["oracle", "dameng", "oceanbase-oracle", "xugu"]);

export function normalizeProcessListCondition(value: string | undefined, keyword: "WHERE" | "ORDER BY"): string {
  let text = (value ?? "").trim();
  text = text.replace(/;+\s*$/, "").trim();
  const pattern = keyword === "WHERE" ? /^where\b[\s:]+/i : /^order\s+by\b[\s:]+/i;
  if (pattern.test(text)) text = text.replace(pattern, "").trim();
  return text;
}

/** Find the top-level trailing ORDER BY (ignoring parentheses and quoted identifiers/literals). */
function topLevelOrderByIndex(sql: string): number {
  let depth = 0;
  let quote: string | null = null;
  let last = -1;
  const upper = sql.toUpperCase();
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index];
    if (quote) {
      if (char === quote) {
        if (quote === "'" && sql[index + 1] === "'") index++;
        else quote = null;
      } else if (quote !== "'" && sql[index + 1] === quote) {
        index++;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")" && depth > 0) depth--;
    else if (depth === 0 && upper.startsWith("ORDER", index) && !/[A-Z0-9_$]/i.test(sql[index - 1] ?? "") && /^\s+BY\s+/i.test(sql.slice(index + 5, index + 40))) {
      last = index;
    }
  }
  return last;
}

function stripTrailingOrderBy(sql: string): string {
  let text = sql
    .trim()
    .replace(/;+\s*$/, "")
    .trim();
  const orderIndex = topLevelOrderByIndex(text);
  if (orderIndex >= 0) text = text.slice(0, orderIndex).trim();
  return text;
}

export function buildConditionedProcessListSql(baseSql: string, options: { where?: string; orderBy?: string; databaseType?: DatabaseType }): string {
  const where = normalizeProcessListCondition(options.where, "WHERE");
  const orderBy = normalizeProcessListCondition(options.orderBy, "ORDER BY");
  if (!where && !orderBy) return baseSql;
  const body = stripTrailingOrderBy(baseSql);
  if (/^\s*(?:SHOW|EXEC|CALL)\b/i.test(body)) {
    throw new Error("WHERE / ORDER BY is not supported for this session query");
  }
  const alias = NO_AS_ALIAS_TYPES.has(options.databaseType as DatabaseType) ? "dbx_sessions" : "AS dbx_sessions";
  return [`SELECT * FROM (${body}) ${alias}`, where ? `WHERE ${where}` : "", orderBy ? `ORDER BY ${orderBy}` : ""].filter(Boolean).join(" ");
}

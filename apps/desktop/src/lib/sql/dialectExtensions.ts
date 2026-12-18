import type { DialectOptions } from "sql-formatter/dist/esm/dialect.js";

// sql-formatter's plsql dialect only registers a minimal subset of character
// functions (e.g. SUBSTR, INSTR, LENGTH) and omits Oracle's byte/multibyte/code-point
// variants. Register them as reserved function names so functionCase normalizes them.
const ORACLE_EXTENDED_FUNCTION_NAMES = ["SUBSTRB", "SUBSTR2", "SUBSTR4", "SUBSTRC", "INSTRB", "INSTR2", "INSTR4", "INSTRC", "LENGTHB", "LENGTH2", "LENGTH4", "LENGTHC"];
// The bundled q-quote pattern uses `.`, so it stops matching at a line break.
// Keep each complete alternative literal as one token in both layout engines.
const ORACLE_Q_QUOTE_PATTERN = String.raw`[Nn]?[Qq]'(?:\[[\s\S]*?\]|\{[\s\S]*?\}|\([\s\S]*?\)|<[\s\S]*?>|(?<dbxOracleQuote>[^\s<\[({])[\s\S]*?\k<dbxOracleQuote>)'`;

let cachedOracleBase: DialectOptions | null = null;
let cachedOracleExtended: DialectOptions | null = null;

export function extendOracleDialect(base: DialectOptions): DialectOptions {
  if (cachedOracleBase === base && cachedOracleExtended) return cachedOracleExtended;

  const existingFunctions = new Set(base.tokenizerOptions.reservedFunctionNames);
  const extraFunctions = ORACLE_EXTENDED_FUNCTION_NAMES.filter((name) => !existingFunctions.has(name));

  cachedOracleBase = base;
  cachedOracleExtended = {
    ...base,
    tokenizerOptions: {
      ...base.tokenizerOptions,
      reservedFunctionNames: [...base.tokenizerOptions.reservedFunctionNames, ...extraFunctions],
      stringTypes: base.tokenizerOptions.stringTypes.map((type) => (typeof type !== "string" && "quote" in type && type.quote === "q''" ? { regex: ORACLE_Q_QUOTE_PATTERN } : type)),
    },
  };
  return cachedOracleExtended;
}

// sql-formatter classifies ClickHouse date-part abbreviations as reserved
// keywords even where ClickHouse accepts them as ordinary identifiers. Keep
// them identifier-like so keyword casing cannot rewrite aliases such as `m`.
const CLICKHOUSE_IDENTIFIER_LIKE_DATE_PARTS = new Set(["D", "DD", "H", "HH", "M", "MCS", "MI", "MM", "MS", "N", "NS", "Q", "QQ", "S", "SS", "WK", "WW", "YY", "YYYY"]);

let cachedClickHouseBase: DialectOptions | null = null;
let cachedClickHouseExtended: DialectOptions | null = null;

export function extendClickHouseDialect(base: DialectOptions): DialectOptions {
  if (cachedClickHouseBase === base && cachedClickHouseExtended) return cachedClickHouseExtended;

  cachedClickHouseBase = base;
  cachedClickHouseExtended = {
    ...base,
    tokenizerOptions: {
      ...base.tokenizerOptions,
      reservedKeywords: base.tokenizerOptions.reservedKeywords.filter((keyword) => !CLICKHOUSE_IDENTIFIER_LIKE_DATE_PARTS.has(keyword)),
    },
  };
  return cachedClickHouseExtended;
}

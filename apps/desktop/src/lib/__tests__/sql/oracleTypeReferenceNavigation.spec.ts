import { describe, expect, it } from "vitest";
import { parseOracleTypeReferenceAt } from "@/lib/sql/oracleTypeReferenceNavigation";
import { resolveSqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";

function parseAt(source: string, needle: string, clickOffset = 2, dialectId = "oracle") {
  const position = source.indexOf(needle) + clickOffset;
  expect(position).toBeGreaterThan(-1);
  const identity = resolveSqlObjectNavigationIdentity(source, position, dialectId);
  if (!identity) return null;
  return parseOracleTypeReferenceAt({ source, position, identity, dialectId });
}

describe("parseOracleTypeReferenceAt", () => {
  const source = `declare
  lv_wo_status   hme_work_order_b.work_order_status%TYPE;
  lv_name        hmcs.hme_work_order_b.work_order_name%type;
  lv_count       NUMBER;
begin
  null;
end;`;

  it("parses table.column%TYPE and tells which part was clicked", () => {
    const table = parseAt(source, "hme_work_order_b.work_order_status", 2);
    expect(table).toEqual({
      table: { name: "hme_work_order_b", quoted: false },
      column: { name: "work_order_status", quoted: false },
      clicked: "table",
    });
    const column = parseAt(source, "work_order_status%TYPE", 2);
    expect(column?.clicked).toBe("column");
    expect(column?.column.name).toBe("work_order_status");
  });

  it("parses schema.table.column%TYPE", () => {
    const table = parseAt(source, "hme_work_order_b.work_order_name", 2);
    expect(table).toEqual({
      table: { name: "hme_work_order_b", quoted: false, schema: "hmcs", schemaQuoted: false },
      column: { name: "work_order_name", quoted: false },
      clicked: "table",
    });
    expect(parseAt(source, "work_order_name%type", 2)?.clicked).toBe("column");
    expect(parseAt(source, "hmcs.hme_work_order_b", 2)?.clicked).toBe("schema");
  });

  it("ignores non-%TYPE references and other dialects", () => {
    expect(parseAt(source, "NUMBER")).toBeNull();
    expect(parseAt(source, "hme_work_order_b.work_order_status", 2, "mysql")).toBeNull();
    const plain = "SELECT hme_work_order_b.work_order_status FROM hme_work_order_b;";
    expect(parseAt(plain, "hme_work_order_b.work_order_status", 2)).toBeNull();
  });

  it("handles quoted identifiers", () => {
    const quoted = `declare v "HMCS"."HME_WORK_ORDER_B"."work_order_status"%TYPE; begin null; end;`;
    const parsed = parseAt(quoted, `"HME_WORK_ORDER_B"`, 3);
    expect(parsed?.table).toEqual({ name: "HME_WORK_ORDER_B", quoted: true, schema: "HMCS", schemaQuoted: true });
    expect(parsed?.column).toEqual({ name: "work_order_status", quoted: true });
  });
});

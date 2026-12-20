import { describe, expect, it } from "vitest";
import { parseAnchoredTypeReferenceAt, parseOracleTypeReferenceAt } from "@/lib/sql/oracleTypeReferenceNavigation";
import { resolveSqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";

function parseAt(source: string, needle: string, clickOffset = 2, dialectId = "oracle", databaseType?: string) {
  const position = source.indexOf(needle) + clickOffset;
  expect(position).toBeGreaterThan(-1);
  const identity = resolveSqlObjectNavigationIdentity(source, position, dialectId);
  if (!identity) return null;
  return parseAnchoredTypeReferenceAt({ source, position, identity, dialectId, databaseType });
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

  it("parses PostgreSQL %TYPE references", () => {
    const pg = `DECLARE v_status orders.status%TYPE;`;
    expect(parseAt(pg, "orders.status", 2, "postgres")?.clicked).toBe("table");
    expect(parseAt(pg, "status%TYPE", 2, "postgres")?.clicked).toBe("column");
    expect(parseOracleTypeReferenceAt({ source: pg, position: pg.indexOf("orders.status") + 2, identity: resolveSqlObjectNavigationIdentity(pg, pg.indexOf("orders.status") + 2, "postgres")!, dialectId: "postgres" })?.clicked).toBe("table");
  });

  it("parses MariaDB TYPE OF table.column", () => {
    const source = `DECLARE v_status TYPE OF orders.status;`;
    expect(parseAt(source, "orders.status", 2, "mysql")?.clicked).toBe("table");
    expect(parseAt(source, "status;", 2, "mysql")?.clicked).toBe("column");
    // A `ROW TYPE OF table` declaration is a record, not a column anchor.
    expect(parseAt(`DECLARE rec ROW TYPE OF orders;`, "orders;", 2, "mysql")).toBeNull();
  });

  it("parses DB2 ANCHOR DATA TYPE TO table.column", () => {
    const source = `DECLARE v_status ANCHOR DATA TYPE TO orders.status;`;
    expect(parseAt(source, "orders.status", 2, "db2")?.clicked).toBe("table");
    expect(parseAt(source, "status;", 2, "db2")?.clicked).toBe("column");
    const short = `DECLARE v_status ANCHOR orders.status;`;
    expect(parseAt(short, "orders.status", 2, "db2")?.clicked).toBe("table");
    expect(parseAt(`DECLARE rec ANCHOR ROW OF orders;`, "orders;", 2, "db2")).toBeNull();
  });
});

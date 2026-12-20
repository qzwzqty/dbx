import { describe, expect, it } from "vitest";
import { resolveLocalDeclarationNavigation, resolveLocalRowFieldReference } from "@/lib/sql/localDeclarationNavigation";
import { resolveSqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";

const PACKAGE_BODY = `CREATE OR REPLACE PACKAGE BODY HWFK.PKG_UTIL AS
  FUNCTION GET_RETURN_TYPE(p_user_name    IN VARCHAR2,
                           p_operation_type IN VARCHAR2) RETURN VARCHAR2 IS
    lv_result VARCHAR2(20);
    lv_array  ARRAY := ARRAY();
  BEGIN
    IF p_operation_type = 'S' THEN
      RETURN 'Y';
    END IF;
    BEGIN
      SELECT v.meaning
        INTO lv_result
        FROM hfwk_lookup_types_v v
       WHERE v.lookup_code = p_user_name
         AND v.lookup_type_code = 'LCTJ_HJ_CODE';
    EXCEPTION
      WHEN OTHERS THEN
        RETURN 'Y';
    END;
    RETURN lv_result;
  END GET_RETURN_TYPE;
END PKG_UTIL;`;

function resolveAtOrNull(source: string, needle: string, occurrence = 0, dialectId = "oracle", clickOffset = 2) {
  let found = -1;
  for (let count = 0; count <= occurrence; count += 1) found = source.indexOf(needle, found + 1);
  expect(found).toBeGreaterThan(-1);
  const position = found + Math.min(clickOffset, needle.length - 1);
  const identity = resolveSqlObjectNavigationIdentity(source, position, dialectId);
  if (!identity) return null;
  return resolveLocalDeclarationNavigation({ source, position, identity, dialectId });
}

function resolveAt(source: string, needle: string, occurrence = 0, dialectId = "oracle", clickOffset = 2) {
  const resolved = resolveAtOrNull(source, needle, occurrence, dialectId, clickOffset);
  expect(resolved).not.toBeNull();
  return resolved;
}

describe("resolveLocalDeclarationNavigation", () => {
  it("jumps from a reference to a routine parameter", () => {
    const resolved = resolveAt(PACKAGE_BODY, "p_user_name\n");
    expect(resolved?.declaration.kind).toBe("parameter");
    expect(resolved?.nameSpan.start).toBe(PACKAGE_BODY.indexOf("p_user_name"));
  });

  it("jumps from a reference to a local variable", () => {
    const resolved = resolveAt(PACKAGE_BODY, "lv_result\n");
    expect(resolved?.declaration.kind).toBe("variable");
    expect(resolved?.nameSpan.start).toBe(PACKAGE_BODY.indexOf("lv_result"));
  });

  it("resolves references inside a nested block and exception handler", () => {
    const resolved = resolveAt(PACKAGE_BODY, "p_operation_type = 'S'");
    expect(resolved?.declaration.kind).toBe("parameter");
    expect(resolved?.nameSpan.start).toBe(PACKAGE_BODY.indexOf("p_operation_type"));
  });

  it("does not navigate when clicking the declaration name itself", () => {
    const declarationStart = PACKAGE_BODY.indexOf("lv_result");
    const identity = resolveSqlObjectNavigationIdentity(PACKAGE_BODY, declarationStart + 2, "oracle");
    expect(resolveLocalDeclarationNavigation({ source: PACKAGE_BODY, position: declarationStart + 2, identity: identity!, dialectId: "oracle" })).toBeNull();
  });

  it("ignores non-Oracle dialects and qualified names", () => {
    expect(resolveAtOrNull(PACKAGE_BODY, "lv_result\n", 0, "mysql")).toBeNull();
    const qualified = "SELECT pkg.lv_result FROM dual;";
    const position = qualified.indexOf("lv_result");
    const identity = resolveSqlObjectNavigationIdentity(qualified, position, "oracle");
    expect(resolveLocalDeclarationNavigation({ source: qualified, position, identity: identity!, dialectId: "oracle" })).toBeNull();
  });

  it("resolves the innermost shadowing declaration", () => {
    const source = `CREATE PROCEDURE P AS
  x VARCHAR2(10);
  PROCEDURE INNER_P IS
    x VARCHAR2(10);
  BEGIN
    x := 1;
  END;
BEGIN
  x := 2;
END;`;
    const inner = resolveAt(source, "x := 1", 0, "oracle", 0);
    expect(inner?.nameSpan.start).toBe(source.indexOf("x VARCHAR2(10);", source.indexOf("INNER_P")));
    const outer = resolveAt(source, "x := 2", 0, "oracle", 0);
    expect(outer?.nameSpan.start).toBe(source.indexOf("x VARCHAR2(10);"));
  });

  it("does not leak a nested routine's local variables into its caller", () => {
    const source = `CREATE PROCEDURE P AS
  PROCEDURE INNER_P IS
    inner_only VARCHAR2(10);
  BEGIN
    inner_only := 1;
  END;
BEGIN
  inner_only := 2;
END;`;
    expect(resolveAt(source, "inner_only := 1")?.nameSpan.start).toBe(source.indexOf("inner_only"));
    expect(resolveAtOrNull(source, "inner_only := 2")).toBeNull();
  });

  it("resolves constants, cursors, exceptions and local types", () => {
    const source = `DECLARE
  c_limit CONSTANT NUMBER := 10;
  CURSOR cur_items(p_id NUMBER) IS SELECT * FROM items WHERE id = p_id;
  e_bad EXCEPTION;
  TYPE t_row IS RECORD (id NUMBER);
  v_row t_row;
  v_total NUMBER;
BEGIN
  v_total := c_limit;
  OPEN cur_items(1);
  RAISE e_bad;
  v_total := v_row.id;
END;`;
    expect(resolveAt(source, "c_limit;")?.declaration.kind).toBe("constant");
    expect(resolveAt(source, "e_bad;")?.declaration.kind).toBe("exception");
    expect(resolveAt(source, "v_row t_row;", 0, "oracle", 8)?.declaration.kind).toBe("type");
    expect(resolveAt(source, "cur_items(1)")?.declaration.kind).toBe("cursor");
    expect(resolveAt(source, "WHERE id = p_id", 0, "oracle", 13)?.declaration.kind).toBe("parameter");
  });

  it("resolves forward references in a package body", () => {
    const source = `CREATE PACKAGE BODY P AS
  PROCEDURE A IS
  BEGIN
    B;
    g_shared := 1;
  END A;
  PROCEDURE B IS
  BEGIN
    NULL;
  END B;
  g_shared NUMBER;
END P;`;
    expect(resolveAt(source, "g_shared := 1")?.nameSpan.start).toBe(source.indexOf("g_shared NUMBER"));
  });

  it("resolves %ROWTYPE record variables from field access, assignment and the type base", () => {
    const source = `CREATE PACKAGE BODY HWFK.PKG_UTIL AS
  FUNCTION F(p_text VARCHAR2, p_order_by IN OUT NUMBER) RETURN NUMBER IS
    lr_row    bmw_machine_export_excel_tmp%ROWTYPE;
    lr_desc_array ARRAY := ARRAY();
  BEGIN
    lr_row.attribute1 := '';
    lr_row.order_by := p_order_by;
    INSERT INTO bmw_machine_export_excel_tmp VALUES lr_row;
    lr_row := NULL;
    lr_desc_array := system_api_pkg.split(p_text => p_text, p_separator => ',');
    RETURN 0;
  END;
END;`;
    expect(resolveAt(source, "lr_row.attribute1")?.nameSpan.start).toBe(source.indexOf("lr_row    bmw_machine"));
    expect(resolveAt(source, "lr_row.order_by")?.nameSpan.start).toBe(source.indexOf("lr_row    bmw_machine"));
    expect(resolveAt(source, "VALUES lr_row", 0, "oracle", 9)?.nameSpan.start).toBe(source.indexOf("lr_row    bmw_machine"));
    expect(resolveAt(source, "lr_row := NULL")?.nameSpan.start).toBe(source.indexOf("lr_row    bmw_machine"));
    // Clicking the field name itself is not a local declaration reference.
    expect(resolveAtOrNull(source, "lr_row.attribute1", 0, "oracle", 8)).toBeNull();
    // Clicking the attribute word after `%` is never a local declaration.
    expect(resolveAtOrNull(source, "%ROWTYPE", 0, "oracle", 3)).toBeNull();
  });

  it("resolves a field click on a %ROWTYPE record to the table and column it mirrors", () => {
    const source = `CREATE PACKAGE BODY P AS
  FUNCTION F RETURN NUMBER IS
    lr_barcode_item_row tc_sql_item%rowtype;
    lr_row             hmcs.hme_work_order_b%ROWTYPE;
  BEGIN
    lr_barcode_item_row.enable_flag := 'Y';
    lr_row.work_order_status := 'A';
    RETURN 0;
  END;
END;`;
    const resolveField = (needle: string, offset: number) => {
      const position = source.indexOf(needle) + offset;
      const identity = resolveSqlObjectNavigationIdentity(source, position, "oracle")!;
      return resolveLocalRowFieldReference({ source, position, identity, dialectId: "oracle" });
    };
    const field = resolveField("lr_barcode_item_row.enable_flag", 22);
    expect(field?.rowType).toEqual({ table: "tc_sql_item", tableQuoted: false });
    expect(field?.field).toEqual({ name: "enable_flag", quoted: false });
    expect(field?.record.name).toBe("lr_barcode_item_row");

    const qualified = resolveField("lr_row.work_order_status", 8);
    expect(qualified?.rowType).toEqual({ table: "hme_work_order_b", tableQuoted: false, schema: "hmcs", schemaQuoted: false });

    // The record name itself is not a field reference.
    expect(resolveField("lr_row.work_order_status", 2)).toBeNull();
  });

  it("handles CASE expressions inside declarations and bodies", () => {
    const source = `CREATE PROCEDURE P AS
  v_flag NUMBER := CASE WHEN 1 = 1 THEN 1 ELSE 0 END;
BEGIN
  IF v_flag = 1 THEN
    CASE
      WHEN v_flag = 1 THEN
        v_flag := 0;
      ELSE
        NULL;
    END CASE;
  END IF;
END;`;
    expect(resolveAt(source, "v_flag = 1 THEN", 1)?.nameSpan.start).toBe(source.indexOf("v_flag NUMBER"));
  });
});

describe("resolveLocalDeclarationNavigation (other dialects)", () => {
  it("resolves MySQL parameters, DECLARE variables and nested block variables", () => {
    const source = `DELIMITER $$
CREATE PROCEDURE db.p(IN p_input INT, OUT p_output INT)
BEGIN
  DECLARE v_total INT DEFAULT 0;
  DECLARE v_first, v_second VARCHAR(10);
  BEGIN
    DECLARE v_inner INT;
    SET v_inner = p_input;
  END;
  SET v_total = v_total + p_input;
END$$
DELIMITER ;`;
    expect(resolveAt(source, "p_input;", 0, "mysql", 2)?.declaration.kind).toBe("parameter");
    expect(resolveAt(source, "v_total +", 0, "mysql", 2)?.nameSpan.start).toBe(source.indexOf("v_total INT"));
    expect(resolveAtOrNull(source, "v_first,", 0, "mysql", 2)).toBeNull();
    expect(resolveAtOrNull(source, "v_second VARCHAR", 0, "mysql", 2)).toBeNull();
    expect(resolveAtOrNull(source, "v_second VARCHAR", 0, "mysql", 10)).toBeNull();
    expect(resolveAt(source, "SET v_total", 0, "mysql", 4)?.nameSpan.start).toBe(source.indexOf("v_total INT"));
    expect(resolveAt(source, "v_inner = p_input", 0, "mysql", 2)?.nameSpan.start).toBe(source.indexOf("v_inner INT"));
    expect(resolveAt(source, "v_total = v_total", 0, "mysql", 10)?.nameSpan.start).toBe(source.indexOf("v_total INT"));
    expect(resolveAt(source, "v_total = v_total", 0, "mysql", 22)?.nameSpan.start).toBe(source.indexOf("v_total INT"));
    // `p_input` at the end of the SET statement
    expect(resolveAt(source, "+ p_input;", 0, "mysql", 2)?.declaration.kind).toBe("parameter");
  });

  it("does not leak MySQL block variables out of their block", () => {
    const source = `CREATE PROCEDURE p()
BEGIN
  BEGIN
    DECLARE v_inner INT;
  END;
  SET v_inner = 1;
END;`;
    expect(resolveAtOrNull(source, "v_inner = 1", 0, "mysql", 2)).toBeNull();
  });

  it("resolves SQL Server @variables and parameters within the current batch", () => {
    const source = `CREATE PROCEDURE dbo.find_customer
  @customer_id INT,
  @name NVARCHAR(50)
AS
BEGIN
  DECLARE @row_id INT;
  DECLARE @count INT = 0, @extra INT;
  SELECT @count = COUNT(*) FROM t WHERE id = @row_id AND name = @name;
END
GO
SELECT @row_id;`;
    expect(resolveAt(source, "@row_id AND", 0, "sqlserver", 1)?.nameSpan.start).toBe(source.indexOf("@row_id INT"));
    expect(resolveAt(source, "@name;", 0, "sqlserver", 1)?.declaration.kind).toBe("parameter");
    expect(resolveAt(source, "@count = COUNT", 0, "sqlserver", 1)?.nameSpan.start).toBe(source.indexOf("@count INT"));
    expect(resolveAtOrNull(source, "SELECT @row_id;", 0, "sqlserver", 8)).toBeNull();
  });

  it("resolves PostgreSQL PL/pgSQL parameters and DECLARE variables in dollar-quoted bodies", () => {
    const source = `CREATE OR REPLACE FUNCTION public.f(p_user text, p_limit int DEFAULT 10) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_count int := 0;
  v_name text;
BEGIN
  DECLARE
    v_inner int;
  BEGIN
    v_inner := 1;
  END;
  SELECT count(*) INTO v_count FROM users WHERE name = p_user;
END;
$$;`;
    expect(resolveAt(source, "p_user;", 0, "postgres", 2)?.declaration.kind).toBe("parameter");
    expect(resolveAt(source, "v_count FROM", 0, "postgres", 2)?.nameSpan.start).toBe(source.indexOf("v_count int"));
    expect(resolveAt(source, "v_inner := 1", 0, "postgres", 2)?.nameSpan.start).toBe(source.indexOf("v_inner int"));
  });

  it("resolves PostgreSQL single-quoted bodies, %TYPE and %ROWTYPE record fields", () => {
    const source = `CREATE OR REPLACE FUNCTION f(p_in int) RETURNS void LANGUAGE plpgsql AS '
DECLARE
  v_status orders.status%TYPE;
  r_order orders%ROWTYPE;
BEGIN
  r_order.status := v_status + p_in;
END;
';`;
    expect(resolveAt(source, "p_in;", 0, "postgres", 1)?.declaration.kind).toBe("parameter");
    expect(resolveAt(source, "v_status +", 0, "postgres", 2)?.nameSpan.start).toBe(source.indexOf("v_status orders"));
    expect(resolveAt(source, "r_order.status", 0, "postgres", 2)?.nameSpan.start).toBe(source.indexOf("r_order orders"));
    const fieldPosition = source.indexOf("r_order.status") + 9;
    const fieldIdentity = resolveSqlObjectNavigationIdentity(source, fieldPosition, "postgres")!;
    const rowField = resolveLocalRowFieldReference({ source, position: fieldPosition, identity: fieldIdentity, dialectId: "postgres" });
    expect(rowField?.rowType).toEqual({ table: "orders", tableQuoted: false });
    expect(rowField?.field).toEqual({ name: "status", quoted: false });
  });

  it("resolves MariaDB ROW TYPE OF record declarations and fields", () => {
    const source = `CREATE PROCEDURE p()
BEGIN
  DECLARE rec ROW TYPE OF orders;
  SET rec.status = 'A';
END;`;
    expect(resolveAt(source, "rec.status", 0, "mysql", 2)?.nameSpan.start).toBe(source.indexOf("rec ROW TYPE"));
    const fieldPosition = source.indexOf("rec.status") + 5;
    const fieldIdentity = resolveSqlObjectNavigationIdentity(source, fieldPosition, "mysql")!;
    const rowField = resolveLocalRowFieldReference({ source, position: fieldPosition, identity: fieldIdentity, dialectId: "mysql" });
    expect(rowField?.rowType).toEqual({ table: "orders", tableQuoted: false });
    expect(rowField?.field).toEqual({ name: "status", quoted: false });
  });

  it("resolves DB2 ANCHOR ROW OF record declarations and fields", () => {
    const source = `CREATE PROCEDURE P()
BEGIN
  DECLARE rec ANCHOR ROW OF orders;
  SET rec.status = 'A';
END;`;
    expect(resolveAt(source, "rec.status", 0, "db2", 2)?.nameSpan.start).toBe(source.indexOf("rec ANCHOR"));
    const fieldPosition = source.indexOf("rec.status") + 5;
    const fieldIdentity = resolveSqlObjectNavigationIdentity(source, fieldPosition, "db2")!;
    const rowField = resolveLocalRowFieldReference({ source, position: fieldPosition, identity: fieldIdentity, dialectId: "db2" });
    expect(rowField?.rowType).toEqual({ table: "orders", tableQuoted: false });
    expect(rowField?.field).toEqual({ name: "status", quoted: false });
  });

  it("selects the Oracle parser for OSCAR/Xugu connections resolving to the generic dialect", () => {
    const source = `CREATE OR REPLACE PROCEDURE p AS
  v_total NUMBER;
BEGIN
  v_total := 1;
END;`;
    const position = source.indexOf("v_total := 1") + 2;
    const identity = resolveSqlObjectNavigationIdentity(source, position, "generic")!;
    for (const databaseType of ["oscar", "xugu"] as const) {
      const resolved = resolveLocalDeclarationNavigation({ source, position, identity, dialectId: "generic", databaseType });
      expect(resolved?.nameSpan.start).toBe(source.indexOf("v_total NUMBER"));
    }
  });
});

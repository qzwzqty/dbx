import { describe, expect, it } from "vitest";
import { resolveLocalDeclarationNavigation } from "@/lib/sql/localDeclarationNavigation";
import { resolveSqlObjectNavigationIdentity } from "@/lib/sql/sqlNavigation";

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

describe("PL/SQL: implicit loop variables and labels", () => {
  it("resolves the implicit variable of FOR ... IN ... LOOP", () => {
    const source = `BEGIN
  FOR i IN 1..10 LOOP
    v_total := v_total + i;
  END LOOP;
END;`;
    const resolved = resolveAt(source, "+ i;", 0, "oracle", 2);
    expect(resolved?.declaration.kind).toBe("loop_variable");
    expect(resolved?.nameSpan.start).toBe(source.indexOf("FOR i IN") + 4);
  });

  it("resolves a cursor FOR-loop record variable", () => {
    const source = `DECLARE
  CURSOR c_emp IS SELECT id FROM employees;
BEGIN
  FOR rec IN c_emp LOOP
    v_x := rec.id;
  END LOOP;
END;`;
    const resolved = resolveAt(source, "rec.id");
    expect(resolved?.declaration.kind).toBe("loop_variable");
    expect(resolved?.nameSpan.start).toBe(source.indexOf("FOR rec IN") + 4);
  });

  it("does not leak a loop variable outside its loop", () => {
    const source = `BEGIN
  FOR i IN 1..10 LOOP
    NULL;
  END LOOP;
  v_x := i;
END;`;
    expect(resolveAtOrNull(source, "v_x := i", 0, "oracle", 8)).toBeNull();
  });

  it("resolves the implicit FORALL loop variable", () => {
    const source = `BEGIN
  FORALL i IN 1..v_tab.COUNT
    INSERT INTO t (id) VALUES (v_tab(i));
END;`;
    expect(resolveAt(source, "v_tab(i)", 0, "oracle", 6)?.declaration.kind).toBe("loop_variable");
  });

  it("resolves a label referenced by GOTO and END", () => {
    const source = `BEGIN
  <<my_label>>
  FOR i IN 1..10 LOOP
    EXIT my_label WHEN i > 5;
  END LOOP;
  GOTO my_label;
END;`;
    expect(resolveAt(source, "GOTO my_label", 0, "oracle", 7)?.declaration.kind).toBe("label");
    expect(resolveAt(source, "EXIT my_label", 0, "oracle", 7)?.nameSpan.start).toBe(source.indexOf("<<my_label>>") + 2);
  });

  it("handles a label on a nested block and inner loop shadowing", () => {
    const source = `BEGIN
  <<outer>>
  BEGIN
    FOR i IN 1..3 LOOP
      FOR i IN 4..6 LOOP
        v_x := i;
      END LOOP;
    END;
  END;
END;`;
    const resolved = resolveAt(source, "v_x := i", 0, "oracle", 8);
    expect(resolved?.nameSpan.start).toBe(source.indexOf("FOR i IN 4..6") + 4);
  });
});

describe("PL/SQL: nested subprograms, types and triggers", () => {
  it("resolves a call to a nested local procedure/function to its header", () => {
    const source = `CREATE OR REPLACE PROCEDURE p AS
  PROCEDURE helper(x NUMBER) IS
  BEGIN
    NULL;
  END;
  FUNCTION calc RETURN NUMBER IS
  BEGIN
    RETURN 1;
  END;
BEGIN
  helper(1);
  v := calc;
END;`;
    expect(resolveAt(source, "helper(1)", 0, "oracle", 2)?.declaration.kind).toBe("subprogram");
    expect(resolveAt(source, "v := calc", 0, "oracle", 5)?.declaration.kind).toBe("subprogram");
  });

  it("resolves a nested subprogram's own parameter inside its body", () => {
    const source = `CREATE PROCEDURE p AS
  PROCEDURE helper(x NUMBER) IS
  BEGIN
    v := x + 1;
  END;
BEGIN
  helper(1);
END;`;
    expect(resolveAt(source, "x + 1", 0, "oracle", 0)?.declaration.kind).toBe("parameter");
  });

  it("resolves SELF and object type attributes inside a TYPE BODY member method", () => {
    const source = `CREATE TYPE t_emp AS OBJECT (
  emp_name VARCHAR2(50),
  MEMBER PROCEDURE show_name
);
/
CREATE TYPE BODY t_emp AS
  MEMBER PROCEDURE show_name IS
  BEGIN
    DBMS_OUTPUT.PUT_LINE(SELF.emp_name);
  END;
END;`;
    expect(resolveAt(source, "SELF.emp_name", 0, "oracle", 1)?.declaration.kind).toBe("self");
    // Field names are not local declaration references.
    expect(resolveAtOrNull(source, "SELF.emp_name", 0, "oracle", 6)).toBeNull();
  });

  it("resolves trigger REFERENCING aliases", () => {
    const source = `CREATE OR REPLACE TRIGGER trg
BEFORE INSERT ON t
REFERENCING NEW AS new_row OLD AS old_row
FOR EACH ROW
BEGIN
  :new_row.id := 1;
  v := old_row.id;
END;`;
    expect(resolveAt(source, "new_row.id", 0, "oracle", 1)?.declaration.kind).toBe("variable");
    expect(resolveAt(source, "old_row.id")?.nameSpan.start).toBe(source.indexOf("old_row\n"));
  });

  it("keeps RESULT_CACHE RELIES_ON routine headers working", () => {
    const source = `CREATE OR REPLACE FUNCTION cached_f(x NUMBER) RETURN NUMBER RESULT_CACHE RELIES_ON (t)
IS
  v NUMBER;
BEGIN
  RETURN v + x;
END;`;
    expect(resolveAt(source, "v + x", 0, "oracle", 0)?.nameSpan.start).toBe(source.indexOf("v NUMBER"));
    expect(resolveAt(source, "v + x", 0, "oracle", 4)?.declaration.kind).toBe("parameter");
  });
});

describe("resolveLocalDeclarationNavigation (DB2 SQL PL)", () => {
  it("resolves routine parameters, DECLARE variables, cursors and conditions", () => {
    const source = `CREATE OR REPLACE PROCEDURE MYLIB.P1 (IN p_id INT, OUT p_name VARCHAR(50))
LANGUAGE SQL
BEGIN
  DECLARE v_count INT DEFAULT 0;
  DECLARE v_name VARCHAR(50);
  DECLARE cur_user CURSOR WITH RETURN FOR SELECT name FROM users;
  DECLARE v_not_found CONDITION FOR SQLSTATE '02000';
  SELECT name INTO v_name FROM users WHERE id = p_id;
  SET p_name = v_name;
END;`;
    expect(resolveAt(source, "p_id;", 0, "db2", 2)?.declaration.kind).toBe("parameter");
    expect(resolveAt(source, "v_name FROM", 0, "db2", 2)?.nameSpan.start).toBe(source.indexOf("v_name VARCHAR"));
    expect(resolveAt(source, "p_name = v_name", 0, "db2", 2)?.declaration.kind).toBe("parameter");
    expect(resolveAt(source, "p_name = v_name", 0, "db2", 11)?.nameSpan.start).toBe(source.indexOf("v_name VARCHAR"));
    expect(resolveAtOrNull(source, "v_count INT", 0, "db2", 2)).toBeNull();
  });

  it("resolves an implicit FOR-loop variable and does not leak it", () => {
    const source = `CREATE PROCEDURE P1()
LANGUAGE SQL
BEGIN
  DECLARE v_name VARCHAR(50);
  FOR v_row AS SELECT id, name FROM users DO
    SET v_name = v_row.name;
  END FOR;
  SET v_name = v_row.name;
END;`;
    expect(resolveAt(source, "v_row.name", 0, "db2", 2)?.declaration.kind).toBe("loop_variable");
    expect(resolveAtOrNull(source, "v_row.name", 1, "db2", 2)).toBeNull();
  });

  it("resolves nested compound blocks and handlers", () => {
    const source = `CREATE PROCEDURE P2()
LANGUAGE SQL
BEGIN
  DECLARE v_outer INT;
  DECLARE CONTINUE HANDLER FOR NOT FOUND
  BEGIN
    SET v_outer = 0;
  END;
  BEGIN
    DECLARE v_inner INT;
    SET v_inner = v_outer;
  END;
END;`;
    expect(resolveAt(source, "v_inner = v_outer", 0, "db2", 2)?.nameSpan.start).toBe(source.indexOf("v_inner INT"));
    expect(resolveAt(source, "v_inner = v_outer", 0, "db2", 12)?.nameSpan.start).toBe(source.indexOf("v_outer INT"));
    expect(resolveAt(source, "v_outer = 0", 0, "db2", 2)?.nameSpan.start).toBe(source.indexOf("v_outer INT"));
  });

  it("selects the DB2 parser from the database type when the semantic dialect is generic", () => {
    const source = `CREATE PROCEDURE P3(IN p_x INT)
BEGIN
  DECLARE v_y INT;
  SET v_y = p_x;
END;`;
    const position = source.indexOf("v_y = p_x") + 2;
    const identity = resolveSqlObjectNavigationIdentity(source, position, "generic")!;
    expect(identity.name).toBe("v_y");
    const resolved = resolveLocalDeclarationNavigation({ source, position, identity, dialectId: "generic", databaseType: "db2" });
    expect(resolved?.nameSpan.start).toBe(source.indexOf("v_y INT"));
  });
});

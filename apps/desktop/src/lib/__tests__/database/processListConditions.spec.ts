import { describe, expect, it } from "vitest";
import { buildConditionedProcessListSql, normalizeProcessListCondition } from "@/lib/database/processListConditions";

describe("normalizeProcessListCondition", () => {
  it("strips a leading keyword and trailing semicolon", () => {
    expect(normalizeProcessListCondition("  WHERE status = 'ACTIVE'; ", "WHERE")).toBe("status = 'ACTIVE'");
    expect(normalizeProcessListCondition(" ORDER BY SID DESC; ", "ORDER BY")).toBe("SID DESC");
    expect(normalizeProcessListCondition("status = 'ACTIVE'", "WHERE")).toBe("status = 'ACTIVE'");
  });
});

describe("buildConditionedProcessListSql", () => {
  it("returns the base query untouched without conditions", () => {
    const sql = "SELECT * FROM V$SESSION ORDER BY SID";
    expect(buildConditionedProcessListSql(sql, { databaseType: "oracle" })).toBe(sql);
  });

  it("wraps an Oracle query without AS and strips the inner ORDER BY", () => {
    const sql = buildConditionedProcessListSql("SELECT s.* FROM GV$SESSION s WHERE s.USERNAME IS NOT NULL ORDER BY s.INST_ID, s.SID", { where: "STATUS = 'ACTIVE'", orderBy: '"SID" DESC', databaseType: "oracle" });
    expect(sql).toBe("SELECT * FROM (SELECT s.* FROM GV$SESSION s WHERE s.USERNAME IS NOT NULL) dbx_sessions WHERE STATUS = 'ACTIVE' ORDER BY \"SID\" DESC");
  });

  it("uses an AS alias for PostgreSQL and keeps nested parentheses intact", () => {
    const sql = buildConditionedProcessListSql("SELECT pid, (SELECT count(*) FROM pg_class WHERE relname LIKE 'ORDER BY%') AS total FROM pg_stat_activity ORDER BY backend_start", {
      where: "state = 'active'",
      databaseType: "postgres",
    });
    expect(sql).toContain("SELECT * FROM (SELECT pid, (SELECT count(*) FROM pg_class WHERE relname LIKE 'ORDER BY%') AS total FROM pg_stat_activity) AS dbx_sessions WHERE state = 'active'");
    expect(sql).not.toContain("ORDER BY backend_start");
  });

  it("rejects SHOW queries that cannot be wrapped", () => {
    expect(() => buildConditionedProcessListSql("SHOW FULL PROCESSLIST", { where: "Command = 'Query'", databaseType: "mysql" })).toThrow("not supported");
  });
});

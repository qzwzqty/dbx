import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SQL_FORMATTER_SETTINGS, sqlFormatterOptions, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";

// The DataGrip layout runs in a module worker. Route the bridge through the
// real formatter with the same dialect options the worker uses.
vi.mock("@/lib/sql/sqlFormatterWorker", () => ({
  formatDataGripSqlUsingWorker: async (sql: string, dialect: string, settings: SqlFormatterSettings) => {
    const { formatDataGripSql } = await import("@/lib/sql/datagrip");
    const { extendClickHouseDialect, extendOracleDialect } = await import("@/lib/sql/dialectExtensions");
    const dialects = await import("sql-formatter");
    const dialectOptions = {
      postgres: dialects.postgresql,
      mysql: dialects.mysql,
      sqlite: dialects.sqlite,
      oracle: extendOracleDialect(dialects.plsql),
      sqlserver: dialects.transactsql,
      clickhouse: extendClickHouseDialect(dialects.clickhouse),
      dameng: dialects.sql,
      duckdb: dialects.sql,
      tdengine: dialects.mysql,
      generic: dialects.sql,
    };
    return (await formatDataGripSql({ sql, dialect: dialect as keyof typeof dialectOptions, dialectOptions: dialectOptions[dialect as keyof typeof dialectOptions], settings, paramTypes: sqlFormatterOptions(settings).paramTypes })).formatted;
  },
}));

import { formatSqlText } from "@/lib/sql/sqlFormatter";

const settings: SqlFormatterSettings = { ...DEFAULT_SQL_FORMATTER_SETTINGS, keywordCase: "preserve", tabWidth: 2, layoutStyle: "datagrip" };

async function format(sql: string, dialect: Parameters<typeof formatSqlText>[1] = "oracle"): Promise<string> {
  const formatted = await formatSqlText(sql, dialect, settings);
  expect(await formatSqlText(formatted, dialect, settings)).toBe(formatted);
  return formatted;
}

describe("DataGrip layout for Oracle", () => {
  it("formats ordinary Oracle DML", async () => {
    expect(await format("select employee_id, first_name from employees where department_id = 10 and status = 'A';")).toBe(["select employee_id, first_name", "from employees", "where department_id = 10", "  and status = 'A';"].join("\n"));
  });

  it("formats anonymous PL/SQL blocks with indented nested blocks and exception handlers", async () => {
    const sql = `BEGIN
  BEGIN
    DBMS_SCHEDULER.DROP_JOB(job_name => 'HMCS.TC_SPO_TO_SAP_JOB', force => TRUE);
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLCODE NOT IN (-27475, -27476) THEN
        RAISE;
      END IF;
  END;

  DBMS_SCHEDULER.CREATE_JOB(job_name => 'HMCS.TC_SPO_TO_SAP_JOB', job_type => 'PLSQL_BLOCK');
END;
/`;
    expect(await format(sql)).toBe(
      [
        "BEGIN",
        "  BEGIN",
        "    DBMS_SCHEDULER.DROP_JOB(job_name => 'HMCS.TC_SPO_TO_SAP_JOB', force => TRUE);",
        "  EXCEPTION",
        "    WHEN OTHERS THEN",
        "      IF SQLCODE NOT IN (-27475, -27476) THEN",
        "        RAISE;",
        "      END IF;",
        "  END;",
        "  DBMS_SCHEDULER.CREATE_JOB(job_name => 'HMCS.TC_SPO_TO_SAP_JOB', job_type => 'PLSQL_BLOCK');",
        "END;",
        "/",
      ].join("\n"),
    );
  });

  it("formats Oracle procedure headers, branches and exception sections", async () => {
    expect(await format("CREATE OR REPLACE PROCEDURE p(x IN NUMBER) AS BEGIN IF x > 0 THEN DBMS_OUTPUT.PUT_LINE('pos'); ELSE DBMS_OUTPUT.PUT_LINE('neg'); END IF; END;")).toBe(
      ["CREATE OR REPLACE PROCEDURE p (x IN NUMBER)", "AS", "BEGIN", "  IF x > 0 THEN", "    DBMS_OUTPUT.PUT_LINE('pos');", "  ELSE", "    DBMS_OUTPUT.PUT_LINE('neg');", "  END IF;", "END;"].join("\n"),
    );
    expect(
      await format(`CREATE OR REPLACE PROCEDURE p AS
BEGIN
  DELETE FROM t WHERE id = 1;
EXCEPTION
  WHEN OTHERS THEN
    RAISE;
END;`),
    ).toBe(["CREATE OR REPLACE PROCEDURE p", "AS", "BEGIN", "  DELETE", "  FROM t", "  WHERE id = 1;", "EXCEPTION", "  WHEN OTHERS THEN", "    RAISE;", "END;"].join("\n"));
  });

  it("matches DataGrip's 4-space layout with source breaks in calls", async () => {
    const dataGripSettings: SqlFormatterSettings = { ...settings, tabWidth: 4, expressionWidth: 120 };
    const sql = `BEGIN
  BEGIN
    DBMS_SCHEDULER.DROP_JOB (
      job_name => 'HMCS.TC_SPO_TO_SAP_JOB',
      FORCE => TRUE);
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLCODE NOT IN (-27475,
        -27476) THEN
        RAISE;
      END IF;
  END;
  DBMS_SCHEDULER.CREATE_JOB (job_name => 'HMCS.TC_SPO_TO_SAP_JOB',
    job_type => 'PLSQL_BLOCK',
    job_action => 'BEGIN HMCS.TC_SPO_TO_SAP_PROC; END;',
    start_date => SYSTIMESTAMP,
    repeat_interval => 'FREQ=MINUTELY;INTERVAL=5',
    enabled => TRUE,
    comments => 'TC生产订单接口(gjt_spo_header_iface)上传SAP，替代Java生产订单回传服务，每5分钟执行');
END;
/`;
    const expected = [
      "BEGIN",
      "    BEGIN",
      "        DBMS_SCHEDULER.DROP_JOB(",
      "                job_name => 'HMCS.TC_SPO_TO_SAP_JOB',",
      "                FORCE => TRUE);",
      "    EXCEPTION",
      "        WHEN OTHERS THEN",
      "            IF SQLCODE NOT IN (-27475,",
      "                               -27476) THEN",
      "                RAISE;",
      "            END IF;",
      "    END;",
      "    DBMS_SCHEDULER.CREATE_JOB(job_name => 'HMCS.TC_SPO_TO_SAP_JOB',",
      "                              job_type => 'PLSQL_BLOCK',",
      "                              job_action => 'BEGIN HMCS.TC_SPO_TO_SAP_PROC; END;',",
      "                              start_date => SYSTIMESTAMP,",
      "                              repeat_interval => 'FREQ=MINUTELY;INTERVAL=5',",
      "                              enabled => TRUE,",
      "                              comments => 'TC生产订单接口(gjt_spo_header_iface)上传SAP，替代Java生产订单回传服务，每5分钟执行');",
      "END;",
      "/",
    ].join("\n");
    expect(await formatSqlText(sql, "oracle", dataGripSettings)).toBe(expected);
    expect(await formatSqlText(expected, "oracle", dataGripSettings)).toBe(expected);
  });
});

describe("DataGrip layout for the other SQL dialects", () => {
  it("formats SQL Server queries, declarations and procedures", async () => {
    expect(await format("SELECT TOP 10 [id], [name] FROM [dbo].[users] WHERE [active] = 1 ORDER BY [id] DESC;", "sqlserver")).toBe(["SELECT TOP 10 [id], [name]", "FROM [dbo].[users]", "WHERE [active] = 1", "ORDER BY [id] DESC;"].join("\n"));
    expect(await format("DECLARE @x INT = 1; SELECT @x;", "sqlserver")).toBe(["DECLARE @x INT = 1;", "SELECT @x;"].join("\n"));
    expect(await format("CREATE PROCEDURE dbo.p AS BEGIN SELECT 1; END;", "sqlserver")).toBe(["CREATE PROCEDURE dbo.p", "AS", "BEGIN", "  SELECT 1;", "END;"].join("\n"));
  });

  it("formats ClickHouse, Dameng, generic and TDengine SQL", async () => {
    expect(await format("SELECT id, arrayMap(x -> x + 1, arr) AS mapped FROM t WHERE date >= today() LIMIT 10;", "clickhouse")).toBe(["SELECT id, arrayMap(x->x + 1, arr) AS mapped", "FROM t", "WHERE date >= today() LIMIT 10;"].join("\n"));
    expect(await format("select * from hrmm.hrmm_tb@bds_test;", "dameng")).toBe(["select *", "from hrmm.hrmm_tb@bds_test;"].join("\n"));
    expect(await format("select id, name from users where active = 1 and role = 'admin';", "generic")).toBe(["select id, name", "from users", "where active = 1", "  and role = 'admin';"].join("\n"));
    expect(await format("SELECT _wstart, avg(current) FROM meters WHERE ts >= NOW - 1d INTERVAL(1m) PARTITION BY groupId;", "tdengine")).toBe(["SELECT _wstart, avg(current)", "FROM meters", "WHERE ts >= NOW - 1d INTERVAL(1m)", "PARTITION BY groupId;"].join("\n"));
  });

  it("keeps DuckDB prefix aliases and named parameters intact", async () => {
    expect(await format("select total:price * quantity from sales where active = true;", "duckdb")).toBe(["select total:price * quantity", "from sales", "where active = true;"].join("\n"));
    expect(await format("select * from r:range(:row_count) select total:r.range + :offset;", "duckdb")).toBe(["select *", "from r:range (:row_count)", "select total:r.range + :offset;"].join("\n"));
  });
});

describe("DataGrip layout parenthesized lists", () => {
  it("fills and hanging-aligns a long function call", async () => {
    const sql = "select coalesce(alpha_value, beta_value, gamma_value, delta_value, epsilon_value, zeta_value, eta_value, theta_value, iota_value, kappa_value) from example_table;";
    expect(await format(sql, "postgres")).toBe(["select coalesce(alpha_value, beta_value, gamma_value, delta_value, epsilon_value, zeta_value, eta_value, theta_value,", "                iota_value, kappa_value)", "from example_table;"].join("\n"));
  });

  it("wraps long routine-call arguments and keeps continuation indentation in an Oracle block", async () => {
    const sql = `BEGIN
  DBMS_SCHEDULER.CREATE_JOB(job_name => 'HMCS.TC_SPO_TO_SAP_JOB', job_type => 'PLSQL_BLOCK', job_action => 'BEGIN HMCS.TC_SPO_TO_SAP_PROC; END;', start_date => SYSTIMESTAMP, repeat_interval => 'FREQ=MINUTELY;INTERVAL=5', enabled => TRUE, comments => 'TC生产订单接口(gjt_spo_header_iface)上传SAP，替代Java生产订单回传服务，每5分钟');
END;
/`;
    expect(await format(sql)).toBe(
      [
        "BEGIN",
        "  DBMS_SCHEDULER.CREATE_JOB(job_name => 'HMCS.TC_SPO_TO_SAP_JOB', job_type => 'PLSQL_BLOCK',",
        "                            job_action => 'BEGIN HMCS.TC_SPO_TO_SAP_PROC; END;', start_date => SYSTIMESTAMP,",
        "                            repeat_interval => 'FREQ=MINUTELY;INTERVAL=5', enabled => TRUE,",
        "                            comments => 'TC生产订单接口(gjt_spo_header_iface)上传SAP，替代Java生产订单回传服务，每5分钟');",
        "END;",
        "/",
      ].join("\n"),
    );
  });
});

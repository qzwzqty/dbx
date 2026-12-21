import { describe, expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import type { ProcessRow } from "@/lib/database/processListDrivers";
import { resolveProcessListDriver, supportsProcessList } from "@/lib/database/processListDrivers";
import {
  buildClickHouseKillQuerySql,
  buildDamengKillSessionSql,
  buildDb2KillSessionSql,
  buildExasolKillSessionSql,
  buildH2KillSessionSql,
  buildSqlServerKillSessionSql,
  buildVerticaKillSessionSql,
  buildSnowflakeKillSessionSql,
  canKillClickHouseQuery,
  canKillExasolSession,
  canKillSnowflakeSession,
  canKillVerticaSession,
  CLICKHOUSE_SESSION_LIST_SQL,
  DAMENG_SESSION_LIST_SQL,
  DB2_SESSION_LIST_SQL,
  EXASOL_SESSION_LIST_SQL,
  H2_SESSION_LIST_SQL,
  h2SessionColumns,
  mapClickHouseSessions,
  mapDamengSessions,
  mapDb2Sessions,
  mapExasolSessions,
  mapH2Sessions,
  mapSqlServerSessions,
  mapSnowflakeSessions,
  mapVerticaSessions,
  SNOWFLAKE_SESSION_LIST_SQL,
  SQLSERVER_SESSION_LIST_SQL,
  VERTICA_SESSION_LIST_SQL,
} from "@/lib/database/sessionCatalogProcessList";

function result(columns: string[], rows: (string | number | boolean | null)[][]): QueryResult {
  return { columns, rows, affected_rows: 0, execution_time_ms: 0 };
}

function row(partial: Partial<ProcessRow> & Record<string, unknown>): ProcessRow {
  return { id: 1, ...partial } as ProcessRow;
}

describe("session catalog drivers", () => {
  it("resolves the added engines and exposes their session queries", () => {
    for (const dbType of ["sqlserver", "dameng", "db2", "clickhouse", "h2", "exasol", "vertica", "snowflake"] as const) {
      expect(supportsProcessList(dbType)).toBe(true);
      expect(resolveProcessListDriver(dbType)).not.toBeNull();
    }
    expect(resolveProcessListDriver("sqlserver")?.listSql).toBe(SQLSERVER_SESSION_LIST_SQL);
    expect(resolveProcessListDriver("dameng")?.listSql).toBe(DAMENG_SESSION_LIST_SQL);
    expect(resolveProcessListDriver("db2")?.listSql).toBe(DB2_SESSION_LIST_SQL);
    expect(resolveProcessListDriver("clickhouse")?.listSql).toBe(CLICKHOUSE_SESSION_LIST_SQL);
    expect(resolveProcessListDriver("h2")?.listSql).toBe(H2_SESSION_LIST_SQL);
    expect(resolveProcessListDriver("exasol")?.listSql).toBe(EXASOL_SESSION_LIST_SQL);
    expect(resolveProcessListDriver("vertica")?.listSql).toBe(VERTICA_SESSION_LIST_SQL);
    expect(resolveProcessListDriver("snowflake")?.listSql).toBe(SNOWFLAKE_SESSION_LIST_SQL);
  });

  it("maps SQL Server and Dameng session columns case-insensitively", () => {
    expect(mapSqlServerSessions(result(["ID", "USER", "DB", "CLIENT", "APP", "STATE", "WAIT", "TIME", "QUERY"], [[55, "sa", "shop", "web-1", "sqlcmd", "running", "LCK_M_X", 12, "SELECT 1"]]))[0]).toMatchObject({
      id: 55,
      user: "sa",
      db: "shop",
      client: "web-1",
      app: "sqlcmd",
      state: "running",
      wait: "LCK_M_X",
      time: 12,
      query: "SELECT 1",
    });
    expect(mapDamengSessions(result(["id", "user", "state", "time"], [["140712523931528", "SYSDBA", "ACTIVE", "7"]]))[0]).toMatchObject({
      id: 140712523931528,
      user: "SYSDBA",
      state: "ACTIVE",
      time: 7,
    });
  });

  it("maps raw DB2 MON_GET_CONNECTION rows without requiring aliases", () => {
    const rows = mapDb2Sessions(result(["APPLICATION_HANDLE", "CLIENT_USERID", "DATABASE_NAME", "CLIENT_WRKSTNNAME", "CLIENT_APPLNAME", "UOW_STATUS"], [[123, "db2inst", "SAMPLE", "apphost", "dbeaver", "UOWEXEC"]]));
    expect(rows[0]).toMatchObject({ id: 123, user: "db2inst", db: "SAMPLE", client: "apphost", app: "dbeaver", state: "UOWEXEC" });
  });

  it("keeps string session ids for ClickHouse, Exasol, and Vertica and derives state", () => {
    const clickhouse = mapClickHouseSessions(result(["id", "user", "db", "client", "time", "query"], [["2-857d-4a57", "default", "analytics", "10.0.0.5:9000", "4.5", "SELECT sleep(10)"]]));
    expect(clickhouse[0]).toMatchObject({ id: "2-857d-4a57", user: "default", db: "analytics", client: "10.0.0.5:9000", time: 4.5, query: "SELECT sleep(10)", state: "running" });

    const exasol = mapExasolSessions(result(["id", "user", "state", "time", "query", "client", "app"], [["1612024483893367379", "EXA", "EXECUTE SQL", "9", "SELECT 1", "10.0.0.5", "JDBC"]]));
    expect(exasol[0]).toMatchObject({ id: "1612024483893367379", user: "EXA", state: "EXECUTE SQL", time: 9, query: "SELECT 1", client: "10.0.0.5", app: "JDBC" });

    const vertica = mapVerticaSessions(result(["id", "user", "client", "query", "state"], [["v_vmart_node0001-123:0x20", "dbadmin", "localhost", null, null]]));
    expect(vertica[0]).toMatchObject({ id: "v_vmart_node0001-123:0x20", user: "dbadmin", client: "localhost", state: "idle" });
  });

  it("maps H2 sessions and falls back to query-derived state", () => {
    const rows = mapH2Sessions(
      result(
        ["id", "user", "client", "query", "state"],
        [
          [3, "SA", "127.0.0.1", "SELECT 1", null],
          [4, "SA", "127.0.0.1", null, null],
        ],
      ),
    );
    expect(rows[0]).toMatchObject({ id: 3, state: "running" });
    expect(rows[1]).toMatchObject({ id: 4, state: "idle" });
  });

  it("validates numeric kill targets before building statements", () => {
    expect(buildSqlServerKillSessionSql(55)).toBe("KILL 55");
    expect(buildDamengKillSessionSql(140712523931528)).toBe("CALL SP_CLOSE_SESSION(140712523931528)");
    expect(buildDb2KillSessionSql(123)).toBe("CALL SYSPROC.ADMIN_CMD('FORCE APPLICATION (123)')");
    expect(buildH2KillSessionSql(3)).toBe("CALL ABORT_SESSION(3)");
    for (const builder of [buildSqlServerKillSessionSql, buildDamengKillSessionSql, buildDb2KillSessionSql, buildH2KillSessionSql]) {
      expect(() => builder(0)).toThrow();
      expect(() => builder("1; DROP TABLE x")).toThrow();
    }
    expect(buildExasolKillSessionSql(row({ id: "1612024483893367379" }))).toBe("KILL 1612024483893367379");
    expect(() => buildExasolKillSessionSql(row({ id: "1 OR 1=1" }))).toThrow();
    expect(canKillExasolSession(row({ id: "1612024483893367379" }))).toBe(true);
    expect(canKillExasolSession(row({ id: "x" }))).toBe(false);
  });

  it("escapes ClickHouse and Vertica string session ids", () => {
    expect(buildClickHouseKillQuerySql(row({ id: "query-id" }))).toBe("KILL QUERY WHERE query_id = 'query-id' SYNC");
    expect(buildClickHouseKillQuerySql(row({ id: "q'\\id" }))).toBe("KILL QUERY WHERE query_id = 'q\\'\\\\id' SYNC");
    expect(canKillClickHouseQuery(row({ id: "query-id" }))).toBe(true);
    expect(canKillClickHouseQuery(row({ id: "" }))).toBe(false);
    expect(buildVerticaKillSessionSql(row({ id: "node-1:0x20" }))).toBe("SELECT CLOSE_SESSION('node-1:0x20')");
    expect(buildVerticaKillSessionSql(row({ id: "a'b" }))).toBe("SELECT CLOSE_SESSION('a''b')");
    expect(canKillVerticaSession(row({ id: "node-1:0x20" }))).toBe(true);
    expect(canKillVerticaSession(row({ id: "" }))).toBe(false);
  });

  it("marks ClickHouse as not requiring an own-session marker", () => {
    expect(resolveProcessListDriver("clickhouse")?.requiresOwnSession).toBe(false);
  });

  it("maps Snowflake transactions and builds abort statements", () => {
    const rows = mapSnowflakeSessions(result(["id", "user", "session", "name", "started_on", "state", "scope"], [["1721165674582000000", "CALIBAN", "186457423713330", "551f494d", "2024-07-16 14:34:34", "running", "0"]]));
    expect(rows[0]).toMatchObject({ id: "1721165674582000000", user: "CALIBAN", session: "186457423713330", state: "running", query: "551f494d" });
    expect(buildSnowflakeKillSessionSql(rows[0])).toBe("SELECT SYSTEM$ABORT_TRANSACTION(1721165674582000000)");
    expect(canKillSnowflakeSession(rows[0])).toBe(true);
    expect(canKillSnowflakeSession(row({ id: "1 OR 1=1" }))).toBe(false);
    expect(resolveProcessListDriver("snowflake")?.fallbackListSql).toBe("SHOW TRANSACTIONS");
  });

  it("appends remaining result columns as raw extras", () => {
    const columns = ["DBX_ID", "DBX_USER", "DBX_CLIENT", "DBX_QUERY", "DBX_STATE", "SESSION_ID", "USER_NAME", "CLIENT_ADDR", "EXECUTING_STATEMENT", "SERVER", "ISOLATION_LEVEL"];
    const values = [3, "SA", "127.0.0.1", "SELECT 1", "running", 3, "SA", "127.0.0.1", "SELECT 1", "TCP", "READ_COMMITTED"];
    const tuple = result(columns, [values]);
    const rows = mapH2Sessions(tuple);
    expect(rows[0]).toMatchObject({ id: 3, user: "SA", state: "running" });
    expect((rows[0] as unknown as Record<string, unknown>)[`__dbx_raw_col_${columns.indexOf("SERVER")}`]).toBe("TCP");
    expect((rows[0] as unknown as Record<string, unknown>)[`__dbx_raw_col_${columns.indexOf("ISOLATION_LEVEL")}`]).toBe("READ_COMMITTED");
    expect(h2SessionColumns(tuple).map((column) => column.label)).toEqual(expect.arrayContaining(["SERVER", "ISOLATION_LEVEL"]));
  });
});

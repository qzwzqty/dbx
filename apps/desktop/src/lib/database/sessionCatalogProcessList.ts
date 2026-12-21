import type { QueryResult } from "@/types/database";
import type { ProcessColumn, ProcessRow } from "@/lib/database/processListDrivers";

/** Common columns shared by the catalog-backed session drivers. */
export const SESSION_CATALOG_COLUMNS: ProcessColumn[] = [
  { key: "id", labelKey: "processList.colId", mono: true, numeric: true },
  { key: "user", labelKey: "processList.colUser" },
  { key: "db", labelKey: "processList.colDb" },
  { key: "client", labelKey: "processList.colClient" },
  { key: "app", labelKey: "processList.colApp" },
  { key: "state", labelKey: "processList.colState" },
  { key: "wait", labelKey: "processList.colWait" },
  { key: "time", labelKey: "processList.colTime", mono: true, numeric: true },
  { key: "query", labelKey: "processList.colQuery", mono: true, wide: true },
];

interface SessionCatalogRow {
  id: number | string;
  user: string;
  db: string | null;
  client: string;
  app: string | null;
  state: string | null;
  wait: string | null;
  time: number;
  query: string | null;
}

const COLUMN_ALIASES = {
  id: ["id", "session_id", "sessionid", "sess_id", "pid", "spid", "application_handle", "query_id", "session"],
  user: ["user", "username", "user_name", "usename", "login_name", "client_userid", "session_auth_id", "current_user"],
  db: ["db", "database", "datname", "database_name", "current_database", "curr_sch", "schema"],
  client: ["client", "client_addr", "client_ip", "clnt_ip", "host", "host_name", "client_hostname", "client_wrkstnname", "address", "remote_host"],
  app: ["app", "application_name", "program_name", "program", "appname", "client_applname", "driver"],
  state: ["state", "status", "uow_status", "activity_state"],
  wait: ["wait", "wait_event", "waiting"],
  time: ["time", "duration", "elapsed", "elapsed_time", "uow_elapsed_time", "seconds"],
  query: ["query", "sql", "sql_text", "info", "statement", "current_statement", "executing_statement", "activity"],
} as const;

function columnIndex(columns: string[], aliases: readonly string[]): number {
  const lower = columns.map((column) => column.toLowerCase());
  for (const alias of aliases) {
    const index = lower.indexOf(alias);
    if (index >= 0) return index;
  }
  return -1;
}

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const valueText = String(value);
  return valueText.length === 0 ? null : valueText;
}

function numberValue(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mapRows(result: QueryResult | null | undefined, options: { stringId?: boolean; stateFromQuery?: boolean } = {}): SessionCatalogRow[] {
  if (!result || !Array.isArray(result.columns) || !Array.isArray(result.rows)) return [];
  const columns = result.columns;
  const idIdx = columnIndex(columns, COLUMN_ALIASES.id);
  const userIdx = columnIndex(columns, COLUMN_ALIASES.user);
  const dbIdx = columnIndex(columns, COLUMN_ALIASES.db);
  const clientIdx = columnIndex(columns, COLUMN_ALIASES.client);
  const appIdx = columnIndex(columns, COLUMN_ALIASES.app);
  const stateIdx = columnIndex(columns, COLUMN_ALIASES.state);
  const waitIdx = columnIndex(columns, COLUMN_ALIASES.wait);
  const timeIdx = columnIndex(columns, COLUMN_ALIASES.time);
  const queryIdx = columnIndex(columns, COLUMN_ALIASES.query);
  const cell = (row: unknown[], index: number) => (index >= 0 ? row[index] : null);
  const mapped: SessionCatalogRow[] = [];
  for (const row of result.rows) {
    const rawId = cell(row, idIdx);
    if (rawId === null || rawId === undefined || String(rawId).length === 0) continue;
    let id: number | string;
    if (options.stringId) {
      id = String(rawId);
    } else if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0) {
      id = rawId;
    } else {
      const numeric = Number(rawId);
      id = /^\d+$/.test(String(rawId)) && Number.isSafeInteger(numeric) && numeric > 0 ? numeric : String(rawId);
    }
    const query = nullableText(cell(row, queryIdx));
    const state = nullableText(cell(row, stateIdx));
    mapped.push({
      id,
      user: text(cell(row, userIdx)),
      db: nullableText(cell(row, dbIdx)),
      client: text(cell(row, clientIdx)),
      app: nullableText(cell(row, appIdx)),
      state: state ?? (options.stateFromQuery ? (query ? "running" : "idle") : null),
      wait: nullableText(cell(row, waitIdx)),
      time: numberValue(cell(row, timeIdx)),
      query,
    });
  }
  return mapped;
}

export function mapSqlServerSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result) as unknown as ProcessRow[];
}

export function mapDamengSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result) as unknown as ProcessRow[];
}

export function mapDb2Sessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result) as unknown as ProcessRow[];
}

export function mapClickHouseSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stringId: true, stateFromQuery: true }) as unknown as ProcessRow[];
}

export function mapH2Sessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stateFromQuery: true }) as unknown as ProcessRow[];
}

export function mapExasolSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stringId: true }) as unknown as ProcessRow[];
}

export function mapVerticaSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stringId: true, stateFromQuery: true }) as unknown as ProcessRow[];
}

export const SQLSERVER_SESSION_LIST_SQL = `SELECT s.session_id AS [id],
       s.login_name AS [user],
       DB_NAME(s.database_id) AS [db],
       COALESCE(s.host_name, '') AS [client],
       COALESCE(s.program_name, '') AS [app],
       s.status AS [state],
       COALESCE(r.wait_type, '') AS [wait],
       DATEDIFF(SECOND, COALESCE(r.start_time, s.last_request_start_time, s.login_time), GETDATE()) AS [time],
       COALESCE(t.text, r.command, '') AS [query]
FROM sys.dm_exec_sessions s
LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
WHERE s.is_user_process = 1
ORDER BY s.session_id`;

export const SQLSERVER_OWN_SESSION_SQL = "SELECT @@SPID";

export function buildSqlServerKillSessionSql(id: number | string): string {
  const textId = String(id);
  if (!/^[1-9]\d*$/.test(textId) || !Number.isSafeInteger(Number(textId))) throw new Error(`Invalid session id: ${String(id)}`);
  return `KILL ${textId}`;
}

export const DAMENG_SESSION_LIST_SQL = `SELECT CAST(SESS_ID AS BIGINT) AS id,
       USER_NAME AS "user",
       CURR_SCH AS db,
       CLNT_IP AS client,
       APPNAME AS app,
       STATE AS state,
       CAST(DATEDIFF(SS, CREATE_TIME, SYSDATE) AS BIGINT) AS time,
       SQL_TEXT AS query
FROM V$SESSIONS
ORDER BY SESS_ID`;

export const DAMENG_OWN_SESSION_SQL = "SELECT SESSID";

export function buildDamengKillSessionSql(id: number | string): string {
  const textId = String(id);
  if (!/^[1-9]\d*$/.test(textId) || !Number.isSafeInteger(Number(textId))) throw new Error(`Invalid session id: ${String(id)}`);
  return `CALL SP_CLOSE_SESSION(${textId})`;
}

export const DB2_SESSION_LIST_SQL = "SELECT * FROM TABLE(MON_GET_CONNECTION(NULL, -2))";

export const DB2_OWN_SESSION_SQL = "VALUES MON_GET_APPLICATION_HANDLE()";

export function buildDb2KillSessionSql(id: number | string): string {
  const textId = String(id);
  if (!/^[1-9]\d*$/.test(textId) || !Number.isSafeInteger(Number(textId))) throw new Error(`Invalid session id: ${String(id)}`);
  return `CALL SYSPROC.ADMIN_CMD('FORCE APPLICATION (${textId})')`;
}

export const CLICKHOUSE_SESSION_LIST_SQL = `SELECT query_id AS id,
       user AS "user",
       current_database AS db,
       toString(address) AS client,
       elapsed AS time,
       query
FROM system.processes
ORDER BY elapsed DESC`;

export function clickHouseQueryId(row: ProcessRow): string {
  const id = String(row.id ?? "");
  if (!id || id.includes("\0")) throw new Error("Invalid ClickHouse query id");
  return id.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

export function buildClickHouseKillQuerySql(row: ProcessRow): string {
  return `KILL QUERY WHERE query_id = '${clickHouseQueryId(row)}' SYNC`;
}

export function canKillClickHouseQuery(row: ProcessRow): boolean {
  const id = String(row.id ?? "");
  return id.length > 0 && !id.includes("\0");
}

export const H2_SESSION_LIST_SQL = `SELECT SESSION_ID AS id,
       USER_NAME AS "user",
       CLIENT_ADDR AS client,
       EXECUTING_STATEMENT AS query,
       CASE WHEN EXECUTING_STATEMENT IS NULL THEN 'idle' ELSE 'running' END AS state
FROM INFORMATION_SCHEMA.SESSIONS
ORDER BY SESSION_ID`;

export const H2_OWN_SESSION_SQL = "SELECT SESSION_ID()";

export function buildH2KillSessionSql(id: number | string): string {
  const textId = String(id);
  if (!/^[1-9]\d*$/.test(textId) || !Number.isSafeInteger(Number(textId))) throw new Error(`Invalid session id: ${String(id)}`);
  return `CALL ABORT_SESSION(${textId})`;
}

export const EXASOL_SESSION_LIST_SQL = `SELECT TO_CHAR(SESSION_ID) AS id,
       USER_NAME AS "user",
       STATUS AS state,
       DURATION AS time,
       COMMAND_NAME AS query,
       CLIENT AS client,
       DRIVER AS app
FROM SYS.EXA_ALL_SESSIONS
ORDER BY SESSION_ID`;

export const EXASOL_OWN_SESSION_SQL = "SELECT TO_CHAR(CURRENT_SESSION)";

export function buildExasolKillSessionSql(row: ProcessRow): string {
  const textId = String(row.id ?? "");
  if (!/^[1-9]\d*$/.test(textId)) throw new Error("Invalid Exasol session id");
  return `KILL ${textId}`;
}

export function canKillExasolSession(row: ProcessRow): boolean {
  return /^[1-9]\d*$/.test(String(row.id ?? ""));
}

export const VERTICA_SESSION_LIST_SQL = `SELECT session_id AS id,
       user_name AS "user",
       client_hostname AS client,
       current_statement AS query,
       CASE WHEN current_statement IS NULL THEN 'idle' ELSE 'running' END AS state
FROM v_monitor.sessions
ORDER BY session_id`;

export const VERTICA_OWN_SESSION_SQL = "SELECT CURRENT_SESSION()";

function escapedSqlLiteral(value: string): string {
  if (!value || value.includes("\0")) throw new Error("Invalid session id");
  return value.replaceAll("'", "''");
}

export function buildVerticaKillSessionSql(row: ProcessRow): string {
  const id = String(row.id ?? "");
  if (!id || id.includes("\0")) throw new Error("Invalid Vertica session id");
  return `SELECT CLOSE_SESSION('${escapedSqlLiteral(id)}')`;
}

export function canKillVerticaSession(row: ProcessRow): boolean {
  const id = String(row.id ?? "");
  return id.length > 0 && !id.includes("\0");
}

export const SNOWFLAKE_SESSION_COLUMNS: ProcessColumn[] = [
  { key: "id", labelKey: "processList.colId", mono: true },
  { key: "user", labelKey: "processList.colUser" },
  { key: "session", labelKey: "processList.transactionSession", mono: true },
  { key: "state", labelKey: "processList.colState" },
  { key: "query", labelKey: "processList.colQuery", mono: true, wide: true },
];

export const SNOWFLAKE_SESSION_LIST_SQL = "SHOW TRANSACTIONS IN ACCOUNT";
export const SNOWFLAKE_SESSION_LIST_FALLBACK_SQL = "SHOW TRANSACTIONS";
export const SNOWFLAKE_OWN_SESSION_SQL = "SELECT TO_VARCHAR(CURRENT_SESSION())";

export function mapSnowflakeSessions(result: QueryResult | null | undefined): ProcessRow[] {
  if (!result || !Array.isArray(result.columns) || !Array.isArray(result.rows)) return [];
  const columns = result.columns;
  const idIdx = columnIndex(columns, ["id"]);
  const userIdx = columnIndex(columns, ["user"]);
  const sessionIdx = columnIndex(columns, ["session"]);
  const stateIdx = columnIndex(columns, ["state"]);
  const nameIdx = columnIndex(columns, ["name"]);
  const cell = (row: unknown[], index: number) => (index >= 0 ? row[index] : null);
  return result.rows.flatMap((row) => {
    const rawId = cell(row, idIdx);
    if (rawId === null || rawId === undefined || String(rawId).length === 0) return [];
    return [
      {
        id: String(rawId),
        user: text(cell(row, userIdx)),
        session: nullableText(cell(row, sessionIdx)),
        state: nullableText(cell(row, stateIdx)),
        query: nullableText(cell(row, nameIdx)),
        time: 0,
      } as unknown as ProcessRow,
    ];
  });
}

export function buildSnowflakeKillSessionSql(row: ProcessRow): string {
  const id = String(row.id ?? "");
  if (!/^[1-9]\d*$/.test(id)) throw new Error("Invalid Snowflake transaction id");
  return `SELECT SYSTEM$ABORT_TRANSACTION(${id})`;
}

export function canKillSnowflakeSession(row: ProcessRow): boolean {
  return /^[1-9]\d*$/.test(String(row.id ?? ""));
}

export function isSnowflakeTransactionsPrivilegeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:permission|privilege|not authorized|accountadmin|insufficient)/i.test(message);
}

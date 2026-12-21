import type { QueryResult } from "@/types/database";
import type { ProcessColumn, ProcessRow } from "@/lib/database/processListDrivers";
import { attachRawSessionFields, createRawSessionColumnPlan, withRawSessionColumns } from "./processListRawColumns";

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
  id: ["dbx_id", "id", "session_id", "sessionid", "sess_id", "pid", "spid", "application_handle", "query_id", "session"],
  user: ["dbx_user", "user", "username", "user_name", "usename", "login_name", "client_userid", "session_auth_id", "current_user"],
  db: ["dbx_db", "db", "database", "datname", "database_name", "current_database", "curr_sch", "schema"],
  client: ["dbx_client", "client", "client_addr", "client_ip", "clnt_ip", "host", "host_name", "client_hostname", "client_wrkstnname", "address", "remote_host"],
  app: ["dbx_app", "app", "application_name", "program_name", "program", "appname", "client_applname", "driver"],
  state: ["dbx_state", "state", "status", "uow_status", "activity_state"],
  wait: ["dbx_wait", "wait", "wait_event", "waiting"],
  time: ["dbx_time", "time", "duration", "elapsed", "elapsed_time", "uow_elapsed_time", "seconds"],
  query: ["dbx_query", "query", "sql", "sql_text", "info", "statement", "current_statement", "executing_statement", "activity"],
} as const;

const COMMON_ALIAS_SKIP = ["DBX_ID", "DBX_USER", "DBX_DB", "DBX_CLIENT", "DBX_APP", "DBX_STATE", "DBX_WAIT", "DBX_TIME", "DBX_QUERY"];
const SQLSERVER_RAW_SKIP = [...COMMON_ALIAS_SKIP, "SESSION_ID", "LOGIN_NAME", "STATUS", "HOST_NAME", "PROGRAM_NAME"];
const DAMENG_RAW_SKIP = [...COMMON_ALIAS_SKIP, "SESS_ID", "USER_NAME", "CURR_SCH", "CLNT_IP", "APPNAME", "STATE", "SQL_TEXT"];
const DB2_RAW_SKIP = [...COMMON_ALIAS_SKIP, "APPLICATION_HANDLE", "CLIENT_USERID", "SESSION_AUTH_ID", "DATABASE_NAME", "CLIENT_WRKSTNNAME", "CLIENT_APPLNAME", "UOW_STATUS", "UOW_ELAPSED_TIME", "ACTIVITY"];
const CLICKHOUSE_RAW_SKIP = [...COMMON_ALIAS_SKIP, "QUERY_ID", "USER", "CURRENT_DATABASE", "ELAPSED", "QUERY"];
const H2_RAW_SKIP = [...COMMON_ALIAS_SKIP, "SESSION_ID", "USER_NAME", "CLIENT_ADDR", "EXECUTING_STATEMENT"];
const EXASOL_RAW_SKIP = [...COMMON_ALIAS_SKIP, "SESSION_ID", "USER_NAME", "STATUS", "DURATION", "COMMAND_NAME", "CLIENT", "DRIVER"];
const VERTICA_RAW_SKIP = [...COMMON_ALIAS_SKIP, "SESSION_ID", "USER_NAME", "CLIENT_HOSTNAME", "CURRENT_STATEMENT"];
const SNOWFLAKE_RAW_SKIP = ["ID", "USER", "SESSION", "NAME", "STATE"];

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

function mapRows(result: QueryResult | null | undefined, options: { stringId?: boolean; stateFromQuery?: boolean; rawSkip?: readonly string[] } = {}): SessionCatalogRow[] {
  if (!result || !Array.isArray(result.columns) || !Array.isArray(result.rows)) return [];
  const rawPlan = createRawSessionColumnPlan(result, options.rawSkip);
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
    mapped.push(
      attachRawSessionFields(
        {
          id,
          user: text(cell(row, userIdx)),
          db: nullableText(cell(row, dbIdx)),
          client: text(cell(row, clientIdx)),
          app: nullableText(cell(row, appIdx)),
          state: state ?? (options.stateFromQuery ? (query ? "running" : "idle") : null),
          wait: nullableText(cell(row, waitIdx)),
          time: numberValue(cell(row, timeIdx)),
          query,
        } as unknown as ProcessRow,
        row,
        rawPlan,
      ) as unknown as SessionCatalogRow,
    );
  }
  return mapped;
}

export function mapSqlServerSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { rawSkip: SQLSERVER_RAW_SKIP }) as unknown as ProcessRow[];
}

export function mapDamengSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { rawSkip: DAMENG_RAW_SKIP }) as unknown as ProcessRow[];
}

export function mapDb2Sessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { rawSkip: DB2_RAW_SKIP }) as unknown as ProcessRow[];
}

export function mapClickHouseSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stringId: true, stateFromQuery: true, rawSkip: CLICKHOUSE_RAW_SKIP }) as unknown as ProcessRow[];
}

export function mapH2Sessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stateFromQuery: true, rawSkip: H2_RAW_SKIP }) as unknown as ProcessRow[];
}

export function mapExasolSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stringId: true, rawSkip: EXASOL_RAW_SKIP }) as unknown as ProcessRow[];
}

export function mapVerticaSessions(result: QueryResult | null | undefined): ProcessRow[] {
  return mapRows(result, { stringId: true, stateFromQuery: true, rawSkip: VERTICA_RAW_SKIP }) as unknown as ProcessRow[];
}

export function sqlServerSessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SESSION_CATALOG_COLUMNS, result, SQLSERVER_RAW_SKIP);
}
export function damengSessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SESSION_CATALOG_COLUMNS, result, DAMENG_RAW_SKIP);
}
export function db2SessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SESSION_CATALOG_COLUMNS, result, DB2_RAW_SKIP);
}
export function clickHouseSessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SESSION_CATALOG_COLUMNS, result, CLICKHOUSE_RAW_SKIP);
}
export function h2SessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SESSION_CATALOG_COLUMNS, result, H2_RAW_SKIP);
}
export function exasolSessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SESSION_CATALOG_COLUMNS, result, EXASOL_RAW_SKIP);
}
export function verticaSessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SESSION_CATALOG_COLUMNS, result, VERTICA_RAW_SKIP);
}
export function snowflakeSessionColumns(result: QueryResult | null | undefined): ProcessColumn[] {
  return withRawSessionColumns(SNOWFLAKE_SESSION_COLUMNS, result, SNOWFLAKE_RAW_SKIP);
}

export const SQLSERVER_SESSION_LIST_SQL = `SELECT s.*,
       s.session_id AS DBX_ID,
       s.login_name AS DBX_USER,
       DB_NAME(s.database_id) AS DBX_DB,
       COALESCE(s.host_name, '') AS DBX_CLIENT,
       COALESCE(s.program_name, '') AS DBX_APP,
       s.status AS DBX_STATE,
       COALESCE(r.wait_type, '') AS DBX_WAIT,
       DATEDIFF(SECOND, COALESCE(r.start_time, s.last_request_start_time, s.login_time), GETDATE()) AS DBX_TIME,
       COALESCE(t.text, r.command, '') AS DBX_QUERY,
       r.request_id AS REQUEST_ID,
       r.command AS REQUEST_COMMAND,
       r.status AS REQUEST_STATUS,
       r.wait_type AS REQUEST_WAIT_TYPE,
       r.wait_time AS REQUEST_WAIT_TIME,
       r.wait_resource AS REQUEST_WAIT_RESOURCE,
       r.blocking_session_id AS BLOCKING_SESSION_ID,
       r.percent_complete AS PERCENT_COMPLETE,
       r.start_time AS REQUEST_START_TIME,
       r.cpu_time AS REQUEST_CPU_TIME,
       r.total_elapsed_time AS REQUEST_TOTAL_ELAPSED_TIME,
       r.reads AS REQUEST_READS,
       r.writes AS REQUEST_WRITES,
       r.logical_reads AS REQUEST_LOGICAL_READS,
       r.row_count AS REQUEST_ROW_COUNT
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

export const DAMENG_SESSION_LIST_SQL = `SELECT s.*,
       CAST(s.SESS_ID AS BIGINT) AS DBX_ID,
       s.USER_NAME AS DBX_USER,
       s.CURR_SCH AS DBX_DB,
       s.CLNT_IP AS DBX_CLIENT,
       s.APPNAME AS DBX_APP,
       s.STATE AS DBX_STATE,
       CAST(DATEDIFF(SS, s.CREATE_TIME, SYSDATE) AS BIGINT) AS DBX_TIME,
       s.SQL_TEXT AS DBX_QUERY
FROM V$SESSIONS s
ORDER BY s.SESS_ID`;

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

export const CLICKHOUSE_SESSION_LIST_SQL = `SELECT p.*,
       p.query_id AS DBX_ID,
       p.user AS DBX_USER,
       p.current_database AS DBX_DB,
       toString(p.address) AS DBX_CLIENT,
       p.elapsed AS DBX_TIME,
       p.query AS DBX_QUERY
FROM system.processes p
ORDER BY p.elapsed DESC`;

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

export const H2_SESSION_LIST_SQL = `SELECT s.*,
       s.SESSION_ID AS DBX_ID,
       s.USER_NAME AS DBX_USER,
       s.CLIENT_ADDR AS DBX_CLIENT,
       s.EXECUTING_STATEMENT AS DBX_QUERY,
       CASE WHEN s.EXECUTING_STATEMENT IS NULL THEN 'idle' ELSE 'running' END AS DBX_STATE
FROM INFORMATION_SCHEMA.SESSIONS s
ORDER BY s.SESSION_ID`;

export const H2_OWN_SESSION_SQL = "SELECT SESSION_ID()";

export function buildH2KillSessionSql(id: number | string): string {
  const textId = String(id);
  if (!/^[1-9]\d*$/.test(textId) || !Number.isSafeInteger(Number(textId))) throw new Error(`Invalid session id: ${String(id)}`);
  return `CALL ABORT_SESSION(${textId})`;
}

export const EXASOL_SESSION_LIST_SQL = `SELECT s.*,
       TO_CHAR(s.SESSION_ID) AS DBX_ID,
       s.USER_NAME AS DBX_USER,
       s.STATUS AS DBX_STATE,
       s.DURATION AS DBX_TIME,
       s.COMMAND_NAME AS DBX_QUERY,
       s.CLIENT AS DBX_CLIENT,
       s.DRIVER AS DBX_APP
FROM SYS.EXA_ALL_SESSIONS s
ORDER BY s.SESSION_ID`;

export const EXASOL_OWN_SESSION_SQL = "SELECT TO_CHAR(CURRENT_SESSION)";

export function buildExasolKillSessionSql(row: ProcessRow): string {
  const textId = String(row.id ?? "");
  if (!/^[1-9]\d*$/.test(textId)) throw new Error("Invalid Exasol session id");
  return `KILL ${textId}`;
}

export function canKillExasolSession(row: ProcessRow): boolean {
  return /^[1-9]\d*$/.test(String(row.id ?? ""));
}

export const VERTICA_SESSION_LIST_SQL = `SELECT s.*,
       s.session_id AS DBX_ID,
       s.user_name AS DBX_USER,
       s.client_hostname AS DBX_CLIENT,
       s.current_statement AS DBX_QUERY,
       CASE WHEN s.current_statement IS NULL THEN 'idle' ELSE 'running' END AS DBX_STATE
FROM v_monitor.sessions s
ORDER BY s.session_id`;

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
  const rawPlan = createRawSessionColumnPlan(result, SNOWFLAKE_RAW_SKIP);
  return result.rows.flatMap((row) => {
    const rawId = cell(row, idIdx);
    if (rawId === null || rawId === undefined || String(rawId).length === 0) return [];
    return [
      attachRawSessionFields(
        {
          id: String(rawId),
          user: text(cell(row, userIdx)),
          session: nullableText(cell(row, sessionIdx)),
          state: nullableText(cell(row, stateIdx)),
          query: nullableText(cell(row, nameIdx)),
          time: 0,
        } as unknown as ProcessRow,
        row,
        rawPlan,
      ),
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

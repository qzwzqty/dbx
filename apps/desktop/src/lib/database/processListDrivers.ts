import type { ConnectionConfig, DatabaseType, QueryResult } from "@/types/database";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import type { DiagnosticEngine } from "./sessionDiagnostics";
import { buildXuguKillTransactionSql, mapXuguTransactionRows, XUGU_OWN_SESSION_SQL, XUGU_TRANSACTION_LIST_SQL, xuguTransactionKey } from "./xuguProcessList";
import {
  buildCancelQuerySql as buildMysqlCancelQuerySql,
  buildTerminateSessionSql as buildMysqlTerminateSessionSql,
  mapProcessRows as mapMysqlProcessRows,
  mysqlSessionColumns as mysqlSessionColumnsForResult,
  PROCESS_LIST_CONDITION_SQL as MYSQL_CONDITION_LIST_SQL,
  PROCESS_LIST_SQL as MYSQL_PROCESS_LIST_SQL,
  supportsProcessList as supportsMysqlProcessList,
} from "./mysqlProcessList";
import {
  buildKingbaseCancelQuerySql,
  buildKingbasePgCancelQuerySql,
  buildKingbasePgTerminateSessionSql,
  buildKingbaseTerminateSessionSql,
  buildPgCancelQuerySql,
  buildPgTerminateSessionSql,
  isKingbaseOwnSessionCatalogCompatibilityError,
  isKingbaseProcessListCatalogCompatibilityError,
  isKingbaseCancelCatalogCompatibilityError,
  isKingbaseTerminateCatalogCompatibilityError,
  isPgProcessListCompatibilityError,
  kingbaseCancelQueryResultError,
  kingbasePgCancelQueryResultError,
  kingbasePgTerminateSessionResultError,
  kingbaseTerminateSessionResultError,
  KINGBASE_OWN_SESSION_SQL,
  KINGBASE_PG_OWN_SESSION_SQL,
  KINGBASE_PG_PROCESS_LIST_SQL,
  KINGBASE_PROCESS_LIST_SQL,
  mapPgProcessRows,
  OPENGAUSS_OWN_SESSION_SQL,
  OPENGAUSS_PROCESS_LIST_SQL,
  pgCancelQueryResultError,
  pgTerminateSessionResultError,
  PG_OWN_SESSION_SQL,
  PG_PROCESS_LIST_LEGACY_SQL,
  PG_PROCESS_LIST_SQL,
  PG_SESSION_RAW_SKIP,
} from "./postgresProcessList";
import { createRawSessionColumnPlan } from "./processListRawColumns";
import {
  buildOceanbaseKillConnectionBlock,
  canTerminateOceanbaseSession,
  buildOceanbaseLockDetailsSql,
  buildOceanbaseSessionListSql,
  buildOracleKillSessionBlock,
  buildOracleLockDetailsSql,
  buildOracleOwnSessionSql,
  buildOracleSessionListSql,
  canTerminateOracleSession,
  mapOceanbaseSessions,
  oceanbaseSessionRowKey,
  oceanbaseSessionColumns,
  mapOracleSessions,
  oracleSessionColumns,
  oracleSessionRowKey,
  oracleTargetIsSelf,
  ORACLE_SESSION_DRIVER_COLUMNS,
  OCEANBASE_SESSION_DRIVER_COLUMNS,
  ORACLE_SESSION_VERSION_SQL,
  OCEANBASE_OWN_SESSION_SQL,
  type OracleSessionTarget,
} from "./oracleSessionManagement";
import {
  buildClickHouseKillQuerySql,
  buildDamengKillSessionSql,
  buildDb2KillSessionSql,
  buildExasolKillSessionSql,
  buildH2KillSessionSql,
  buildSqlServerKillSessionSql,
  buildVerticaKillSessionSql,
  canKillClickHouseQuery,
  canKillExasolSession,
  canKillVerticaSession,
  CLICKHOUSE_SESSION_LIST_SQL,
  DAMENG_OWN_SESSION_SQL,
  DAMENG_SESSION_LIST_SQL,
  DB2_OWN_SESSION_SQL,
  DB2_SESSION_LIST_SQL,
  EXASOL_OWN_SESSION_SQL,
  EXASOL_SESSION_LIST_SQL,
  H2_OWN_SESSION_SQL,
  H2_SESSION_LIST_SQL,
  mapClickHouseSessions,
  mapDamengSessions,
  mapDb2Sessions,
  mapExasolSessions,
  mapH2Sessions,
  mapSqlServerSessions,
  mapSnowflakeSessions,
  mapVerticaSessions,
  clickHouseSessionColumns,
  damengSessionColumns,
  db2SessionColumns,
  exasolSessionColumns,
  h2SessionColumns,
  snowflakeSessionColumns,
  sqlServerSessionColumns,
  verticaSessionColumns,
  SESSION_CATALOG_COLUMNS,
  SNOWFLAKE_OWN_SESSION_SQL,
  SNOWFLAKE_SESSION_COLUMNS,
  SNOWFLAKE_SESSION_LIST_FALLBACK_SQL,
  SNOWFLAKE_SESSION_LIST_SQL,
  buildSnowflakeKillSessionSql,
  canKillSnowflakeSession,
  isSnowflakeTransactionsPrivilegeError,
  SQLSERVER_OWN_SESSION_SQL,
  SQLSERVER_SESSION_LIST_SQL,
  VERTICA_OWN_SESSION_SQL,
  VERTICA_SESSION_LIST_SQL,
} from "./sessionCatalogProcessList";

/**
 * Engine-agnostic operations model. Each supported engine contributes a driver
 * describing how to list sessions or transactions, identify the caller's own
 * session, render columns, and perform its explicitly named action.
 */

/** A displayable row. `id` is the session/process id; transaction drivers use a separate composite target. */
export type ProcessRow = { id: number | string } & Record<string, string | number | null>;

export interface ProcessColumn {
  /** Key into the mapped row. */
  key: string;
  /** i18n key for the header label. */
  labelKey: string;
  /** Literal header label for raw engine columns that have no translated key. */
  label?: string;
  /** Database-reported column type, shown below the field name when present. */
  type?: string;
  /** Render the cell in a monospace font. */
  mono?: boolean;
  /** Sort numerically and default to descending on first click. */
  numeric?: boolean;
  /** Long free text (SQL statement) — truncate with a hover title. */
  wide?: boolean;
}

export interface ProcessListDriver {
  diagnosticEngine?: DiagnosticEngine;
  /** Xugu displays active transactions rather than a full session list. */
  mode?: "transaction";
  /** Some engines (ClickHouse) only list active queries and have no stable own-session id. */
  requiresOwnSession?: boolean;
  /** Execution database for a system-wide administrative view. */
  database?: string;
  /** Probe a verified engine version before choosing version-dependent SQL. */
  versionSql?: string;
  listSqlForVersion?(major: number): string;
  ownSessionSqlForVersion?(major: number): string;
  /** Keep session-manager reads and writes off the editor's client transaction. */
  useClientSession?: boolean;
  /** Prevent a manager-wide termination from inheriting schema-scoped confirmation. */
  productionGuardScope?: "connection";
  /** Some session identities are strings or composite and must be matched by the driver. */
  ownSessionMatches?(row: ProcessRow, ownSessionRow: unknown[] | null): boolean;
  /** Stable identity for selections and post-action readback. */
  rowKey?(row: ProcessRow): string;
  /** Whether the panel offers multi-selection and batch query cancellation. */
  supportsBatchCancel?: boolean;
  /** SQL that lists sessions or, for transaction mode, active transactions. */
  listSql: string;
  /** Queryable variant used when a WHERE/ORDER BY condition is applied (e.g. MySQL's SHOW cannot be wrapped). */
  conditionListSql?: string;
  /** Compatibility query used when the primary list SQL references newer columns. */
  fallbackListSql?: string;
  /** Restrict fallback attempts to known version-compatibility failures. */
  shouldUseFallbackListSql?(error: unknown): boolean;
  /** Scalar SQL returning the caller's own session id (nullable path tolerated). */
  ownSessionSql: string;
  /** Compatibility query used when the primary own-session function is unavailable. */
  fallbackOwnSessionSql?: string;
  /** Restrict own-session fallback attempts to known compatibility failures. */
  shouldUseFallbackOwnSessionSql?(error: unknown): boolean;
  /** Columns to render, in display order. */
  columns: ProcessColumn[];
  /** Optional result-dependent columns, e.g. extra engine columns appended after the mapped columns. */
  columnsForResult?(result: QueryResult | null | undefined): ProcessColumn[];
  /** Column key used for the initial sort. */
  defaultSortKey: string;
  /** Upper bound on rows fetched per refresh. */
  maxRows: number;
  /** Map a raw list result into typed rows. */
  mapRows(result: QueryResult | null | undefined): ProcessRow[];
  /** Build the validated statement that cancels the selected session's running query. */
  buildCancelQuerySql?(id: number): string;
  /** Xugu-only action: end the selected transaction without disconnecting its session. */
  buildKillTransactionSql?(row: ProcessRow): string;
  /** Build the compatibility statement used when the primary cancellation function is unavailable. */
  buildFallbackCancelQuerySql?(id: number): string;
  /** Restrict cancellation fallback attempts to known compatibility failures. */
  shouldUseFallbackCancelQuerySql?(error: unknown): boolean;
  /** Validate any engine-specific success value returned by the cancellation statement. */
  cancelQueryResultError?(results: QueryResult[]): string | null;
  /** Validate the success value returned by the compatibility cancellation statement. */
  fallbackCancelQueryResultError?(results: QueryResult[]): string | null;
  /**
   * Build the validated statement that disconnects the session. Engines that omit it
   * only offer query cancellation, because they cannot close a session over the wire.
   */
  buildTerminateSessionSql?(id: number): string;
  /** Build a safe action from the full selected-row snapshot. */
  buildTerminateSessionSqlForRow?(row: ProcessRow, versionMajor?: number): string;
  /** Disable unsafe/unsupported per-row termination targets before confirmation. */
  canTerminateSessionRow?(row: ProcessRow): boolean;
  terminateRowUnavailableReason?(row: ProcessRow): string | undefined;
  /** Build a lock/holder detail query for the selected row. */
  buildLockDetailsSql?(row: ProcessRow, versionMajor?: number): string;
  /** These drivers expose only per-row management, not multi-selection. */
  supportsBatchTerminate?: boolean;
  /** Build the compatibility statement used when the primary terminate function is unavailable. */
  buildFallbackTerminateSessionSql?(id: number): string;
  /** Restrict terminate fallback attempts to known compatibility failures. */
  shouldUseFallbackTerminateSessionSql?(error: unknown): boolean;
  /** Validate any engine-specific success value returned by the terminate statement. */
  terminateSessionResultError?(results: QueryResult[]): string | null;
  /** Validate the success value returned by the compatibility terminate statement. */
  fallbackTerminateSessionResultError?(results: QueryResult[]): string | null;
}

const MYSQL_COLUMNS: ProcessColumn[] = [
  { key: "id", labelKey: "processList.colId", mono: true, numeric: true },
  { key: "user", labelKey: "processList.colUser" },
  { key: "host", labelKey: "processList.colHost" },
  { key: "db", labelKey: "processList.colDb" },
  { key: "command", labelKey: "processList.colCommand" },
  { key: "time", labelKey: "processList.colTime", mono: true, numeric: true },
  { key: "state", labelKey: "processList.colState" },
  { key: "info", labelKey: "processList.colInfo", mono: true, wide: true },
];

const POSTGRES_COLUMNS: ProcessColumn[] = [
  { key: "id", labelKey: "processList.colPid", mono: true, numeric: true },
  { key: "user", labelKey: "processList.colUser" },
  { key: "db", labelKey: "processList.colDb" },
  { key: "client", labelKey: "processList.colClient" },
  { key: "app", labelKey: "processList.colApp" },
  { key: "state", labelKey: "processList.colState" },
  { key: "wait", labelKey: "processList.colWait" },
  { key: "time", labelKey: "processList.colTime", mono: true, numeric: true },
  { key: "query", labelKey: "processList.colQuery", mono: true, wide: true },
];

const MYSQL_DRIVER: ProcessListDriver = {
  supportsBatchCancel: true,
  listSql: MYSQL_PROCESS_LIST_SQL,
  ownSessionSql: "SELECT CONNECTION_ID()",
  columns: MYSQL_COLUMNS,
  columnsForResult: mysqlSessionColumnsForResult,
  conditionListSql: MYSQL_CONDITION_LIST_SQL,
  defaultSortKey: "time",
  maxRows: 5000,
  // Typed structs carry no index signature; they are plain string-keyed objects at runtime.
  mapRows: (result) => mapMysqlProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildMysqlCancelQuerySql,
  buildTerminateSessionSql: buildMysqlTerminateSessionSql,
};

const POSTGRES_DRIVER: ProcessListDriver = {
  listSql: PG_PROCESS_LIST_SQL,
  fallbackListSql: PG_PROCESS_LIST_LEGACY_SQL,
  shouldUseFallbackListSql: isPgProcessListCompatibilityError,
  ownSessionSql: PG_OWN_SESSION_SQL,
  columns: POSTGRES_COLUMNS,
  columnsForResult: (result) => createRawSessionColumnPlan(result, PG_SESSION_RAW_SKIP).columns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: (result) => mapPgProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildPgCancelQuerySql,
  cancelQueryResultError: pgCancelQueryResultError,
  buildTerminateSessionSql: buildPgTerminateSessionSql,
  terminateSessionResultError: pgTerminateSessionResultError,
};

const OPENGAUSS_DRIVER: ProcessListDriver = {
  listSql: OPENGAUSS_PROCESS_LIST_SQL,
  ownSessionSql: OPENGAUSS_OWN_SESSION_SQL,
  columns: POSTGRES_COLUMNS,
  columnsForResult: (result) => createRawSessionColumnPlan(result, PG_SESSION_RAW_SKIP).columns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: (result) => mapPgProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildPgCancelQuerySql,
  cancelQueryResultError: pgCancelQueryResultError,
  buildTerminateSessionSql: buildPgTerminateSessionSql,
  terminateSessionResultError: pgTerminateSessionResultError,
};

const KINGBASE_DRIVER: ProcessListDriver = {
  listSql: KINGBASE_PROCESS_LIST_SQL,
  fallbackListSql: KINGBASE_PG_PROCESS_LIST_SQL,
  shouldUseFallbackListSql: isKingbaseProcessListCatalogCompatibilityError,
  ownSessionSql: KINGBASE_OWN_SESSION_SQL,
  fallbackOwnSessionSql: KINGBASE_PG_OWN_SESSION_SQL,
  shouldUseFallbackOwnSessionSql: isKingbaseOwnSessionCatalogCompatibilityError,
  columns: POSTGRES_COLUMNS,
  columnsForResult: (result) => createRawSessionColumnPlan(result, PG_SESSION_RAW_SKIP).columns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: (result) => mapPgProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildKingbaseCancelQuerySql,
  buildFallbackCancelQuerySql: buildKingbasePgCancelQuerySql,
  shouldUseFallbackCancelQuerySql: isKingbaseCancelCatalogCompatibilityError,
  cancelQueryResultError: kingbaseCancelQueryResultError,
  fallbackCancelQueryResultError: kingbasePgCancelQueryResultError,
  buildTerminateSessionSql: buildKingbaseTerminateSessionSql,
  buildFallbackTerminateSessionSql: buildKingbasePgTerminateSessionSql,
  shouldUseFallbackTerminateSessionSql: isKingbaseTerminateCatalogCompatibilityError,
  terminateSessionResultError: kingbaseTerminateSessionResultError,
  fallbackTerminateSessionResultError: kingbasePgTerminateSessionResultError,
};

const XUGU_COLUMNS: ProcessColumn[] = [
  { key: "nodeId", labelKey: "", label: "NODE_ID", mono: true, numeric: true },
  { key: "transactionId", labelKey: "", label: "TRANSACTION_ID", mono: true },
  { key: "id", labelKey: "", label: "SESSION_ID", mono: true, numeric: true },
  { key: "user", labelKey: "", label: "USER_NAME" },
  { key: "db", labelKey: "", label: "DB_NAME" },
  { key: "host", labelKey: "", label: "CLIENT_IP" },
  { key: "startTime", labelKey: "", label: "START_TIME" },
];

const XUGU_DRIVER: ProcessListDriver = {
  mode: "transaction",
  database: "SYSTEM",
  listSql: XUGU_TRANSACTION_LIST_SQL,
  ownSessionSql: XUGU_OWN_SESSION_SQL,
  columns: XUGU_COLUMNS,
  defaultSortKey: "startTime",
  maxRows: 5000,
  mapRows: (result) => mapXuguTransactionRows(result) as unknown as ProcessRow[],
  rowKey: (row) => xuguTransactionKey(row as unknown as ReturnType<typeof mapXuguTransactionRows>[number]),
  buildKillTransactionSql: (row) => buildXuguKillTransactionSql(row as unknown as ReturnType<typeof mapXuguTransactionRows>[number]),
};

const ORACLE_DRIVER: ProcessListDriver = {
  diagnosticEngine: "oracle",
  versionSql: ORACLE_SESSION_VERSION_SQL,
  listSql: buildOracleSessionListSql(false),
  listSqlForVersion: (major) => buildOracleSessionListSql(major < 12),
  ownSessionSql: buildOracleOwnSessionSql(false),
  ownSessionSqlForVersion: (major) => buildOracleOwnSessionSql(major < 12),
  useClientSession: true,
  productionGuardScope: "connection",
  ownSessionMatches: oracleTargetIsSelf,
  rowKey: oracleSessionRowKey,
  columns: ORACLE_SESSION_DRIVER_COLUMNS,
  columnsForResult: oracleSessionColumns,
  defaultSortKey: "id",
  maxRows: 5001,
  mapRows: mapOracleSessions,
  buildTerminateSessionSqlForRow: (row, major) => buildOracleKillSessionBlock(row as OracleSessionTarget, (major ?? 12) < 12),
  canTerminateSessionRow: canTerminateOracleSession,
  terminateRowUnavailableReason: (row) => (canTerminateOracleSession(row) ? undefined : "processList.oracleIdentityUnavailable"),
  buildLockDetailsSql: (row, major) => buildOracleLockDetailsSql(row as OracleSessionTarget, (major ?? 12) < 12),
  supportsBatchTerminate: false,
};

const OCEANBASE_ORACLE_DRIVER: ProcessListDriver = {
  diagnosticEngine: "oceanbase-oracle",
  listSql: buildOceanbaseSessionListSql(),
  ownSessionSql: OCEANBASE_OWN_SESSION_SQL,
  useClientSession: true,
  productionGuardScope: "connection",
  ownSessionMatches: (row, own) => !!own && String(row.id) === String(own[0] ?? "") && String(row.user) === String(own[1] ?? "") && String(row.tenant) === String(own[2] ?? ""),
  rowKey: oceanbaseSessionRowKey,
  columns: OCEANBASE_SESSION_DRIVER_COLUMNS,
  columnsForResult: oceanbaseSessionColumns,
  defaultSortKey: "time",
  maxRows: 5001,
  mapRows: mapOceanbaseSessions,
  buildTerminateSessionSqlForRow: buildOceanbaseKillConnectionBlock,
  canTerminateSessionRow: canTerminateOceanbaseSession,
  terminateRowUnavailableReason: (row) => {
    if (row.proxySessionId !== null && row.proxySessionId !== undefined && String(row.proxySessionId) !== "") return "processList.oracleProxyUnsupported";
    return canTerminateOceanbaseSession(row) ? undefined : "processList.oracleIdentityUnavailable";
  },
  buildLockDetailsSql: buildOceanbaseLockDetailsSql,
  supportsBatchTerminate: false,
};

const SQLSERVER_DRIVER: ProcessListDriver = {
  listSql: SQLSERVER_SESSION_LIST_SQL,
  ownSessionSql: SQLSERVER_OWN_SESSION_SQL,
  columns: SESSION_CATALOG_COLUMNS,
  columnsForResult: sqlServerSessionColumns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: mapSqlServerSessions,
  buildTerminateSessionSql: buildSqlServerKillSessionSql,
};

const DAMENG_DRIVER: ProcessListDriver = {
  listSql: DAMENG_SESSION_LIST_SQL,
  ownSessionSql: DAMENG_OWN_SESSION_SQL,
  columns: SESSION_CATALOG_COLUMNS,
  columnsForResult: damengSessionColumns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: mapDamengSessions,
  buildTerminateSessionSql: buildDamengKillSessionSql,
};

const DB2_DRIVER: ProcessListDriver = {
  listSql: DB2_SESSION_LIST_SQL,
  ownSessionSql: DB2_OWN_SESSION_SQL,
  columns: SESSION_CATALOG_COLUMNS,
  columnsForResult: db2SessionColumns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: mapDb2Sessions,
  buildTerminateSessionSql: buildDb2KillSessionSql,
};

const CLICKHOUSE_DRIVER: ProcessListDriver = {
  requiresOwnSession: false,
  listSql: CLICKHOUSE_SESSION_LIST_SQL,
  ownSessionSql: "",
  columns: SESSION_CATALOG_COLUMNS,
  columnsForResult: clickHouseSessionColumns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: mapClickHouseSessions,
  rowKey: (row) => String(row.id ?? ""),
  buildTerminateSessionSqlForRow: buildClickHouseKillQuerySql,
  canTerminateSessionRow: canKillClickHouseQuery,
};

const H2_DRIVER: ProcessListDriver = {
  listSql: H2_SESSION_LIST_SQL,
  ownSessionSql: H2_OWN_SESSION_SQL,
  columns: SESSION_CATALOG_COLUMNS,
  columnsForResult: h2SessionColumns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: mapH2Sessions,
  buildTerminateSessionSql: buildH2KillSessionSql,
};

const EXASOL_DRIVER: ProcessListDriver = {
  listSql: EXASOL_SESSION_LIST_SQL,
  ownSessionSql: EXASOL_OWN_SESSION_SQL,
  ownSessionMatches: (row, own) => !!own && String(row.id ?? "") === String(own[0] ?? ""),
  rowKey: (row) => String(row.id ?? ""),
  columns: SESSION_CATALOG_COLUMNS,
  columnsForResult: exasolSessionColumns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: mapExasolSessions,
  buildTerminateSessionSqlForRow: buildExasolKillSessionSql,
  canTerminateSessionRow: canKillExasolSession,
};

const VERTICA_DRIVER: ProcessListDriver = {
  listSql: VERTICA_SESSION_LIST_SQL,
  ownSessionSql: VERTICA_OWN_SESSION_SQL,
  ownSessionMatches: (row, own) => !!own && String(row.id ?? "") === String(own[0] ?? ""),
  rowKey: (row) => String(row.id ?? ""),
  columns: SESSION_CATALOG_COLUMNS,
  columnsForResult: verticaSessionColumns,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: mapVerticaSessions,
  buildTerminateSessionSqlForRow: buildVerticaKillSessionSql,
  canTerminateSessionRow: canKillVerticaSession,
};

const SNOWFLAKE_DRIVER: ProcessListDriver = {
  listSql: SNOWFLAKE_SESSION_LIST_SQL,
  fallbackListSql: SNOWFLAKE_SESSION_LIST_FALLBACK_SQL,
  shouldUseFallbackListSql: isSnowflakeTransactionsPrivilegeError,
  ownSessionSql: SNOWFLAKE_OWN_SESSION_SQL,
  ownSessionMatches: (row, own) => !!own && String(row.session ?? "") === String(own[0] ?? ""),
  rowKey: (row) => String(row.id ?? ""),
  columns: SNOWFLAKE_SESSION_COLUMNS,
  columnsForResult: snowflakeSessionColumns,
  defaultSortKey: "id",
  maxRows: 5000,
  mapRows: mapSnowflakeSessions,
  buildTerminateSessionSqlForRow: buildSnowflakeKillSessionSql,
  canTerminateSessionRow: canKillSnowflakeSession,
};

/** Resolve the process-list driver for a connection, or null if unsupported. */
export function resolveProcessListDriver(dbType: DatabaseType | undefined): ProcessListDriver | null {
  if (supportsMysqlProcessList(dbType)) return MYSQL_DRIVER;
  if (dbType === "postgres" || dbType === "redshift" || dbType === "highgo" || dbType === "uxdb" || dbType === "vastbase" || dbType === "gaussdb") return POSTGRES_DRIVER;
  if (dbType === "opengauss" || dbType === "gbase8c") return OPENGAUSS_DRIVER;
  if (dbType === "kingbase") return KINGBASE_DRIVER;
  if (dbType === "xugu") return XUGU_DRIVER;
  if (dbType === "oracle") return ORACLE_DRIVER;
  if (dbType === "oceanbase-oracle") return OCEANBASE_ORACLE_DRIVER;
  if (dbType === "sqlserver") return SQLSERVER_DRIVER;
  if (dbType === "dameng") return DAMENG_DRIVER;
  if (dbType === "db2") return DB2_DRIVER;
  if (dbType === "clickhouse") return CLICKHOUSE_DRIVER;
  if (dbType === "h2") return H2_DRIVER;
  if (dbType === "exasol") return EXASOL_DRIVER;
  if (dbType === "vertica") return VERTICA_DRIVER;
  if (dbType === "snowflake") return SNOWFLAKE_DRIVER;
  return null;
}

/** Whether the shared operations panel covers this engine. */
export function supportsProcessList(dbType: DatabaseType | undefined): boolean {
  return resolveProcessListDriver(dbType) !== null;
}

/**
 * JDBC profiles that only borrow MySQL SQL syntax (Kyuubi / HiveServer2) infer as
 * `mysql` but are Spark/Hive engines that cannot serve `SHOW FULL PROCESSLIST`.
 */
const MYSQL_LOOKALIKE_JDBC = /(?:kyuubi|hive2|org\.apache\.hive\.jdbc\.HiveDriver|hive-jdbc)/i;

/**
 * Resolve the process-list driver from the real connection profile. Uses the
 * effective engine (so JDBC connections that resolve to MySQL/Postgres work) and
 * excludes MySQL-lookalike JDBC engines that cannot serve the process list.
 */
export function resolveProcessListDriverForConnection(connection: ConnectionConfig | undefined): ProcessListDriver | null {
  if (!connection) return null;
  if (connection.db_type === "jdbc") {
    const profile = [connection.driver_profile, connection.connection_string, connection.jdbc_driver_class, ...(connection.jdbc_driver_paths ?? [])].filter(Boolean).join("\n");
    if (MYSQL_LOOKALIKE_JDBC.test(profile)) return null;
  }
  const dbType = effectiveDatabaseTypeForConnection(connection);
  if (dbType === "gaussdb" && connection.driver_profile?.toLowerCase() === "opengauss") return OPENGAUSS_DRIVER;
  // Xugu's SYS_* transaction views and DBMS_DBA.KILL_TRANS are queried through
  // SYSTEM. A DBA grant in a business database does not make that login SYSDBA.
  if (dbType === "xugu" && connection.username?.trim().toUpperCase() !== "SYSDBA") return null;
  return resolveProcessListDriver(dbType);
}

/** Connection-aware process-list gate (mirrors the server-dashboard gate). */
export function connectionSupportsProcessList(connection: ConnectionConfig | undefined): boolean {
  return resolveProcessListDriverForConnection(connection) !== null;
}

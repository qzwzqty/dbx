import { clickhouse, mysql, plsql, postgresql, sql, sqlite, transactsql } from "sql-formatter";
import type { DialectOptions } from "sql-formatter/dist/esm/dialect.js";
import { mapQueryEditorFormatSelection } from "@/lib/editor/queryEditorFormatSelection";
import { extendClickHouseDialect, extendOracleDialect } from "@/lib/sql/dialectExtensions";
import { formatDataGripSql, type DataGripDialect } from "@/lib/sql/datagrip";
import { sqlFormatterOptions, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";

const dialectOptions: Record<DataGripDialect, DialectOptions> = {
  postgres: postgresql,
  mysql,
  sqlite,
  oracle: extendOracleDialect(plsql),
  sqlserver: transactsql,
  clickhouse: extendClickHouseDialect(clickhouse),
  dameng: sql,
  duckdb: sql,
  tdengine: mysql,
  generic: sql,
};

self.onmessage = async (event: MessageEvent) => {
  const request = event.data;
  try {
    if (request.kind === "mapSelection") {
      const selection = mapQueryEditorFormatSelection(request.sql, request.formatted, request.selection, request.dialect);
      self.postMessage({ requestId: request.requestId, selection });
      return;
    }
    const result = await formatDataGripSql({
      sql: request.sql,
      dialect: request.dialect as DataGripDialect,
      dialectOptions: dialectOptions[request.dialect as DataGripDialect],
      settings: request.settings as SqlFormatterSettings,
      paramTypes: sqlFormatterOptions(request.settings as SqlFormatterSettings).paramTypes,
    });
    self.postMessage({ requestId: request.requestId, formatted: result.formatted, metrics: result.metrics });
  } catch (error) {
    const candidate = error as { message?: unknown; offset?: unknown; token?: unknown };
    const message = typeof candidate?.message === "string" ? candidate.message : String(error);
    self.postMessage({
      requestId: request.requestId,
      error: {
        message,
        parseError: (typeof candidate?.offset === "number" && candidate.token !== undefined) || /^Parse error:/i.test(message) || /^Parse error at/i.test(message),
      },
    });
  }
};

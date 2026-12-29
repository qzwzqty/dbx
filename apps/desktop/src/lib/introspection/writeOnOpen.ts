import * as api from "@/lib/backend/api";
import { isDatagripCacheScheme, useSettingsStore } from "@/stores/settingsStore";

export interface OpenedObjectSourceInput {
  connectionId: string;
  database: string;
  schema?: string;
  name: string;
  objectType: string;
  signature?: string | null;
  source: string;
  /** Epoch ms when the source was observed; 0 marks a source served from a stale cache. */
  observedAtMs?: number;
}

/**
 * Best-effort write-on-open for the DataGrip-style introspection cache.
 * The backend re-checks the scheme, connection toggle and level; failures never
 * affect the editor or DDL viewer that triggered this.
 */
export function cacheOpenedObjectSource(input: OpenedObjectSourceInput): void {
  try {
    if (!isDatagripCacheScheme(useSettingsStore().desktopSettings)) return;
    if (!input.connectionId || !input.database || !input.name || !input.source) return;
    void api
      .writeOpenIntrospectionObject({
        connectionId: input.connectionId,
        database: input.database,
        schema: input.schema ?? "",
        name: input.name,
        objectType: input.objectType,
        signature: input.signature ?? null,
        source: input.source,
        observedAtMs: input.observedAtMs ?? Date.now(),
      })
      .catch(() => undefined);
  } catch {
    // Best-effort cache write: opening the object must never fail because of it.
  }
}

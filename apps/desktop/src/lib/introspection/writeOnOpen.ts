import * as api from "@/lib/backend/api";
import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";
import { isDatagripCacheScheme, useSettingsStore } from "@/stores/settingsStore";

const gitErrorTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleGitErrorCheck(connectionId: string): void {
  const previous = gitErrorTimers.get(connectionId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    gitErrorTimers.delete(connectionId);
    void api
      .takeIntrospectionGitError(connectionId)
      .then((message) => {
        if (message) useToast().toast(i18n.global.t("objects.gitAutoCommitFailed", { message }), 5000);
      })
      .catch(() => undefined);
  }, 1800);
  gitErrorTimers.set(connectionId, timer);
}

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

export interface OpenedObjectTouchInput {
  connectionId: string;
  database: string;
  schema?: string;
  name: string;
  objectType: string;
}

/** Records an object opened via a metadata facet in the cache manifest (manifest name only). */
export function touchOpenedObjectMetadata(input: OpenedObjectTouchInput): void {
  try {
    if (!isDatagripCacheScheme(useSettingsStore().desktopSettings)) return;
    if (!input.connectionId || !input.database || !input.name) return;
    void api
      .touchOpenIntrospectionObject({
        connectionId: input.connectionId,
        database: input.database,
        schema: input.schema ?? "",
        name: input.name,
        objectType: input.objectType,
      })
      .catch(() => undefined);
  } catch {
    // Best-effort manifest touch: opening a metadata facet must never fail for it.
  }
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
      .then(() => scheduleGitErrorCheck(input.connectionId))
      .catch(() => undefined);
  } catch {
    // Best-effort cache write: opening the object must never fail because of it.
  }
}

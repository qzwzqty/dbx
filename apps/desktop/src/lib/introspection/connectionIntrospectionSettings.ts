import { reactive } from "vue";
import * as api from "@/lib/backend/api";
import type { ConnectionIntrospectionSettings, IntrospectionLevel } from "@/lib/backend/tauri";

const levels = reactive<Record<string, IntrospectionLevel>>({});
const pendingLoads = new Map<string, Promise<IntrospectionLevel>>();

export function normalizeConnectionIntrospectionLevel(level: number | null | undefined): IntrospectionLevel {
  return level === 2 || level === 3 ? level : 1;
}

export function cachedConnectionIntrospectionLevel(connectionId: string): IntrospectionLevel | undefined {
  return levels[connectionId];
}

export function rememberConnectionIntrospectionLevel(connectionId: string, level: number | null | undefined): IntrospectionLevel {
  const normalized = normalizeConnectionIntrospectionLevel(level);
  levels[connectionId] = normalized;
  return normalized;
}

export async function loadConnectionIntrospectionLevel(connectionId: string): Promise<IntrospectionLevel> {
  const existing = pendingLoads.get(connectionId);
  if (existing) return existing;
  const load = api
    .loadConnectionIntrospectionSettings(connectionId)
    .then((settings) => rememberConnectionIntrospectionLevel(connectionId, settings.introspectionLevel))
    .catch(() => rememberConnectionIntrospectionLevel(connectionId, 1))
    .finally(() => {
      pendingLoads.delete(connectionId);
    });
  pendingLoads.set(connectionId, load);
  return load;
}

export async function updateConnectionIntrospectionLevel(connectionId: string, level: IntrospectionLevel): Promise<void> {
  const current: ConnectionIntrospectionSettings = await api.loadConnectionIntrospectionSettings(connectionId).catch(() => ({
    introspectionLevel: 1 as const,
    writeOnOpen: true,
    gitEnabled: false,
    gitAutoCommit: false,
  }));
  const normalized = normalizeConnectionIntrospectionLevel(level);
  await api.saveConnectionIntrospectionSettings(connectionId, { ...current, introspectionLevel: normalized });
  rememberConnectionIntrospectionLevel(connectionId, normalized);
}

export function invalidateConnectionIntrospectionLevel(connectionId?: string): void {
  if (connectionId) {
    delete levels[connectionId];
    pendingLoads.delete(connectionId);
    return;
  }
  for (const key of Object.keys(levels)) delete levels[key];
  pendingLoads.clear();
}

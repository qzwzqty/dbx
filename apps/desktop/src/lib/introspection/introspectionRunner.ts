import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { useExportTracker } from "@/composables/useExportTracker";
import { uuid } from "@/lib/common/utils";
import { isDatagripCacheScheme, useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import type { TreeNode } from "@/types/database";

export interface IntrospectionTarget {
  connectionId: string;
  connectionName: string;
  database?: string | null;
  schemas?: string[] | null;
  nodeId?: string;
  forceFull?: boolean;
}

export function startIntrospectionTask(target: IntrospectionTarget): string {
  const tracker = useExportTracker();
  const store = useConnectionStore();
  const taskId = uuid();
  const forceFull = target.forceFull === true;
  tracker.addIntrospectionTask(taskId, target.connectionName);
  tracker.registerTaskCancelHandler(taskId, () => {
    const task = tracker.tasks.value.find((item) => item.exportId === taskId);
    if (task && (task.status === "Running" || task.status === "Queued")) task.status = "Cancelling";
    void api.cancelIntrospection(taskId);
  });
  store.setTreeNodeIntrospectionLoading(target.nodeId, true);
  void api
    .startIntrospection(
      target.connectionId,
      target.database ?? null,
      target.schemas ?? null,
      taskId,
      (progress) => {
        tracker.updateIntrospectionTask(taskId, progress);
      },
      forceFull,
    )
    .then((result) => {
      tracker.finishIntrospectionTask(taskId, result);
      if (forceFull && !result.cancelled) void store.refreshAllTree().catch(() => undefined);
    })
    .catch((error) => {
      tracker.failIntrospectionTask(taskId, error);
    })
    .finally(() => {
      tracker.unregisterTaskCancelHandler(taskId);
      store.setTreeNodeIntrospectionLoading(target.nodeId, false);
    });
  return taskId;
}

export function introspectionEnabled(): boolean {
  return isDatagripCacheScheme(useSettingsStore().desktopSettings);
}

export function startIntrospectionForNode(node: TreeNode, options?: { forceFull?: boolean }): string | null {
  if (!introspectionEnabled() || !node.connectionId) return null;
  const store = useConnectionStore();
  const config = store.getConfig(node.connectionId);
  const connectionName = config?.name || node.label;
  const forceFull = options?.forceFull === true;
  if (node.type === "connection") {
    return startIntrospectionTask({ connectionId: node.connectionId, connectionName, nodeId: node.id, forceFull });
  }
  if (node.type === "database") {
    return startIntrospectionTask({
      connectionId: node.connectionId,
      connectionName,
      database: node.database || null,
      nodeId: node.id,
      forceFull,
    });
  }
  if (node.type === "schema") {
    const schema = node.schema || node.database || "";
    return startIntrospectionTask({
      connectionId: node.connectionId,
      connectionName,
      database: node.database || null,
      schemas: schema ? [schema] : null,
      nodeId: node.id,
      forceFull,
    });
  }
  return null;
}

export function cancelActiveIntrospectionTasks(): void {
  const tracker = useExportTracker();
  for (const task of tracker.tasks.value) {
    if (task.kind !== "introspection") continue;
    if (task.status === "Running" || task.status === "Queued" || task.status === "PreparingSnapshot" || task.status === "Writing") {
      void tracker.cancelTask(task.exportId);
    }
  }
}

export function startIntrospectionForAllConnections(): number {
  if (!isTauriRuntime() || !introspectionEnabled()) return 0;
  const store = useConnectionStore();
  let count = 0;
  for (const config of store.connections) {
    if (config.one_time) continue;
    const node = store.findConnectionNode(config.id);
    startIntrospectionTask({
      connectionId: config.id,
      connectionName: config.name,
      nodeId: node?.id,
    });
    count += 1;
  }
  return count;
}

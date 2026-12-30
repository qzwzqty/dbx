import * as api from "@/lib/backend/api";
import type { ObjectSourceKind } from "@/types/database";
import { objectSourceContentChanged } from "@/lib/table/objectSourceDrift";

export type DirectSourceSaveDriftResult = { state: "current" } | { state: "deleted" } | { state: "changed"; latestSource: string; latestObjectType?: ObjectSourceKind } | { state: "unavailable" };

/**
 * Pre-save drift check for dialogs that save object sources directly instead of
 * going through an object-source tab. Compares the live database source with
 * the raw source loaded into the dialog.
 */
export async function checkDirectSourceSaveDrift(input: { connectionId: string; database: string; catalog?: string; schema: string; name: string; objectType: ObjectSourceKind; signature?: string; baselineSource: string }): Promise<DirectSourceSaveDriftResult> {
  try {
    const fresh = await api.fetchFreshObjectSource({
      connectionId: input.connectionId,
      database: input.database,
      catalog: input.catalog ?? null,
      schema: input.schema,
      name: input.name,
      objectType: input.objectType,
      signature: input.signature ?? null,
    });
    if (!fresh.found) return { state: "deleted" };
    if (objectSourceContentChanged(input.baselineSource, fresh.source)) {
      return { state: "changed", latestSource: fresh.source, latestObjectType: fresh.objectType };
    }
    return { state: "current" };
  } catch {
    return { state: "unavailable" };
  }
}

import type { TreeNodeType } from "@/types/database";

const treeGroupNodeTypes = new Set<TreeNodeType>([
  "oracle-db-links",
  "group-columns",
  "group-indexes",
  "group-database-indexes",
  "group-fkeys",
  "group-triggers",
  "group-events",
  "group-constraints",
  "group-table-partitions",
  "group-table-subpartitions",
  "group-tables",
  "group-dolt-system-tables",
  "group-views",
  "group-materialized-views",
  "group-procedures",
  "group-functions",
  "group-sequences",
  "group-synonyms",
  "group-jobs",
  "group-packages",
  "group-package-bodies",
  "group-types",
  "group-partitions",
  "group-extensions",
  "group-event-triggers",
  "group-tablespaces",
  "group-datafiles",
  "type-attributes",
  "type-methods",
]);

export function isTreeGroupNodeType(type: TreeNodeType): boolean {
  return treeGroupNodeTypes.has(type);
}

// Top-level object groups under a database/schema (the groups the grouped
// sidebar layout builds for tables, views, procedures, ...). Structural
// sub-groups inside a table stay non-sticky.
const sidebarObjectGroupNodeTypes = new Set<TreeNodeType>([
  "group-tables",
  "group-dolt-system-tables",
  "group-views",
  "group-materialized-views",
  "group-procedures",
  "group-functions",
  "group-internal-functions",
  "group-udf-functions",
  "postgres-aggregate-functions",
  "group-triggers",
  "group-events",
  "group-sequences",
  "group-database-indexes",
  "group-synonyms",
  "group-jobs",
  "group-packages",
  "group-package-bodies",
  "group-types",
  "group-extensions",
  "group-event-triggers",
]);

export function isObjectGroupNodeType(type: TreeNodeType): boolean {
  return sidebarObjectGroupNodeTypes.has(type);
}

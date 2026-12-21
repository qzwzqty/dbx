<script setup lang="ts">
import { computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowUpDown, Copy, Filter, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import DataGridConditionEditor from "@/components/grid/DataGridConditionEditor.vue";
import DataGridFilterBuilder from "@/components/grid/DataGridFilterBuilder.vue";
import DataGridSortBuilder from "@/components/grid/DataGridSortBuilder.vue";
import DataGridToolbar from "@/components/grid/DataGridToolbar.vue";
import { dataGridConditionColumnOptions } from "@/lib/dataGrid/dataGridConditionCompletion";
import { filterModeHasCompleteValue, filterModeIsSupportedForDatabase, filterModeNeedsValue, filterModeUsesLikePattern, filterModeUsesList, filterModeUsesRange, parseFilterValue, parseFilterValues } from "@/lib/dataGrid/dataGridColumnFilter";
import { orderDataGridFilterModeOptions } from "@/lib/dataGrid/dataGridFilterModeOrder";
import { buildDataGridContextFilterCondition, type DataGridColumnInfo, type DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import { parseDataGridWhereCondition } from "@/lib/dataGrid/dataGridWhereConditionParser";
import { buildDataGridStructuredOrderBy, useDataGridSortBuilder } from "@/composables/useDataGridSortBuilder";
import { useDataGridFilterBuilder } from "@/composables/useDataGridFilterBuilder";
import type { DataGridToolbarActionCapability, DataGridToolbarAutoRefreshCapability } from "@/lib/dataGrid/dataGridToolbar";
import { quoteTableDataIdentifier } from "@/lib/table/tableSelectSql";
import { uuid } from "@/lib/common/utils";
import type { ProcessColumn } from "@/lib/database/processListDrivers";
import type { DatabaseType } from "@/types/database";

const props = withDefaults(
  defineProps<{
    columns: ProcessColumn[];
    connectionId?: string;
    database?: string;
    databaseType: DatabaseType;
    identifierQuote?: string;
    whereInput: string;
    orderByInput: string;
    disabled?: boolean;
    refreshing?: boolean;
    loading?: boolean;
    autoRefresh?: boolean;
    intervalSeconds?: number;
    sweepKey?: number;
  }>(),
  {
    connectionId: "",
    database: "",
    disabled: false,
    refreshing: false,
    loading: false,
    autoRefresh: false,
    intervalSeconds: 5,
    sweepKey: 0,
  },
);

const emit = defineEmits<{
  "update:whereInput": [value: string];
  "update:orderByInput": [value: string];
  applyWhere: [value: string];
  applyOrderBy: [value: string];
  clearWhere: [];
  clearOrderBy: [];
  refresh: [];
  "update:autoRefresh": [value: boolean];
  "update:intervalSeconds": [value: number];
  copySql: [];
}>();

const { t } = useI18n();

const columnNames = computed(() => props.columns.map((column) => column.label).filter((label): label is string => !!label?.trim()));
const conditionColumns = computed(() =>
  dataGridConditionColumnOptions(
    props.columns.filter((column) => !!column.label).map((column) => ({ name: column.label!, dataType: column.type })),
    props.databaseType,
  ),
);
const filterColumnInfoMap = computed(() => {
  const map = new Map<string, DataGridColumnInfo>();
  for (const column of props.columns) {
    if (!column.label?.trim()) continue;
    map.set(column.label, {
      name: column.label,
      data_type: column.type?.trim() ?? "",
      is_nullable: true,
    });
  }
  return map;
});

const allFilterModeOptions: Array<{ value: DataGridContextFilterMode; labelKey: string }> = [
  { value: "equals", labelKey: "grid.filterBuilderEquals" },
  { value: "not-equals", labelKey: "grid.filterBuilderNotEquals" },
  { value: "like", labelKey: "grid.filterBuilderContains" },
  { value: "not-like", labelKey: "grid.filterBuilderNotContains" },
  { value: "like-pattern", labelKey: "grid.filterBuilderLikePattern" },
  { value: "not-like-pattern", labelKey: "grid.filterBuilderNotLikePattern" },
  { value: "ilike", labelKey: "grid.filterBuilderContainsCaseInsensitive" },
  { value: "not-ilike", labelKey: "grid.filterBuilderNotContainsCaseInsensitive" },
  { value: "begins-with", labelKey: "grid.filterBuilderBeginsWith" },
  { value: "ends-with", labelKey: "grid.filterBuilderEndsWith" },
  { value: "not-begins-with", labelKey: "grid.filterBuilderNotBeginsWith" },
  { value: "not-ends-with", labelKey: "grid.filterBuilderNotEndsWith" },
  { value: "greater-than", labelKey: "grid.filterBuilderGreaterThan" },
  { value: "greater-than-or-equal", labelKey: "grid.filterBuilderGreaterThanOrEqual" },
  { value: "less-than", labelKey: "grid.filterBuilderLessThan" },
  { value: "less-than-or-equal", labelKey: "grid.filterBuilderLessThanOrEqual" },
  { value: "in", labelKey: "grid.filterBuilderIn" },
  { value: "not-in", labelKey: "grid.filterBuilderNotIn" },
  { value: "between", labelKey: "grid.filterBuilderBetween" },
  { value: "not-between", labelKey: "grid.filterBuilderNotBetween" },
  { value: "is-null", labelKey: "grid.filterBuilderIsNull" },
  { value: "is-not-null", labelKey: "grid.filterBuilderIsNotNull" },
  { value: "is-blank", labelKey: "grid.filterBuilderIsBlank" },
  { value: "is-not-blank", labelKey: "grid.filterBuilderIsNotBlank" },
];
const filterModeOptions = computed(() =>
  orderDataGridFilterModeOptions(
    props.databaseType,
    allFilterModeOptions.filter((option) => filterModeIsSupportedForDatabase(option.value, props.databaseType)),
  ),
);
const defaultFilterMode = computed(() => filterModeOptions.value[0]?.value);
const literalLikeModes = new Set<DataGridContextFilterMode>(["like", "not-like", "ilike", "not-ilike", "begins-with", "not-begins-with", "ends-with", "not-ends-with"]);

function isStructuredFilterRuleComplete(rule: { mode: DataGridContextFilterMode; rawValue: string; rawEndValue: string }): boolean {
  return filterModeIsSupportedForDatabase(rule.mode, props.databaseType) && filterModeHasCompleteValue(rule.mode, rule.rawValue, rule.rawEndValue);
}

async function buildStructuredFilterCondition(rule: { columnName: string; mode: DataGridContextFilterMode; rawValue: string; rawEndValue: string }): Promise<string | undefined> {
  const columnInfo = filterColumnInfoMap.value.get(rule.columnName);
  const usesList = filterModeUsesList(rule.mode);
  const usesRange = filterModeUsesRange(rule.mode);
  const valueType = literalLikeModes.has(rule.mode) && filterModeIsSupportedForDatabase("ilike", props.databaseType) ? { data_type: "text" } : columnInfo;
  const result = await buildDataGridContextFilterCondition({
    databaseType: props.databaseType,
    identifierQuote: props.identifierQuote,
    columnName: rule.columnName,
    columnInfo,
    mode: rule.mode,
    value: !filterModeNeedsValue(rule.mode) || usesList ? null : filterModeUsesLikePattern(rule.mode) ? rule.rawValue : parseFilterValue(rule.rawValue, valueType, props.databaseType),
    values: usesList ? parseFilterValues(rule.rawValue, columnInfo, props.databaseType) : undefined,
    endValue: usesRange ? parseFilterValue(rule.rawEndValue, columnInfo, props.databaseType) : undefined,
  });
  return result ?? undefined;
}

const filterBuilder = useDataGridFilterBuilder({
  columns: columnNames,
  defaultMode: defaultFilterMode,
  createId: uuid,
  isComplete: isStructuredFilterRuleComplete,
  buildCondition: buildStructuredFilterCondition,
  currentWhere: () => props.whereInput,
  importFromWhere: (where, columns) =>
    parseDataGridWhereCondition(where, columns, {
      createId: uuid,
      databaseType: props.databaseType,
      columnTypes: columns.map((name) => filterColumnInfoMap.value.get(name)?.data_type),
    }),
});
const filterRules = filterBuilder.rules;
const filterBuilderOpen = filterBuilder.open;
const filterBuilderColumnSearch = filterBuilder.columnSearch;
const filteredFilterBuilderColumns = filterBuilder.filteredColumns;
const filterButtonCount = computed(() => Math.max(filterBuilder.activeCount.value, props.whereInput.trim() ? 1 : 0));
const filterButtonActive = computed(() => !!props.whereInput.trim() || filterBuilder.activeCount.value > 0);

function setFilterBuilderOpen(open: boolean) {
  if (open && props.whereInput.trim() !== filterBuilder.appliedWhereInput.value.trim()) filterBuilder.reset();
  filterBuilder.open.value = open;
  if (open) filterBuilder.ensureRule();
}

async function applyFilters() {
  const where = await filterBuilder.apply();
  emit("applyWhere", where);
}

function clearFilters() {
  filterBuilder.reset();
  filterBuilder.open.value = false;
  emit("clearWhere");
}

function resetFilterRules() {
  filterBuilder.reset();
}

async function applyOnlyFilterRule(ruleId: string) {
  filterBuilder.enableOnlyRule(ruleId);
  await applyFilters();
}

const quoteSortColumn = (name: string) => quoteTableDataIdentifier(props.databaseType, name, props.identifierQuote);
const sortBuilder = useDataGridSortBuilder({
  columns: columnNames,
  cacheKey: computed(() => `${props.connectionId || ""}:sessions`),
  scopeKey: computed(() => `${props.connectionId || ""}:${props.databaseType}:${columnNames.value.join("\u0001")}`),
  createId: uuid,
});
const sortRules = sortBuilder.rules;
const sortBuilderOpen = sortBuilder.open;
const sortButtonCount = sortBuilder.activeRuleCount;
const sortButtonActive = computed(() => !!props.orderByInput.trim());

function setSortBuilderOpen(open: boolean) {
  if (open && props.orderByInput.trim() !== sortBuilder.appliedOrderByInput.value.trim()) sortBuilder.reset();
  sortBuilder.setOpen(open);
}

async function applySortRules() {
  const orderBy = buildDataGridStructuredOrderBy(sortRules.value, quoteSortColumn);
  if (orderBy === undefined) return;
  emit("applyOrderBy", orderBy);
  sortBuilder.markApplied(orderBy);
  sortBuilder.open.value = false;
}

async function applyOnlySortRule(ruleId: string) {
  const rule = sortRules.value.find((candidate) => candidate.id === ruleId);
  if (!rule || rule.disabled || !rule.columnName) return;
  const orderBy = buildDataGridStructuredOrderBy([rule], quoteSortColumn);
  if (orderBy === undefined) return;
  emit("applyOrderBy", orderBy);
  sortBuilder.markApplied(orderBy);
  sortBuilder.open.value = false;
}

function clearSortRules() {
  sortBuilder.clear();
  sortBuilder.open.value = false;
  emit("clearOrderBy");
}

function resetSortRules() {
  sortBuilder.reset();
}

function applyTypedWhere(value?: string): boolean {
  emit("applyWhere", value ?? props.whereInput);
  return true;
}

function clearTypedWhere() {
  filterBuilder.reset();
  filterBuilder.open.value = false;
  emit("clearWhere");
}

watch(
  () => props.whereInput,
  (value) => {
    if (!filterBuilder.open.value && value.trim() !== filterBuilder.appliedWhereInput.value.trim()) filterBuilder.reset();
  },
  { immediate: true },
);

function applyTypedOrderBy(value?: string): boolean {
  emit("applyOrderBy", value ?? props.orderByInput);
  return true;
}

function clearTypedOrderBy() {
  sortBuilder.clear();
  sortBuilder.open.value = false;
  emit("clearOrderBy");
}

watch(
  () => props.orderByInput,
  (value) => {
    if (!sortBuilder.open.value && value.trim() !== sortBuilder.appliedOrderByInput.value.trim()) sortBuilder.clear();
  },
  { immediate: true },
);

const autoRefreshIntervals = [5, 10, 30, 60, 300];
const refreshCapability = computed<DataGridToolbarActionCapability>(() => ({
  label: t("grid.refresh"),
  disabled: props.refreshing || props.disabled,
  loading: props.loading,
  onTrigger: () => emit("refresh"),
}));
const autoRefreshCapability = computed<DataGridToolbarAutoRefreshCapability>(() => ({
  label: props.autoRefresh ? t("tabs.autoRefreshEvery", { seconds: props.intervalSeconds }) : t("tabs.autoRefresh"),
  shortLabel: t("tabs.autoRefreshShort"),
  startLabel: t("tabs.startAutoRefresh"),
  stopLabel: t("tabs.stopAutoRefresh"),
  enabled: props.autoRefresh,
  disabled: props.disabled,
  intervalSeconds: props.intervalSeconds,
  sweepKey: props.sweepKey,
  intervalOptions: autoRefreshIntervals,
  intervalLabel: (seconds) => t("tabs.autoRefreshEvery", { seconds }),
  onToggle: () => emit("update:autoRefresh", !props.autoRefresh),
  onSelectInterval: (seconds) => {
    emit("update:intervalSeconds", seconds);
    emit("update:autoRefresh", true);
  },
}));
</script>

<template>
  <div class="flex min-h-9 shrink-0 items-stretch border-b bg-background">
    <div class="flex min-w-0 flex-1 items-center gap-1 border-r border-border/80 px-2 py-0.5">
      <Popover :open="filterBuilderOpen" @update:open="setFilterBuilderOpen">
        <PopoverTrigger as-child>
          <button
            type="button"
            class="relative flex h-5 w-5 shrink-0 items-center justify-center rounded border text-[11px] font-medium transition-colors"
            :class="filterButtonActive ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15' : 'border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground'"
            :disabled="disabled"
            :aria-label="t('grid.filter')"
          >
            <Filter class="h-3 w-3" />
            <span v-if="filterButtonCount" class="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[9px] leading-none text-primary-foreground">{{ filterButtonCount }}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent data-filter-rules-scroll align="start" :collision-padding="8" class="max-h-[var(--reka-popover-content-available-height)] w-fit max-w-[calc(100vw-16px)] gap-2 overflow-y-auto overscroll-contain p-2.5" @open-auto-focus.prevent>
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-medium text-foreground">{{ t("grid.filter") }}</div>
            <Button variant="ghost" size="sm" class="h-6 px-2 text-xs" @click="clearFilters"><Trash2 class="mr-1 h-3.5 w-3.5" />{{ t("grid.clearFilter") }}</Button>
          </div>
          <DataGridFilterBuilder
            :rules="filterRules"
            :show-apply-only="true"
            :columns="columnNames"
            :filtered-columns="filteredFilterBuilderColumns"
            :mode-options="filterModeOptions"
            :column-search="filterBuilderColumnSearch"
            :disabled="disabled"
            :show-header="false"
            @add="filterBuilder.addRule()"
            @apply-only="applyOnlyFilterRule"
            @apply="applyFilters"
            @reset="resetFilterRules"
            @clear="clearFilters"
            @remove="filterBuilder.removeRule($event)"
            @move="(id, targetIndex) => filterBuilder.moveRule(id, targetIndex)"
            @update-rule="(id, patch) => filterBuilder.updateRule(id, patch)"
            @update:column-search="filterBuilderColumnSearch = $event"
          />
        </PopoverContent>
      </Popover>
      <DataGridConditionEditor
        :model-value="whereInput"
        kind="where"
        :columns="conditionColumns"
        :identifier-quote="identifierQuote"
        :database-type="databaseType"
        :history-scope="{ connectionId, database, tableName: '__sessions__' }"
        placeholder="WHERE"
        :history-empty-text="t('grid.conditionHistoryEmpty')"
        :history-no-matches-text="t('grid.conditionHistoryNoMatches')"
        :disabled="disabled"
        :apply="applyTypedWhere"
        :clear="clearTypedWhere"
        @update:model-value="emit('update:whereInput', $event)"
      />
    </div>
    <div class="flex min-w-0 flex-1 items-center gap-1 border-r border-border/80 px-2 py-0.5">
      <Popover :open="sortBuilderOpen" @update:open="setSortBuilderOpen">
        <PopoverTrigger as-child>
          <button
            type="button"
            class="relative flex h-5 w-5 shrink-0 items-center justify-center rounded border text-[11px] font-medium transition-colors"
            :class="sortButtonActive ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15' : 'border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground'"
            :disabled="disabled"
            :aria-label="t('grid.sortBuilderTitle')"
          >
            <ArrowUpDown class="h-3 w-3" />
            <span v-if="sortButtonCount" class="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[9px] leading-none text-primary-foreground">{{ sortButtonCount }}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent data-sort-rules-scroll align="start" :collision-padding="8" class="max-h-[var(--reka-popover-content-available-height)] w-fit max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain p-2.5" @open-auto-focus.prevent>
          <DataGridSortBuilder
            :rules="sortRules"
            :columns="columnNames"
            :busy="disabled"
            @add="sortBuilder.addRule()"
            @remove="sortBuilder.removeRule($event)"
            @move="(id, targetIndex) => sortBuilder.moveRule(id, targetIndex)"
            @update-rule="(id, patch) => sortBuilder.updateRule(id, patch)"
            @apply-only="applyOnlySortRule"
            @reset="resetSortRules"
            @clear="clearSortRules"
            @apply="applySortRules"
          />
        </PopoverContent>
      </Popover>
      <DataGridConditionEditor
        :model-value="orderByInput"
        kind="orderBy"
        :columns="conditionColumns"
        :identifier-quote="identifierQuote"
        :database-type="databaseType"
        :history-scope="{ connectionId, database, tableName: '__sessions__' }"
        placeholder="ORDER BY"
        :history-empty-text="t('grid.conditionHistoryEmpty')"
        :history-no-matches-text="t('grid.conditionHistoryNoMatches')"
        :disabled="disabled"
        :apply="applyTypedOrderBy"
        :clear="clearTypedOrderBy"
        @update:model-value="emit('update:orderByInput', $event)"
      />
    </div>
    <div class="flex shrink-0 items-center gap-1 border-r border-border/80 px-1">
      <Button type="button" variant="ghost" size="icon" class="h-5 w-5" :disabled="disabled" :aria-label="t('grid.copyQuerySql')" :title="t('grid.copyQuerySql')" @click="emit('copySql')">
        <Copy class="h-3 w-3" />
      </Button>
    </div>
    <DataGridToolbar :refresh="refreshCapability" :auto-refresh="autoRefreshCapability" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Copy } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import DataGridFilterModeOrderDialog from "@/components/grid/DataGridFilterModeOrderDialog.vue";
import DataGridFilterWorkbench from "@/components/grid/DataGridFilterWorkbench.vue";
import DataGridQueryControls from "@/components/grid/DataGridQueryControls.vue";
import DataGridSortWorkbench from "@/components/grid/DataGridSortWorkbench.vue";
import DataGridTextFilterWorkbench from "@/components/grid/DataGridTextFilterWorkbench.vue";
import DataGridTextSortWorkbench from "@/components/grid/DataGridTextSortWorkbench.vue";
import DataGridToolbar from "@/components/grid/DataGridToolbar.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToast } from "@/composables/useToast";
import { dataGridConditionColumnOptions } from "@/lib/dataGrid/dataGridConditionCompletion";
import { filterModeHasCompleteValue, filterModeIsSupportedForDatabase, filterModeNeedsValue, filterModeUsesLikePattern, filterModeUsesList, filterModeUsesRange, parseFilterValue, parseFilterValues } from "@/lib/dataGrid/dataGridColumnFilter";
import { orderDataGridFilterModeOptions } from "@/lib/dataGrid/dataGridFilterModeOrder";
import { buildDataGridContextFilterCondition, type DataGridColumnInfo, type DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import { parseDataGridOrderByInput } from "@/lib/dataGrid/dataGridOrderByParser";
import { parseDataGridWhereCondition } from "@/lib/dataGrid/dataGridWhereConditionParser";
import { buildDataGridStructuredOrderBy, useDataGridSortBuilder } from "@/composables/useDataGridSortBuilder";
import { useDataGridFilterBuilder } from "@/composables/useDataGridFilterBuilder";
import type { DataGridToolbarActionCapability, DataGridToolbarAutoRefreshCapability } from "@/lib/dataGrid/dataGridToolbar";
import { copyToClipboard } from "@/lib/common/clipboard";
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
    intervalSeconds: 10,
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
const settingsStore = useSettingsStore();
const { toast } = useToast();

const columnNames = computed(() => props.columns.map((column) => column.label).filter((label): label is string => !!label?.trim()));
const columnSignature = computed(() => columnNames.value.join("\u0001"));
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
const supportedFilterModeOptions = computed(() => allFilterModeOptions.filter((option) => filterModeIsSupportedForDatabase(option.value, props.databaseType)));
const filterModeOptions = computed(() => orderDataGridFilterModeOptions(props.databaseType, supportedFilterModeOptions.value));
const defaultFilterMode = computed(() => filterModeOptions.value[0]?.value);
const literalLikeModes = new Set<DataGridContextFilterMode>(["like", "not-like", "ilike", "not-ilike", "begins-with", "not-begins-with", "ends-with", "not-ends-with"]);

const filterEditorView = computed(() => settingsStore.editorSettings.dataGridFilterEditorView);
const isPersistentFilterView = computed(() => filterEditorView.value === "conditions" || filterEditorView.value === "text");
const splitDataGridToolbar = computed(() => settingsStore.editorSettings.dataGridToolbarLayout === "split");
const wherePaneRatio = computed(() => settingsStore.editorSettings.dataGridWhereRatio);
const compactToolbar = computed(() => settingsStore.editorSettings.dataGridHideToolbarLabels);
const canUseWhereSearch = computed(() => !props.disabled);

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
const filterButtonCount = computed(() => filterRules.value.filter((rule) => !rule.disabled && !!rule.columnName && isStructuredFilterRuleComplete(rule)).length);
const filterButtonActive = computed(() => filterButtonCount.value > 0 || !!props.whereInput.trim());
const filterModeOrderDialogOpen = ref(false);

filterBuilder.open.value = isPersistentFilterView.value && settingsStore.editorSettings.dataGridKeepFilterEditorExpanded;
watch(filterEditorView, (view) => {
  filterBuilder.open.value = (view === "conditions" || view === "text") && settingsStore.editorSettings.dataGridKeepFilterEditorExpanded;
  if (view === "conditions" || view === "text") filterBuilder.ensureRule();
});
watch(
  () => settingsStore.editorSettings.dataGridKeepFilterEditorExpanded,
  (expanded) => {
    if (isPersistentFilterView.value) filterBuilder.open.value = expanded;
  },
);

watch(
  [() => props.whereInput, columnSignature],
  () => {
    if (filterBuilder.open.value) return;
    const trimmed = props.whereInput.trim();
    if (!trimmed) {
      if (filterRules.value.some((rule) => rule.columnName) || filterBuilder.appliedWhereInput.value || filterBuilder.importedWhereInput.value) {
        filterBuilder.reset();
        filterBuilder.importedWhereInput.value = "";
      }
      return;
    }
    if (trimmed === filterBuilder.appliedWhereInput.value.trim() || trimmed === (filterBuilder.importedWhereInput.value ?? "").trim()) return;
    if (!filterBuilder.importTypedWhere(true)) {
      filterBuilder.reset();
      filterBuilder.importedWhereInput.value = "";
    }
  },
  { immediate: true },
);

const filterSqlPreview = ref("");
let filterPreviewSeq = 0;
watch(
  [filterRules, () => props.whereInput],
  async () => {
    const seq = ++filterPreviewSeq;
    try {
      const where = await filterBuilder.buildWhere();
      if (seq !== filterPreviewSeq) return;
      const condition = where || props.whereInput.trim();
      filterSqlPreview.value = condition ? `WHERE ${condition}` : "";
    } catch {
      // Keep the last valid preview while the predicate builder is unavailable.
    }
  },
  { deep: true, immediate: true },
);

function openFilterModeOrderDialog() {
  filterModeOrderDialogOpen.value = true;
}

async function applyFilters() {
  const rules = filterRules.value;
  const hasIncompleteEnabledRule = rules.some((rule) => !rule.disabled && (!rule.columnName || !isStructuredFilterRuleComplete(rule)));
  const hadAppliedWhere = Boolean(filterBuilder.appliedWhereInput.value.trim() || props.whereInput.trim());
  const where = await filterBuilder.buildWhere();
  if (!where && (hasIncompleteEnabledRule || !hadAppliedWhere)) {
    toast(t("grid.filterBuilderCompleteRuleFirst"));
    return;
  }
  filterBuilder.appliedWhereInput.value = where;
  if (filterEditorView.value === "quick") filterBuilder.open.value = false;
  emit("applyWhere", where);
}

function clearFilters() {
  filterBuilder.reset();
  filterBuilder.importedWhereInput.value = undefined;
  emit("clearWhere");
}

function resetFilterRules() {
  filterBuilder.reset();
}

async function applyOnlyFilterRule(ruleId: string) {
  filterBuilder.enableOnlyRule(ruleId);
  await applyFilters();
}

async function copyFilterSqlPreview() {
  if (!filterSqlPreview.value) return;
  try {
    await copyToClipboard(filterSqlPreview.value);
    toast(t("grid.filterSqlCopied"));
  } catch (error: any) {
    toast(error?.message || String(error), 3000);
  }
}

const quoteSortColumn = (name: string) => quoteTableDataIdentifier(props.databaseType, name, props.identifierQuote);
const sortBuilder = useDataGridSortBuilder({
  columns: columnNames,
  cacheKey: computed(() => `${props.connectionId || ""}:sessions`),
  scopeKey: computed(() => `${props.connectionId || ""}:${props.databaseType}:${columnSignature.value}`),
  createId: uuid,
});
const sortRules = sortBuilder.rules;
const sortBuilderOpen = sortBuilder.open;
const sortButtonCount = sortBuilder.activeRuleCount;
const sortButtonActive = computed(() => !!props.orderByInput.trim() || sortButtonCount.value > 0);

watch(filterEditorView, () => sortBuilder.setOpen(false));

watch(
  [() => props.orderByInput, columnSignature],
  () => {
    if (sortBuilder.open.value) return;
    const trimmed = props.orderByInput.trim();
    if (!trimmed) {
      if (sortBuilder.appliedOrderByInput.value || sortRules.value.some((rule) => rule.columnName)) sortBuilder.clear();
      return;
    }
    if (trimmed === sortBuilder.appliedOrderByInput.value.trim()) return;
    const rules = parseDataGridOrderByInput(trimmed, columnNames.value, props.databaseType);
    if (rules?.length) {
      sortRules.value = rules.map((rule) => ({ ...rule, id: uuid() }));
      sortBuilder.markApplied(trimmed);
    } else {
      sortBuilder.clear();
    }
  },
  { immediate: true },
);

const sortSqlPreview = computed(() => {
  const orderBy = buildDataGridStructuredOrderBy(sortRules.value, quoteSortColumn) ?? props.orderByInput.trim();
  return orderBy ? `ORDER BY ${orderBy}` : "";
});

async function copySortSqlPreview() {
  if (!sortSqlPreview.value) return;
  try {
    await copyToClipboard(sortSqlPreview.value);
    toast(t("grid.sortSqlCopied"));
  } catch (error: any) {
    toast(error?.message || String(error), 3000);
  }
}

function setSortBuilderOpen(value: boolean) {
  sortBuilder.setOpen(value);
}

async function applySortRules() {
  const nextOrderBy = buildDataGridStructuredOrderBy(sortRules.value, quoteSortColumn);
  if (nextOrderBy === undefined) {
    toast(t("grid.sortBuilderCompleteRuleFirst"));
    return;
  }
  emit("applyOrderBy", nextOrderBy);
  sortBuilder.markApplied(nextOrderBy);
  if (filterEditorView.value === "quick") sortBuilder.setOpen(false);
}

async function applyOnlySortRule(ruleId: string) {
  const rule = sortRules.value.find((candidate) => candidate.id === ruleId);
  if (!rule?.columnName) {
    toast(t("grid.sortBuilderCompleteRuleFirst"));
    return;
  }
  const nextOrderBy = buildDataGridStructuredOrderBy([{ ...rule, disabled: false }], quoteSortColumn);
  if (!nextOrderBy) {
    toast(t("grid.sortBuilderCompleteRuleFirst"));
    return;
  }
  sortBuilder.enableOnlyRule(ruleId);
  emit("applyOrderBy", nextOrderBy);
  sortBuilder.markApplied(nextOrderBy);
  if (filterEditorView.value === "quick") sortBuilder.setOpen(false);
}

function clearSortRules() {
  sortBuilder.clear();
  emit("clearOrderBy");
}

function resetSortRules() {
  sortBuilder.reset();
}

function applyTypedWhere(value?: string): boolean {
  emit("applyWhere", value ?? props.whereInput);
  return true;
}

function applyTypedOrderBy(value?: string): boolean {
  emit("applyOrderBy", value ?? props.orderByInput);
  return true;
}

function updateTextFilterPanelHeight(height: number) {
  settingsStore.updateEditorSettings({ dataGridTextFilterPanelHeight: height });
}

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
  <div class="shrink-0">
    <div class="data-grid-topbar-shell min-w-0 shrink-0 border-b bg-muted/20" :class="splitDataGridToolbar ? 'grid h-16 grid-cols-[minmax(0,1fr)] grid-rows-2' : 'flex h-8 items-center'">
      <div data-grid-topbar-row="filters" class="min-w-0 overflow-clip" :class="splitDataGridToolbar ? 'col-start-1 row-start-2 border-t border-border' : 'flex-1'">
        <div class="data-grid-topbar relative flex w-full min-w-0 items-stretch" :class="{ 'data-grid-topbar--compact': compactToolbar }">
          <DataGridQueryControls
            :where-input="whereInput"
            @update:where-input="emit('update:whereInput', $event)"
            :order-by-input="orderByInput"
            @update:order-by-input="emit('update:orderByInput', $event)"
            v-model:filter-builder-open="filterBuilderOpen"
            :sort-builder-open="sortBuilderOpen"
            :filter-editor-view="filterEditorView"
            :show-order-by="true"
            :where-pane-ratio="wherePaneRatio"
            :columns="columnNames"
            :quick-builder-columns="columnNames"
            :condition-columns="conditionColumns"
            :identifier-quote="identifierQuote"
            :database-type="databaseType"
            :history-scope="{ connectionId, database, tableName: '__sessions__' }"
            :can-use-where-search="canUseWhereSearch"
            :compact="false"
            :leading-border="false"
            :filter-button-active="filterButtonActive"
            :has-filter-conditions="filterButtonActive"
            :filter-button-count="filterButtonCount"
            :sort-button-active="sortButtonActive"
            :sort-button-count="sortButtonCount"
            :sort-rules="sortRules"
            :sort-builder-busy="disabled"
            :sort-apply-only-busy="disabled"
            :has-local-column-filters="false"
            :local-filter-count="0"
            :local-filter-summaries="[]"
            :rules="filterRules"
            :filtered-columns="filteredFilterBuilderColumns"
            :mode-options="filterModeOptions"
            :column-search="filterBuilderColumnSearch"
            :apply-where="applyTypedWhere"
            :apply-order-by="applyTypedOrderBy"
            :clear-order-by="clearSortRules"
            @update:sort-builder-open="setSortBuilderOpen"
            @add-sort-rule="sortBuilder.addRule()"
            @remove-sort-rule="sortBuilder.removeRule($event)"
            @move-sort-rule="(id, targetIndex) => sortBuilder.moveRule(id, targetIndex)"
            @update-sort-rule="(id, patch) => sortBuilder.updateRule(id, patch)"
            @apply-only-sort-rule="applyOnlySortRule"
            @reset-sort-rules="resetSortRules"
            @clear-sort-rules="clearSortRules"
            @apply-sort-rules="applySortRules"
            @update:column-search="filterBuilderColumnSearch = $event"
            @ensure-rule="filterBuilder.ensureRule()"
            @add-rule="filterBuilder.addRule()"
            @apply-filters="applyFilters"
            @apply-only="applyOnlyFilterRule"
            @reset-filters="resetFilterRules"
            @clear-filters="clearFilters"
            @remove-rule="filterBuilder.removeRule($event)"
            @move-rule="(id, targetIndex) => filterBuilder.moveRule(id, targetIndex)"
            @update-rule="(id, patch) => filterBuilder.updateRule(id, patch)"
            @custom-mode-order="openFilterModeOrderDialog"
          />
          <div class="flex shrink-0 items-center border-r px-1">
            <Tooltip>
              <TooltipTrigger as-child>
                <Button data-session-copy-query-sql type="button" variant="ghost" size="icon" class="h-5 w-5" :disabled="disabled" :aria-label="t('grid.copyQuerySql')" @click="emit('copySql')">
                  <Copy class="h-3 w-3" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{{ t("grid.copyQuerySql") }}</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>
      <DataGridToolbar data-grid-topbar-row="actions" :class="splitDataGridToolbar ? 'col-start-1 row-start-1 ml-auto' : 'ml-auto'" :compact="compactToolbar" :refresh="refreshCapability" :auto-refresh="autoRefreshCapability" />
    </div>

    <DataGridFilterWorkbench
      v-if="canUseWhereSearch && filterEditorView === 'conditions' && filterBuilderOpen"
      :sql-preview="filterSqlPreview"
      :rules="filterRules"
      :columns="columnNames"
      :filtered-columns="filteredFilterBuilderColumns"
      :mode-options="filterModeOptions"
      :column-search="filterBuilderColumnSearch"
      :disabled="disabled"
      :apply-only-busy="disabled"
      @update:column-search="filterBuilderColumnSearch = $event"
      @ensure-rule="filterBuilder.ensureRule()"
      @add-rule="filterBuilder.addRule()"
      @apply-only="applyOnlyFilterRule"
      @apply="applyFilters"
      @reset="resetFilterRules"
      @clear="clearFilters"
      @remove-rule="filterBuilder.removeRule($event)"
      @move-rule="(id, targetIndex) => filterBuilder.moveRule(id, targetIndex)"
      @update-rule="(id, patch) => filterBuilder.updateRule(id, patch)"
      @copy-sql="copyFilterSqlPreview"
      @custom-mode-order="openFilterModeOrderDialog"
    />
    <DataGridTextFilterWorkbench
      v-if="canUseWhereSearch && filterEditorView === 'text' && filterBuilderOpen"
      :height="settingsStore.editorSettings.dataGridTextFilterPanelHeight"
      :sql-preview="filterSqlPreview"
      :rules="filterRules"
      :columns="columnNames"
      :filtered-columns="filteredFilterBuilderColumns"
      :mode-options="filterModeOptions"
      :column-search="filterBuilderColumnSearch"
      :disabled="disabled"
      :apply-only-busy="disabled"
      @update:height="updateTextFilterPanelHeight"
      @update:column-search="filterBuilderColumnSearch = $event"
      @ensure-rule="filterBuilder.ensureRule()"
      @add-rule="filterBuilder.addRule()"
      @apply-only="applyOnlyFilterRule"
      @apply="applyFilters"
      @reset="resetFilterRules"
      @clear="clearFilters"
      @remove-rule="filterBuilder.removeRule($event)"
      @move-rule="(id, targetIndex) => filterBuilder.moveRule(id, targetIndex)"
      @update-rule="(id, patch) => filterBuilder.updateRule(id, patch)"
      @copy-sql="copyFilterSqlPreview"
      @custom-mode-order="openFilterModeOrderDialog"
    />
    <DataGridSortWorkbench
      v-if="canUseWhereSearch && filterEditorView === 'conditions' && sortBuilderOpen"
      :sql-preview="sortSqlPreview"
      :rules="sortRules"
      :columns="columnNames"
      :busy="disabled"
      :apply-only-busy="disabled"
      @add-rule="sortBuilder.addRule()"
      @remove-rule="sortBuilder.removeRule($event)"
      @move-rule="(id, targetIndex) => sortBuilder.moveRule(id, targetIndex)"
      @update-rule="(id, patch) => sortBuilder.updateRule(id, patch)"
      @apply-only="applyOnlySortRule"
      @reset="resetSortRules"
      @clear="clearSortRules"
      @copy-sql="copySortSqlPreview"
      @apply="applySortRules"
    />
    <DataGridTextSortWorkbench
      v-if="canUseWhereSearch && filterEditorView === 'text' && sortBuilderOpen"
      :height="settingsStore.editorSettings.dataGridTextFilterPanelHeight"
      :sql-preview="sortSqlPreview"
      :rules="sortRules"
      :columns="columnNames"
      :busy="disabled"
      :apply-only-busy="disabled"
      @update:height="updateTextFilterPanelHeight"
      @add-rule="sortBuilder.addRule()"
      @remove-rule="sortBuilder.removeRule($event)"
      @move-rule="(id, targetIndex) => sortBuilder.moveRule(id, targetIndex)"
      @update-rule="(id, patch) => sortBuilder.updateRule(id, patch)"
      @apply-only="applyOnlySortRule"
      @reset="resetSortRules"
      @clear="clearSortRules"
      @copy-sql="copySortSqlPreview"
      @apply="applySortRules"
    />
    <DataGridFilterModeOrderDialog v-model:open="filterModeOrderDialogOpen" :database-type="databaseType" :options="supportedFilterModeOptions" />
  </div>
</template>

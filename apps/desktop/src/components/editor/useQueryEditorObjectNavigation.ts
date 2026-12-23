import type { EditorView as EditorViewType } from "@codemirror/view";
import * as api from "@/lib/backend/api";
import { getSqlCompletionContext } from "@/lib/sql/sqlCompletion";
import { resolveSqlDialectId, sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import { effectiveDatabaseTypeForConnection, objectListSchemaForConnection } from "@/lib/database/jdbcDialect";
import { findCteColumnResolution, findCteReferenceAt } from "@/lib/sql/semantic/cteNavigation";
import { findDerivedTableColumnNavigation } from "@/lib/sql/semantic/model";
import { resolveOraclePackageMemberNavigation, resolveOraclePackageMemberFromSource } from "@/lib/sql/oraclePackageMemberNavigation";
import { parseAnchoredTypeReferenceAt } from "@/lib/sql/oracleTypeReferenceNavigation";
import { resolveLocalDeclarationNavigation, resolveLocalRowFieldReference } from "@/lib/sql/localDeclarationNavigation";
import { MAX_ALIAS_HIGHLIGHT_SQL_LENGTH, sqlAliasHighlightGroups } from "@/lib/sql/semantic/aliasHighlights";
import { resolveSqlStatementWindow } from "@/lib/sql/sqlStatementWindow";
import { extractIdentifierDetailsAt, isSqlKeyword, matchSqlObject, matchTable, resolveSqlObjectNavigationIdentity, sqlObjectNavigationTarget, sqlObjectNavigationTargetFromIdentity, sqlObjectNavigationTypeFromCompletionObjectType, type SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";
import { matchHoverTableCandidates, pickHoverObjectMatch, pickHoverTableMatch, resolveHoverTableLookupTarget } from "@/lib/editor/hoverTableLookup";
import { stabilizeUnfocusedQueryEditorPointerDown } from "@/lib/editor/queryEditorUnfocusedPointer";
import { usesQueryEditorObjectNavigationModifier } from "@/lib/editor/queryEditorPointerSelection";
import { queryTableCandidateAtSqlPosition, queryTableNavigationTargetAtSqlPosition } from "@/lib/sql/queryCursorTableTarget";
import type { SqlCompletionObject, SqlCompletionReferencedTable, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { ref, type Ref, type ShallowRef } from "vue";
import type { QueryEditorProps } from "./queryEditorTypes";
import type { useConnectionStore } from "@/stores/connectionStore";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { useQueryEditorCompletionMetadata } from "./useQueryEditorCompletionMetadata";
import type { QueryEditorCodeMirrorRuntime } from "./queryEditorCodeMirrorRuntime";

interface QueryEditorObjectNavigationOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  editorRef: Readonly<Ref<HTMLElement | null | undefined>>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  metadata: ReturnType<typeof useQueryEditorCompletionMetadata>;
  runtime: QueryEditorCodeMirrorRuntime;
  semanticCompletionEnabled: boolean;
  maxCompletionTables: number;
  dismissHoverTooltip: () => void;
  startEditorSelectionDrag: (view: EditorViewType, event: MouseEvent, onClick?: (event: MouseEvent) => boolean) => boolean;
  endNativeSelectionDrag: () => void;
  emit: {
    (event: "closeColumnPanel"): void;
    (event: "clickTable", target: SqlObjectNavigationTarget): void;
    (event: "openObjectSource", target: SqlObjectNavigationTarget, initialEditing: boolean): void;
    (event: "clickColumn", columns: Array<{ name: string; table: string; schema?: string }>, error?: string): void;
  };
}

export function useQueryEditorObjectNavigation(options: QueryEditorObjectNavigationOptions) {
  const { props, view, editorRef, settingsStore, connectionStore, metadata: completionMetadata, runtime: codeMirrorRuntime, dismissHoverTooltip, startEditorSelectionDrag, endNativeSelectionDrag, emit } = options;
  const { getEditorSemanticModel, mergeCompletionTables, usesLocalOnlyCompletionMetadata, usesOracleSessionCompletionColumns, completionCacheKey, completionMetadataTarget, listCompletionColumnsForEditor } = completionMetadata;
  const SEMANTIC_SQL_COMPLETION_ENABLED = options.semanticCompletionEnabled;
  const MAX_COMPLETION_TABLES = options.maxCompletionTables;
  const tableNavigationHoverClass = "query-editor--table-navigation-hover";
  const objectNavigationPendingClass = "query-editor--object-navigation-pending";
  const objectNavigationPending = ref(false);
  const objectNavigationPendingPoint = ref<{ x: number; y: number } | null>(null);
  let objectNavigationSequence = 0;

  function setObjectNavigationPending(active: boolean) {
    objectNavigationPending.value = active;
    editorRef.value?.classList.toggle(objectNavigationPendingClass, active);
  }

  function beginObjectNavigationPending(event: MouseEvent): number {
    const sequence = ++objectNavigationSequence;
    const rect = editorRef.value?.getBoundingClientRect();
    objectNavigationPendingPoint.value = rect ? { x: event.clientX - rect.left, y: event.clientY - rect.top } : null;
    setObjectNavigationPending(true);
    return sequence;
  }

  function finishObjectNavigationPending(sequence: number) {
    if (sequence !== objectNavigationSequence) return;
    setObjectNavigationPending(false);
    objectNavigationPendingPoint.value = null;
  }

  function jumpToSqlRange(target: { from: number; to: number }, highlight: { from: number; to: number }) {
    const currentView = view.value;
    if (!currentView || !codeMirrorRuntime.editorViewModule || !codeMirrorRuntime.setResultSourceRangeEffect) return;
    const docLength = currentView.state.doc.length;
    const targetFrom = Math.max(0, Math.min(target.from, docLength));
    const targetTo = Math.max(targetFrom, Math.min(target.to, docLength));
    const highlightFrom = Math.max(0, Math.min(highlight.from, docLength));
    const highlightTo = Math.max(highlightFrom, Math.min(highlight.to, docLength));
    if (targetFrom >= targetTo) return;
    currentView.dispatch({
      selection: { anchor: targetFrom, head: targetTo },
      effects: [codeMirrorRuntime.setResultSourceRangeEffect.of({ from: highlightFrom, to: highlightTo }), codeMirrorRuntime.editorViewModule.EditorView.scrollIntoView(targetFrom, { y: "center" })],
    });
    currentView.focus();
  }

  function clearTableNavigationHover() {
    editorRef.value?.classList.remove(tableNavigationHoverClass);
  }

  function tableNavigationIdentifierAt(currentView: EditorViewType, event: MouseEvent): string | null {
    if (!props.connectionId || props.database == null) return null;
    const pos = currentView.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos == null) return null;
    // Identifier extraction only looks around `pos`; slice a small window so
    // modifier-held mouse moves never materialize the whole document string.
    const windowFrom = Math.max(0, pos - 1024);
    const doc = currentView.state.doc;
    const dialectId = resolveSqlDialectId({ databaseType: props.databaseType, dialect: props.databaseType ? undefined : props.dialect });
    const extracted = extractIdentifierDetailsAt(doc.sliceString(windowFrom, Math.min(doc.length, pos + 1024)), pos - windowFrom, dialectId);
    if (!extracted || (!extracted.quoted && isSqlKeyword(extracted.identifier))) return null;
    return extracted.identifier;
  }

  function updateTableNavigationHover(currentView: EditorViewType, event: MouseEvent) {
    if (!usesQueryEditorObjectNavigationModifier(event)) {
      clearTableNavigationHover();
      return false;
    }
    const identifier = tableNavigationIdentifierAt(currentView, event);
    editorRef.value?.classList.toggle(tableNavigationHoverClass, !!identifier);
    return !!identifier;
  }

  function isObjectNavigationContextMenu(event: MouseEvent): boolean {
    // On macOS, a Ctrl+primary click can also emit a contextmenu event.
    return event.button === 0 && usesQueryEditorObjectNavigationModifier(event) && !!view.value && !!tableNavigationIdentifierAt(view.value, event);
  }

  function clearTableNavigationHoverOnModifierRelease(event: KeyboardEvent) {
    if (!usesQueryEditorObjectNavigationModifier(event)) clearTableNavigationHover();
  }

  function onEditorMouseDown(event: MouseEvent) {
    clearTableNavigationHover();
    dismissHoverTooltip();
    const currentView = view.value;
    const navigateOnClick = usesQueryEditorObjectNavigationModifier(event) ? navigateObjectAtPointer : undefined;
    if (currentView && startEditorSelectionDrag(currentView, event, navigateOnClick)) {
      return true;
    }
    return navigateObjectAtPointer(event);
  }

  function navigateObjectAtPointer(event: MouseEvent) {
    const currentView = view.value;
    if (currentView) stabilizeUnfocusedQueryEditorPointerDown(currentView, event);
    // Alt belongs to CodeMirror's rectangular and multi-cursor gestures,
    // even when Cmd/Ctrl is held at the same time.
    if (!usesQueryEditorObjectNavigationModifier(event)) {
      // Click without modifier -> close column panel
      if (!event.metaKey && !event.ctrlKey && event.button === 0) {
        emit("closeColumnPanel");
      }
      return false;
    }
    if (event.button !== 0) return false;

    if (!currentView || !props.connectionId || props.database == null) {
      return false;
    }

    // Use posAtCoords for accurate click position
    const coords = { x: event.clientX, y: event.clientY };
    const pos = currentView.posAtCoords(coords);
    if (pos == null) {
      return false;
    }

    const clickedDocument = currentView.state.doc;
    const doc = clickedDocument.toString();
    const dialectId = resolveSqlDialectId({ databaseType: props.databaseType, dialect: props.databaseType ? undefined : props.dialect });
    const extracted = extractIdentifierDetailsAt(doc, pos, dialectId);
    if (!extracted) {
      return false;
    }
    if (!extracted.quoted && isSqlKeyword(extracted.identifier)) {
      return false;
    }
    const identifier = extracted.identifier;

    // Object navigation owns this press and may set the selection before mouseup.
    endNativeSelectionDrag();
    event.preventDefault();
    const generation = completionMetadata.generation;
    setTimeout(async () => {
      if (generation !== completionMetadata.generation) return;
      const pendingSequence = beginObjectNavigationPending(event);
      try {
        // A click on the qualifier jumps to its declaration. A click on the
        // field continues through the existing CTE/column navigation.
        const completionOptions = completionMetadata.sqlCompletionDialectOptions?.();
        const statement = resolveSqlStatementWindow(doc, pos, currentView.state, dialectId, completionOptions?.parameterOptions);
        if (statement.to - statement.from <= MAX_ALIAS_HIGHLIGHT_SQL_LENGTH) {
          const groups = sqlAliasHighlightGroups(doc.slice(statement.from, statement.to), { databaseType: props.databaseType, dialect: props.databaseType ? undefined : props.dialect });
          const offset = pos - statement.from;
          const alias = groups.find((group) => group.qualifiers.some((qualifier) => qualifier.start <= offset && offset <= qualifier.end));
          if (alias) {
            if (view.value === currentView && currentView.state.doc === clickedDocument) {
              const range = { from: statement.from + alias.declaration.start, to: statement.from + alias.declaration.end };
              jumpToSqlRange(range, range);
            }
            return;
          }
        }

        // Single identity model: quote flags + role (relation column list vs routine call vs unknown).
        const identity = resolveSqlObjectNavigationIdentity(doc, pos, dialectId);
        if (!identity) return;

        const identifierParts = identity.parts.map((part) => part.value);
        const tableLookupFilter = identity.name;
        const objectNameFilter = identity.name;
        // 3-part schema.package.member; 2-part stays ambiguous until metadata resolves it.
        const objectParentHint = identity.parts.length >= 3 ? identity.qualifier : undefined;
        const objectSchemaHint = identity.parts.length >= 3 ? identity.schema : identity.parts.length === 1 ? props.schema : undefined;
        const isRoutineCall = identity.role === "routine_call";
        const isRelationColumnList = identity.role === "relation_column_list";
        const connectionConfig = connectionStore.getConfig(props.connectionId!);
        const effectiveDatabaseType = (props.databaseType && props.databaseType !== "jdbc" ? props.databaseType : effectiveDatabaseTypeForConnection(connectionConfig)) ?? props.databaseType;
        // Oracle-family dictionary lookups (ALL_PROCEDURES / ALL_OBJECTS / DBMS_METADATA) compare
        // names case-sensitively: unquoted source identifiers are stored uppercase, quoted
        // mixed-case ones keep their written case. Normalize before any metadata request.
        const oracleFamily = effectiveDatabaseType === "oracle" || effectiveDatabaseType === "oceanbase-oracle" || effectiveDatabaseType === "dameng" || effectiveDatabaseType === "yashandb" || effectiveDatabaseType === "oscar" || effectiveDatabaseType === "xugu";
        const upperFoldingDictionary = oracleFamily || effectiveDatabaseType === "db2";
        const dictionaryName = (value: string, quoted?: boolean) => (upperFoldingDictionary && !quoted ? value.toUpperCase() : value);
        const metadataName = (value: string, quoted?: boolean) => dictionaryName(sqlSemanticDialectFor({ databaseType: effectiveDatabaseType }).normalizeIdentifier(value, quoted), quoted);
        const damengLoginSchema = objectListSchemaForConnection(connectionConfig) || undefined;
        const preferredTableSchema = props.schema ?? damengLoginSchema;
        const tableLookup = resolveHoverTableLookupTarget({
          database: props.database!,
          schema: props.schema,
          catalog: props.catalog,
          databaseType: effectiveDatabaseType,
          tableName: tableLookupFilter,
          identifierParts,
          mode: settingsStore.editorSettings.tableHoverLookupMode,
        });
        const tableLookupSchema = tableLookup.preferGlobalFirst ? undefined : (tableLookup.schema ?? props.schema);
        const matchNavigationTable = (tables: typeof completionMetadata.cachedTables) =>
          matchHoverTableCandidates(tables, {
            lookups: [identifier],
            tableName: tableLookupFilter,
            preferredSchema: preferredTableSchema,
          });
        const relationNavigationTarget = (target: SqlObjectNavigationTarget) =>
          queryTableNavigationTargetAtSqlPosition(
            {
              connectionId: props.connectionId!,
              database: props.database!,
              schema: props.schema,
              databaseType: effectiveDatabaseType,
              sql: doc,
              position: pos,
            },
            target,
          );

        // 0. Definitions inside this statement take precedence over database metadata.
        if (SEMANTIC_SQL_COMPLETION_ENABLED) {
          try {
            const semanticModel = getEditorSemanticModel(doc, pos, currentView.state);
            if (semanticModel) {
              const referenceHit = findCteReferenceAt(semanticModel, pos);
              if (referenceHit?.definition.nameSpan) {
                jumpToSqlRange({ from: referenceHit.definition.nameSpan.start, to: referenceHit.definition.nameSpan.end }, { from: referenceHit.definition.sourceSpan.start, to: referenceHit.definition.sourceSpan.end });
                return;
              }
              const clickQualifier = identity.parts.length >= 2 ? identity.parts[identity.parts.length - 2]?.value : undefined;
              const columnHit = findCteColumnResolution(semanticModel, identity.name, clickQualifier);
              const columnTargetSpan = columnHit?.output?.jumpSpan ?? columnHit?.stars?.[0]?.starSpan;
              if (columnHit && columnTargetSpan) {
                jumpToSqlRange({ from: columnTargetSpan.start, to: columnTargetSpan.end }, { from: columnHit.definition.sourceSpan.start, to: columnHit.definition.sourceSpan.end });
                return;
              }
              if (!isRoutineCall && !isRelationColumnList) {
                const derivedHit = findDerivedTableColumnNavigation(semanticModel, identity.name, identity.nameQuoted);
                if (derivedHit) {
                  jumpToSqlRange({ from: derivedHit.target.start, to: derivedHit.target.end }, { from: derivedHit.source.start, to: derivedHit.source.end });
                  return;
                }
              }
            }
          } catch (error) {
            console.warn("[DBX] SQL projection ctrl+click resolution failed:", error);
          }
        }

        // 0a. Local declarations (parameters, variables, cursors, exceptions, labels,
        //     loop variables) in Oracle PL/SQL, PostgreSQL PL/pgSQL, MySQL/MariaDB,
        //     SQL Server and DB2 SQL PL: a local name shadows package members and
        //     table/column metadata, so resolve it inside the current document first.
        const localDeclarationNavigation = resolveLocalDeclarationNavigation({ source: doc, position: pos, identity, dialectId, databaseType: effectiveDatabaseType });
        if (localDeclarationNavigation) {
          const { start, end } = localDeclarationNavigation.nameSpan;
          if (view.value === currentView && currentView.state.doc === clickedDocument) jumpToSqlRange({ from: start, to: end }, { from: start, to: end });
          return;
        }

        // 0a-1. `%ROWTYPE` record field (`lr_row.enable_flag`, PostgreSQL `r_order.status`):
        //       the record mirrors a table's columns, so a click on a field opens that
        //       column's metadata panel. The record itself resolves to its declaration in 0a.
        const rowField = resolveLocalRowFieldReference({ source: doc, position: pos, identity, dialectId, databaseType: effectiveDatabaseType });
        if (rowField) {
          const tableName = metadataName(rowField.rowType.table, rowField.rowType.tableQuoted);
          const schema = rowField.rowType.schema ? dictionaryName(rowField.rowType.schema, rowField.rowType.schemaQuoted) : preferredTableSchema;
          emit("clickColumn", [
            {
              name: metadataName(rowField.field.name, rowField.field.quoted),
              table: tableName,
              schema,
            },
          ]);
          return;
        }

        // 0a-2. Anchored column types (`table.column%TYPE` in Oracle/PostgreSQL, MariaDB
        //       `TYPE OF table.column`, DB2 `ANCHOR DATA TYPE TO table.column`) in a
        //       declaration section: there is no SQL statement here for the completion
        //       parser to find a referenced table in, so the click only sees
        //       `qualifier.name`. Resolve the table (jump to its data/DDL like a normal
        //       table click) or the column (column panel).
        const typeReference = parseAnchoredTypeReferenceAt({ source: doc, position: pos, identity, dialectId, databaseType: effectiveDatabaseType });
        if (typeReference) {
          // `record.field%TYPE` where `record` is a local variable/parameter names a field
          // of that record, not a table column; a local declaration shadows the table name.
          const localBase = identity.parts.length === 2 ? resolveLocalDeclarationNavigation({ source: doc, position: identity.start, identity, dialectId, databaseType: effectiveDatabaseType }) : null;
          if (localBase) return;
          if (typeReference.clicked === "column") {
            const schema = typeReference.table.schema ? dictionaryName(typeReference.table.schema, typeReference.table.schemaQuoted) : preferredTableSchema;
            // The column panel matches `col.name === matchedCol.name` against dictionary
            // metadata, which stores unquoted identifiers folded per dialect; the source
            // reference may use another case. Send the dictionary spelling.
            emit("clickColumn", [
              {
                name: metadataName(typeReference.column.name, typeReference.column.quoted),
                table: metadataName(typeReference.table.name, typeReference.table.quoted),
                schema,
              },
            ]);
            return;
          }
          if (typeReference.clicked === "table") {
            const schema = typeReference.table.schema ? dictionaryName(typeReference.table.schema, typeReference.table.schemaQuoted) : undefined;
            const cachedTables = connectionStore.lookupLocalCompletionTables(props.connectionId!, props.database!, typeReference.table.name, MAX_COMPLETION_TABLES, schema ?? preferredTableSchema, props.catalog);
            const cached = pickHoverTableMatch(typeReference.table.name, cachedTables, schema ?? preferredTableSchema);
            let matched = cached ?? null;
            if (!matched && !usesLocalOnlyCompletionMetadata()) {
              try {
                const remoteTables = await connectionStore.listCompletionTables(props.connectionId!, props.database!, typeReference.table.name, 20, schema ?? preferredTableSchema, !schema, props.schema, props.catalog);
                completionMetadata.cachedTables = mergeCompletionTables(remoteTables, completionMetadata.cachedTables);
                matched = pickHoverTableMatch(typeReference.table.name, remoteTables, schema ?? preferredTableSchema);
              } catch (error) {
                console.warn("[DBX] %TYPE table ctrl+click lookup failed:", error);
              }
            }
            emit(
              "clickTable",
              sqlObjectNavigationTarget({
                name: matched?.name ?? metadataName(typeReference.table.name, typeReference.table.quoted),
                database: props.database,
                schema: matched?.schema ?? schema ?? preferredTableSchema,
                ...(matched?.type ? { type: matched.type } : {}),
                ...(typeReference.table.quoted ? { nameQuoted: true } : {}),
                ...(typeReference.table.schemaQuoted ? { schemaQuoted: true } : {}),
              }),
            );
            return;
          }
        }

        // 0b. Oracle 包源码：包里的名字先问这个包自己。包头的 `PROCEDURE X(...);` 是声明、
        //     包体的 `PROCEDURE X(...) IS` 是实现，都不是一个叫 X 的独立过程；拿裸名去查
        //     数据字典只会落空，然后乐观地开出一个空的 `PROCEDURE X` 源码 tab。
        if (props.packageSource) {
          const packageNavigation = resolveOraclePackageMemberNavigation({ source: doc, position: pos, identity, context: props.packageSource });
          if (packageNavigation?.kind === "document") {
            const { nameStart, nameEnd, offset } = packageNavigation.entry;
            if (view.value === currentView && currentView.state.doc === clickedDocument) jumpToSqlRange({ from: nameStart, to: nameEnd }, { from: offset, to: nameEnd });
            return;
          }
          if (packageNavigation?.kind === "packageBody") {
            emit("openObjectSource", packageNavigation.target, false);
            return;
          }
        }

        // 1. Local table lookup with the resolved scope (do not trust stale editor cache alone —
        // completion/hover may have filled cachedTables with the current schema only).
        const localScopedTables = connectionStore.lookupLocalCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, MAX_COMPLETION_TABLES, tableLookupSchema, props.catalog);
        completionMetadata.cachedTables = mergeCompletionTables(localScopedTables, completionMetadata.cachedTables);
        let matchedTable = matchNavigationTable(localScopedTables);
        if (matchedTable) {
          emit("clickTable", relationNavigationTarget(matchedTable));
          return;
        }

        if (!matchedTable && tableLookup.allowGlobalFallback && !tableLookup.preferGlobalFirst) {
          const localGlobalTables = connectionStore.lookupLocalCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, MAX_COMPLETION_TABLES, undefined, props.catalog);
          completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, localGlobalTables);
          matchedTable = matchNavigationTable(localGlobalTables);
          if (matchedTable) {
            emit("clickTable", relationNavigationTarget(matchedTable));
            return;
          }
        }

        const preserveOracleStoreCase = (value?: string) => !!value && value !== value.toUpperCase();
        const openMatchedObject = (matchedObject: { name: string; schema?: string; type: string; signature?: string; parentName?: string; parentSchema?: string }) => {
          const navigationType = sqlObjectNavigationTypeFromCompletionObjectType(matchedObject.type);
          if (!navigationType) return false;
          // Metadata names are store-correct; mark mixed-case (or click-quoted) so Oracle normalize won't force UPPER.
          emit(
            "openObjectSource",
            sqlObjectNavigationTarget({
              name: matchedObject.name,
              schema: matchedObject.schema,
              type: navigationType,
              signature: matchedObject.signature,
              parentName: matchedObject.parentName,
              parentSchema: matchedObject.parentSchema,
              nameQuoted: identity.nameQuoted || preserveOracleStoreCase(matchedObject.name),
              schemaQuoted: matchedObject.schema ? identity.schemaQuoted || identity.qualifierQuoted || preserveOracleStoreCase(matchedObject.schema) : undefined,
              parentNameQuoted: matchedObject.parentName ? identity.qualifierQuoted || preserveOracleStoreCase(matchedObject.parentName) : undefined,
              parentSchemaQuoted: matchedObject.parentSchema ? identity.schemaQuoted || preserveOracleStoreCase(matchedObject.parentSchema) : undefined,
            }),
            false,
          );
          return true;
        };

        const tryOpenMatchingRoutine = async (): Promise<boolean> => {
          const matchNavigationObject = (objects: readonly SqlCompletionObject[]) => (identity.parts.length === 1 ? pickHoverObjectMatch(objectNameFilter, objects, preferredTableSchema) : matchSqlObject(identifier, objects));
          const unqualifiedObjectSchema = tableLookup.preferGlobalFirst ? undefined : (tableLookup.schema ?? props.schema);

          if (identity.parts.length === 2 && identity.qualifier) {
            const qualifierName = dictionaryName(identity.qualifier, identity.qualifierQuoted);
            const localObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, props.schema);
            let matchedObject = matchNavigationObject(localObjects);
            if (matchedObject && openMatchedObject(matchedObject)) return true;

            if (!usesLocalOnlyCompletionMetadata()) {
              try {
                // Prefer package.member under session schema (Oracle common: PKG.MEMBER()).
                const packageObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, props.schema, qualifierName, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchSqlObject(identifier, packageObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;

                // Then schema.routine with qualifier as owner.
                const schemaObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, qualifierName, undefined, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchSqlObject(identifier, schemaObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;
              } catch (error) {
                console.warn("[DBX] Routine ctrl+click lookup failed:", error);
              }
            }
            return false;
          }

          if (identity.parts.length >= 3) {
            const parentName = objectParentHint ? dictionaryName(objectParentHint, identity.qualifierQuoted) : undefined;
            const schemaName = objectSchemaHint ? dictionaryName(objectSchemaHint, identity.schemaQuoted) : undefined;
            const localObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, schemaName);
            let matchedObject = matchNavigationObject(localObjects);
            if (matchedObject && openMatchedObject(matchedObject)) return true;

            if (!usesLocalOnlyCompletionMetadata()) {
              try {
                const scopedObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, schemaName, parentName, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchSqlObject(identifier, scopedObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;
              } catch (error) {
                console.warn("[DBX] Routine ctrl+click lookup failed:", error);
              }
            }
            return false;
          }

          const localObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, unqualifiedObjectSchema);
          let matchedObject = matchNavigationObject(localObjects);
          if (matchedObject && openMatchedObject(matchedObject)) return true;

          if (!matchedObject && tableLookup.allowGlobalFallback && !tableLookup.preferGlobalFirst) {
            const localGlobalObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, undefined);
            matchedObject = matchNavigationObject(localGlobalObjects);
            if (matchedObject && openMatchedObject(matchedObject)) return true;
          }

          if (!usesLocalOnlyCompletionMetadata()) {
            try {
              if (!tableLookup.preferGlobalFirst) {
                const scopedObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, unqualifiedObjectSchema, objectParentHint, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchNavigationObject(scopedObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;

                if (tableLookup.allowGlobalFallback) {
                  const globalObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, undefined, objectParentHint, true, props.schema, ["routine"]);
                  if (generation !== completionMetadata.generation) return true;
                  matchedObject = matchNavigationObject(globalObjects);
                  if (matchedObject && openMatchedObject(matchedObject)) return true;
                }
              } else {
                const globalObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, undefined, objectParentHint, true, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchNavigationObject(globalObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;
              }
            } catch (error) {
              console.warn("[DBX] Routine ctrl+click lookup failed:", error);
            }
          }
          return false;
        };

        const tryOpenRemoteTable = async (limit: number): Promise<boolean> => {
          if (usesLocalOnlyCompletionMetadata()) return false;
          try {
            const scopedTables = await connectionStore.listCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, limit, tableLookupSchema, tableLookup.preferGlobalFirst, props.schema, props.catalog);
            if (generation !== completionMetadata.generation) return true;
            completionMetadata.cachedTables = mergeCompletionTables(scopedTables, completionMetadata.cachedTables);
            matchedTable = matchNavigationTable(scopedTables);
            if (matchedTable) {
              emit("clickTable", relationNavigationTarget(matchedTable));
              return true;
            }
            if (tableLookup.allowGlobalFallback && !tableLookup.preferGlobalFirst) {
              const globalTables = await connectionStore.listCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, limit, undefined, true, props.schema, props.catalog);
              if (generation !== completionMetadata.generation) return true;
              completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, globalTables);
              matchedTable = matchNavigationTable(globalTables);
              if (matchedTable) {
                emit("clickTable", relationNavigationTarget(matchedTable));
                return true;
              }
            }
          } catch (error) {
            console.warn("[DBX] Table ctrl+click lookup failed:", error);
          }
          return false;
        };

        // 1b/1c. Resolve remote tables before routines for non-call sites so plain table clicks
        // (especially on schema-scoped engines like Dameng without an active toolbar schema) do not
        // stall or abort behind routine metadata scans.
        if (isRoutineCall) {
          if (await tryOpenMatchingRoutine()) return;
          if (await tryOpenRemoteTable(20)) return;
        } else {
          if (await tryOpenRemoteTable(MAX_COMPLETION_TABLES)) return;
          if (!isRelationColumnList && (await tryOpenMatchingRoutine())) return;
        }

        // 1c-2. Oracle 跨包引用 `PKG.MEMBER`（例如 system_api_pkg.success）：成员可能是
        //       包级常量/变量/类型/异常/游标，不是独立对象，数据字典和 completion 都查不到。
        //       表/例程元数据都没命中后，取 owning 包源码（包体优先，退回包头）定位声明。
        //       只对看起来是包名的限定名尝试（本地 completion 里该名字是 package，或缓存尚未填充），
        //       避免对 `alias.column` 之类引用做无谓的取源往返。
        if (identity.role !== "routine_call" && identity.parts.length === 2 && identity.qualifier && !usesLocalOnlyCompletionMetadata()) {
          if (effectiveDatabaseType === "oracle" || effectiveDatabaseType === "oceanbase-oracle" || effectiveDatabaseType === "dameng") {
            const qualifierLower = identity.qualifier.toLowerCase();
            const localObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, identity.qualifier, MAX_COMPLETION_TABLES, props.schema);
            const qualifierExact = localObjects.filter((object) => object.name.toLowerCase() === qualifierLower);
            const qualifierIsKnownPackage = qualifierExact.some((object) => object.type === "package");
            if (qualifierIsKnownPackage || qualifierExact.length === 0) {
              try {
                const packageSchema = (props.schema || props.database || "").toUpperCase();
                const packageName = dictionaryName(identity.qualifier, identity.qualifierQuoted);
                await connectionStore.ensureConnected(props.connectionId!);
                for (const objectType of ["PACKAGE_BODY", "PACKAGE"] as const) {
                  let sourceText = "";
                  try {
                    const source = await api.getObjectSource(props.connectionId!, props.database!, packageSchema, packageName, objectType, undefined, undefined, props.catalog ? { catalog: props.catalog } : undefined);
                    sourceText = source?.source ?? "";
                  } catch {
                    // Try the next owning source kind; a package without a body only has PACKAGE.
                    continue;
                  }
                  if (!sourceText.trim()) continue;
                  const target = resolveOraclePackageMemberFromSource({
                    source: sourceText,
                    schema: packageSchema,
                    packageName,
                    sourceObjectType: objectType,
                    name: identity.name,
                    nameQuoted: identity.nameQuoted,
                  });
                  if (target) {
                    emit("openObjectSource", target, false);
                    return;
                  }
                }
              } catch (error) {
                console.warn("[DBX] Package member ctrl+click source lookup failed:", error);
              }
            }
          }
        }

        // 1d. Optimistic routine open only for confirmed call sites after metadata + table checks.
        if (isRoutineCall) {
          const optimistic = sqlObjectNavigationTargetFromIdentity(identity, {
            fallbackSchema: preferredTableSchema,
            preferType: "procedure",
            // 2-part: package.member under session schema (not schema.routine).
            asPackageMember: identity.twoPartAmbiguous,
          });
          if (optimistic) {
            emit("openObjectSource", optimistic, false);
            return;
          }
        }

        // 2. Parse SQL at click position to get referenced tables
        const context = getSqlCompletionContext(doc, pos, completionMetadata.sqlCompletionDialectOptions?.());
        let referencedTables: Array<SqlCompletionReferencedTable & Pick<SqlCompletionTable, "type"> & { metadataMatched?: boolean }> = context.referencedTables;
        // Enrich referenced tables with schema from cachedTables
        referencedTables = referencedTables.map((rt) => {
          if (usesOracleSessionCompletionColumns(rt.schema)) return rt;
          const cached = completionMetadata.cachedTables.find((ct) => (ct.database == null || ct.database === (rt.database ?? props.database)) && ct.name.toLowerCase() === rt.name.toLowerCase() && (!rt.schema || !ct.schema || ct.schema.toLowerCase() === rt.schema.toLowerCase()));
          if (!cached) return rt;
          return {
            ...rt,
            name: cached.name,
            ...(!rt.schema && cached.schema ? { schema: cached.schema } : {}),
            ...(cached.type ? { type: cached.type } : {}),
            metadataMatched: true,
          };
        });

        // Check if identifier has a qualifier (e.g., c.card_name or schema.table)
        const qualifier = identifierParts.length >= 2 ? identifierParts[identifierParts.length - 2] : null;

        const matchedRef = matchTable(identifier, referencedTables);
        if (matchedRef) {
          if (matchedRef.metadataMatched) {
            emit("clickTable", relationNavigationTarget(matchedRef));
          } else {
            const fallbackSchema = matchedRef.schema ? sqlSemanticDialectFor({ databaseType: effectiveDatabaseType }).normalizeIdentifier(matchedRef.schema, matchedRef.schemaQuoted) : preferredTableSchema;
            const fallbackCandidate = queryTableCandidateAtSqlPosition({
              connectionId: props.connectionId!,
              database: props.database!,
              schema: fallbackSchema,
              databaseType: effectiveDatabaseType,
              sql: doc,
              position: pos,
            });
            emit(
              "clickTable",
              fallbackCandidate
                ? sqlObjectNavigationTarget({
                    name: fallbackCandidate.tableName,
                    database: fallbackCandidate.database,
                    schema: fallbackCandidate.schema,
                    ...(matchedRef.type ? { type: matchedRef.type } : {}),
                  })
                : relationNavigationTarget(matchedRef),
            );
          }
          return;
        }
        const colName = identifierParts[identifierParts.length - 1] ?? identifier;
        const colLower = colName.toLowerCase();

        if (referencedTables.length === 0) {
          return;
        }
        // 3. Fetch columns — if qualifier, only check matching table; otherwise check all.
        // The same table can legitimately appear multiple times in the extracted references
        // (e.g. both UNION branches of a large PL/SQL query), so dedupe before fetching.
        const seenTables = new Set<string>();
        const tablesToCheck = (qualifier ? referencedTables.filter((rt) => rt.alias?.toLowerCase() === qualifier.toLowerCase() || rt.name.toLowerCase() === qualifier.toLowerCase()) : referencedTables).filter((rt) => {
          const key = `${(rt.schema ?? "").toLowerCase()}\u0000${rt.name.toLowerCase()}\u0000${(rt.alias ?? "").toLowerCase()}`;
          if (seenTables.has(key)) return false;
          seenTables.add(key);
          return true;
        });

        if (tablesToCheck.length === 0 && qualifier) {
          return;
        }

        const matchedCols: Array<{
          name: string;
          table: string;
          schema?: string;
        }> = [];
        const seenColumns = new Set<string>();

        for (const refTable of tablesToCheck) {
          const cacheKey = completionCacheKey(refTable);

          // Use persistent column cache; fetch only if missing
          let cols = completionMetadata.cachedColumnsByTable.get(cacheKey);
          if (!cols) {
            try {
              const target = completionMetadataTarget(refTable);
              if (!target) continue;
              cols = await listCompletionColumnsForEditor(props.connectionId!, target.database, refTable.name, target.schema, target.catalog, refTable);
              if (generation !== completionMetadata.generation) return;
              if (cols.length) completionMetadata.cachedColumnsByTable.set(cacheKey, cols);
            } catch {
              continue;
            }
          }
          for (const col of cols) {
            if (col.name.toLowerCase() === colLower) {
              const schema = col.schema || refTable.schema;
              const columnKey = `${(schema ?? "").toLowerCase()}\u0000${refTable.name.toLowerCase()}\u0000${col.name.toLowerCase()}`;
              if (seenColumns.has(columnKey)) continue;
              seenColumns.add(columnKey);
              matchedCols.push({
                name: col.name,
                table: refTable.name,
                schema,
              });
            }
          }
        }

        if (matchedCols.length > 0) {
          emit("clickColumn", matchedCols);
        }
      } catch (e) {
        console.error("[DBX] Ctrl+click error:", e);
      } finally {
        finishObjectNavigationPending(pendingSequence);
      }
    }, 0);
    return true;
  }

  function attach() {
    window.addEventListener("keyup", clearTableNavigationHoverOnModifierRelease);
    window.addEventListener("blur", clearTableNavigationHover);
  }

  function dispose() {
    window.removeEventListener("keyup", clearTableNavigationHoverOnModifierRelease);
    window.removeEventListener("blur", clearTableNavigationHover);
    objectNavigationSequence += 1;
    setObjectNavigationPending(false);
    objectNavigationPendingPoint.value = null;
  }

  return { clearTableNavigationHover, updateTableNavigationHover, isObjectNavigationContextMenu, onEditorMouseDown, attach, dispose, objectNavigationPending, objectNavigationPendingPoint };
}

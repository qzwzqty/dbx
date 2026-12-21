# DBX 内省与源码缓存设计（DataGrip 风格）

状态：草案，待评审  
日期：2026-12-20  
基线分支：`feat/sidebar-metadata-cache-only`（提交 `2631948da`，未合并、未推送）

## 1. 目标与非目标

目标：

1. 提供「缓存方案」配置，在**原来的缓存方案**与 **DataGrip 风格内省缓存方案**之间切换；DataGrip 方案即本文后续 3.1–3.7 设计的内容，两套方案不混用。
2. 按级别内省：级别 1 仅名称、级别 2 跳过源、级别 3 所有内容，另加「自动选择」（继承默认）。
3. 内省得到的对象源码写入目录，目录可由用户配置，未配置时使用默认目录。
4. 可选：打开过的对象也写入目录，写入内容受内省级别约束。
5. 可选：用 git 管理内省目录，记录每次源码改动；引入「项目」概念，避免所有数据库放进同一个仓库。
6. 手动「重新内省 / 重新缓存」，与普通「刷新」区分。
7. 源码 / DDL 与数据库不一致时提示，保存源码时检测冲突并让用户选择同步或覆盖。
8. 内省过程有可见进度，可取消。
9. DataGrip 方案下，侧边栏「分页大小」设置（`sidebar_table_page_size`，默认 1000）不再生效；展开连接 / 数据库 / schema / 对象组时直接显示该范围内全部对象，不再出现「加载更多」分页。
10. 旧的「侧边栏仅使用本地缓存」开关（`sidebar_metadata_cache_only`）只在原方案下保留作用；切到 DataGrip 方案后由新方案取代，不再需要。

非目标（本期不做）：

- 两种缓存方案同时作用于同一侧边栏（切换是全局二选一）。
- 目录到数据库的反向同步（目录只作为输出和 git 记录，不读回当源码来源）。
- 自动 push 到远端。
- 一个目录挂多个 git 仓库 / submodule 管理。
- 改变侧边栏树的懒加载逻辑（仍然按需展开，只是 DataGrip 方案展开时一次取全，不分页）。

## 2. 现有基础

### 2.1 四套缓存

| 层 | 存储 | 生命周期 | 覆盖内容 |
| --- | --- | --- | --- |
| 1 树快照 `schema_cache` | SQLite | 前端 15 分钟判 stale；后端 30 天（本分支已从 24h 调为 30 天） | 数据库 / schema 列表、全部对象组（表、视图、物化视图、过程、函数、内部/UDF 函数、触发器、事件、序列、库级索引、同义词、作业、包、包体、类型） |
| 2 `loadedTreeNodeChildrenIds` | 内存 | 进程生命周期 | 本会话展开过的所有节点 |
| 3 `tableMetadataCache` | 内存 | 30 秒 | 列、索引 |
| 4 `object-ddl:v1` / `object-meta:v1` | SQLite | 24 小时（读取端解码时校验） | DDL、列、索引、外键、约束、触发器、分区、注释、owner |

当前分支已有的「侧边栏仅使用本地缓存」开关（`sidebar_metadata_cache_only`）只是让第 1 层不再按 15 分钟判 stale 并跳过后台重查；它属于「原来的缓存方案」，在新方案切换后不生效。

### 2.2 源码与元数据入口

- 表 / 物化视图：`getTableDisplayDdl`、`getTableDdl`。
- 其他对象：`getObjectSource`，类型为 `ObjectSourceKind`（VIEW、MATERIALIZED_VIEW、PROCEDURE、FUNCTION、TRIGGER、EVENT、SEQUENCE、SYNONYM、JOB、PACKAGE、PACKAGE_BODY、TYPE、TYPE_BODY）。
- 可编辑形式：`buildEditableObjectSource`（例如 Oracle 转成 `CREATE OR REPLACE ...`）。
- 前端缓存：`loadObjectDdl`（`apps/desktop/src/lib/metadata/objectDdlCache.ts`）、`loadObjectMetadataFacet`（`objectMetadataCache.ts`）；源码 tab 走 `loadEditableObjectSourceForEditor` / `loadObjectSourceWithRoutineFallback`（`apps/desktop/src/lib/table/objectSourceLoad.ts`），当前不经过 `objectDdlCache`。
- Rust 核心：`crates/dbx-core/src/schema/mod.rs` 的 `get_object_source_core`、`get_table_display_ddl_core`、`list_objects_core`、`list_tables_core`、`list_schemas_core`。

### 2.3 可复用的既有机制

- 目录配置：`ConnectionConfig.docs_notes_path` + `resolve_notes_path`（默认 `data_dir/docs-notes/<connectionId>.json`）。
- 目录同步：`saved_sql_sync_dir` + `sync_saved_sql_directory_blocking`（`src-tauri/src/commands/saved_sql.rs`），含 manifest、sha256、路径清洗、防重名、原子写。
- 批量并发：`crates/dbx-core/src/data/docs/collector.rs` 的 `collect_snapshot_with_concurrency`（`MAX_CONCURRENT_TABLES = 8`）。
- 进度通道：`src-tauri/src/commands/docs.rs` 的 `docs_collect_snapshot_for_export` 使用 `Channel<DocsCollectProgress>`。
- 后台任务：`apps/desktop/src/composables/useExportTracker.ts` + `ExportProgressPopover.vue`，位于顶栏右侧 `exportProgress` 按钮，带活动数徽标、进度条、取消、清除已完成、持久化（`background_tasks`）和退出确认（`BackgroundTasksClosePromptDialog`）。
- 侧边栏节点加载态：`TreeItem.vue` 在 `node.isLoading` 时显示 `Loader2`。
- 刷新：`SidebarTreeRuntimeHost.vue` 的 `refresh()` → `connectionStore.refreshTreeNode()`；数据库 / schema 右键菜单已有 `contextMenu.refreshChildren`。
- 全量加载：`loadAllObjectGroupChildren` 与 `buildSidebarTableSearchIndex` 已实现整组 / 整表翻页遍历，可作为「展开即全部对象」的基础；`sidebar_auto_load_all_tables` 仅对 Tables 组自动加载全部，可被新方案取代。
- 分页现状：`sidebarObjectGroupPageSize()` 读取 `sidebar_table_page_size`（默认 1000），13 处 `buildLoadMoreNode` 生成「加载更多」节点；新方案启用后这些分页节点不再生成。
- git：`crates/dbx-sql-schema/src/sql_parser/git.rs` 已用系统 `git` 命令做 diff；`Cargo.lock` 无 `git2` / `gix`。
- 项目分组：现有 `ConnectionGroup`（`sidebarLayout`）仅视觉分组（嵌套、颜色、折叠、云同步），不作为项目实体。

### 2.4 DataGrip 行为参考

参考本地 DataGrip 2026.3.2（build 263.9005.88）的反编译观察，仅记录行为，不复制代码：

- 内省级别枚举为 `L1` / `L2` / `L3`，另以空值表示「自动选择」。连接有默认级别，数据库 / schema 区域可单独覆盖；「自动选择」是把覆盖重置为继承默认，不是按对象数量做启发式。
- 级别是属性级的：降低级别会清掉高于该级别的属性，并清空源码文本。
- 级别不足时，针对执行、生成脚本、刷新等操作给出低级别提示与提升级别建议。
- 刷新分三种：刷新缓存结构、强制刷新（清空缓存从头内省）、刷新选中对象；增量内省只加载上次内省后发生变化的对象。
- 数据源设置中有「编辑过时 DDL 时发出警告」开关，且只有引擎支持过期检查时才可启用。
- 打开源码文件时比较内容哈希，发现数据库版本变化则重新加载；用户有本地修改时保留草稿。
- 源码编辑器顶部提示条文案包括：缓存对象与数据库不一致、数据库已变化但本地也有修改、对象已在数据库删除、源码可能无效。
- 保存前检查对象是否过期，若过期弹出三选一：强制保存、中止并同步（放弃本地修改拉取数据库版本）、取消。

## 3. 功能设计

### 3.0 缓存方案切换

全局桌面设置 `metadata_cache_scheme`（暂定名）取值：

| 值 | 名称 | 行为 |
| --- | --- | --- |
| `legacy`（默认） | 原方案 | 现有行为：15 分钟 stale 判重、后台重查、侧边栏分页（`sidebar_table_page_size`）、按需加载；`sidebar_metadata_cache_only` 开关仍按现有方式工作 |
| `datagrip` | DataGrip 风格内省缓存 | 本文 3.1–3.7 的整套行为：级别、目录、git、漂移提示、手动重新内省、进度、展开即全部对象 |

设置位置：设置 → 导航（与 `sidebar_table_page_size` 同区，或更靠前的「侧边栏缓存方案」分组），用单选 / 下拉选择「原方案 / DataGrip 风格」，并配一段说明文案，解释两种方案差异。

切换行为：

- 切换是一个全局二选一，两套方案不同时生效。所有新逻辑（级别、目录、git、漂移提示、取消分页、进度）都以 `metadata_cache_scheme === "datagrip"` 为门控；原方案路径保持不变。
- 切到 DataGrip 方案时：
  - `sidebar_metadata_cache_only` 与 `sidebar_table_page_size` 设置项隐藏 / 置灰；`sidebar_auto_load_all_tables` 同样可隐藏或保持兼容。
  - 首次启用建议触发一次内省（或提示用户手动「重新内省」），由用户选择项目 / 目录后再开始。
- 切回原方案时：
  - 保留已写入磁盘的目录和 git 仓库（不删除用户文件），停止后续写盘 / 自动提交；侧边栏恢复分页与原有 stale 行为。
- 配置持久化：`DesktopSettings` 新字段（前后端类型、normalize、设置搜索、设置导入导出白名单、云同步设备本地键按需处理）。
- 需要在代码中集中一个判断函数（例如 `isDatagripCacheScheme()`），避免每个调用点散落比较字符串。

### 3.1 内省级别

以下 3.1–3.7 仅适用于 DataGrip 方案（`metadata_cache_scheme === "datagrip"`）。

配置模型：

- 项目默认级别（见 3.2）。
- 连接级覆盖（`ConnectionConfig` 新字段或独立配置表，见待确认问题）。
- 数据库 / schema 级覆盖（沿用区域配置）。
- 「自动选择」= 继承上一级默认，最终回退到级别 3。

级别与 DBX 缓存 / 输出的对应：

| 级别 | 含义 | 使用 / 写入内容 |
| --- | --- | --- |
| 1 仅名称 | 只列对象名 | `schema_cache` 树快照；目录只写 manifest 名称列表，不写 .sql |
| 2 跳过源 | 结构、签名，不取正文 | `object-meta:v1` facet、表 / 视图 DDL（不含 routine 正文）、routine 参数 / 签名；目录写表 / 视图结构与 DDL，routine 只写签名文件或 manifest 条目 |
| 3 所有内容 | 全部 | `object-ddl:v1` + `getObjectSource` / `getTableDisplayDdl`；目录写全部 .sql |

降级：将级别调低时，清除高于该级别的缓存内容（例如从 3 调到 2 清 `object-ddl` 与目录中的 routine 源码），与 DataGrip 的“降级即裁掉高级别内容”一致。

低级别提示：级别 1 / 2 下，涉及源码的操作（打开源码、生成脚本、结构对比等）给出提示，并允许一键提升到所需级别；可作为后续增强。

### 3.1.1 展开即显示全部对象（取消侧边栏分页）

仅 DataGrip 方案下启用（原方案保留现有分页）：

- 设置页「侧边栏分页大小」（`sidebar_table_page_size`，默认 1000）隐藏或置灰，文案说明由内省缓存接管；`sidebarObjectGroupPageSize()` 不再作为树展开的分页上限。
- 连接 / 数据库 / schema / 对象组展开时一次取回该范围全部对象：表 / 视图 / 物化视图 / 过程 / 函数 / 包 / 类型 / 触发器 / 事件 / 序列 / 同义词 / 作业 / 库级索引等。
- 不再生成 `load-more` 节点（`buildLoadMoreNode` 的 13 处调用点按新开关跳过），`loadObjectGroupFirstPage` / `loadTables` / `loadDatabases` / `loadSchemas` 等 loader 走「取全量」分支；已有的 `loadAllObjectGroupChildren` 与 `buildSidebarTableSearchIndex` 的全量翻页遍历可复用。
- 连接级 `sidebar_auto_load_all_tables`（仅对 Tables 组自动加载全部）随之失去意义：新方案下默认全部对象一次取全，该开关可以隐藏或保持兼容。
- 取回的全量对象名写入 `schema_cache` 树快照，后续展开命中缓存，不再重新查询数据库（与 3.5 的「信缓存」语义一致）。
- 搜索（全局 / 组内）不受分页影响；组内搜索仍按现有索引逻辑工作。
- 注意：超大 schema（数万对象）首次展开和首次内省会变慢，因此必须有 3.7 的进度与取消，并依赖增量内省（3.5）减少后续耗时。

### 3.2 项目与目录

项目实体：

- 字段：`id`、`name`、`rootDir`（为空时默认 `data_dir/introspection/<projectId>`）、`connectionIds`、`introspectionLevel`、`gitEnabled`、`gitAutoCommit`、`writeOnOpen`。
- 一个项目 = 一个目录 = 一个 git 仓库；不同项目使用不同目录 / 仓库。
- 连接可归属一个项目；未归属的连接使用默认项目或按连接 id 单独目录。
- 不把 `ConnectionGroup` 复用为项目（它只是视觉分组，会被拖拽 / 云同步改变）。
- 存储：新增 `projects` 表或 `app_state` JSON，避免给 `ConnectionConfig` 加字段带来的大量 Rust 测试字面量改动。

目录布局：

```text
<root>/
  .dbx-introspect.json              # 稳定 manifest：对象身份 -> 路径、内容 hash、级别
  .gitattributes                    # *.sql text eol=lf
  <database>/<schema>/
    tables/<name>.sql
    views/<name>.sql
    materialized_views/<name>.sql
    routines/<name>__<signatureHash>.sql
    packages/<name>.spec.sql
    packages/<name>.body.sql
    types/<name>.spec.sql
    types/<name>.body.sql
    triggers/<name>.sql
    events/<name>.sql
    sequences/<name>.sql
    synonyms/<name>.sql
    jobs/<name>.sql
```

约束：

- 路径段清洗：复用 `sanitize_file_segment`，并处理 Windows 保留名（CON、PRN、COM1…）、大小写不敏感文件系统的重名、非法字符。
- 重载对象：按 `signature` 生成稳定后缀；包 / 类型 spec 与 body 使用不同后缀，避免覆盖。
- manifest 不放时间戳，避免每次刷新都产生无意义 git 变更；对象身份、路径、内容 hash、级别即可。
- 统一 LF，写 `.gitattributes`。
- 原子写：临时文件 + rename；写入串行化。
- 不写连接密码、主机等敏感信息。

### 3.3 打开对象时写盘

- 开关：全局 / 项目级「打开的对象缓存到目录」。
- 钩子点：`loadObjectDdl`、`loadObjectSourceWithRoutineFallback` / `loadEditableObjectSourceForEditor`、`loadObjectMetadataFacet`。
- 写入内容受当前内省级别约束：级别 3 写源码；级别 2 写结构 / 表 DDL；级别 1 只更新 manifest 名字。
- 内容 hash 相同则不写、不产生 git 变更；异步 best-effort，失败不影响 UI 打开对象。
- 目录只作为输出，DBX 不读取目录作为源码来源。

### 3.4 Git 管理

- 实现：优先使用系统 `git` CLI（沿用 `GitDiffScanner` 的方式），启动时检测 `git --version`；没有 git 时禁用 git 功能并提示，其余内省功能照常可用。
- 操作：目录没有 `.git` 时可 `git init`；刷新或保存后若工作区有变化则 `git add -A && git commit`；不自动 push。
- 提交信息包含项目 / 连接、级别、变更对象统计；提交前检查 `user.name` / `user.email`，缺失时明确报错。
- 串行化写操作，避免并发刷新 / 保存导致 `index.lock` 冲突。
- 可选：保存源码成功后自动提交（与手动重新内省后提交分开控制）。

### 3.5 刷新与重新内省

两种语义：

- 刷新（现有）：重载当前节点 / 当前对象缓存，增量或整组重查；`refreshTreeNode`、`refreshObjectSourceTab`、`reloadStructureFromDatabase`、`refreshActiveSource` 均可复用。
- 重新内省 / 强制刷新（新增）：按当前级别清缓存、枚举对象、取源码 / 结构、写目录、更新 manifest、可选 git 提交。

入口：

- 连接右键菜单：「重新内省」；数据库 / schema 右键菜单：「重新内省此范围」（现有「刷新」保留）。
- 工具栏 / 侧边栏刷新按钮仍保持现有刷新语义。

增量策略：

- manifest 记录每个对象的内容 hash 与可用时间戳（Oracle `LAST_DDL_TIME`、SQL Server modify_date；PostgreSQL 无可靠 DDL 时间则退化为全量取源 + hash 比对）。
- 每次重新内省先按 schema 批量查时间戳，只对变化对象重新取源。
- 并发受控（参考 docs collector 的 8，或更保守的 4），支持取消。

### 3.6 源码漂移检测与保存冲突

基线：加载源码 / DDL 时记录规范化内容 hash（LF、去行尾空白），并尽可能记录数据库时间戳。

检查时机：

- 重新打开已打开的源码 tab（现有 `revalidateObjectSourceTab` 入口）。
- tab 激活 / 窗口聚焦（可选，节流）。
- 保存前（`saveObjectSourceTab`）。

界面（沿用 `ContentArea.vue` 中 `ObjectSourceCompileErrors` 的插槽模式）：

- 无本地修改、数据库已变化：提示「数据库中的对象已更新」，按钮【重新加载】【忽略】；可选自动重载并短暂提示。
- 有本地修改、数据库已变化：冲突提示，按钮【用数据库版本覆盖】【保留我的】【查看差异】。
- 对象已在数据库删除：提示并允许关闭或保留。
- 表 / 视图 DDL 查看器（`DdlViewDialog`）同样可显示漂移提示。

保存时：`saveObjectSourceTab` 保存前比对数据库内容 / 时间戳，不一致时弹出三选一：【仍然保存（覆盖）】【取消并同步（丢弃本地修改）】【取消】。该检查对所有对象类型统一生效；Oracle 包保存已有基线保护可复用同一对话框，独立过程 / 函数此前无保护，正好补齐。

设置项：「编辑过时 DDL 时发出警告」，默认开启或关闭待定。

### 3.7 进度显示

内省是长任务（尤其级别 3、首次全量，以及 3.1.1 的「展开即全部对象」首次加载），需要持续可见、可取消的进度。DBX 目前没有全局底部状态栏；最接近的现有位置有三个：

| 方案 | 位置 | 优点 | 缺点 |
| --- | --- | --- | --- |
| A. 复用后台任务 | 顶栏右侧「后台任务」按钮 / 弹出列表（`ExportProgressPopover` + `useExportTracker`） | 已有徽标、进度条、取消、清除、持久化、退出确认；与导出 / 传输统一 | 离侧边栏较远，内省时用户可能正盯着树 |
| B. 侧边栏内联 | 被内省节点的 `node.isLoading` 转圈 + 侧边栏底部一条紧凑进度行（文本 + 进度条 + 取消） | 紧贴操作位置；底部进度行接近 DataGrip 截图里的状态栏样式 | 侧边栏宽度有限；需要新增全局组件 |
| C. 模态进度对话框 | 类似数据库导出 / 数据传输的进度对话框 | 信息最全，可展示对象级日志 | 阻塞操作，内省应在后台跑 |

推荐：**A 作为统一载体 + B 的节点转圈**，可选再加侧边栏底部紧凑进度行。

具体落地：

1. 在 `useExportTracker` 增加任务类型 `introspection`（`BackgroundTaskKind` 扩展），字段：`introspectionPhase`、`introspectionLevel`、`introspectionMode`（full / incremental）、`introspectionCompleted`、`introspectionTotal`、`introspectionCurrent`、`introspectionWarnings`、`introspectionProgressKnown`，并加入 `exportTaskPersistence` 的持久化字段列表。
2. `ExportProgressPopover` 增加该类型的标题、进度计算与当前对象文本，例如：「正在以增量模式对架构 HMCS 进行级别 2 内省」+ 进度条 + 取消按钮（与 DataGrip 截图一致）。
3. 侧边栏：触发内省的节点（连接 / 数据库 / schema）设置 `isLoading`，复用 `TreeItem.vue` 的转圈；可选在 `AppSidebar.vue` 的树区域下方、连接端点行上方增加紧凑进度行（仅在当前侧边栏有内省任务时显示，点击可打开后台任务弹层）。
4. 进度来源：Rust 侧通过 Tauri `Channel<IntrospectionProgress>` 推送（参考 `docs_collect_snapshot_for_export`）；Web 端通过 SSE（`crates/dbx-web` 已有 SSE 基础设施）。进度事件字段：`taskId`、`phase`（enumerating / checking / fetching / writing / git / done）、`mode`、`schema`、`level`、`completed`、`total`、`currentObject`、`warnings`、`cancelled`。
5. 节流：后端每 100–200 ms 或每完成若干对象推送一次；前端进度条在完成前最多 95%，终态再 100%（沿用现有导出进度约定）。
6. 取消：通过 `registerTaskCancelHandler` 注册取消回调，转发到后端取消标志；退出时 `BackgroundTasksClosePromptDialog` 自动覆盖内省任务。

### 3.8 待确认问题

1. 缓存方案配置的默认值：默认保持「原方案」还是默认「DataGrip 风格」？（建议默认原方案，切换后显式启用）
2. 缓存方案配置的位置与名称：设置 → 导航 中叫「侧边栏缓存方案」，还是放在别处？
3. 内省级别配置范围：连接级字段，还是项目默认 + 连接 / 数据库 / schema 覆盖？
4. 「自动选择」按 DataGrip 语义继承默认，还是另加按对象数量的自动降级？
5. 打开时未修改的 tab：自动用数据库版本覆盖并提示，还是一律弹提示让用户选择？
6. 保存时不一致：阻止保存还是允许强制覆盖？「编辑过时 DDL 时警告」默认开关？
7. 漂移比较以内容 hash 为主，还是时间戳优先 + hash 兜底？
8. 进度位置选 A + 节点转圈，还是再加侧边栏底部进度行（B）？
9. git 使用系统 CLI 是否可接受，还是需要内置实现？
10. 项目模型：一个项目一个目录一个仓库是否满足？
11. 切到 DataGrip 方案时是否自动开始一次内省，还是只提示用户手动点「重新内省」？
12. 「侧边栏分页大小」与旧的 `sidebar_metadata_cache_only` 开关在 DataGrip 方案下是隐藏、置灰，还是保留但不生效？
13. 新功能在 `feat/sidebar-metadata-cache-only` 继续，还是新开分支？

## 4. 分阶段实施

### Phase 1：缓存方案开关 + 级别 + 目录 + 手动重新内省 + 进度 + 取消分页（不含 git）

- 全局「缓存方案」设置（`legacy` / `datagrip`）与统一判断函数；设置页 UI、持久化、normalize、设置搜索 / 导入导出；切回原方案时保留磁盘文件并恢复旧行为。
- 项目 / 级别配置模型与存储。
- 目录布局、manifest、原子写、路径清洗。
- 内省规划与执行：枚举对象、按级别取内容、写盘、增量跳过。
- 侧边栏取消分页（仅 DataGrip 方案）：展开即显示全部对象；隐藏 / 停用 `sidebar_table_page_size`，旁路 `load-more` 生成；确认 `sidebar_metadata_cache_only` 开关在 DataGrip 方案下的处理。
- 手动「重新内省」入口（连接 / 数据库 / schema 右键）与进度（后台任务 + 节点转圈）。
- 验证：切换原方案 / DataGrip 方案后行为互不影响；路径清洗 / manifest / 级别过滤单测；Oracle、PostgreSQL、MySQL 手动内省与取消；进度事件顺序与终态；展开大 schema 无分页且命中缓存。

### Phase 2：git + 项目 + 打开对象写盘

- Project 实体与连接归属；默认目录。
- 系统 git：检测、init、add、commit、串行队列、错误提示。
- 刷新后自动提交；保存后可选提交。
- 打开对象写盘开关与 hash 去重。
- 验证：临时仓库提交记录、无 git / 无用户身份降级、LF 与 `.gitattributes` 不产生噪音 diff；原方案下不产生任何目录 / git 副作用。

### Phase 3：漂移提示 + 保存冲突 + 增量优化

- 源码 / DDL 基线 hash 与时间戳。
- 顶部提示条、保存前三选一对话框、设置开关。
- 增量时间戳查询、PostgreSQL 退化路径。
- 验证：模拟数据库端修改、本地修改 / 未修改、对象删除；保存冲突三个分支；Oracle 独立过程 / 函数保护；原方案下保持现有行为。

## 5. 验证与测试要点

- 前端：`vitest` 覆盖缓存方案切换、tracker 新任务类型、进度计算、持久化字段、漂移比较函数、保存冲突对话框状态、无分页加载；原方案回归测试保持通过。
- Rust：`dbx-core` 覆盖 `metadata_cache_scheme` 持久化、路径清洗、manifest 读写、级别过滤、增量计划、git 命令封装（用临时目录）。
- 类型与 lint：`vue-tsc --noEmit`、`oxlint`。
- 手工：原方案下确认分页、15 分钟 stale、`sidebar_metadata_cache_only` 行为不变；DataGrip 方案下 Oracle（包 / 独立过程 / 触发器 / 同义词）、PostgreSQL（无 DDL 时间）、MySQL（视图 / 过程）各执行一次级别 1 / 2 / 3 内省，检查目录结构、manifest、git 提交与取消行为；展开含数千对象的 schema 确认一次显示全部且无「加载更多」。

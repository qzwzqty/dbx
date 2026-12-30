# DBX 内省与源码缓存设计（DataGrip 风格）

状态：草案 v3（2026-12-25 评审确认，设计定稿待实施）  
日期：2026-12-25  
基线分支：`feat/sidebar-metadata-cache-only`（提交 `2631948da` + 设计文档 `58ae557fb`，后续在本分支继续；未推送、未合并）

## 1. 目标与非目标

目标：

1. 提供「缓存方案」配置，在**原来的缓存方案**与 **DataGrip 风格内省缓存方案**之间切换；默认保持原方案；DataGrip 方案即本文后续 3.1–3.8 设计的内容，两套方案不混用。
2. 按级别内省：级别 1 仅名称、级别 2 跳过源、级别 3 所有内容；**只有固定级别，不提供「自动选择」**；连接默认级别为 1（仅名称）。
3. 内省级别按连接配置：在新建 / 修改连接对话框的「高级」页签中设置。
4. 内省得到的对象源码写入目录；**一个连接一个目录、一个 git 仓库**，所有连接目录统一放在可配置的「内省根目录」下（默认在 DBX 数据目录下新建目录，Windows 如 `C:\Users\wangc\.dbx\introspection`）；切换根目录时执行迁移（全局阻塞 loading + 二次确认）。
5. 可选：打开过的对象也写入目录，写入内容受内省级别约束。
6. 可选：用 git 管理连接的内省目录，记录每次源码改动；不引入「项目」实体。
7. 手动「重新内省 / 重新缓存」，与普通「刷新」区分；切到 DataGrip 方案时自动执行首次内省并提示用户。
8. 源码 / DDL 与数据库不一致时提示；打开未修改的 tab 时与 DataGrip 一致自动加载最新内容；保存时不一致**阻止保存，要求先同步最新**。
9. 内省过程有可见进度，可取消；复用现有后台任务机制。
10. DataGrip 方案下，侧边栏「分页大小」设置（`sidebar_table_page_size`）与旧的「侧边栏仅使用本地缓存」开关（`sidebar_metadata_cache_only`）直接隐藏；两者都移入新的「缓存」设置页，切回原方案时恢复显示并继续生效。
11. DataGrip 方案下，展开连接 / 数据库 / schema / 对象组时直接显示该范围内全部对象，不再出现「加载更多」分页。

非目标（本期不做）：

- 两种缓存方案同时作用于同一侧边栏（切换是全局二选一）。
- 「自动选择」内省级别（按对象数量启发式或继承默认都不做）。
- 项目（Project）实体与多连接共享一个仓库。
- 每个连接单独指定任意目录（统一由全局内省根目录派生；需要换路径时切换根目录并迁移）。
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

当前分支已有的「侧边栏仅使用本地缓存」开关（`sidebar_metadata_cache_only`）只是让第 1 层不再按 15 分钟判 stale 并跳过后台重查；它属于「原来的缓存方案」，在 DataGrip 方案下隐藏且不生效。

### 2.2 源码与元数据入口

- 表 / 物化视图：`getTableDisplayDdl`、`getTableDdl`。
- 其他对象：`getObjectSource`，类型为 `ObjectSourceKind`（VIEW、MATERIALIZED_VIEW、PROCEDURE、FUNCTION、TRIGGER、EVENT、SEQUENCE、SYNONYM、JOB、PACKAGE、PACKAGE_BODY、TYPE、TYPE_BODY）。
- 可编辑形式：`buildEditableObjectSource`（例如 Oracle 转成 `CREATE OR REPLACE ...`）。
- 前端缓存：`loadObjectDdl`（`apps/desktop/src/lib/metadata/objectDdlCache.ts`）、`loadObjectMetadataFacet`（`objectMetadataCache.ts`）；源码 tab 走 `loadEditableObjectSourceForEditor` / `loadObjectSourceWithRoutineFallback`（`apps/desktop/src/lib/table/objectSourceLoad.ts`），当前不经过 `objectDdlCache`。
- Rust 核心：`crates/dbx-core/src/schema/mod.rs` 的 `get_object_source_core`、`get_table_display_ddl_core`、`list_objects_core`、`list_tables_core`、`list_schemas_core`。

### 2.3 可复用的既有机制

- 目录同步：`saved_sql_sync_dir` + `sync_saved_sql_directory_blocking`（`src-tauri/src/commands/saved_sql.rs`），含 manifest、sha256、路径清洗、防重名、原子写。
- 批量并发：`crates/dbx-core/src/data/docs/collector.rs` 的 `collect_snapshot_with_concurrency`（`MAX_CONCURRENT_TABLES = 8`）。
- 进度通道：`src-tauri/src/commands/docs.rs` 的 `docs_collect_snapshot_for_export` 使用 `Channel<DocsCollectProgress>`。
- 后台任务：`apps/desktop/src/composables/useExportTracker.ts` + `ExportProgressPopover.vue`，位于顶栏右侧 `exportProgress` 按钮，带活动数徽标、进度条、取消、清除已完成、持久化（`background_tasks`）和退出确认（`BackgroundTasksClosePromptDialog`）。本期内省进度**直接复用这一套**。
- 侧边栏节点加载态：`TreeItem.vue` 在 `node.isLoading` 时显示 `Loader2`。
- 全局阻塞 loading：现有全屏加载遮罩样式可用于根目录迁移期间阻塞整个界面（迁移不是后台任务，必须全局阻塞并阻止其他写盘 / 内省并发）。
- 刷新：`SidebarTreeRuntimeHost.vue` 的 `refresh()` → `connectionStore.refreshTreeNode()`；数据库 / schema 右键菜单已有 `contextMenu.refreshChildren`。
- 全量加载：`loadAllObjectGroupChildren` 与 `buildSidebarTableSearchIndex` 已实现整组 / 整表翻页遍历，可作为「展开即全部对象」的基础；`sidebar_auto_load_all_tables` 仅对 Tables 组自动加载全部，可被新方案取代。
- 分页现状：`sidebarObjectGroupPageSize()` 读取 `sidebar_table_page_size`（默认 1000），13 处 `buildLoadMoreNode` 生成「加载更多」节点；新方案启用后这些分页节点不再生成。
- git：`crates/dbx-sql-schema/src/sql_parser/git.rs` 已用系统 `git` 命令做 diff；`Cargo.lock` 无 `git2` / `gix`。
- 连接对话框：新建 / 修改连接对话框含「连接信息 / 隧道·代理 / 高级」页签，连接行为相关配置在「高级」页签中（图二）。

### 2.4 DataGrip 行为参考

参考本地 DataGrip 2026.3.2（build 263.9005.88）的反编译观察，仅记录行为，不复制代码：

- 内省级别枚举为 `L1` / `L2` / `L3`，另以空值表示「自动选择」。连接有默认级别，数据库 / schema 区域可单独覆盖；「自动选择」是把覆盖重置为继承默认，不是按对象数量做启发式。DBX 本期不采用「自动选择」，只保留固定级别。
- 级别是属性级的：降低级别会清掉高于该级别的属性，并清空源码文本。
- 级别不足时，针对执行、生成脚本、刷新等操作给出低级别提示与提升级别建议。
- 刷新分三种：刷新缓存结构、强制刷新（清空缓存从头内省）、刷新选中对象；增量内省只加载上次内省后发生变化的对象（优先用时间戳判断变化）。
- 数据源设置中有「编辑过时 DDL 时发出警告」开关，且只有引擎支持过期检查时才可启用。
- 打开源码文件时用**内容哈希**（`computeObjectHashCode` 与打开时的 `vf.getObjectHash()`）判断数据库版本是否变化；未修改的打开内容在发现变化后重新加载，用户有本地修改时保留草稿。
- 源码编辑器顶部提示条文案包括：缓存对象与数据库不一致、数据库已变化但本地也有修改、对象已在数据库删除、源码可能无效。
- 保存前检查对象是否过期，若过期弹出三选一：强制保存、中止并同步（放弃本地修改拉取数据库版本）、取消。DBX 本期改为**阻止保存并要求先同步最新**（见 3.6）。
- 数据库级检查有 5 秒节流（`DatabaseOutdatedCheckBuffer`），并受「自动同步」与引擎是否支持过期检查控制。

## 3. 功能设计

### 3.0 缓存方案切换

全局桌面设置 `metadata_cache_scheme`（暂定名）取值：

| 值 | 名称 | 行为 |
| --- | --- | --- |
| `legacy`（默认） | 原方案 | 现有行为：15 分钟 stale 判重、后台重查、侧边栏分页（`sidebar_table_page_size`）、按需加载；`sidebar_metadata_cache_only` 开关仍按现有方式工作 |
| `datagrip` | DataGrip 风格内省缓存 | 本文 3.1–3.8 的整套行为：级别、目录、git、漂移提示、手动重新内省、进度、展开即全部对象 |

设置位置：

- 在设置对话框左侧导航新增一级「缓存」页面（放在「导航」之后或附近，独立于「导航」），包含：
  - 「缓存方案」选择（原方案 / DataGrip 风格）与说明文案。
  - 从「导航」移入的「侧边栏分页大小」与「侧边栏仅使用本地缓存」。
  - 内省根目录配置（见 3.2）。
- 原有「导航」页不再保留分页大小与旧开关这两项。

切换行为：

- 切换是一个全局二选一，两套方案不同时生效。所有新逻辑（级别、目录、git、漂移提示、取消分页、进度）都以 `metadata_cache_scheme === "datagrip"` 为门控；原方案路径保持不变。
- **切换缓存方案需要二次确认**：在设置页选择另一种方案后弹出确认对话框，说明影响（会隐藏 / 显示哪些设置、是否开始内省、目录与 git 行为）后才真正切换；取消则保持原方案。
- 切到 DataGrip 方案并确认后：
  - **自动开始一次内省**，但先提示用户（提示条 / 通知 + 后台任务进度），让用户知道正在内省哪些连接、使用什么级别；用户可在进度中取消。
  - `sidebar_table_page_size`、`sidebar_metadata_cache_only` 设置项隐藏（不是置灰）；`sidebar_auto_load_all_tables` 可隐藏或保持兼容。
- 切回原方案并确认后：
  - 保留已写入磁盘的目录和 git 仓库（不删除用户文件），停止后续写盘 / 自动提交；侧边栏恢复分页与原有 stale 行为。
  - 分页大小与 `sidebar_metadata_cache_only` 重新显示并生效。
- 配置持久化：`DesktopSettings` 新字段（前后端类型、normalize、设置搜索、设置导入导出白名单、云同步设备本地键按需处理）。
- 需要在代码中集中一个判断函数（例如 `isDatagripCacheScheme()`），避免每个调用点散落比较字符串。

### 3.1 内省级别

以下 3.1–3.8 仅适用于 DataGrip 方案（`metadata_cache_scheme === "datagrip"`）。

配置模型：

- **仅连接级配置**：在新建连接 / 修改连接对话框的「高级」页签中增加「内省级别」选择（与图二「连接行为」同区或紧随其后）。
- 可选值只有固定的三档：级别 1 仅名称、级别 2 跳过源、级别 3 所有内容；**不提供「自动选择」**。
- **连接默认级别为 1（仅名称）**；需要内省 / 缓存源码时在连接配置里改为级别 2 或 3。
- 本期不做数据库 / schema / 项目级覆盖；后续若需要再在连接级之下扩展。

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

- 设置页「侧边栏分页大小」（`sidebar_table_page_size`，默认 1000）移入「缓存」页并在 DataGrip 方案下隐藏；`sidebarObjectGroupPageSize()` 不再作为树展开的分页上限。
- 连接 / 数据库 / schema / 对象组展开时一次取回该范围全部对象：表 / 视图 / 物化视图 / 过程 / 函数 / 包 / 类型 / 触发器 / 事件 / 序列 / 同义词 / 作业 / 库级索引等。
- 不再生成 `load-more` 节点（`buildLoadMoreNode` 的 13 处调用点按新开关跳过），`loadObjectGroupFirstPage` / `loadTables` / `loadDatabases` / `loadSchemas` 等 loader 走「取全量」分支；已有的 `loadAllObjectGroupChildren` 与 `buildSidebarTableSearchIndex` 的全量翻页遍历可复用。
- 连接级 `sidebar_auto_load_all_tables`（仅对 Tables 组自动加载全部）随之失去意义：新方案下默认全部对象一次取全，该开关可以隐藏或保持兼容。
- 取回的全量对象名写入 `schema_cache` 树快照，后续展开命中缓存，不再重新查询数据库（与 3.5 的「信缓存」语义一致）。
- 搜索（全局 / 组内）不受分页影响；组内搜索仍按现有索引逻辑工作。
- 注意：超大 schema（数万对象）首次展开和首次内省会变慢，因此必须有 3.7 的进度与取消，并依赖增量内省（3.5）减少后续耗时。

### 3.2 内省根目录、连接目录与仓库

**一个连接 = 一个目录 = 一个 git 仓库**；不引入 Project 实体。

全局内省根目录：

- 全局设置 `introspection_root_dir`（在设置 → 缓存页配置）。
- 默认值：DBX 数据目录下的新目录 `<data_dir>/introspection`（本机 Windows 即 `C:\Users\wangc\.dbx\introspection`）。首次启用 DataGrip 方案或需要写入时自动创建。
- 所有连接的内省目录和 git 仓库都在此根目录下新建，不再让每个连接任意填路径。

每个连接目录：

- 由全局根目录派生：`<introspection_root_dir>/<connectionId>/`（使用稳定连接 ID 命名，连接重命名不会改变目录路径或使缓存失效；连接名记录在 manifest / git 提交信息中。旧 `<连接名清洗>-<connectionId 前 8 位>` 目录在首次访问时自动迁移重命名为连接 ID 目录）。
- 连接级配置字段：
  - `introspectionLevel`：1 / 2 / 3，默认 1（级别 1 时目录只维护 manifest 名称列表）。
  - `gitEnabled` / `gitAutoCommit`：是否为该连接目录启用 git、是否自动提交。
  - `writeOnOpen`：打开对象时是否写入目录（见 3.3）。
  - 不再需要连接级 `introspectionDir`；目录由全局根目录 + 连接标识唯一确定。
- 同一连接下的多个数据库 / schema 放在该连接目录中；不同连接天然是不同目录 / 仓库，避免所有数据库混进一个仓库。

切换根目录与迁移：

- 用户可在设置 → 缓存页修改内省根目录；点击应用后先弹**二次确认**对话框：显示旧目录、新目录、将迁移的连接目录 / 仓库数量与占用大小、迁移期间界面会阻塞。
- 确认后执行迁移并显示**全局阻塞 loading**（全屏遮罩 / 不可交互，阻止内省、保存、侧边栏加载等并发操作）：
  - 迁移前先取消并等待所有运行中的后台内省任务结束、排空各连接的写队列（见 3.8）；期间新的打开对象写盘请求不写旧目录，排队到迁移完成后按新根目录写入或直接丢弃。
  - 新根目录不得是旧根目录的子目录或反之；目标已存在同名连接目录且冲突时先中止并提示，不覆盖。
  - 逐个移动连接目录（包含 `.git` 与 manifest）；同卷优先 rename，跨卷复制后校验再删除源目录；git 仓库随目录移动，不重新 init。
  - 全部成功后更新 `introspection_root_dir` 与派生路径；任一步失败则回滚已移动目录并保留旧设置，报告失败原因。
  - 迁移不是后台任务，不进入 `ExportProgressPopover`；期间进度用全局阻塞 loading 上的阶段文字（准备 / 迁移目录 x/y / 完成）。
- 迁移只动 DBX 自己创建的连接目录，不删除新根目录中无关文件；原方案下不允许修改根目录（或仅保存设置，待切到 DataGrip 方案时生效，避免 legacy 无目录时产生副作用）。

目录布局（以连接目录为根）：

```text
<connection-root>/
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
- 原子写：临时文件 + rename；所有目录 / manifest / git 写入都经过 3.8 的连接级写协调器串行执行。
- 不写连接密码、主机等敏感信息。

### 3.3 打开对象时写盘

- 开关：连接级「打开的对象缓存到目录」开关（默认开启，可关闭）。
- 钩子点：`loadObjectDdl`、`loadObjectSourceWithRoutineFallback` / `loadEditableObjectSourceForEditor`、`loadObjectMetadataFacet`。
- 写入内容受当前连接的内省级别约束：级别 3 写源码；级别 2 写结构 / 表 DDL；级别 1 只更新 manifest 名字。
- 内容 hash 相同则不写、不产生 git 变更；异步 best-effort，失败不影响 UI 打开对象。
- 写盘不直接操作目录：请求进入 3.8 的连接级写协调器，与后台内省写入串行、按对象去重，并在冲突时保证较旧内容不覆盖较新内容。
- 目录只作为输出，DBX 不读取目录作为源码来源。

### 3.4 Git 管理

- 实现：**只用系统 `git` CLI**（沿用 `GitDiffScanner` 的方式），不内置 git 库；启动 / 启用时检测 `git --version`，没有 git 时禁用 git 功能并提示，其余内省功能照常可用。
- 目录：git 仓库即 3.2 中的连接目录，位于全局内省根目录下；切换根目录迁移时整个目录（含 `.git`）一起移动。
- 操作：目录没有 `.git` 时可 `git init`；刷新或保存后若工作区有变化则 `git add -A && git commit`；不自动 push。
- 提交信息包含连接名、级别、变更对象统计等；提交前检查 `user.name` / `user.email`，缺失时明确报错。
- 串行化写操作：所有写入与 git 操作共用 3.8 的连接级写协调器，避免并发刷新 / 打开写盘 / 内省导致 `index.lock` 冲突或提交半成品。
- 可选：保存源码成功后自动提交（与手动重新内省后提交分开控制）。

### 3.5 刷新与重新内省

两种语义：

- 刷新（现有）：重载当前节点 / 当前对象缓存，增量或整组重查；`refreshTreeNode`、`refreshObjectSourceTab`、`reloadStructureFromDatabase`、`refreshActiveSource` 均可复用。
- 重新内省 / 强制刷新（新增）：按当前连接级别清缓存、枚举对象、取源码 / 结构、写目录、更新 manifest、可选 git 提交。

入口：

- 连接右键菜单：「重新内省」；数据库 / schema 右键菜单：「重新内省此范围」（现有「刷新」保留）。
- 工具栏 / 侧边栏刷新按钮仍保持现有刷新语义。

增量策略：

- manifest 记录每个对象的内容 hash 与可用时间戳（Oracle `LAST_DDL_TIME`、SQL Server modify_date；PostgreSQL 无可靠 DDL 时间则退化为全量取源 + hash 比对）。
- 每次重新内省先按 schema 批量查时间戳，只对变化对象重新取源（时间戳仅作预筛选；内容是否真正变化以规范化 hash 为准）。
- 并发受控（参考 docs collector 的 8，或更保守的 4），支持取消。

### 3.6 源码漂移检测与保存冲突

比较依据：

- **内容 hash 为主，时间戳只做增量预筛选 / 兜底**（已确认）：DataGrip 编辑器层也比较内容 hash，而不是只信时间戳；hash 比较前做统一规范化（LF、去行尾空白）。
- 基线：加载源码 / DDL 时记录规范化内容 hash（LF、去行尾空白），并尽可能记录数据库时间戳。

检查时机：

- 重新打开已打开的源码 tab（现有 `revalidateObjectSourceTab` 入口）。
- tab 激活 / 窗口聚焦（可选，节流）。
- 保存前（`saveObjectSourceTab`）。

界面（沿用 `ContentArea.vue` 中 `ObjectSourceCompileErrors` 的插槽模式，与 DataGrip 保持一致）：

- 打开 / 重新打开源码 tab 时发现数据库版本变化（hash 不一致）：
  - **未修改的 tab**：自动加载数据库最新内容并给出提示（顶部提示条 / 短暂通知，DataGrip 行为）；不打断用户当前操作。
  - **有本地修改的 tab**：保留本地草稿，显示冲突提示：「数据库中的对象已更新，且本地有修改」，按钮【用数据库版本覆盖】【保留我的】【查看差异】。
- 对象已在数据库删除：提示并允许关闭或保留。
- 表 / 视图 DDL 查看器（`DdlViewDialog`）同样可显示漂移提示。

保存时：

- 保存前比对数据库内容 / 时间戳，不一致时**阻止保存**，提示「数据库中的对象已变更，请先同步最新版本后再保存」，提供【同步最新】【取消】；**不提供强制覆盖保存**。
- 选择【同步最新】后加载数据库最新内容到编辑器（覆盖本地修改，需在确认文案中说明），之后用户重新编辑并保存。
- 该检查对所有对象类型统一生效；Oracle 包保存已有基线保护可复用同一流程，独立过程 / 函数此前无保护，正好补齐。

设置项：「编辑过时 DDL 时发出警告」，默认开启。

### 3.7 进度显示

**决定：选 A，复用现有后台任务机制**，不新增侧边栏底部进度行或独立模态框。

落地：

1. 在 `useExportTracker` 增加任务类型 `introspection`（`BackgroundTaskKind` 扩展），字段：`introspectionPhase`、`introspectionLevel`、`introspectionMode`（full / incremental）、`introspectionCompleted`、`introspectionTotal`、`introspectionCurrent`、`introspectionWarnings`、`introspectionProgressKnown`，并加入 `exportTaskPersistence` 的持久化字段列表。
2. `ExportProgressPopover` 增加该类型的标题、进度计算与当前对象文本，例如：「正在以增量模式对架构 HMCS 进行级别 2 内省」+ 进度条 + 取消按钮（与 DataGrip 截图一致）。
3. 侧边栏：触发内省的节点（连接 / 数据库 / schema）设置 `isLoading`，复用 `TreeItem.vue` 的转圈；不新增侧边栏底部进度行。
4. 进度来源：Rust 侧通过 Tauri `Channel<IntrospectionProgress>` 推送（参考 `docs_collect_snapshot_for_export`）；Web 端通过 SSE（`crates/dbx-web` 已有 SSE 基础设施）。进度事件字段：`taskId`、`phase`（enumerating / checking / fetching / writing / git / done）、`mode`、`schema`、`level`、`completed`、`total`、`currentObject`、`warnings`、`cancelled`。
5. 节流：后端每 100–200 ms 或每完成若干对象推送一次；前端进度条在完成前最多 95%，终态再 100%（沿用现有导出进度约定）。
6. 取消：通过 `registerTaskCancelHandler` 注册取消回调，转发到后端取消标志；退出时 `BackgroundTasksClosePromptDialog` 自动覆盖内省任务。
7. 切换到 DataGrip 方案自动触发的首次内省，同样作为该后台任务运行，并在启动时给出提示（通知 / 顶部提示 / 打开后台任务列表可选）。

### 3.8 后台内省与打开对象写盘的并发一致性

后台内省（连接 / 数据库 / schema 级重新内省、切换到 DataGrip 方案时触发的首次内省、手动刷新带来的写入）与用户打开 DDL / 存储过程 / 源码触发的「打开对象写盘」（3.3）会同时写同一连接目录、manifest、git 仓库和对象缓存，必须按统一规则协调。

需要处理的冲突场景：

1. **同一对象被两边同时写**：内省与打开写盘各自从数据库取源；若期间对象发生变化，较早开始的内省可能较晚完成，把旧内容覆盖到打开时读到的新内容上；或两边同时写同一路径，产生半截文件、manifest hash 与文件内容不一致。
2. **manifest 读-改-写竞争**：两边各自读 manifest 再写回，后写者覆盖先写者刚更新的条目。
3. **内省收尾清理（prune）误删**：内省在枚举后、清理前，用户新打开并写出一个对象文件（尤其是枚举之后新建的对象），清理“数据库中已不存在的文件”时把它删掉。
4. **git 操作交叉**：一边正在写文件，另一边执行 `git add / commit`，提交半成品；或两边同时执行 git 导致 `index.lock` 失败、提交历史混乱。
5. **取消、切换方案、调低级别、根目录迁移与写盘交叉**：迁移目录时仍有写入任务在跑；调低级别先清高级别文件，随后打开写盘又把高级别内容写回来。
6. **SQLite 对象缓存覆盖**：较早开始的内省较晚写入 `object-ddl:v1` / `object-meta:v1`，覆盖打开对象时刚写入的较新内容。

处理规则：

- **连接级单写者写协调器**：每个连接维护一个 Rust 侧写协调器（actor / 互斥队列）。所有对内省目录、`.dbx-introspect.json`、git 索引与 SQLite 对象缓存的修改都必须经过它串行执行；前端不直接写目录。单次对象写入是原子步骤：临时文件 + rename 写 `.sql` → 更新 manifest 条目（同目录临时文件 + rename）→ 记入待提交集合；写完文件才更新 manifest，git 只提交已落盘的最终状态。
- **对象身份与同对象去重**：对象以稳定身份（连接 + database + schema + kind + name + signature hash）为 key。写入前在协调器内比对 manifest 现有记录的规范化内容 hash：相同则直接跳过（不写文件、不触发 git）；不同则进入冲突判定。这样绝大多数“同时打开 / 同时内省同一对象”因内容相同而合并为一次写入。
- **冲突判定不允许旧内容覆盖新内容**：内省与打开写盘各自在取源时记录数据库时间戳（Oracle `LAST_DDL_TIME`、SQL Server `modify_date` 等，没有则用取源序号）和操作序号。写入时若目标已有记录且其时间戳 / 序号更新，丢弃本次较旧结果，仅保留较新内容；时间戳不可比较时，后取源完成的打开写盘优先（用户正看到的内容）；内省结果到达时若目标已被打开写盘更新，则跳过覆盖（内容 hash 相同则视为已满足）。
- **同对象单飞（可选优化）**：协调器记录正在处理中的对象 key；打开写盘遇到内省正在取 / 写的同一对象时，可等待该对象落盘后按 hash / 时间戳规则决定是否再写，避免重复取源和并发写同一路径。
- **manifest 只在协调器内读改写**：禁止协调器之外读 manifest 后写回；每次对象写入作为一个微事务（文件 → manifest → 待提交集合），保证 manifest 与文件不出现半更新；启动时可做一次 manifest 与磁盘 hash 对账修复。
- **清理（prune）安全**：不按目录 glob 删除。内省开始时记录旧 manifest 的 key 集合；结束时只删除「旧 manifest 存在、本次枚举确认不存在、且磁盘文件 hash 仍等于旧 manifest 记录」的 DBX 管理文件。内省期间由打开写盘新增 / 更新的条目、未知文件、外部改过的文件一律不删、不覆盖。
- **git 串行与提交边界**：所有 git 命令（init / add / commit / status）都在同一连接写协调器内执行并持有仓库锁；提交只发生在一次原子写入完成之后、无其他写事务进行时。内省结束时（或按 schema / 批次）提交一次；打开写盘触发的自动提交做短暂合并（例如 1–2 秒 debounce 或攒批），避免每次打开产生一个提交；`index.lock` 冲突时在队列内等待重试，不并发执行 git；提交前检查 diff，无变化不提交。
- **取消与级别变更**：取消内省只在对象之间生效，当前对象写事务必须完整落盘或回滚并清掉临时文件后才结束。调低级别时先取消 / 等待进行中的内省，再清理高于新级别的文件与缓存；期间阻止或排队新的打开写盘写入高级别内容。
- **全局操作（切换方案 / 根目录迁移）**：先取消所有后台内省任务并等待各连接写协调器空闲（drain），再进入全局阻塞 loading 执行迁移；迁移期间打开对象仍可读取查看，但写盘请求不写旧目录，排队到迁移完成后按新根目录写入或直接丢弃（best-effort），不阻塞 UI 读取。
- **错误处理**：单个对象写入失败只记入内省任务 warnings，不中断整个内省，协调器保持串行；git 失败（无 git / 无用户身份 / 锁冲突重试耗尽）按 3.4 提示，不回滚已写文件，任务结束时给出警告。

### 3.9 评审结论（全部确认）

| # | 问题 | 结论 |
| --- | --- | --- |
| 1 | 缓存方案默认值 | 默认「原方案」（`legacy`），用户主动切换才启用 DataGrip 方案。 |
| 2 | 缓存方案配置位置 | 设置左侧导航新增独立的「缓存」配置页（图一），不放在「导航」。 |
| 3 | 内省级别配置范围 | 每个连接配置：新建 / 修改连接对话框「高级」页签（图二）增加内省级别配置。 |
| 4 | 「自动选择」 | 去掉自动选择，只能选固定级别 1 / 2 / 3。 |
| 5 | 打开时未修改的 tab | 与 DataGrip 保持一致：hash 发现数据库版本变化时，未修改的 tab 自动加载最新内容并提示；有本地修改的 tab 保留草稿并显示冲突提示。 |
| 6 | 保存时不一致 | 阻止保存，要求用户先同步最新；不提供强制覆盖保存。 |
| 7 | 漂移比较依据 | 内容 hash 为主，时间戳只做增量预筛选 / 兜底。 |
| 8 | 进度位置 | 选 A：复用现有后台任务（`useExportTracker` + `ExportProgressPopover`）+ 节点转圈，不加侧边栏底部进度行。 |
| 9 | git 实现 | 只用系统 `git` CLI；目录统一在设置 → 缓存页配置的内省根目录下。 |
| 10 | 项目模型 / 仓库粒度 | 一个连接一个目录一个 git 仓库，取消 Project 实体；全局配置内省根目录，默认在 `C:\Users\wangc\.dbx` 下新建目录（`<data_dir>/introspection`），所有连接仓库都在此目录下新建；允许切换根目录，切换后 DBX 迁移（全局阻塞 loading + 二次确认）。 |
| 11 | 切换方案时内省 | 切到 DataGrip 方案后自动执行内省，但需要提示用户；切换缓存方案需要二次确认。 |
| 12 | 分页大小与旧开关 | DataGrip 方案下直接隐藏；两个配置项都移到新的「缓存」设置页；原方案下显示并生效。 |
| 13 | 使用哪个分支 | 在当前分支 `feat/sidebar-metadata-cache-only` 继续。 |

补充确认：

- 连接默认内省级别为 **1（仅名称）**。
- `feat/sidebar-metadata-cache-only` 当前内容：`2631948da` 新增 `sidebar_metadata_cache_only`（11 个文件，+113/−11，含前端开关 / 持久化 / 后端 30 天有效期）+ `58ae557fb` 设计文档；从此分支继续，不新开分支。

## 4. 分阶段实施

### Phase 1：缓存方案开关 + 连接级内省级别 + 根目录 / 目录 + 手动重新内省 + 进度 + 取消分页（不含 git）

- 设置左侧导航新增「缓存」页面：缓存方案（默认 `legacy`）、切换二次确认、内省根目录配置与切换迁移（二次确认 + 全局阻塞 loading）、移到该页的 `sidebar_table_page_size` 与 `sidebar_metadata_cache_only`（DataGrip 方案下隐藏）；统一判断函数 `isDatagripCacheScheme()`。
- 切到 DataGrip 方案并确认后，自动触发首次内省并在进度 / 提示中告知用户；切回原方案时保留磁盘文件并恢复旧行为。
- 连接对话框「高级」页签增加固定内省级别（1 / 2 / 3，无自动选择，默认 1）、打开对象写盘开关等连接级配置；持久化。
- 全局根目录默认值 `<data_dir>/introspection` 与连接目录派生、路径清洗、manifest、原子写。
- 连接级写协调器（3.8）：单写者队列、manifest 微事务、prune 安全规则、对象缓存写入串行化。
- 根目录切换迁移：冲突预检、同卷 / 跨卷移动、失败回滚、全局阻塞 loading。
- 内省规划与执行：枚举对象、按级别取内容、写盘、增量跳过。
- 侧边栏取消分页（仅 DataGrip 方案）：展开即显示全部对象；`sidebar_table_page_size` 隐藏；旁路 `load-more` 生成；确认 `sidebar_metadata_cache_only` 开关在 DataGrip 方案下隐藏且不生效。
- 手动「重新内省」入口（连接 / 数据库 / schema 右键）与进度（后台任务 `introspection` 任务类型 + 节点转圈，复用 `ExportProgressPopover`）。
- 验证：切换原方案 / DataGrip 方案后行为互不影响、切换取消不改变方案；根目录切换迁移（含失败回滚、阻塞、二次确认）；写协调器串行 / manifest 无损 / prune 不删新文件测试；路径清洗 / manifest / 级别过滤单测；Oracle、PostgreSQL、MySQL 手动内省与取消；进度事件顺序与终态；展开大 schema 无分页且命中缓存。

### Phase 2：git（连接目录）+ 打开对象写盘

- 连接级 git 开关与自动提交开关；系统 git 检测、init、add、commit、错误提示；不自动 push。
- 刷新后自动提交；保存后可选提交。
- 打开对象写盘开关与 hash 去重；接入 3.8 写协调器：与后台内省同对象去重、较旧结果不覆盖较新内容、自动提交 debounce / 攒批。
- 验证：临时仓库提交记录、无 git / 无用户身份降级、LF 与 `.gitattributes` 不产生噪音 diff；根目录迁移后 git 仓库仍可用、历史保留；原方案下不产生任何目录 / git 副作用；并发测试：内省中打开同一 / 不同对象、更新时间戳或 hash 冲突、内省 prune 不删打开写出的文件、git 提交不含半成品 / 无 index.lock 并发失败。

### Phase 3：漂移提示 + 保存阻止 + 增量优化

- 源码 / DDL 基线 hash（规范化）与时间戳。
- 顶部提示条（未修改自动重载、有本地修改保留草稿并提示）、保存时不一致阻止保存并要求同步最新、设置开关。
- 增量时间戳查询、PostgreSQL 退化路径。
- 验证：模拟数据库端修改、本地修改 / 未修改、对象删除；未修改 tab 自动重载 + 提示；保存被阻止与同步后保存两个分支；Oracle 独立过程 / 函数保护；原方案下保持现有行为。

## 5. 验证与测试要点

- 前端：`vitest` 覆盖缓存方案切换（含二次确认、默认原方案）、根目录切换二次确认与阻塞态、tracker 新任务类型、进度计算、持久化字段、漂移比较函数（hash 主路径）、未修改 tab 自动重载、保存阻止状态、无分页加载、连接对话框内省级别字段（默认 1）、新「缓存」设置页与旧设置隐藏；原方案回归测试保持通过。
- Rust：`dbx-core` 覆盖 `metadata_cache_scheme` 持久化、连接级内省级别（默认 1）与开关持久化、内省根目录配置与迁移（含冲突 / 回滚）、路径清洗、manifest 读写、级别过滤、增量计划、git 命令封装（用临时目录）；以及 3.8 写协调器并发测试：崩溃 / 重试下的 manifest 一致性、同一对象并发写去重、旧时间戳 / 旧取源结果不覆盖新内容、prune 不删内省期间新增文件、取消与迁移时排空写队列、git 提交不交叉。
- 类型与 lint：`vue-tsc --noEmit`、`oxlint`。
- 手工：原方案下确认分页、15 分钟 stale、`sidebar_metadata_cache_only` 行为不变，且「缓存」页显示两项旧设置；DataGrip 方案下两项旧设置隐藏，Oracle（包 / 独立过程 / 触发器 / 同义词）、PostgreSQL（无 DDL 时间）、MySQL（视图 / 过程）各执行一次级别 1 / 2 / 3 内省，检查目录结构、manifest、git 提交与取消行为；展开含数千对象的 schema 确认一次显示全部且无「加载更多」；切换方案确认出现二次确认，切换后自动内省并提示，切回后文件保留；修改内省根目录确认出现二次确认并全局阻塞迁移，迁移后 git 仓库可用。

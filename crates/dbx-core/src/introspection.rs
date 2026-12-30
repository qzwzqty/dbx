use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Mutex as AsyncMutex, RwLock};

use crate::connection::AppState;
use crate::introspection_git;
use crate::models::connection::{ConnectionConfig, DatabaseType, JdbcDialectHint};
use crate::schema;
use crate::storage::{ConnectionIntrospectionSettings, METADATA_CACHE_SCHEME_DATAGRIP};
use crate::types::{ObjectInfo, ObjectSourceKind};

const DEFAULT_ROOT_DIR_NAME: &str = "introspection";
const MANIFEST_FILE_NAME: &str = ".dbx-introspect.json";
const MANIFEST_VERSION: u32 = 1;
const MAX_SOURCE_SEGMENT_LEN: usize = 120;

static RUN_COORDINATOR: OnceLock<RwLock<()>> = OnceLock::new();
static CONNECTION_LOCKS: OnceLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
static TASK_CANCEL_FLAGS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn coordinator() -> &'static RwLock<()> {
    RUN_COORDINATOR.get_or_init(|| RwLock::new(()))
}

fn connection_lock(connection_id: &str) -> Arc<AsyncMutex<()>> {
    let locks = CONNECTION_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = locks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.entry(connection_id.to_string()).or_insert_with(|| Arc::new(AsyncMutex::new(()))).clone()
}

struct PendingGitCommit {
    generation: u64,
    count: usize,
    handle: Option<tokio::task::JoinHandle<()>>,
}

static PENDING_GIT_COMMITS: OnceLock<Mutex<HashMap<String, PendingGitCommit>>> = OnceLock::new();
static NEXT_GIT_GENERATION: AtomicU64 = AtomicU64::new(1);

fn pending_git_commits() -> &'static Mutex<HashMap<String, PendingGitCommit>> {
    PENDING_GIT_COMMITS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cancel_pending_git_commit(connection_id: &str) {
    let removed = pending_git_commits().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(connection_id);
    if let Some(mut pending) = removed {
        if let Some(handle) = pending.handle.take() {
            handle.abort();
        }
    }
}

fn cancel_all_pending_git_commits() {
    let removed: Vec<PendingGitCommit> = pending_git_commits()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .drain()
        .map(|(_, pending)| pending)
        .collect();
    for mut pending in removed {
        if let Some(handle) = pending.handle.take() {
            handle.abort();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ObjectWriteOrigin {
    Introspection,
    Open,
}

#[derive(Clone, Copy)]
struct ObjectWriteStamp {
    observed_at_ms: i64,
    origin: ObjectWriteOrigin,
}

static OBJECT_WRITE_STAMPS: OnceLock<Mutex<HashMap<String, ObjectWriteStamp>>> = OnceLock::new();

fn object_write_stamps() -> &'static Mutex<HashMap<String, ObjectWriteStamp>> {
    OBJECT_WRITE_STAMPS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn write_stamp_key(connection_id: &str, object_key: &str) -> String {
    format!("{connection_id}\u{1f}{object_key}")
}

fn now_epoch_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as i64).unwrap_or(0)
}

/// Rejects a source fetched earlier than the copy already written for the same
/// object. On equal observation times an open write wins over introspection
/// (the user is looking at it); introspection never overwrites an open write
/// at the same millisecond.
fn accept_object_write(connection_id: &str, object_key: &str, observed_at_ms: i64, origin: ObjectWriteOrigin) -> bool {
    let key = write_stamp_key(connection_id, object_key);
    let stamps = object_write_stamps().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match stamps.get(&key) {
        None => true,
        Some(existing) if observed_at_ms <= 0 => existing.observed_at_ms <= 0,
        Some(existing) if observed_at_ms > existing.observed_at_ms => true,
        Some(existing) if observed_at_ms < existing.observed_at_ms => false,
        Some(existing) => origin == ObjectWriteOrigin::Open && existing.origin != ObjectWriteOrigin::Open,
    }
}

fn record_object_write(connection_id: &str, object_key: &str, observed_at_ms: i64, origin: ObjectWriteOrigin) {
    let key = write_stamp_key(connection_id, object_key);
    object_write_stamps()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key, ObjectWriteStamp { observed_at_ms, origin });
}

static INFLIGHT_OBJECTS: OnceLock<Mutex<HashMap<String, watch::Sender<bool>>>> = OnceLock::new();

fn inflight_objects() -> &'static Mutex<HashMap<String, watch::Sender<bool>>> {
    INFLIGHT_OBJECTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Marks an object as being fetched/written by the connection coordinator so
/// concurrent write-on-open requests for the same key wait for that object
/// instead of racing it.
struct InflightObjectGuard {
    key: String,
}

impl Drop for InflightObjectGuard {
    fn drop(&mut self) {
        let sender = inflight_objects().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&self.key);
        if let Some(sender) = sender {
            let _ = sender.send(true);
        }
    }
}

fn begin_inflight_object(connection_id: &str, object_key: &str) -> InflightObjectGuard {
    let key = write_stamp_key(connection_id, object_key);
    let (sender, _receiver) = watch::channel(false);
    inflight_objects().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(key.clone(), sender);
    InflightObjectGuard { key }
}

/// Waits until the object currently being processed (if any) finishes. The
/// caller then re-checks its observation stamp before deciding whether to write.
async fn wait_for_inflight_object(connection_id: &str, object_key: &str) {
    let key = write_stamp_key(connection_id, object_key);
    loop {
        let mut receiver = {
            let objects = inflight_objects().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            match objects.get(&key) {
                Some(sender) => sender.subscribe(),
                None => return,
            }
        };
        if receiver.changed().await.is_err() {
            continue;
        }
    }
}

static GIT_AUTO_COMMIT_ERRORS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn git_auto_commit_errors() -> &'static Mutex<HashMap<String, String>> {
    GIT_AUTO_COMMIT_ERRORS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn record_git_auto_commit_error(connection_id: &str, error: String) {
    log::warn!("[introspection] git auto-commit failed for {connection_id}: {error}");
    git_auto_commit_errors()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(connection_id.to_string(), error);
}

/// Returns and clears the most recent debounced auto-commit failure for the
/// connection so the UI can surface it once.
pub fn take_git_auto_commit_error(connection_id: &str) -> Option<String> {
    git_auto_commit_errors().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(connection_id)
}

/// Coalesces write-on-open cache updates into one git commit per connection.
fn schedule_git_auto_commit(connection_id: &str, connection_dir: &Path, connection_name: &str) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let generation = NEXT_GIT_GENERATION.fetch_add(1, Ordering::Relaxed);
    let count = {
        let mut map = pending_git_commits().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry =
            map.entry(connection_id.to_string()).or_insert(PendingGitCommit { generation, count: 0, handle: None });
        if let Some(handle) = entry.handle.take() {
            handle.abort();
        }
        entry.generation = generation;
        entry.count += 1;
        entry.count
    };
    let map_key = connection_id.to_string();
    let connection_id = map_key.clone();
    let connection_name = connection_name.to_string();
    let directory = connection_dir.to_path_buf();
    let lock = connection_lock(&connection_id);
    let handle = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let _connection_guard = lock.lock_owned().await;
        let _global_guard = coordinator().read().await;
        let still_current = {
            let mut map = pending_git_commits().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            match map.get(&connection_id) {
                Some(pending) if pending.generation == generation => {
                    map.remove(&connection_id);
                    true
                }
                _ => false,
            }
        };
        if !still_current {
            return;
        }
        let message =
            format!("cache: update {} object{} for {}", count, if count == 1 { "" } else { "s" }, connection_name);
        match tokio::task::spawn_blocking(move || introspection_git::commit(&directory, &message)).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => record_git_auto_commit_error(&connection_id, error),
            Err(error) => record_git_auto_commit_error(&connection_id, format!("git auto-commit task failed: {error}")),
        }
    });
    let mut map = pending_git_commits().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(entry) = map.get_mut(&map_key) {
        if entry.generation == generation {
            entry.handle = Some(handle);
        }
    }
}

fn cancel_registry() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    TASK_CANCEL_FLAGS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Registers a cancellable introspection run and returns its cancel flag.
pub fn register_introspection_task(task_id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    cancel_registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(task_id.to_string(), flag.clone());
    flag
}

pub fn cancel_introspection_task(task_id: &str) -> bool {
    let registry = cancel_registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(flag) = registry.get(task_id) {
        flag.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

/// Requests cancellation of every running introspection before a global write
/// operation (such as moving the cache root) drains the coordinator lock.
pub fn cancel_all_introspection_tasks() {
    let flags: Vec<Arc<AtomicBool>> =
        cancel_registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).values().cloned().collect();
    for flag in flags {
        flag.store(true, Ordering::SeqCst);
    }
}

pub fn unregister_introspection_task(task_id: &str) {
    cancel_registry().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(task_id);
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntrospectionProgress {
    pub task_id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub phase: String,
    pub mode: String,
    pub level: u8,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub completed: usize,
    pub total: usize,
    pub current_object: Option<String>,
    pub warnings: Vec<String>,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntrospectionRunResult {
    pub connection_id: String,
    pub level: u8,
    pub root_dir: String,
    pub connection_dir: String,
    pub manifest_path: String,
    pub total: usize,
    pub written: usize,
    pub skipped: usize,
    pub failed: usize,
    pub removed: usize,
    pub cancelled: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntrospectionRootMigrationResult {
    pub moved: usize,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntrospectionRootMigrationPreview {
    pub from: String,
    pub to: String,
    pub connection_count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntrospectionRootMigrationProgress {
    pub phase: String,
    pub completed: usize,
    pub total: usize,
    pub current: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenObjectWriteRequest {
    pub connection_id: String,
    pub database: String,
    #[serde(default)]
    pub schema: String,
    pub name: String,
    pub object_type: String,
    #[serde(default)]
    pub signature: Option<String>,
    pub source: String,
    /// When the caller's source snapshot was observed (epoch ms). Used to stop a
    /// slower write from replacing a newer copy already written for the object.
    #[serde(default)]
    pub observed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenObjectWriteResult {
    pub written: bool,
    pub skipped: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenObjectTouchRequest {
    pub connection_id: String,
    pub database: String,
    #[serde(default)]
    pub schema: String,
    pub name: String,
    pub object_type: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshObjectSourceRequest {
    pub connection_id: String,
    pub database: String,
    pub schema: String,
    pub name: String,
    pub object_type: ObjectSourceKind,
    #[serde(default)]
    pub signature: Option<String>,
    #[serde(default)]
    pub catalog: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshObjectSourceResult {
    pub found: bool,
    pub source: String,
    pub object_type: ObjectSourceKind,
}

fn error_looks_like_missing_object(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    [
        "not found",
        "does not exist",
        "doesn't exist",
        "no such",
        "ora-04043",
        "ora-00942",
        "unknown object",
        "不存在",
        "未找到",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Reads the live database source for drift checks without consulting the
/// introspection directory or the 24h DDL/object caches.
pub async fn fetch_fresh_object_source(
    state: &AppState,
    request: FreshObjectSourceRequest,
) -> Result<FreshObjectSourceResult, String> {
    let options = schema::MetadataReadOptions { identity_mode: None, catalog: request.catalog.clone() };
    match schema::get_object_source_core_with_options(
        state,
        &request.connection_id,
        &request.database,
        &request.schema,
        &request.name,
        request.object_type.clone(),
        request.signature.as_deref(),
        None,
        &options,
    )
    .await
    {
        Ok(source) => {
            Ok(FreshObjectSourceResult { found: true, source: source.source, object_type: source.object_type })
        }
        Err(error) if error_looks_like_missing_object(&error) => {
            Ok(FreshObjectSourceResult { found: false, source: String::new(), object_type: request.object_type })
        }
        Err(error) => Err(error),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct IntrospectionManifest {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    connection_id: String,
    #[serde(default)]
    connection_name: String,
    #[serde(default)]
    level: u8,
    #[serde(default)]
    objects: BTreeMap<String, ManifestObject>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestObject {
    object_type: String,
    database: String,
    schema: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hash: Option<String>,
    #[serde(default)]
    level: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FetchKind {
    Table,
    Source(ObjectSourceKind),
}

struct PlannedObject {
    info: ObjectInfo,
    database: String,
    schema: String,
    object_type: String,
    key: String,
    fetch: Option<FetchKind>,
}

/// Base directory for the default cache root: `<home>/.dbx` (the user-facing
/// DBX data directory), falling back to the platform app data dir.
pub fn default_introspection_base(data_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let path = PathBuf::from(profile);
        if !path.as_os_str().is_empty() {
            return path.join(".dbx");
        }
    }
    #[cfg(not(windows))]
    if let Some(home) = std::env::var_os("HOME") {
        let path = PathBuf::from(home);
        if !path.as_os_str().is_empty() {
            return path.join(".dbx");
        }
    }
    data_dir.to_path_buf()
}

fn resolve_introspection_root_with_base(configured: Option<&str>, default_base: &Path) -> PathBuf {
    configured
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_base.join(DEFAULT_ROOT_DIR_NAME))
}

/// Resolves the configured introspection root, or `<home>/.dbx/introspection`.
pub fn resolve_introspection_root(configured: Option<&str>, data_dir: &Path) -> PathBuf {
    resolve_introspection_root_with_base(configured, &default_introspection_base(data_dir))
}

/// Default root shown in the settings page.
pub fn default_introspection_root(data_dir: &Path) -> String {
    resolve_introspection_root(None, data_dir).to_string_lossy().to_string()
}

fn sanitize_segment(value: &str, fallback: &str) -> String {
    let sanitized: String = value
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            ch if ch.is_control() => '_',
            ch => ch,
        })
        .collect();
    let trimmed = sanitized.trim().trim_end_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    let upper = trimmed.to_ascii_uppercase();
    let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.as_bytes()[3].is_ascii_digit());
    let mut result = if reserved { format!("_{trimmed}") } else { trimmed };
    if result.chars().count() > MAX_SOURCE_SEGMENT_LEN {
        result = result.chars().take(MAX_SOURCE_SEGMENT_LEN).collect();
    }
    result
}

fn connection_dir_name(connection_id: &str) -> String {
    sanitize_segment(connection_id, "connection")
}

fn legacy_connection_dir_suffix(connection_id: &str) -> String {
    let short_id: String = connection_id.chars().filter(|ch| ch.is_ascii_alphanumeric()).take(8).collect();
    format!("-{}", if short_id.is_empty() { "conn".to_string() } else { short_id.to_ascii_lowercase() })
}

/// Resolves a connection directory by its stable connection id. Older caches
/// were named `<connection name>-<id prefix>`; they are renamed in place on
/// first access so a connection rename never changes the directory path.
fn resolve_connection_dir_for_id(root: &Path, connection_id: &str) -> PathBuf {
    let preferred = root.join(connection_dir_name(connection_id));
    if preferred.is_dir() {
        return preferred;
    }
    let suffix = legacy_connection_dir_suffix(connection_id);
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                if !name.to_ascii_lowercase().ends_with(&suffix) {
                    continue;
                }
                if fs::rename(entry.path(), &preferred).is_err() {
                    if preferred.is_dir() {
                        return preferred;
                    }
                    return entry.path();
                }
                return preferred;
            }
        }
    }
    preferred
}

fn resolve_connection_dir(root: &Path, config: &ConnectionConfig) -> PathBuf {
    resolve_connection_dir_for_id(root, &config.id)
}

fn normalize_content(source: &str) -> String {
    let lf = source.replace("\r\n", "\n").replace('\r', "\n");
    lf.lines().map(|line| line.trim_end()).collect::<Vec<_>>().join("\n")
}

fn sha256_hex(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.as_bytes()))
}

fn short_hash(value: &str) -> String {
    let hash = sha256_hex(value);
    hash.chars().take(8).collect()
}

fn normalized_object_type(raw: &str) -> String {
    raw.trim().to_ascii_uppercase().replace([' ', '-'], "_")
}

fn fetch_kind_for(object_type: &str) -> Option<FetchKind> {
    match object_type {
        "TABLE" => Some(FetchKind::Table),
        "VIEW" => Some(FetchKind::Source(ObjectSourceKind::View)),
        "MATERIALIZED_VIEW" | "MATERIALIZEDVIEW" => Some(FetchKind::Source(ObjectSourceKind::MaterializedView)),
        "PROCEDURE" => Some(FetchKind::Source(ObjectSourceKind::Procedure)),
        "FUNCTION" | "FUNCTION_INTERNAL" | "FUNCTION_UDF" => Some(FetchKind::Source(ObjectSourceKind::Function)),
        "TRIGGER" => Some(FetchKind::Source(ObjectSourceKind::Trigger)),
        "EVENT" => Some(FetchKind::Source(ObjectSourceKind::Event)),
        "SEQUENCE" => Some(FetchKind::Source(ObjectSourceKind::Sequence)),
        "SYNONYM" => Some(FetchKind::Source(ObjectSourceKind::Synonym)),
        "JOB" => Some(FetchKind::Source(ObjectSourceKind::Job)),
        "PACKAGE" | "PACKAGE_SPEC" => Some(FetchKind::Source(ObjectSourceKind::Package)),
        "PACKAGE_BODY" | "PACKAGEBODY" => Some(FetchKind::Source(ObjectSourceKind::PackageBody)),
        "TYPE" | "TYPE_SPEC" => Some(FetchKind::Source(ObjectSourceKind::Type)),
        "TYPE_BODY" | "TYPEBODY" => Some(FetchKind::Source(ObjectSourceKind::TypeBody)),
        _ => None,
    }
}

fn is_structural_object(object_type: &str) -> bool {
    matches!(object_type, "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | "MATERIALIZEDVIEW")
}

fn group_dir_for(object_type: &str) -> Option<&'static str> {
    match object_type {
        "TABLE" => Some("tables"),
        "VIEW" => Some("views"),
        "MATERIALIZED_VIEW" | "MATERIALIZEDVIEW" => Some("materialized_views"),
        "PROCEDURE" | "FUNCTION" | "FUNCTION_INTERNAL" | "FUNCTION_UDF" => Some("routines"),
        "PACKAGE" | "PACKAGE_SPEC" | "PACKAGE_BODY" | "PACKAGEBODY" => Some("packages"),
        "TYPE" | "TYPE_SPEC" | "TYPE_BODY" | "TYPEBODY" => Some("types"),
        "TRIGGER" => Some("triggers"),
        "EVENT" => Some("events"),
        "SEQUENCE" => Some("sequences"),
        "SYNONYM" => Some("synonyms"),
        "JOB" => Some("jobs"),
        _ => None,
    }
}

fn file_name_for(object_type: &str, name: &str, signature: Option<&str>) -> String {
    let base = sanitize_segment(name, "object");
    match object_type {
        "PACKAGE" | "PACKAGE_SPEC" => format!("{base}.spec.sql"),
        "PACKAGE_BODY" | "PACKAGEBODY" => format!("{base}.body.sql"),
        "TYPE" | "TYPE_SPEC" => format!("{base}.spec.sql"),
        "TYPE_BODY" | "TYPEBODY" => format!("{base}.body.sql"),
        "PROCEDURE" | "FUNCTION" | "FUNCTION_INTERNAL" | "FUNCTION_UDF" => {
            match signature.filter(|value| !value.trim().is_empty()) {
                Some(signature) => format!("{base}__{}.sql", short_hash(signature)),
                None => format!("{base}.sql"),
            }
        }
        _ => format!("{base}.sql"),
    }
}

fn relative_object_path(
    object_type: &str,
    database: &str,
    schema: &str,
    name: &str,
    signature: Option<&str>,
) -> Option<String> {
    let group = group_dir_for(object_type)?;
    let database_segment = sanitize_segment(database, "default");
    let schema_segment = sanitize_segment(schema, "default");
    let namespace_prefix = if database_segment == schema_segment {
        database_segment
    } else {
        format!("{database_segment}/{schema_segment}")
    };
    Some(format!("{namespace_prefix}/{group}/{}", file_name_for(object_type, name, signature)))
}

fn object_key(database: &str, schema: &str, object_type: &str, name: &str, signature: Option<&str>) -> String {
    format!("{database}\u{1f}{schema}\u{1f}{object_type}\u{1f}{name}\u{1f}{}", signature.unwrap_or(""))
}

fn safe_join(root: &Path, relative: &str) -> Option<PathBuf> {
    let mut path = root.to_path_buf();
    for component in Path::new(relative).components() {
        match component {
            Component::Normal(segment) => path.push(segment),
            _ => return None,
        }
    }
    Some(path)
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| format!("Invalid target path: {}", path.display()))?;
    fs::create_dir_all(parent).map_err(|e| format!("Failed to create {}: {e}", parent.display()))?;
    let file_name = path.file_name().and_then(|name| name.to_str()).unwrap_or("file");
    let temp = parent.join(format!(".{file_name}.tmp-{}", uuid::Uuid::new_v4()));
    if let Err(error) = fs::write(&temp, bytes) {
        let _ = fs::remove_file(&temp);
        return Err(format!("Failed to write {}: {error}", temp.display()));
    }
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("Failed to replace {}: {error}", path.display()));
    }
    Ok(())
}

fn read_manifest(connection_dir: &Path) -> IntrospectionManifest {
    let path = connection_dir.join(MANIFEST_FILE_NAME);
    fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<IntrospectionManifest>(&text).ok())
        .unwrap_or_default()
}

fn write_manifest(connection_dir: &Path, manifest: &IntrospectionManifest) -> Result<(), String> {
    let path = connection_dir.join(MANIFEST_FILE_NAME);
    let text = serde_json::to_string_pretty(manifest).map_err(|e| format!("Failed to serialize manifest: {e}"))?;
    atomic_write(&path, text.as_bytes())
}

fn disk_content_hash(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    Some(sha256_hex(&normalize_content(&text)))
}

/// Deletes a DBX-managed source file only when the file on disk still matches
/// the hash recorded in the manifest, so user-modified/untracked files survive.
fn remove_managed_file(connection_dir: &Path, entry: &ManifestObject) -> bool {
    let Some(relative) = entry.path.as_deref() else {
        return false;
    };
    let Some(path) = safe_join(connection_dir, relative) else {
        return false;
    };
    let Some(expected) = entry.hash.as_deref() else {
        return false;
    };
    if disk_content_hash(&path).as_deref() != Some(expected) {
        return false;
    }
    if fs::remove_file(&path).is_err() {
        return false;
    }
    let mut parent = path.parent();
    while let Some(dir) = parent {
        if dir == connection_dir || !dir.starts_with(connection_dir) {
            break;
        }
        if fs::remove_dir(dir).is_err() {
            break;
        }
        parent = dir.parent();
    }
    true
}

async fn fetch_source(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
    signature: Option<&str>,
    fetch: FetchKind,
) -> Result<String, String> {
    match fetch {
        FetchKind::Table => {
            schema::get_table_display_ddl_core(state, connection_id, database, schema, name, None).await
        }
        FetchKind::Source(kind) => schema::get_object_source_core_with_options(
            state,
            connection_id,
            database,
            schema,
            name,
            kind,
            signature,
            None,
            &Default::default(),
        )
        .await
        .map(|source| source.source),
    }
}

fn push_warning(warnings: &mut Vec<String>, message: String) {
    if warnings.len() < 200 {
        warnings.push(message);
    }
}

const ORACLE_SYSTEM_SCHEMA_NAMES: &[&str] = &[
    "anonymous",
    "appqossys",
    "audsys",
    "ctxsys",
    "dbsnmp",
    "dvf",
    "dvsys",
    "exfsys",
    "flows_files",
    "gsmadmin_internal",
    "mddata",
    "mdsys",
    "mgmt_view",
    "olapsys",
    "orddata",
    "ordplugins",
    "ordsys",
    "outln",
    "owbsys",
    "remote_scheduler_agent",
    "si_informtn_schema",
    "sys",
    "sysback",
    "sysdg",
    "syskm",
    "system",
    "wmsys",
    "xdb",
    "xs$null",
];
const OCEANBASE_ORACLE_EXTRA_SYSTEM_SCHEMA_NAMES: &[&str] = &[
    "apex_public_user",
    "dbsfwuser",
    "dgpdb_int",
    "dip",
    "ggsys",
    "gsmcatuser",
    "gsmrootuser",
    "gsmuser",
    "lbacsys",
    "ojvmsys",
    "ops$oracle",
    "oracle_ocm",
    "pdbadmin",
    "sysbackup",
    "sysman",
    "sysrac",
];
const DAMENG_SYSTEM_SCHEMA_NAMES: &[&str] = &[
    "_sys_statistics",
    "ctisys",
    "dba",
    "sys",
    "sys_dba",
    "sys_phm",
    "sysauditor",
    "sysdba",
    "sysdbo",
    "syssso",
    "system",
];

fn uses_connection_root_schema_type(db_type: DatabaseType, jdbc_hint: Option<JdbcDialectHint>) -> bool {
    matches!(db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng)
        || matches!(jdbc_hint, Some(JdbcDialectHint::Oracle | JdbcDialectHint::OceanbaseOracle))
}

fn uses_connection_root_schema(config: &ConnectionConfig) -> bool {
    uses_connection_root_schema_type(config.db_type, crate::models::connection::jdbc_dialect_hint(config))
}

fn effective_root_schema_type(config: &ConnectionConfig) -> DatabaseType {
    if config.db_type == DatabaseType::Jdbc {
        match crate::models::connection::jdbc_dialect_hint(config) {
            Some(JdbcDialectHint::Oracle) => DatabaseType::Oracle,
            Some(JdbcDialectHint::OceanbaseOracle) => DatabaseType::OceanbaseOracle,
            None => DatabaseType::Jdbc,
        }
    } else {
        config.db_type
    }
}

fn is_system_root_schema(db_type: DatabaseType, schema: &str) -> bool {
    let normalized = schema.to_ascii_lowercase();
    match db_type {
        DatabaseType::Oracle => ORACLE_SYSTEM_SCHEMA_NAMES.contains(&normalized.as_str()),
        DatabaseType::OceanbaseOracle => {
            ORACLE_SYSTEM_SCHEMA_NAMES.contains(&normalized.as_str())
                || OCEANBASE_ORACLE_EXTRA_SYSTEM_SCHEMA_NAMES.contains(&normalized.as_str())
                || normalized.starts_with("apex_")
                || normalized.starts_with("flows_")
                || normalized.contains('$')
        }
        DatabaseType::Dameng => DAMENG_SYSTEM_SCHEMA_NAMES.contains(&normalized.as_str()),
        _ => false,
    }
}

fn visible_database_filter_enabled(visible_databases: Option<&[String]>, visible_patterns: Option<&[String]>) -> bool {
    visible_databases.is_some()
        || visible_patterns.is_some_and(|patterns| patterns.iter().any(|pattern| !pattern.trim().is_empty()))
}

fn visible_pattern_matches(name: &str, pattern: &str) -> bool {
    let name: Vec<char> = name.chars().collect();
    let pattern: Vec<char> = pattern.trim().chars().collect();
    let (mut name_index, mut pattern_index) = (0usize, 0usize);
    let mut star_index: Option<usize> = None;
    let mut star_name_index = 0usize;
    while name_index < name.len() {
        if pattern_index < pattern.len()
            && (pattern[pattern_index] == '_' || pattern[pattern_index] == name[name_index])
        {
            pattern_index += 1;
            name_index += 1;
        } else if pattern_index < pattern.len() && pattern[pattern_index] == '%' {
            star_index = Some(pattern_index);
            pattern_index += 1;
            star_name_index = name_index;
        } else if let Some(star) = star_index {
            pattern_index = star + 1;
            star_name_index += 1;
            name_index = star_name_index;
        } else {
            return false;
        }
    }
    while pattern_index < pattern.len() && pattern[pattern_index] == '%' {
        pattern_index += 1;
    }
    pattern_index == pattern.len()
}

fn filter_visible_database_names(
    names: Vec<String>,
    visible_databases: Option<&[String]>,
    visible_patterns: Option<&[String]>,
) -> Vec<String> {
    if !visible_database_filter_enabled(visible_databases, visible_patterns) {
        return names;
    }
    let exact: HashSet<&str> = visible_databases.unwrap_or(&[]).iter().map(String::as_str).collect();
    let patterns: Vec<&str> =
        visible_patterns.unwrap_or(&[]).iter().map(|pattern| pattern.trim()).filter(|p| !p.is_empty()).collect();
    names
        .into_iter()
        .filter(|name| {
            exact.contains(name.as_str()) || patterns.iter().any(|pattern| visible_pattern_matches(name, pattern))
        })
        .collect()
}

fn filter_root_schema_names(
    available: Vec<String>,
    explicit_visible_schemas: Option<&[String]>,
    visible_databases: Option<&[String]>,
    visible_patterns: Option<&[String]>,
    show_system_schemas: bool,
    username: &str,
    db_type: DatabaseType,
) -> Vec<String> {
    let available: Vec<String> = available.into_iter().filter(|name| !name.trim().is_empty()).collect();
    if let Some(selected) = explicit_visible_schemas {
        let selected: HashSet<&str> = selected.iter().map(String::as_str).collect();
        return available.into_iter().filter(|name| selected.contains(name.as_str())).collect();
    }
    if visible_database_filter_enabled(visible_databases, visible_patterns) {
        return filter_visible_database_names(available, visible_databases, visible_patterns);
    }
    if show_system_schemas {
        return available;
    }
    let current = username.trim().to_ascii_lowercase();
    let current_user_part = current.split('@').next().unwrap_or("").to_string();
    available
        .into_iter()
        .filter(|name| {
            let normalized = name.to_ascii_lowercase();
            normalized == current || normalized == current_user_part || !is_system_root_schema(db_type, name)
        })
        .collect()
}

async fn resolved_databases(
    state: &AppState,
    config: &ConnectionConfig,
    selected_database: Option<String>,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    if let Some(database) = selected_database.filter(|value| !value.trim().is_empty()) {
        return vec![database];
    }
    let mut databases: Vec<String> = match schema::list_databases_core(state, &config.id).await {
        Ok(items) => items.into_iter().map(|item| item.name).collect(),
        Err(error) => {
            push_warning(warnings, format!("database enumeration failed: {error}"));
            Vec::new()
        }
    };
    if databases.is_empty() {
        databases.push(config.database.clone().unwrap_or_default());
    }
    filter_visible_database_names(
        databases,
        config.visible_databases.as_deref(),
        config.visible_database_patterns.as_deref(),
    )
}

async fn resolve_connection_root_schemas(
    state: &AppState,
    config: &ConnectionConfig,
    selected_database: Option<String>,
    selected_schemas: Option<Vec<String>>,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    if let Some(schemas) = selected_schemas.filter(|items| !items.is_empty()) {
        return schemas;
    }
    if let Some(database) = selected_database.filter(|value| !value.trim().is_empty()) {
        return vec![database];
    }
    let effective_database = config.database.as_deref().unwrap_or("");
    let available = match schema::list_schemas_core(state, &config.id, effective_database).await {
        Ok(items) => items,
        Err(error) => {
            push_warning(warnings, format!("schema enumeration failed for {effective_database}: {error}"));
            return Vec::new();
        }
    };
    let filter_database = if effective_database == "_" { "" } else { effective_database };
    let explicit_visible_schemas = config
        .visible_schemas
        .as_ref()
        .and_then(|map| map.get(filter_database).or_else(|| map.get(effective_database)));
    filter_root_schema_names(
        available,
        explicit_visible_schemas.map(Vec::as_slice),
        config.visible_databases.as_deref(),
        config.visible_database_patterns.as_deref(),
        config.show_system_schemas,
        &config.username,
        effective_root_schema_type(config),
    )
}

async fn resolve_introspection_scopes(
    state: &AppState,
    config: &ConnectionConfig,
    selected_database: Option<String>,
    selected_schemas: Option<Vec<String>>,
    warnings: &mut Vec<String>,
) -> Vec<(String, String)> {
    if uses_connection_root_schema(config) {
        // Oracle/Dameng/OceanBase Oracle expose schemas directly below the
        // connection, so the schema filter (not list_databases) defines the
        // introspection scope. Never expand to every ALL_USERS row.
        return resolve_connection_root_schemas(state, config, selected_database, selected_schemas, warnings)
            .await
            .into_iter()
            .map(|schema_name| (schema_name.clone(), schema_name))
            .collect();
    }
    let databases = resolved_databases(state, config, selected_database, warnings).await;
    let mut scopes: Vec<(String, String)> = Vec::new();
    for database in databases {
        let schemas = resolved_schemas(state, config, &database, selected_schemas.clone(), warnings).await;
        for schema_name in schemas {
            scopes.push((database.clone(), schema_name));
        }
    }
    scopes
}

async fn resolved_schemas(
    state: &AppState,
    config: &ConnectionConfig,
    database: &str,
    selected_schemas: Option<Vec<String>>,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    if let Some(schemas) = selected_schemas.filter(|items| !items.is_empty()) {
        return schemas;
    }
    let mut schemas: Vec<String> = match schema::list_schemas_core(state, &config.id, database).await {
        Ok(items) => items.into_iter().filter(|schema| !schema.trim().is_empty()).collect(),
        Err(error) => {
            push_warning(warnings, format!("schema enumeration failed for {database}: {error}"));
            Vec::new()
        }
    };
    let filter_database = if database == "_" { "" } else { database };
    if let Some(visible) =
        config.visible_schemas.as_ref().and_then(|map| map.get(filter_database).or_else(|| map.get(database)))
    {
        let visible: HashSet<&str> = visible.iter().map(String::as_str).collect();
        schemas.retain(|schema| visible.contains(schema.as_str()));
        return schemas;
    }
    if !schemas.is_empty() {
        return schemas;
    }
    if let Some(default_schema) = config.default_schema.clone().filter(|value| !value.trim().is_empty()) {
        return vec![default_schema];
    }
    vec![String::new()]
}

fn planned_objects_from_infos(
    database: &str,
    schema_name: &str,
    objects: Vec<ObjectInfo>,
    seen_keys: &mut HashSet<String>,
) -> Vec<PlannedObject> {
    let mut planned = Vec::new();
    for info in objects {
        let object_type = normalized_object_type(&info.object_type);
        if object_type.is_empty() {
            continue;
        }
        let signature = info.signature.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
        let key = object_key(database, schema_name, &object_type, &info.name, signature.as_deref());
        if !seen_keys.insert(key.clone()) {
            continue;
        }
        planned.push(PlannedObject {
            fetch: fetch_kind_for(&object_type),
            info,
            database: database.to_string(),
            schema: schema_name.to_string(),
            object_type,
            key,
        });
    }
    planned
}

async fn list_scope_objects(
    state: &AppState,
    config: &ConnectionConfig,
    database: &str,
    schema_name: &str,
    seen_keys: &mut HashSet<String>,
) -> Result<Vec<PlannedObject>, String> {
    let objects =
        schema::list_objects_core(state, &config.id, database, schema_name, None, None, None, None, None).await?;
    Ok(planned_objects_from_infos(database, schema_name, objects, seen_keys))
}

fn scope_checkpoint_key(database: &str, schema_name: &str, level: u8) -> String {
    format!("{database}\u{1f}{schema_name}\u{1f}{level}")
}

pub async fn load_connection_introspection_settings(
    state: &AppState,
    connection_id: &str,
) -> Result<ConnectionIntrospectionSettings, String> {
    state.storage.load_connection_introspection_settings(connection_id).await
}

const MAX_INTROSPECTION_CONCURRENCY: usize = 4;
const PROGRESS_THROTTLE_MS: u64 = 150;

struct PreparedIntrospectionItem {
    planned_object: PlannedObject,
    current_object: String,
    signature: Option<String>,
    fetch_plan: Option<FetchKind>,
    relative_path: Option<String>,
    previous_entry: Option<ManifestObject>,
    next_entry: ManifestObject,
    timestamp: Option<String>,
    skip_unchanged: bool,
}

enum IntrospectionFetchOutcome {
    SkippedUnchanged,
    NoFile,
    Fetched { source: String, observed_at_ms: i64 },
    Failed(String),
    Cancelled,
}

struct IntrospectionItemOutcome {
    item: PreparedIntrospectionItem,
    outcome: IntrospectionFetchOutcome,
    _inflight_guard: Option<InflightObjectGuard>,
}

#[allow(clippy::too_many_arguments)]
pub async fn run_introspection(
    state: &AppState,
    connection_id: &str,
    selected_database: Option<String>,
    selected_schemas: Option<Vec<String>>,
    force_full: bool,
    connection_settings_override: Option<ConnectionIntrospectionSettings>,
    task_id: &str,
    progress: &(dyn Fn(IntrospectionProgress) + Send + Sync),
    cancel: Arc<AtomicBool>,
) -> Result<IntrospectionRunResult, String> {
    // Take the connection and coordinator read guards before reading settings
    // or choosing the root directory, so a root migration that completes while
    // this request is queued always redirects the write to the new root.
    let connection_guard = connection_lock(connection_id).lock_owned().await;
    let _connection_guard = connection_guard;
    let _global_guard = coordinator().read().await;
    cancel_pending_git_commit(connection_id);

    let config = {
        let configs = state.configs.read().await;
        configs.get(connection_id).cloned().ok_or_else(|| format!("Connection not found: {connection_id}"))?
    };
    let connection_settings = match connection_settings_override {
        Some(settings) => settings.normalized(),
        None => state.storage.load_connection_introspection_settings(connection_id).await?,
    };
    let level = connection_settings.introspection_level.clamp(1, 3);
    let desktop_settings = state.storage.load_desktop_settings().await?;
    let root = resolve_introspection_root(desktop_settings.introspection_root_dir.as_deref(), state.storage.data_dir());

    let connection_dir = resolve_connection_dir(&root, &config);
    fs::create_dir_all(&connection_dir)
        .map_err(|e| format!("Failed to create introspection directory {}: {e}", connection_dir.display()))?;
    let manifest_path = connection_dir.join(MANIFEST_FILE_NAME);

    let mut manifest = read_manifest(&connection_dir);
    if manifest.connection_id != config.id {
        manifest = IntrospectionManifest::default();
    }
    manifest.version = MANIFEST_VERSION;
    manifest.connection_id = config.id.clone();
    manifest.connection_name = config.name.clone();
    manifest.level = level;
    let previous_objects = manifest.objects.clone();

    let mut warnings: Vec<String> = Vec::new();
    if force_full {
        let connection_segment = crate::query::object_cache::metadata_cache_segment(&config.id);
        if let Err(error) = state.storage.delete_schema_cache_prefix(&format!("{connection_segment}:")).await {
            push_warning(&mut warnings, format!("schema cache clear failed: {error}"));
        }
        crate::query::object_cache::invalidate_connection_object_cache(&state.storage, &config.id).await;
        if let Err(error) = state.storage.save_introspection_object_timestamps(&config.id, &HashMap::new()).await {
            push_warning(&mut warnings, format!("timestamp state clear failed: {error}"));
        }
        if let Err(error) = state.storage.save_introspection_schema_checkpoints(&config.id, &HashMap::new()).await {
            push_warning(&mut warnings, format!("schema checkpoint clear failed: {error}"));
        }
    }
    let previous_timestamps = if force_full {
        HashMap::new()
    } else {
        state.storage.load_introspection_object_timestamps(&config.id).await.unwrap_or_default()
    };
    let mut schema_checkpoints = if force_full {
        HashMap::new()
    } else {
        state.storage.load_introspection_schema_checkpoints(&config.id).await.unwrap_or_default()
    };
    let incremental = !force_full && (!previous_timestamps.is_empty() || !schema_checkpoints.is_empty());
    let mode = if incremental { "incremental" } else { "full" };
    let mut next_timestamps = previous_timestamps.clone();

    if let Err(error) = introspection_git::ensure_git_attributes(&connection_dir) {
        push_warning(&mut warnings, format!("git: {error}"));
    }
    let last_progress_ms = AtomicU64::new(0);
    macro_rules! emit_progress {
        ($phase:expr, $database:expr, $schema_name:expr, $completed:expr, $total:expr, $current_object:expr, $cancelled:expr $(,)?) => {{
            let progress_phase: &str = $phase;
            let progress_total: usize = $total;
            let progress_completed: usize = $completed;
            let terminal = matches!(progress_phase, "git" | "done" | "cancelled") || $cancelled;
            let always = progress_phase == "enumerating";
            let now_ms = now_epoch_ms().max(0) as u64;
            let throttled_out = !terminal
                && !always
                && !(progress_total > 0 && progress_completed >= progress_total)
                && now_ms.saturating_sub(last_progress_ms.load(Ordering::Relaxed)) < PROGRESS_THROTTLE_MS;
            if !throttled_out {
                if !terminal && !always {
                    last_progress_ms.store(now_ms, Ordering::Relaxed);
                }
                progress(IntrospectionProgress {
                    task_id: task_id.to_string(),
                    connection_id: config.id.clone(),
                    connection_name: config.name.clone(),
                    phase: progress_phase.to_string(),
                    mode: mode.to_string(),
                    level,
                    database: $database,
                    schema: $schema_name,
                    completed: progress_completed,
                    total: progress_total,
                    current_object: $current_object,
                    warnings: warnings.clone(),
                    cancelled: $cancelled,
                });
            }
        }};
    }

    emit_progress!("enumerating", None, None, 0, 0, None, false);
    let scopes = resolve_introspection_scopes(state, &config, selected_database, selected_schemas, &mut warnings).await;
    let mut cancelled = cancel.load(Ordering::SeqCst);

    let mut written = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut removed = 0usize;
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut incremental_scopes: HashSet<(String, String)> = HashSet::new();
    let mut completed = 0usize;
    let mut total = 0usize;

    for (database, schema_name) in scopes {
        if cancelled || cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        let scope_display = if database == schema_name {
            schema_name.clone()
        } else if schema_name.is_empty() {
            database.clone()
        } else {
            format!("{database}.{schema_name}")
        };
        emit_progress!(
            "enumerating",
            Some(database.clone()),
            Some(schema_name.clone()),
            completed,
            0,
            Some(scope_display.clone()),
            cancelled,
        );
        let failed_before = failed;
        let checkpoint_key = scope_checkpoint_key(&database, &schema_name, level);
        let scope_since = if force_full { None } else { schema_checkpoints.get(&checkpoint_key).cloned() };
        let mut scope_checkpoint: Option<String> = None;
        let mut scope_incremental = false;
        let planned = match schema::list_introspection_objects(
            state,
            &config.id,
            &database,
            &schema_name,
            scope_since.as_deref(),
        )
        .await
        {
            Ok(Some(listing)) => {
                scope_incremental = scope_since.is_some();
                scope_checkpoint = listing.checkpoint;
                planned_objects_from_infos(&database, &schema_name, listing.objects, &mut seen_keys)
            }
            Ok(None) => match list_scope_objects(state, &config, &database, &schema_name, &mut seen_keys).await {
                Ok(planned) => planned,
                Err(error) => {
                    let scope =
                        if schema_name.is_empty() { database.clone() } else { format!("{database}.{schema_name}") };
                    push_warning(&mut warnings, format!("object enumeration failed for {scope}: {error}"));
                    Vec::new()
                }
            },
            Err(error) => {
                push_warning(
                    &mut warnings,
                    format!(
                        "fast object enumeration failed for {scope_display}: {error}; falling back to full listing"
                    ),
                );
                match list_scope_objects(state, &config, &database, &schema_name, &mut seen_keys).await {
                    Ok(planned) => planned,
                    Err(fallback_error) => {
                        let scope =
                            if schema_name.is_empty() { database.clone() } else { format!("{database}.{schema_name}") };
                        push_warning(&mut warnings, format!("object enumeration failed for {scope}: {fallback_error}"));
                        Vec::new()
                    }
                }
            }
        };
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        if scope_incremental {
            incremental_scopes.insert((database.clone(), schema_name.clone()));
        }
        total += planned.len();
        if planned.is_empty() {
            if let Some(checkpoint) = scope_checkpoint.take() {
                if failed == failed_before {
                    schema_checkpoints.insert(checkpoint_key, checkpoint);
                    if let Err(error) =
                        state.storage.save_introspection_schema_checkpoints(&config.id, &schema_checkpoints).await
                    {
                        push_warning(&mut warnings, format!("schema checkpoint save failed: {error}"));
                    }
                }
            }
            continue;
        }

        let prepared_items = {
            let mut items = Vec::with_capacity(planned.len());
            for planned_object in planned {
                let current_object = if planned_object.schema.is_empty() {
                    format!("{}.{}", planned_object.database, planned_object.info.name)
                } else {
                    format!("{}.{}.{}", planned_object.database, planned_object.schema, planned_object.info.name)
                };
                let signature = planned_object
                    .info
                    .signature
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);

                let wants_file = match planned_object.fetch.as_ref() {
                    Some(FetchKind::Table) => level >= 2,
                    Some(FetchKind::Source(_)) => {
                        level >= 3 || (level >= 2 && is_structural_object(&planned_object.object_type))
                    }
                    None => false,
                };
                let fetch_plan = if wants_file { planned_object.fetch.clone() } else { None };
                let relative_path = if wants_file {
                    relative_object_path(
                        &planned_object.object_type,
                        &planned_object.database,
                        &planned_object.schema,
                        &planned_object.info.name,
                        signature.as_deref(),
                    )
                } else {
                    None
                };
                let previous_entry = manifest.objects.get(&planned_object.key).cloned();
                let next_entry = ManifestObject {
                    object_type: planned_object.object_type.clone(),
                    database: planned_object.database.clone(),
                    schema: planned_object.schema.clone(),
                    name: planned_object.info.name.clone(),
                    signature: signature.clone(),
                    path: None,
                    hash: None,
                    level,
                };
                let timestamp = planned_object
                    .info
                    .updated_at
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);
                let timestamp_unchanged = incremental
                    && timestamp.as_deref().is_some_and(|value| {
                        previous_timestamps.get(&planned_object.key).map(String::as_str) == Some(value)
                    });
                let skip_entry_ok = match (relative_path.as_deref(), previous_entry.as_ref()) {
                    (Some(relative), Some(previous)) => {
                        previous.level == level
                            && previous.path.as_deref() == Some(relative)
                            && previous.hash.as_deref().is_some_and(|hash| {
                                safe_join(&connection_dir, relative)
                                    .and_then(|path| disk_content_hash(&path))
                                    .as_deref()
                                    == Some(hash)
                            })
                    }
                    (None, Some(previous)) => previous.level == level && previous.path.is_none(),
                    _ => false,
                };
                items.push(PreparedIntrospectionItem {
                    planned_object,
                    current_object,
                    signature,
                    fetch_plan,
                    relative_path,
                    previous_entry,
                    next_entry,
                    timestamp,
                    skip_unchanged: timestamp_unchanged && skip_entry_ok,
                });
            }
            items
        };

        let cancel_for_stream = cancel.clone();
        let stream = futures::stream::iter(prepared_items.into_iter().map(move |item| {
            let cancel = cancel_for_stream.clone();
            async move {
                if item.skip_unchanged {
                    return IntrospectionItemOutcome {
                        item,
                        outcome: IntrospectionFetchOutcome::SkippedUnchanged,
                        _inflight_guard: None,
                    };
                }
                let Some(fetch) = item.fetch_plan.clone() else {
                    return IntrospectionItemOutcome {
                        item,
                        outcome: IntrospectionFetchOutcome::NoFile,
                        _inflight_guard: None,
                    };
                };
                if cancel.load(Ordering::SeqCst) {
                    return IntrospectionItemOutcome {
                        item,
                        outcome: IntrospectionFetchOutcome::Cancelled,
                        _inflight_guard: None,
                    };
                }
                let inflight_guard = if item.relative_path.is_some() {
                    Some(begin_inflight_object(connection_id, &item.planned_object.key))
                } else {
                    None
                };
                let fetch_result = fetch_source(
                    state,
                    connection_id,
                    &item.planned_object.database,
                    &item.planned_object.schema,
                    &item.planned_object.info.name,
                    item.signature.as_deref(),
                    fetch,
                )
                .await;
                let outcome = match fetch_result {
                    Ok(source) => IntrospectionFetchOutcome::Fetched { source, observed_at_ms: now_epoch_ms() },
                    Err(error) => IntrospectionFetchOutcome::Failed(error),
                };
                IntrospectionItemOutcome { item, outcome, _inflight_guard: inflight_guard }
            }
        }))
        .buffer_unordered(MAX_INTROSPECTION_CONCURRENCY);
        futures::pin_mut!(stream);

        while let Some(IntrospectionItemOutcome { item, outcome, _inflight_guard }) = stream.next().await {
            if cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let PreparedIntrospectionItem {
                planned_object,
                current_object,
                signature: _,
                fetch_plan: _,
                relative_path,
                previous_entry,
                mut next_entry,
                timestamp,
                skip_unchanged: _,
            } = item;
            match outcome {
                IntrospectionFetchOutcome::Cancelled => {
                    cancelled = true;
                    break;
                }
                IntrospectionFetchOutcome::SkippedUnchanged => {
                    skipped += 1;
                    completed += 1;
                    if let Some(value) = timestamp.as_ref() {
                        next_timestamps.insert(planned_object.key.clone(), value.clone());
                    }
                    emit_progress!(
                        "writing",
                        Some(planned_object.database.clone()),
                        Some(planned_object.schema.clone()),
                        completed,
                        total,
                        Some(current_object.clone()),
                        false,
                    );
                    continue;
                }
                IntrospectionFetchOutcome::Failed(error) => {
                    failed += 1;
                    push_warning(&mut warnings, format!("{current_object}: {error}"));
                    if let Some(previous) = previous_entry {
                        manifest.objects.insert(planned_object.key.clone(), previous);
                    } else {
                        manifest.objects.insert(planned_object.key.clone(), next_entry);
                    }
                    completed += 1;
                    emit_progress!(
                        "fetching",
                        Some(planned_object.database.clone()),
                        Some(planned_object.schema.clone()),
                        completed,
                        total,
                        Some(current_object),
                        false,
                    );
                    continue;
                }
                IntrospectionFetchOutcome::NoFile => {
                    if let Some(previous) = previous_entry.as_ref() {
                        if previous.path.is_some() && remove_managed_file(&connection_dir, previous) {
                            removed += 1;
                        }
                    }
                }
                IntrospectionFetchOutcome::Fetched { source, observed_at_ms } => {
                    emit_progress!(
                        "fetching",
                        Some(planned_object.database.clone()),
                        Some(planned_object.schema.clone()),
                        completed,
                        total,
                        Some(current_object.clone()),
                        false,
                    );
                    let mut accepted_observed_at: Option<i64> = None;
                    let mut stale_skipped = false;
                    if let Some(relative) = relative_path.as_ref() {
                        if !accept_object_write(
                            &config.id,
                            &planned_object.key,
                            observed_at_ms,
                            ObjectWriteOrigin::Introspection,
                        ) {
                            skipped += 1;
                            stale_skipped = true;
                            if let Some(previous) = previous_entry.clone() {
                                manifest.objects.insert(planned_object.key.clone(), previous);
                            }
                        } else {
                            let content = normalize_content(&source);
                            let hash = sha256_hex(&content);
                            next_entry.path = Some(relative.clone());
                            next_entry.hash = Some(hash.clone());
                            let target = safe_join(&connection_dir, relative)
                                .ok_or_else(|| format!("Unsafe introspection path: {relative}"))?;
                            let existing = manifest.objects.get(&planned_object.key);
                            let same_path = existing.and_then(|entry| entry.path.as_deref()) == Some(relative.as_str());
                            let existing_file_matches =
                                same_path && disk_content_hash(&target).as_deref() == Some(hash.as_str());
                            if existing.and_then(|entry| entry.hash.as_deref()) == Some(hash.as_str())
                                && existing_file_matches
                            {
                                skipped += 1;
                            } else {
                                if let Err(error) = atomic_write(&target, content.as_bytes()) {
                                    failed += 1;
                                    push_warning(&mut warnings, format!("{current_object}: {error}"));
                                    if let Some(previous) = previous_entry {
                                        manifest.objects.insert(planned_object.key.clone(), previous);
                                    } else {
                                        manifest.objects.insert(planned_object.key.clone(), next_entry);
                                    }
                                    completed += 1;
                                    emit_progress!(
                                        "fetching",
                                        Some(planned_object.database.clone()),
                                        Some(planned_object.schema.clone()),
                                        completed,
                                        total,
                                        Some(current_object),
                                        false,
                                    );
                                    continue;
                                }
                                if let Some(previous) = previous_entry.as_ref() {
                                    if previous.path.as_deref() != Some(relative.as_str())
                                        && remove_managed_file(&connection_dir, previous)
                                    {
                                        removed += 1;
                                    }
                                }
                                written += 1;
                            }
                            accepted_observed_at = Some(observed_at_ms);
                        }
                    } else if let Some(previous) = previous_entry.as_ref() {
                        if previous.path.is_some() && remove_managed_file(&connection_dir, previous) {
                            removed += 1;
                        }
                    }
                    if let Some(value) = timestamp.as_ref() {
                        next_timestamps.insert(planned_object.key.clone(), value.clone());
                    } else {
                        next_timestamps.remove(&planned_object.key);
                    }
                    if !stale_skipped {
                        manifest.objects.insert(planned_object.key.clone(), next_entry);
                        if let Some(observed_at_ms) = accepted_observed_at {
                            record_object_write(
                                &config.id,
                                &planned_object.key,
                                observed_at_ms,
                                ObjectWriteOrigin::Introspection,
                            );
                        }
                        if let Err(error) = write_manifest(&connection_dir, &manifest) {
                            push_warning(&mut warnings, format!("manifest write failed: {error}"));
                        }
                    }
                    completed += 1;
                    emit_progress!(
                        "writing",
                        Some(planned_object.database.clone()),
                        Some(planned_object.schema.clone()),
                        completed,
                        total,
                        Some(current_object),
                        false,
                    );
                    continue;
                }
            }
            if let Some(value) = timestamp.as_ref() {
                next_timestamps.insert(planned_object.key.clone(), value.clone());
            } else {
                next_timestamps.remove(&planned_object.key);
            }
            manifest.objects.insert(planned_object.key.clone(), next_entry);
            if let Err(error) = write_manifest(&connection_dir, &manifest) {
                push_warning(&mut warnings, format!("manifest write failed: {error}"));
            }
            completed += 1;
            emit_progress!(
                "writing",
                Some(planned_object.database.clone()),
                Some(planned_object.schema.clone()),
                completed,
                total,
                Some(current_object),
                false,
            );
        }
        if cancelled {
            break;
        }
        if let Some(checkpoint) = scope_checkpoint.take() {
            if failed == failed_before {
                schema_checkpoints.insert(checkpoint_key, checkpoint);
                if let Err(error) =
                    state.storage.save_introspection_schema_checkpoints(&config.id, &schema_checkpoints).await
                {
                    push_warning(&mut warnings, format!("schema checkpoint save failed: {error}"));
                }
            }
        }
    }

    if !cancelled {
        let mut pruned = Vec::new();
        for (key, entry) in &previous_objects {
            if seen_keys.contains(key) {
                continue;
            }
            if incremental_scopes.contains(&(entry.database.clone(), entry.schema.clone())) {
                continue;
            }
            pruned.push((key.clone(), entry.clone()));
        }
        for (key, entry) in pruned {
            if remove_managed_file(&connection_dir, &entry) {
                removed += 1;
            }
            manifest.objects.remove(&key);
        }
        next_timestamps.retain(|key, _| {
            seen_keys.contains(key)
                || previous_objects
                    .get(key)
                    .is_some_and(|entry| incremental_scopes.contains(&(entry.database.clone(), entry.schema.clone())))
        });
    }
    if next_timestamps != previous_timestamps {
        if let Err(error) = state.storage.save_introspection_object_timestamps(&config.id, &next_timestamps).await {
            push_warning(&mut warnings, format!("timestamp state write failed: {error}"));
        }
    }

    manifest.level = level;
    write_manifest(&connection_dir, &manifest)?;
    if connection_settings.git_enabled && !cancelled {
        emit_progress!("git", None, None, completed, total, None, false);
        let message = format!(
            "cache: introspect {} (level {}, mode {}, written {}, skipped {}, removed {})",
            config.name, level, mode, written, skipped, removed
        );
        if let Err(error) = introspection_git::commit(&connection_dir, &message) {
            push_warning(&mut warnings, format!("git: {error}"));
        }
    }
    emit_progress!(if cancelled { "cancelled" } else { "done" }, None, None, completed, total, None, cancelled,);

    Ok(IntrospectionRunResult {
        connection_id: config.id,
        level,
        root_dir: root.to_string_lossy().to_string(),
        connection_dir: connection_dir.to_string_lossy().to_string(),
        manifest_path: manifest_path.to_string_lossy().to_string(),
        total,
        written,
        skipped,
        failed,
        removed,
        cancelled,
        warnings,
    })
}

/// Best-effort write of an opened object into the optional source cache. Honours
/// the DataGrip scheme switch, the connection's `writeOnOpen` and level settings,
/// deduplicates by content hash, and schedules a debounced git commit when the
/// connection opts in to automatic commits.
pub async fn write_open_object(
    state: &AppState,
    request: OpenObjectWriteRequest,
) -> Result<OpenObjectWriteResult, String> {
    let object_type = normalized_object_type(&request.object_type);
    if object_type.is_empty() {
        return Ok(OpenObjectWriteResult { written: false, skipped: true, path: None });
    }
    let signature = request.signature.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    let key = object_key(&request.database, &request.schema, &object_type, &request.name, signature.as_deref());
    let observed_at_ms = request.observed_at_ms.unwrap_or_else(now_epoch_ms);

    // Single-flight: if introspection is currently fetching/writing this same
    // object, wait for it to land, then let the observation stamp decide whether
    // the open write still needs the coordinator lock at all.
    wait_for_inflight_object(&request.connection_id, &key).await;
    if !accept_object_write(&request.connection_id, &key, observed_at_ms, ObjectWriteOrigin::Open) {
        return Ok(OpenObjectWriteResult { written: false, skipped: true, path: None });
    }

    // Take the connection and coordinator read guards before reading settings,
    // root or creating directories: a queued open during a root migration must
    // resolve the new root and wait until the migration has finished.
    let _connection_guard = connection_lock(&request.connection_id).lock_owned().await;
    let _global_guard = coordinator().read().await;

    let desktop_settings = state.storage.load_desktop_settings().await?;
    if desktop_settings.metadata_cache_scheme != METADATA_CACHE_SCHEME_DATAGRIP {
        return Ok(OpenObjectWriteResult { written: false, skipped: true, path: None });
    }
    let connection_settings = state.storage.load_connection_introspection_settings(&request.connection_id).await?;
    if !connection_settings.write_on_open {
        return Ok(OpenObjectWriteResult { written: false, skipped: true, path: None });
    }
    let config = {
        let configs = state.configs.read().await;
        configs
            .get(&request.connection_id)
            .cloned()
            .ok_or_else(|| format!("Connection not found: {}", request.connection_id))?
    };
    let level = connection_settings.introspection_level.clamp(1, 3);
    let root = resolve_introspection_root(desktop_settings.introspection_root_dir.as_deref(), state.storage.data_dir());
    let connection_dir = resolve_connection_dir(&root, &config);
    fs::create_dir_all(&connection_dir)
        .map_err(|error| format!("Failed to create introspection directory {}: {error}", connection_dir.display()))?;
    let _ = introspection_git::ensure_git_attributes(&connection_dir);

    let fetch = fetch_kind_for(&object_type);
    let wants_file = match fetch.as_ref() {
        Some(FetchKind::Table) => level >= 2,
        Some(FetchKind::Source(_)) => level >= 3 || (level >= 2 && is_structural_object(&object_type)),
        None => false,
    };

    let mut manifest = read_manifest(&connection_dir);
    if manifest.connection_id != config.id {
        manifest = IntrospectionManifest::default();
    }
    manifest.version = MANIFEST_VERSION;
    manifest.connection_id = config.id.clone();
    manifest.connection_name = config.name.clone();
    manifest.level = level;
    let previous_entry = manifest.objects.get(&key).cloned();
    if !accept_object_write(&config.id, &key, observed_at_ms, ObjectWriteOrigin::Open) {
        return Ok(OpenObjectWriteResult {
            written: false,
            skipped: true,
            path: previous_entry.and_then(|entry| entry.path),
        });
    }
    let mut next_entry = ManifestObject {
        object_type: object_type.clone(),
        database: request.database.clone(),
        schema: request.schema.clone(),
        name: request.name.clone(),
        signature: signature.clone(),
        path: None,
        hash: None,
        level,
    };
    let mut written = false;
    let mut skipped = true;
    let mut changed = false;
    if wants_file {
        if let Some(relative) =
            relative_object_path(&object_type, &request.database, &request.schema, &request.name, signature.as_deref())
        {
            let content = normalize_content(&request.source);
            let hash = sha256_hex(&content);
            next_entry.path = Some(relative.clone());
            next_entry.hash = Some(hash.clone());
            let target = safe_join(&connection_dir, &relative)
                .ok_or_else(|| format!("Unsafe introspection path: {relative}"))?;
            let existing = manifest.objects.get(&key);
            let same_path = existing.and_then(|entry| entry.path.as_deref()) == Some(relative.as_str());
            let existing_file_matches = same_path && disk_content_hash(&target).as_deref() == Some(hash.as_str());
            if existing.and_then(|entry| entry.hash.as_deref()) != Some(hash.as_str()) || !existing_file_matches {
                atomic_write(&target, content.as_bytes())?;
                written = true;
                skipped = false;
                changed = true;
            }
            if let Some(previous) = previous_entry.as_ref() {
                if previous.path.as_deref() != Some(relative.as_str()) && remove_managed_file(&connection_dir, previous)
                {
                    changed = true;
                }
            }
        }
    } else if let Some(previous) = previous_entry.as_ref() {
        if previous.path.is_some() && remove_managed_file(&connection_dir, previous) {
            changed = true;
        }
    }
    manifest.objects.insert(key.clone(), next_entry);
    write_manifest(&connection_dir, &manifest)?;
    record_object_write(&config.id, &key, observed_at_ms, ObjectWriteOrigin::Open);
    if changed && connection_settings.git_enabled && connection_settings.git_auto_commit {
        schedule_git_auto_commit(&config.id, &connection_dir, &config.name);
    }
    let path = manifest.objects.get(&key).and_then(|entry| entry.path.clone());
    Ok(OpenObjectWriteResult { written, skipped, path })
}

/// Records an object opened through metadata facets in the manifest without
/// touching its cached SQL file; the facet payload itself is already persisted
/// in the object-meta SQLite cache by the frontend loader.
pub async fn touch_open_object(state: &AppState, request: OpenObjectTouchRequest) -> Result<(), String> {
    let object_type = normalized_object_type(&request.object_type);
    if object_type.is_empty() {
        return Ok(());
    }
    let _connection_guard = connection_lock(&request.connection_id).lock_owned().await;
    let _global_guard = coordinator().read().await;
    let desktop_settings = state.storage.load_desktop_settings().await?;
    if desktop_settings.metadata_cache_scheme != METADATA_CACHE_SCHEME_DATAGRIP {
        return Ok(());
    }
    let connection_settings = state.storage.load_connection_introspection_settings(&request.connection_id).await?;
    if !connection_settings.write_on_open {
        return Ok(());
    }
    let config = {
        let configs = state.configs.read().await;
        configs
            .get(&request.connection_id)
            .cloned()
            .ok_or_else(|| format!("Connection not found: {}", request.connection_id))?
    };
    let level = connection_settings.introspection_level.clamp(1, 3);
    let root = resolve_introspection_root(desktop_settings.introspection_root_dir.as_deref(), state.storage.data_dir());
    let connection_dir = resolve_connection_dir(&root, &config);
    fs::create_dir_all(&connection_dir)
        .map_err(|error| format!("Failed to create introspection directory {}: {error}", connection_dir.display()))?;
    let mut manifest = read_manifest(&connection_dir);
    let metadata_changed = manifest.connection_id != config.id
        || manifest.connection_name != config.name
        || manifest.level != level
        || manifest.version != MANIFEST_VERSION;
    if manifest.connection_id != config.id {
        manifest = IntrospectionManifest::default();
    }
    manifest.version = MANIFEST_VERSION;
    manifest.connection_id = config.id.clone();
    manifest.connection_name = config.name.clone();
    manifest.level = level;
    let key = object_key(&request.database, &request.schema, &object_type, &request.name, None);
    let entry_changed = !manifest.objects.contains_key(&key);
    if entry_changed {
        manifest.objects.insert(
            key,
            ManifestObject {
                object_type,
                database: request.database.clone(),
                schema: request.schema.clone(),
                name: request.name.clone(),
                signature: None,
                path: None,
                hash: None,
                level,
            },
        );
    }
    if !metadata_changed && !entry_changed {
        return Ok(());
    }
    write_manifest(&connection_dir, &manifest)?;
    if connection_settings.git_enabled && connection_settings.git_auto_commit {
        schedule_git_auto_commit(&config.id, &connection_dir, &config.name);
    }
    Ok(())
}

fn absolute_normalized(path: &Path) -> PathBuf {
    if let Ok(canonical) = fs::canonicalize(path) {
        return canonical;
    }
    if let Some(parent) = path.parent() {
        if let Ok(canonical_parent) = fs::canonicalize(parent) {
            if let Some(name) = path.file_name() {
                return canonical_parent.join(name);
            }
            return canonical_parent;
        }
    }
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    }
}

fn copy_dir_recursive(source: &Path, target: &Path) -> Result<(), String> {
    fs::create_dir_all(target).map_err(|e| format!("Failed to create {}: {e}", target.display()))?;
    for entry in fs::read_dir(source).map_err(|e| format!("Failed to read {}: {e}", source.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let destination = target.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&entry.path(), &destination)?;
        } else {
            fs::copy(entry.path(), &destination)
                .map_err(|e| format!("Failed to copy {} to {}: {e}", entry.path().display(), destination.display()))?;
        }
    }
    Ok(())
}

fn move_directory(source: &Path, target: &Path) -> Result<(), String> {
    if target.exists() {
        return Err(format!("Target already exists: {}", target.display()));
    }
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(_) => {
            copy_dir_recursive(source, target)?;
            if let Err(error) = fs::remove_dir_all(source) {
                let _ = fs::remove_dir_all(target);
                return Err(format!("Failed to remove source {}: {error}", source.display()));
            }
            Ok(())
        }
    }
}

fn managed_connection_dirs(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut directories = Vec::new();
    if root.is_dir() {
        for entry in fs::read_dir(root).map_err(|e| format!("Failed to read {}: {e}", root.display()))? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            // Only migrate directories DBX created for introspection; unrelated
            // folders under a user-chosen root must stay untouched.
            if path.is_dir() && path.join(MANIFEST_FILE_NAME).is_file() {
                directories.push(path);
            }
        }
    }
    directories.sort();
    Ok(directories)
}

fn directory_size_bytes(path: &Path) -> u64 {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return 0;
    };
    if metadata.is_dir() {
        let Ok(entries) = fs::read_dir(path) else {
            return 0;
        };
        entries.flatten().map(|entry| directory_size_bytes(&entry.path())).sum()
    } else {
        metadata.len()
    }
}

/// Computes what a root migration would move so the confirmation dialog can
/// show the connection-directory count and total size before blocking the UI.
pub async fn preview_introspection_root_migration(
    state: &AppState,
    new_root: &str,
) -> Result<IntrospectionRootMigrationPreview, String> {
    let new_root_text = new_root.trim();
    if new_root_text.is_empty() {
        return Err("Introspection root directory must not be empty".to_string());
    }
    let desktop_settings = state.storage.load_desktop_settings().await?;
    let old_root =
        resolve_introspection_root(desktop_settings.introspection_root_dir.as_deref(), state.storage.data_dir());
    let new_path = PathBuf::from(new_root_text);
    let directories = managed_connection_dirs(&old_root)?;
    let total_bytes = directories.iter().map(|directory| directory_size_bytes(directory)).sum();
    Ok(IntrospectionRootMigrationPreview {
        from: old_root.to_string_lossy().to_string(),
        to: new_path.to_string_lossy().to_string(),
        connection_count: directories.len(),
        total_bytes,
    })
}

/// Moves every per-connection repository under the old root into `new_root`,
/// then persists the new setting. Cancels/wait for running introspections via
/// the coordinator write lock.
pub async fn migrate_introspection_root(
    state: &AppState,
    new_root: &str,
    progress: &(dyn Fn(IntrospectionRootMigrationProgress) + Send + Sync),
) -> Result<IntrospectionRootMigrationResult, String> {
    let new_root_text = new_root.trim();
    if new_root_text.is_empty() {
        return Err("Introspection root directory must not be empty".to_string());
    }
    progress(IntrospectionRootMigrationProgress {
        phase: "preparing".to_string(),
        completed: 0,
        total: 0,
        current: None,
    });
    cancel_all_introspection_tasks();
    cancel_all_pending_git_commits();
    let _write_guard = coordinator().write().await;
    cancel_all_pending_git_commits();
    let mut desktop_settings = state.storage.load_desktop_settings().await?;
    let old_root =
        resolve_introspection_root(desktop_settings.introspection_root_dir.as_deref(), state.storage.data_dir());
    let new_path = PathBuf::from(new_root_text);

    let old_abs = absolute_normalized(&old_root);
    let new_abs = absolute_normalized(&new_path);
    let old_cmp = old_abs.to_string_lossy().to_ascii_lowercase();
    let new_cmp = new_abs.to_string_lossy().to_ascii_lowercase();
    if old_cmp == new_cmp {
        desktop_settings.introspection_root_dir = Some(new_root_text.to_string());
        state.storage.save_desktop_settings(&desktop_settings).await?;
        return Ok(IntrospectionRootMigrationResult {
            moved: 0,
            from: old_root.to_string_lossy().to_string(),
            to: new_path.to_string_lossy().to_string(),
        });
    }
    if new_cmp.starts_with(&format!("{old_cmp}{}", std::path::MAIN_SEPARATOR))
        || old_cmp.starts_with(&format!("{new_cmp}{}", std::path::MAIN_SEPARATOR))
        || new_cmp.starts_with(&format!("{old_cmp}/"))
        || old_cmp.starts_with(&format!("{new_cmp}/"))
    {
        return Err("The new introspection root must not be nested inside the old root (or vice versa)".to_string());
    }

    fs::create_dir_all(&new_path).map_err(|e| format!("Failed to create {}: {e}", new_path.display()))?;
    let directories = managed_connection_dirs(&old_root)?;
    let total = directories.len();
    for directory in &directories {
        let Some(name) = directory.file_name() else { continue };
        let target = new_path.join(name);
        if target.exists() {
            return Err(format!("Target directory already exists: {}", target.display()));
        }
    }

    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (index, directory) in directories.iter().enumerate() {
        let name = directory.file_name().unwrap_or_default();
        progress(IntrospectionRootMigrationProgress {
            phase: "moving".to_string(),
            completed: index,
            total,
            current: Some(name.to_string_lossy().to_string()),
        });
        let target = new_path.join(name);
        if let Err(error) = move_directory(directory, &target) {
            for (source, destination) in moved.iter().rev() {
                let _ = move_directory(destination, source);
            }
            return Err(error);
        }
        moved.push((directory.clone(), target));
    }

    desktop_settings.introspection_root_dir = Some(new_root_text.to_string());
    if let Err(error) = state.storage.save_desktop_settings(&desktop_settings).await {
        for (source, destination) in moved.iter().rev() {
            let _ = move_directory(destination, source);
        }
        return Err(error);
    }
    progress(IntrospectionRootMigrationProgress { phase: "done".to_string(), completed: total, total, current: None });

    Ok(IntrospectionRootMigrationResult {
        moved: moved.len(),
        from: old_root.to_string_lossy().to_string(),
        to: new_path.to_string_lossy().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_root_schema_engines_skip_schema_enumeration() {
        assert!(uses_connection_root_schema_type(DatabaseType::Oracle, None));
        assert!(uses_connection_root_schema_type(DatabaseType::OceanbaseOracle, None));
        assert!(uses_connection_root_schema_type(DatabaseType::Dameng, None));
        assert!(uses_connection_root_schema_type(DatabaseType::Jdbc, Some(JdbcDialectHint::Oracle)));
        assert!(!uses_connection_root_schema_type(DatabaseType::Postgres, None));
        assert!(!uses_connection_root_schema_type(DatabaseType::Jdbc, None));
    }

    #[test]
    fn root_schema_scope_follows_selected_filter() {
        let available: Vec<String> = ["HMCS", "MAS", "ANMU_IO", "SYS"].into_iter().map(str::to_string).collect();
        let selected = vec!["HMCS".to_string(), "MAS".to_string()];
        assert_eq!(
            filter_root_schema_names(
                available.clone(),
                Some(&selected),
                None,
                None,
                false,
                "legacy",
                DatabaseType::Oracle,
            ),
            selected
        );
        let visible_databases = vec!["MAS".to_string()];
        assert_eq!(
            filter_root_schema_names(
                available.clone(),
                None,
                Some(&visible_databases),
                None,
                false,
                "",
                DatabaseType::Oracle,
            ),
            vec!["MAS".to_string()]
        );
        let patterns = vec!["HM%".to_string()];
        assert_eq!(
            filter_root_schema_names(available.clone(), None, None, Some(&patterns), false, "", DatabaseType::Oracle,),
            vec!["HMCS".to_string()]
        );
        assert_eq!(
            filter_root_schema_names(available.clone(), None, None, None, false, "app", DatabaseType::Oracle,),
            vec!["HMCS".to_string(), "MAS".to_string(), "ANMU_IO".to_string()]
        );
        assert_eq!(
            filter_root_schema_names(available, None, None, None, true, "app", DatabaseType::Oracle),
            vec!["HMCS".to_string(), "MAS".to_string(), "ANMU_IO".to_string(), "SYS".to_string()]
        );
    }

    #[test]
    fn visible_patterns_follow_sql_like_wildcards() {
        assert!(visible_pattern_matches("HMCS", "HM%"));
        assert!(visible_pattern_matches("APPX", "APP_"));
        assert!(!visible_pattern_matches("APP_1", "APP_"));
        assert!(visible_pattern_matches("abc", "a_c"));
        assert!(visible_pattern_matches("anything", "%"));
        assert!(!visible_pattern_matches("APP_1", "HM%"));
    }

    #[test]
    fn resolve_root_uses_default_under_data_dir() {
        let root = resolve_introspection_root_with_base(None, Path::new("/data/dbx"));
        assert_eq!(root, Path::new("/data/dbx/introspection"));
        let custom = resolve_introspection_root_with_base(Some("  /tmp/repos  "), Path::new("/data/dbx"));
        assert_eq!(custom, Path::new("/tmp/repos"));
        let default_base = default_introspection_base(Path::new("/fallback"));
        assert!(
            default_base.file_name() == Some(std::ffi::OsStr::new(".dbx")) || default_base == Path::new("/fallback")
        );
    }

    #[test]
    fn sanitize_segment_handles_invalid_and_reserved_names() {
        assert_eq!(sanitize_segment("a/b:c", "fallback"), "a_b_c");
        assert_eq!(sanitize_segment("CON", "fallback"), "_CON");
        assert_eq!(sanitize_segment("  ", "fallback"), "fallback");
        assert_eq!(sanitize_segment("pkg.", "fallback"), "pkg");
    }

    #[test]
    fn relative_paths_separate_kinds_and_overloads() {
        assert_eq!(
            relative_object_path("PACKAGE", "DB1", "HR", "EMP_PKG", None).as_deref(),
            Some("DB1/HR/packages/EMP_PKG.spec.sql")
        );
        assert_eq!(
            relative_object_path("PACKAGE_BODY", "DB1", "HR", "EMP_PKG", None).as_deref(),
            Some("DB1/HR/packages/EMP_PKG.body.sql")
        );
        let overload_a = relative_object_path("PROCEDURE", "DB1", "HR", "P", Some("p(a number)")).unwrap();
        let overload_b = relative_object_path("PROCEDURE", "DB1", "HR", "P", Some("p(b varchar2)")).unwrap();
        assert_ne!(overload_a, overload_b);
        assert!(overload_a.starts_with("DB1/HR/routines/P__"));
        assert_eq!(relative_object_path("TABLE", "DB1", "HR", "EMP", None).as_deref(), Some("DB1/HR/tables/EMP.sql"));
        assert_eq!(relative_object_path("INDEX", "DB1", "HR", "IDX", None), None);
    }

    #[test]
    fn connection_directory_uses_full_connection_id() {
        let connection_id = "62dc3b3d-61d8-4194-a84f-bc23f0d3a863";
        assert_eq!(connection_dir_name(connection_id), connection_id);
        assert_eq!(legacy_connection_dir_suffix(connection_id), "-62dc3b3d");
        assert_eq!(connection_dir_name("bad/id"), "bad_id");
    }

    #[test]
    fn relative_path_collapses_identical_database_and_schema() {
        assert_eq!(
            relative_object_path("TABLE", "MAS", "MAS", "ACP_REF", None).as_deref(),
            Some("MAS/tables/ACP_REF.sql")
        );
        assert_eq!(
            relative_object_path("PACKAGE", "MAS", "MAS", "PKG", None).as_deref(),
            Some("MAS/packages/PKG.spec.sql")
        );
    }

    #[test]
    fn normalize_content_uses_lf_and_trims_trailing_whitespace() {
        assert_eq!(normalize_content("a  \r\nb\t\r\n\r\n"), "a\nb\n");
        assert_eq!(sha256_hex(&normalize_content("a\r\nb")), sha256_hex(&normalize_content("a\nb")));
    }

    #[test]
    fn safe_join_rejects_parent_and_absolute_paths() {
        let root = Path::new("/data/repo");
        assert_eq!(safe_join(root, "a/b.sql"), Some(root.join("a").join("b.sql")));
        assert_eq!(safe_join(root, "../escape.sql"), None);
        assert_eq!(safe_join(root, "/abs.sql"), None);
    }

    #[test]
    fn manifest_roundtrips_without_timestamps() {
        let mut manifest = IntrospectionManifest {
            version: MANIFEST_VERSION,
            connection_id: "conn".to_string(),
            connection_name: "Conn".to_string(),
            level: 3,
            objects: BTreeMap::new(),
        };
        manifest.objects.insert(
            "k".to_string(),
            ManifestObject {
                object_type: "TABLE".to_string(),
                database: "DB".to_string(),
                schema: "HR".to_string(),
                name: "EMP".to_string(),
                signature: None,
                path: Some("DB/HR/tables/EMP.sql".to_string()),
                hash: Some("abc".to_string()),
                level: 3,
            },
        );
        let text = serde_json::to_string(&manifest).unwrap();
        assert!(!text.contains("timestamp"));
        let decoded: IntrospectionManifest = serde_json::from_str(&text).unwrap();
        assert_eq!(decoded.objects["k"].path.as_deref(), Some("DB/HR/tables/EMP.sql"));
    }

    #[test]
    fn object_write_stamps_reject_older_fetches_and_prefer_open_on_tie() {
        let connection_id = format!("conn-{}", uuid::Uuid::new_v4());
        let key = "DB\u{1f}HR\u{1f}PROCEDURE\u{1f}P\u{1f}";
        assert!(accept_object_write(&connection_id, key, 200, ObjectWriteOrigin::Introspection));
        record_object_write(&connection_id, key, 200, ObjectWriteOrigin::Introspection);

        assert!(!accept_object_write(&connection_id, key, 199, ObjectWriteOrigin::Open));
        assert!(!accept_object_write(&connection_id, key, 100, ObjectWriteOrigin::Open));
        assert!(accept_object_write(&connection_id, key, 201, ObjectWriteOrigin::Introspection));

        record_object_write(&connection_id, key, 300, ObjectWriteOrigin::Introspection);
        assert!(accept_object_write(&connection_id, key, 300, ObjectWriteOrigin::Open));
        assert!(!accept_object_write(&connection_id, key, 300, ObjectWriteOrigin::Introspection));
        record_object_write(&connection_id, key, 300, ObjectWriteOrigin::Open);
        assert!(!accept_object_write(&connection_id, key, 300, ObjectWriteOrigin::Introspection));
        assert!(!accept_object_write(&connection_id, key, 300, ObjectWriteOrigin::Open));

        assert!(accept_object_write(&connection_id, "another-object", 100, ObjectWriteOrigin::Introspection));
        assert!(accept_object_write(&connection_id, "cached-object", 0, ObjectWriteOrigin::Open));
        record_object_write(&connection_id, "cached-object", 0, ObjectWriteOrigin::Open);
        assert!(accept_object_write(&connection_id, "cached-object", 0, ObjectWriteOrigin::Open));
        record_object_write(&connection_id, "cached-object", 500, ObjectWriteOrigin::Introspection);
        assert!(!accept_object_write(&connection_id, "cached-object", 0, ObjectWriteOrigin::Open));
    }

    #[tokio::test]
    async fn inflight_object_waiter_resumes_when_object_finishes() {
        let connection_id = format!("conn-{}", uuid::Uuid::new_v4());
        let key = "DB\u{1f}HR\u{1f}PROCEDURE\u{1f}P\u{1f}";
        let guard = begin_inflight_object(&connection_id, key);
        let waiter_connection = connection_id.clone();
        let waiter = tokio::spawn(async move {
            wait_for_inflight_object(&waiter_connection, key).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(!waiter.is_finished());
        drop(guard);
        tokio::time::timeout(std::time::Duration::from_secs(2), waiter).await.unwrap().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), wait_for_inflight_object(&connection_id, key))
            .await
            .unwrap();
    }

    #[test]
    fn preview_helpers_count_managed_dirs_and_sizes() {
        let root = std::env::temp_dir().join(format!("dbx-managed-test-{}", uuid::Uuid::new_v4()));
        let managed = root.join("conn-a");
        fs::create_dir_all(&managed).unwrap();
        fs::write(managed.join(MANIFEST_FILE_NAME), "{}").unwrap();
        fs::write(managed.join("a.sql"), "12345").unwrap();
        let other = root.join("other");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("x"), "x").unwrap();

        let dirs = managed_connection_dirs(&root).unwrap();
        assert_eq!(dirs, vec![managed.clone()]);
        assert_eq!(directory_size_bytes(&managed), 7);
        let _ = fs::remove_dir_all(&root);
    }
}

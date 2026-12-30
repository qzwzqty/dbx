use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::introspection::{
    cancel_introspection_task, default_introspection_root, fetch_fresh_object_source, migrate_introspection_root,
    preview_introspection_root_migration, register_introspection_task, run_introspection, take_git_auto_commit_error,
    touch_open_object, unregister_introspection_task, write_open_object, FreshObjectSourceRequest,
    FreshObjectSourceResult, IntrospectionProgress, IntrospectionRootMigrationPreview,
    IntrospectionRootMigrationProgress, IntrospectionRootMigrationResult, IntrospectionRunResult,
    OpenObjectTouchRequest, OpenObjectWriteRequest, OpenObjectWriteResult,
};
use dbx_core::introspection_git::ensure_git_available;
use dbx_core::storage::ConnectionIntrospectionSettings;
use tauri::ipc::Channel;
use tauri::State;

#[tauri::command]
pub async fn introspection_start(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    database: Option<String>,
    schemas: Option<Vec<String>>,
    force_full: Option<bool>,
    task_id: String,
    on_progress: Channel<IntrospectionProgress>,
) -> Result<IntrospectionRunResult, String> {
    let cancel = register_introspection_task(&task_id);
    let result = run_introspection(
        &state,
        &connection_id,
        database,
        schemas,
        force_full.unwrap_or(false),
        None,
        &task_id,
        &|event| {
            let _ = on_progress.send(event);
        },
        cancel,
    )
    .await;
    unregister_introspection_task(&task_id);
    result
}

#[tauri::command]
pub async fn introspection_write_open_object(
    state: State<'_, Arc<AppState>>,
    request: OpenObjectWriteRequest,
) -> Result<OpenObjectWriteResult, String> {
    write_open_object(&state, request).await
}

#[tauri::command]
pub async fn introspection_touch_open_object(
    state: State<'_, Arc<AppState>>,
    request: OpenObjectTouchRequest,
) -> Result<(), String> {
    touch_open_object(&state, request).await
}

#[tauri::command]
pub async fn introspection_fetch_fresh_source(
    state: State<'_, Arc<AppState>>,
    request: FreshObjectSourceRequest,
) -> Result<FreshObjectSourceResult, String> {
    fetch_fresh_object_source(&state, request).await
}

#[tauri::command]
pub async fn introspection_git_available() -> Result<(), String> {
    ensure_git_available()
}

#[tauri::command]
pub async fn introspection_take_git_error(connection_id: String) -> Result<Option<String>, String> {
    Ok(take_git_auto_commit_error(&connection_id))
}

#[tauri::command]
pub async fn introspection_cancel(task_id: String) -> Result<bool, String> {
    Ok(cancel_introspection_task(&task_id))
}

#[tauri::command]
pub async fn introspection_default_root_dir(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    Ok(default_introspection_root(state.storage.data_dir()))
}

#[tauri::command]
pub async fn introspection_migration_preview(
    state: State<'_, Arc<AppState>>,
    new_root: String,
) -> Result<IntrospectionRootMigrationPreview, String> {
    preview_introspection_root_migration(&state, &new_root).await
}

#[tauri::command]
pub async fn introspection_migrate_root(
    state: State<'_, Arc<AppState>>,
    new_root: String,
    on_progress: Channel<IntrospectionRootMigrationProgress>,
) -> Result<IntrospectionRootMigrationResult, String> {
    migrate_introspection_root(&state, &new_root, &|event| {
        let _ = on_progress.send(event);
    })
    .await
}

#[tauri::command]
pub async fn load_connection_introspection_settings(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
) -> Result<ConnectionIntrospectionSettings, String> {
    state.storage.load_connection_introspection_settings(&connection_id).await
}

#[tauri::command]
pub async fn save_connection_introspection_settings(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    settings: ConnectionIntrospectionSettings,
) -> Result<(), String> {
    state.storage.save_connection_introspection_settings(&connection_id, &settings).await
}

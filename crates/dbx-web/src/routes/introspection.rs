use std::convert::Infallible;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::response::sse::{Event, Sse};
use axum::Json;
use dbx_core::introspection::{
    cancel_introspection_task, register_introspection_task, run_introspection, unregister_introspection_task,
    IntrospectionRunResult,
};
use dbx_core::storage::ConnectionIntrospectionSettings;
use futures::stream::Stream;
use serde::Deserialize;
use tokio::sync::broadcast;

use crate::error::AppError;
use crate::state::WebState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartIntrospectionRequest {
    pub connection_id: String,
    pub database: Option<String>,
    pub schemas: Option<Vec<String>>,
    pub task_id: String,
    #[serde(default)]
    pub force_full: bool,
    #[serde(default)]
    pub level: Option<u8>,
    #[serde(default)]
    pub git_enabled: Option<bool>,
    #[serde(default)]
    pub git_auto_commit: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelIntrospectionRequest {
    pub task_id: String,
}

async fn channel_for(state: &Arc<WebState>, task_id: &str) -> broadcast::Sender<String> {
    let mut channels = state.sse_channels.write().await;
    channels
        .entry(task_id.to_string())
        .or_insert_with(|| {
            let (tx, _) = broadcast::channel::<String>(256);
            tx
        })
        .clone()
}

pub async fn start_introspection(
    State(state): State<Arc<WebState>>,
    Json(body): Json<StartIntrospectionRequest>,
) -> Result<Json<IntrospectionRunResult>, AppError> {
    let task_id = body.task_id.clone();
    let tx = channel_for(&state, &task_id).await;
    let cancel = register_introspection_task(&task_id);
    let settings = ConnectionIntrospectionSettings {
        introspection_level: body.level.unwrap_or(1),
        write_on_open: false,
        git_enabled: body.git_enabled.unwrap_or(false),
        git_auto_commit: body.git_auto_commit.unwrap_or(false),
    };
    let result = run_introspection(
        &state.app,
        &body.connection_id,
        body.database,
        body.schemas,
        body.force_full,
        Some(settings),
        &task_id,
        &|event| {
            if let Ok(json) = serde_json::to_string(&event) {
                let _ = tx.send(json);
            }
        },
        cancel,
    )
    .await;
    unregister_introspection_task(&task_id);
    state.remove_sse_channel(&task_id).await;
    result.map(Json).map_err(AppError::from)
}

pub async fn introspection_progress(
    State(state): State<Arc<WebState>>,
    Path(task_id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, AppError> {
    let tx = channel_for(&state, &task_id).await;
    let rx = tx.subscribe();
    Ok(crate::sse::sse_from_channel(rx))
}

pub async fn cancel_introspection(
    State(_state): State<Arc<WebState>>,
    Json(body): Json<CancelIntrospectionRequest>,
) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "cancelled": cancel_introspection_task(&body.task_id) }))
}

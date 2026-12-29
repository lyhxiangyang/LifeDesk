//! Only the local main webview can request a picker or act on a native preview.
use std::{
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

use lifedesk_importer::{ImportError, ImportProgress};
use lifedesk_vault::{SystemRecycleBin, VaultResult};
use serde_json::Value;
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    Runtime, State, WebviewWindow,
};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::{
    commands::Host,
    desktop::{
        imports::{import_error, Reply},
        invalid,
    },
    error, local_page,
};

fn authorize<R: Runtime>(window: &WebviewWindow<R>) -> VaultResult<()> {
    if window.label() != "main" || !window.url().is_ok_and(|url| local_page(&url)) {
        return Err(error("permissionDenied", "请从本机应用主窗口操作。"));
    }
    Ok(())
}

#[tauri::command]
pub async fn operations<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, Host>,
    command: Value,
) -> VaultResult<InvokeResponseBody> {
    authorize(&window)?;
    state
        .run(move |app| app.operation(command, &SystemRecycleBin))
        .await
}

#[tauri::command]
pub async fn run_import<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, Host>,
    request_id: String,
    command: Value,
    channel: Channel<ImportProgress>,
) -> Result<Reply, ImportError> {
    authorize(&window).map_err(import_error)?;
    let stop = state
        .imports
        .lock()
        .map_err(|_| import_error(invalid()))?
        .start(&request_id, 1, "已有导入正在进行，请等待完成或先取消。")
        .map_err(import_error)?;
    let result = state
        .run(move |app| {
            let pick = |title: &str| {
                authorize(&window)?;
                match window
                    .dialog()
                    .file()
                    .set_parent(&window)
                    .set_title(title)
                    .blocking_pick_folder()
                {
                    Some(FilePath::Path(path)) => Ok(Some(path)),
                    Some(FilePath::Url(_)) => Err(invalid()),
                    None => Ok(None),
                }
            };
            let mut phase = None;
            let mut last = Instant::now();
            let notify = |progress: ImportProgress| {
                if phase != Some(progress.phase)
                    || progress.total == Some(progress.completed)
                    || last.elapsed() >= Duration::from_millis(80)
                {
                    phase = Some(progress.phase);
                    last = Instant::now();
                    if channel.send(progress).is_err() {
                        stop.store(true, Ordering::Relaxed);
                    }
                }
            };
            Ok(app.run_import(command, &stop, pick, notify))
        })
        .await;
    state
        .imports
        .lock()
        .map_err(|_| import_error(invalid()))?
        .finish(&request_id);
    result.map_err(import_error)?
}

#[tauri::command]
pub async fn cancel_import<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, Host>,
    request_id: String,
) -> VaultResult<()> {
    authorize(&window)?;
    state
        .imports
        .lock()
        .map_err(|_| invalid())?
        .cancel(request_id)
}

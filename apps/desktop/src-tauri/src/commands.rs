use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};

use lifedesk_search::SearchHit;
use lifedesk_vault::{VaultInfo, VaultResult};
use serde_json::Value;
use tauri::{
    async_runtime::spawn_blocking,
    ipc::{InvokeBody, InvokeResponseBody, Request},
    Runtime, State, WebviewWindow,
};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::{
    desktop::{invalid, Desktop},
    error,
    index::cancelled,
    storage::valid_name,
};

#[derive(Clone, Default)]
pub struct Host {
    pub ready: Arc<OnceLock<VaultResult<Desktop>>>,
    requests: Arc<Mutex<Requests>>,
}

#[derive(Default)]
struct Requests {
    active: HashMap<String, Arc<AtomicBool>>,
    // Cancellation may arrive before the async command starts running.
    early: VecDeque<String>,
}

impl Host {
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Desktop) -> VaultResult<T> + Send + 'static,
    ) -> VaultResult<T> {
        let ready = self.ready.clone();
        spawn_blocking(move || work(ready.wait().as_ref().map_err(Clone::clone)?))
            .await
            .map_err(|_| error("internal", "本机操作中断，请核对当前记录后再继续。"))?
    }
}

#[tauri::command]
pub async fn desktop(state: State<'_, Host>, command: Value) -> VaultResult<InvokeResponseBody> {
    state.run(move |app| app.execute(command)).await
}

#[tauri::command]
pub async fn choose_vault<R: Runtime>(
    state: State<'_, Host>,
    window: WebviewWindow<R>,
    name: Option<String>,
) -> VaultResult<Option<VaultInfo>> {
    state
        .run(move |app| {
            let title = match &name {
                Some(child) => {
                    valid_name(child)?;
                    format!("选择新知识库「{child}」的上级目录")
                }
                None => "打开本机知识库目录".to_owned(),
            };
            match window
                .dialog()
                .file()
                .set_parent(&window)
                .set_title(title)
                .blocking_pick_folder()
            {
                Some(FilePath::Path(root)) => app.register(&root, name.as_deref()).map(Some),
                Some(FilePath::Url(_)) => Err(invalid()),
                None => Ok(None),
            }
        })
        .await
}

#[tauri::command]
pub async fn backup_state<R: Runtime>(
    state: State<'_, Host>,
    window: WebviewWindow<R>,
) -> VaultResult<bool> {
    state
        .run(move |app| {
            let chosen = window
                .dialog()
                .file()
                .set_parent(&window)
                .set_title("备份本机状态（不含笔记文件和附件）")
                .add_filter("SQLite", &["sqlite3"])
                .set_file_name("LifeDesk.sqlite3")
                .blocking_save_file();
            match chosen {
                Some(FilePath::Path(path)) => {
                    app.backup(&path)?;
                    Ok(true)
                }
                Some(FilePath::Url(_)) => Err(invalid()),
                None => Ok(false),
            }
        })
        .await
}

#[tauri::command]
pub async fn paste_image(state: State<'_, Host>, request: Request<'_>) -> VaultResult<String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(invalid());
    };
    if bytes.len() > 32 * 1024 * 1024 {
        return Err(error("tooLarge", "图片不能大于 32 MiB"));
    }
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .filter(|v| v.len() <= 128)
            .map(str::to_owned)
            .ok_or_else(invalid)
    };
    let vault = header("x-vault-id")?;
    let note = header("x-note-id")?;
    let mime = header("x-image-type")?;
    let bytes = bytes.clone();
    state
        .run(move |app| {
            Ok(app
                .storage
                .vault
                .paste_image(&vault, &note, &mime, &bytes)?
                .relative_path)
        })
        .await
}

fn check_id(id: &str) -> VaultResult<()> {
    if id.is_empty()
        || id.len() > 128
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(invalid());
    }
    Ok(())
}

#[tauri::command]
pub async fn search_notes(
    state: State<'_, Host>,
    request_id: String,
    query: Value,
) -> VaultResult<Vec<SearchHit>> {
    check_id(&request_id)?;
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut requests = state.requests.lock().map_err(|_| invalid())?;
        if let Some(pos) = requests.early.iter().position(|id| id == &request_id) {
            requests.early.remove(pos);
            return Err(cancelled());
        }
        if requests.active.len() >= 16 || requests.active.contains_key(&request_id) {
            return Err(error("busy", "已有检索正在进行，请稍后重试。"));
        }
        requests.active.insert(request_id.clone(), stop.clone());
    }
    let result = state
        .run(move |app| {
            let query = serde_json::from_value(query).map_err(|_| invalid())?;
            app.index.search(&query, &stop)
        })
        .await;
    state
        .requests
        .lock()
        .map_err(|_| invalid())?
        .active
        .remove(&request_id);
    result
}

#[tauri::command]
pub fn cancel_search(state: State<'_, Host>, request_id: String) -> VaultResult<()> {
    check_id(&request_id)?;
    let mut requests = state.requests.lock().map_err(|_| invalid())?;
    if let Some(stop) = requests.active.get(&request_id) {
        stop.store(true, Ordering::Relaxed);
    } else {
        if requests.early.len() == 64 {
            requests.early.pop_front();
        }
        requests.early.push_back(request_id);
    }
    Ok(())
}

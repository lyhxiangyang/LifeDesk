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
    pub(crate) imports: Arc<Mutex<Requests>>,
}

#[derive(Default)]
pub(crate) struct Requests {
    active: HashMap<String, Arc<AtomicBool>>,
    // Cancellation may arrive before the async command starts running.
    early: VecDeque<String>,
}

impl Requests {
    pub fn start(&mut self, id: &str, limit: usize, busy: &str) -> VaultResult<Arc<AtomicBool>> {
        check_id(id)?;
        if self.active.len() >= limit || self.active.contains_key(id) {
            return Err(error("busy", busy));
        }
        let early = self.early.iter().position(|key| key == id);
        if let Some(pos) = early {
            self.early.remove(pos);
        }
        let stop = Arc::new(AtomicBool::new(early.is_some()));
        self.active.insert(id.into(), stop.clone());
        Ok(stop)
    }

    pub fn finish(&mut self, id: &str) {
        self.active.remove(id);
    }

    pub fn cancel(&mut self, id: String) -> VaultResult<()> {
        check_id(&id)?;
        if let Some(stop) = self.active.get(&id) {
            stop.store(true, Ordering::Relaxed);
        } else if !self.early.contains(&id) {
            if self.early.len() == 64 {
                self.early.pop_front();
            }
            self.early.push_back(id);
        }
        Ok(())
    }
}

impl Host {
    pub(crate) async fn run<T: Send + 'static>(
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
    let stop = state.requests.lock().map_err(|_| invalid())?.start(
        &request_id,
        16,
        "已有检索正在进行，请稍后重试。",
    )?;
    let result = state
        .run(move |app| {
            if stop.load(Ordering::Relaxed) {
                return Err(cancelled());
            }
            let query = serde_json::from_value(query).map_err(|_| invalid())?;
            app.index.search(&query, &stop)
        })
        .await;
    state
        .requests
        .lock()
        .map_err(|_| invalid())?
        .finish(&request_id);
    result
}

#[tauri::command]
pub fn cancel_search(state: State<'_, Host>, request_id: String) -> VaultResult<()> {
    state
        .requests
        .lock()
        .map_err(|_| invalid())?
        .cancel(request_id)
}

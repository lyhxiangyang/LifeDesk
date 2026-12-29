//! Commands for the local main webview. The renderer never receives a Vault,
//! a credential handle, an HTTP client or access to the protected state areas.
use lifedesk_assistant::{
    Area, Assistant, AssistantError, AssistantRequest, AssistantResult, Delta, Result, Routing,
    SaveService, Service, Settings, Snapshot, Storage, Usage,
};
use lifedesk_vault::{StateArea, Vault};
use serde_json::Value;
use std::sync::Arc;
use tauri::{async_runtime::spawn_blocking, ipc::Channel, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

const PREFIX: &str = "assistant.";

struct NativeStorage(Arc<Vault>);

impl Storage for NativeStorage {
    fn get(&self, area: Area, key: &str) -> Result<Option<Value>> {
        let value = match area {
            Area::Preferences => self.0.get_json(StateArea::Preferences, key),
            Area::Usage => self.0.get_json(StateArea::Usage, &format!("{PREFIX}{key}")),
            Area::Memories => self.0.get_json(StateArea::Memories, key),
        };
        value.map_err(|_| AssistantError::STATE)
    }

    fn put(&self, area: Area, key: &str, value: &Value) -> Result<()> {
        let result = match area {
            Area::Preferences => self.0.put_json(StateArea::Preferences, key, value),
            Area::Usage => self
                .0
                .put_json(StateArea::Usage, &format!("{PREFIX}{key}"), value),
            Area::Memories => return Err(AssistantError::PERMISSION_DENIED),
        };
        result.map_err(|_| AssistantError::STATE)
    }

    fn usage(&self) -> Result<Vec<Value>> {
        Ok(self
            .0
            .list_json(StateArea::Usage)
            .map_err(|_| AssistantError::STATE)?
            .into_iter()
            .filter(|entry| entry.key.starts_with(PREFIX))
            .map(|entry| entry.value)
            .collect())
    }

    fn vaults(&self) -> Result<Vec<(String, String)>> {
        Ok(self
            .0
            .list_vaults()
            .map_err(|_| AssistantError::STATE)?
            .into_iter()
            .map(|vault| (vault.id, vault.name))
            .collect())
    }

    fn note(&self, vault_id: &str, doc_id: &str) -> Result<Snapshot> {
        let note = self
            .0
            .read_note(vault_id, doc_id)
            .map_err(|_| AssistantError::STALE_NOTE)?;
        if note.info.vault_id != vault_id || note.info.id != doc_id {
            return Err(AssistantError::STALE_NOTE);
        }
        Ok(Snapshot {
            version: note.info.version,
            content: note.content,
        })
    }
}

pub struct AssistantState(Assistant);

impl AssistantState {
    pub fn new(vault: Arc<Vault>) -> Self {
        Self(Assistant::new(Arc::new(NativeStorage(vault))))
    }

    fn client(&self, window: &WebviewWindow) -> Result<Assistant> {
        let url = window
            .url()
            .map_err(|_| AssistantError::PERMISSION_DENIED)?;
        let local = matches!(
            (url.scheme(), url.host_str(), url.port()),
            ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None)
        ) || (cfg!(debug_assertions)
            && url.origin().ascii_serialization() == "http://127.0.0.1:1420");
        if !local || window.label() != "main" {
            return Err(AssistantError::PERMISSION_DENIED);
        }
        Ok(self.0.clone())
    }
}

fn confirm(window: &WebviewWindow, text: &str) -> bool {
    window
        .dialog()
        .message(text)
        .title("知行空间 · AI 服务")
        .buttons(MessageDialogButtons::OkCancel)
        .blocking_show()
}

async fn background<T: Send + 'static>(
    task: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    spawn_blocking(task)
        .await
        .map_err(|_| AssistantError::INTERNAL)?
}

#[tauri::command]
pub async fn assistant_settings(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
) -> Result<Settings> {
    let client = state.client(&window)?;
    background(move || client.settings()).await
}

#[tauri::command]
pub async fn assistant_save_service(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
    service: SaveService,
) -> Result<Service> {
    let client = state.client(&window)?;
    background(move || client.save_service(service, |prompt| confirm(&window, prompt))).await
}

#[tauri::command]
pub async fn assistant_remove_service(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
    service_id: String,
    recipient_id: String,
) -> Result<()> {
    let client = state.client(&window)?;
    background(move || {
        client.remove_service(&service_id, &recipient_id, |prompt| {
            confirm(&window, prompt)
        })
    })
    .await
}

#[tauri::command]
pub async fn assistant_set_routing(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
    routing: Routing,
    revision: String,
) -> Result<Settings> {
    let client = state.client(&window)?;
    background(move || client.set_routing(routing, &revision, |prompt| confirm(&window, prompt)))
        .await
}

#[tauri::command]
pub async fn assistant_usage(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
) -> Result<Vec<Usage>> {
    let client = state.client(&window)?;
    background(move || client.usage()).await
}

#[tauri::command]
pub async fn assistant_test(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
    request_id: String,
    service_id: String,
    recipient_id: String,
) -> Result<Usage> {
    state
        .client(&window)?
        .test(request_id, service_id, recipient_id)
        .await
}

#[tauri::command]
pub async fn assistant_send(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
    request: AssistantRequest,
    channel: Channel<Delta>,
) -> Result<AssistantResult> {
    state
        .client(&window)?
        .send(request, |delta| {
            channel.send(delta).map_err(|_| AssistantError::CANCELLED)
        })
        .await
}

#[tauri::command]
pub async fn assistant_cancel(
    window: WebviewWindow,
    state: State<'_, AssistantState>,
    request_id: String,
) -> Result<bool> {
    state.client(&window)?.cancel(&request_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn adapter_uses_shared_vault_current_disk_and_only_native_state_areas() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("lifedesk-assistant-{}-{nonce}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let notes = root.join("notes");
        fs::create_dir(&notes).unwrap();
        {
            let vault = Arc::new(Vault::open(root.join("state")).unwrap());
            let id = vault.register_root(&notes).unwrap().id;
            let initial = vault.create_note(&id, "sample.md", "虚构样本").unwrap();
            let storage = NativeStorage(vault.clone());
            let first = storage.note(&id, &initial.info.id).unwrap();
            assert_eq!(first.version, initial.info.version);
            fs::write(notes.join("sample.md"), "外部变化").unwrap();
            let updated = storage.note(&id, &initial.info.id).unwrap();
            assert_ne!(updated.version, first.version);
            assert_eq!(updated.content, "外部变化");
            assert!(storage.note(&id, "../state").is_err());
            assert!(storage.put(Area::Memories, "m1", &json!({})).is_err());
            vault
                .put_json(StateArea::Memories, "m1", &json!({"enabled":false}))
                .unwrap();
            assert_eq!(
                storage.get(Area::Memories, "m1").unwrap(),
                Some(json!({"enabled":false}))
            );
            storage
                .put(
                    Area::Usage,
                    "q1",
                    &json!({"status":"incomplete","inputTokens":null}),
                )
                .unwrap();
            vault
                .put_json(StateArea::Usage, "other", &json!({}))
                .unwrap();
            storage
                .put(Area::Preferences, "assistant.scope.demo", &Value::Null)
                .unwrap();
            assert_eq!(storage.usage().unwrap().len(), 1);
        }
        {
            let reopened = NativeStorage(Arc::new(Vault::open(root.join("state")).unwrap()));
            assert_eq!(
                reopened.get(Area::Usage, "q1").unwrap().unwrap()["status"],
                "incomplete"
            );
            assert_eq!(
                reopened
                    .get(Area::Preferences, "assistant.scope.demo")
                    .unwrap(),
                Some(Value::Null)
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}

//! Commands for the local main webview. The renderer never receives a Vault,
//! a credential handle, an HTTP client or access to the protected state areas.
use lifedesk_assistant::{
    Area, Assistant, AssistantError, AssistantRequest, AssistantResult, CodexLimits, Delta,
    LocalAgent, Result, Routing, SaveService, Service, Settings, Snapshot, Storage, Usage,
};
use lifedesk_vault::{StateArea, Vault};
use serde_json::Value;
use std::sync::Arc;
use tauri::{async_runtime::spawn_blocking, ipc::Channel, Runtime, State, WebviewWindow};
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

    fn client<R: Runtime>(&self, window: &WebviewWindow<R>) -> Result<Assistant> {
        let url = window
            .url()
            .map_err(|_| AssistantError::PERMISSION_DENIED)?;
        if !crate::local_page(&url) || window.label() != "main" {
            return Err(AssistantError::PERMISSION_DENIED);
        }
        Ok(self.0.clone())
    }
}

fn confirm<R: Runtime>(window: &WebviewWindow<R>, text: &str) -> bool {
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
pub async fn assistant_discover<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AssistantState>,
) -> Result<Vec<LocalAgent>> {
    let client = state.client(&window)?;
    background(move || Ok(client.discover())).await
}

#[tauri::command]
pub async fn assistant_codex_limits<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AssistantState>,
) -> Result<CodexLimits> {
    let client = state.client(&window)?;
    background(move || client.codex_limits()).await
}

#[tauri::command]
pub async fn assistant_settings<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AssistantState>,
) -> Result<Settings> {
    let client = state.client(&window)?;
    background(move || client.settings()).await
}

#[tauri::command]
pub async fn assistant_save_service<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AssistantState>,
    service: SaveService,
) -> Result<Service> {
    let client = state.client(&window)?;
    background(move || client.save_service(service, |prompt| confirm(&window, prompt))).await
}

#[tauri::command]
pub async fn assistant_remove_service<R: Runtime>(
    window: WebviewWindow<R>,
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
pub async fn assistant_set_routing<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AssistantState>,
    routing: Routing,
    revision: String,
) -> Result<Settings> {
    let client = state.client(&window)?;
    background(move || client.set_routing(routing, &revision, |prompt| confirm(&window, prompt)))
        .await
}

#[tauri::command]
pub async fn assistant_usage<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AssistantState>,
) -> Result<Vec<Usage>> {
    let client = state.client(&window)?;
    background(move || client.usage()).await
}

#[tauri::command]
pub async fn assistant_test<R: Runtime>(
    window: WebviewWindow<R>,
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
pub async fn assistant_send<R: Runtime>(
    window: WebviewWindow<R>,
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
pub async fn assistant_cancel<R: Runtime>(
    window: WebviewWindow<R>,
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
    fn legacy_settings_reopen_with_an_optional_effort_in_the_same_vault() {
        let root = tempfile::tempdir().unwrap();
        let open = || Arc::new(Vault::open(root.path().join("state")).unwrap());
        let key = "assistant.settings.v1";
        let id = "765cb69b-1d6c-4f96-a978-19c21f39d836";
        let old = json!({
            "revision":"v1", "defaultServiceId":id, "bindings":[],
            "services":[{
                "id":id, "recipientId":"0b96331b-35a6-40d8-a345-e10933c121b0",
                "name":"虚构服务", "account":"fixture", "model":"deepseek-flash",
                "endpoint":"https://api.deepseek.com/chat/completions", "stream":false, "price":null
            }]
        });
        open()
            .put_json(
                StateArea::Preferences,
                key,
                &json!({"settings":old, "retired":[]}),
            )
            .unwrap();
        let original = AssistantState::new(open()).0.settings().unwrap();
        assert_eq!(serde_json::to_value(original).unwrap(), old);
        // This edit keeps the original slot and has no retired slots. It does
        // not read, install or remove a credential, nor contact the endpoint.
        for effort in [Some("max"), None] {
            let client = AssistantState::new(open()).0;
            let mut input = old["services"][0].clone();
            input["effort"] = json!(effort);
            client
                .save_service(serde_json::from_value(input).unwrap(), |_| true)
                .unwrap();
            drop(client);
            let reopened = AssistantState::new(open()).0.settings().unwrap();
            let mut expected = old.clone();
            expected["revision"] = json!(reopened.revision);
            if let Some(level) = effort {
                expected["services"][0]["effort"] = json!(level);
            }
            assert_eq!(serde_json::to_value(reopened).unwrap(), expected);
        }
    }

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

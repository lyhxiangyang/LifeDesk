//! Fixed replies for the debug chat journey. No provider, credential store or transport.
use crate::{commands, local_page};
use lifedesk_assistant::{
    AssistantError as Error, AssistantRequest, AssistantResult, Delta, Purpose, Result, Role,
    Routing, Service, Settings, Usage,
};
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::{ipc::Channel, Builder, State, WebviewWindow, Wry};

#[derive(serde::Deserialize)]
pub struct Turn {
    input: String,
    answer: String,
}

pub struct Script {
    phase: &'static str,
    turns: [Turn; 2],
    calls: AtomicUsize,
}

pub fn builder(phase: &'static str, turns: [Turn; 2]) -> Builder<Wry> {
    // Keep the production ACL and disk/search commands. Only expose the two
    // model operations used by these tests, under their existing command names.
    Builder::default()
        .manage(Script {
            phase,
            turns,
            calls: AtomicUsize::new(0),
        })
        .invoke_handler(tauri::generate_handler![
            commands::desktop,
            commands::search_notes,
            commands::cancel_search,
            assistant_settings,
            assistant_send
        ])
}

fn authorize(window: &WebviewWindow) -> Result<()> {
    if window.label() != "main" || !window.url().is_ok_and(|url| local_page(&url)) {
        return Err(Error::PERMISSION_DENIED);
    }
    Ok(())
}

#[tauri::command]
async fn assistant_settings(window: WebviewWindow) -> Result<Settings> {
    authorize(&window)?;
    Ok(Settings {
        services: vec![Service {
            id: "local".into(),
            recipient_id: "fixture".into(),
            name: "观察记录".into(),
            endpoint: "https://journey-chat.invalid/v1".into(),
            account: "local".into(),
            model: "fixed".into(),
            effort: None,
            stream: true,
            price: None,
        }],
        revision: "1".into(),
        routing: Routing {
            default_service_id: Some("local".into()),
            bindings: vec![],
        },
    })
}

impl Script {
    pub fn complete(&self) -> bool {
        let expected = match self.phase {
            "chat" => 2,
            "review" => 1,
            _ => 0,
        };
        self.calls.load(Ordering::Relaxed) == expected
    }

    fn reply(&self, request: &AssistantRequest) -> Result<String> {
        let call = self.calls.fetch_add(1, Ordering::Relaxed);
        let prior = match (self.phase, call, request.purpose) {
            ("chat", 0 | 1, Purpose::Answer) => call,
            ("review", 0, Purpose::Organize) => 2,
            _ => return Err(Error::INVALID_INPUT),
        };
        let (history, remainder) = request.history.as_chunks::<2>();
        if request.service_id != "local"
            || request.recipient_id != "fixture"
            || request.scope.doc_id.is_some()
            || request.scope.vault_ids.len() != 1
            || !request.memories.is_empty()
            || !remainder.is_empty()
            || history.len() != prior
        {
            return Err(Error::INVALID_INPUT);
        }
        for ([question, answer], turn) in history.iter().zip(&self.turns) {
            if question.role != Role::User
                || question.text != turn.input
                || answer.role != Role::Assistant
                || answer.text != turn.answer
                || question.request_id != answer.request_id
            {
                return Err(Error::INVALID_INPUT);
            }
        }
        if let Some(turn) = self.turns.get(prior) {
            if request.input != turn.input || request.notes.is_empty() {
                return Err(Error::NO_CONTEXT);
            }
            return Ok(turn.answer.clone());
        }
        // The real organizer must discover both destinations from local search.
        let items = history
            .iter()
            .map(|[m, _]| json!({"text":m.text, "kind":"fact", "quote":m.text}))
            .collect::<Vec<_>>();
        Ok(json!({"items":items}).to_string())
    }
}

#[tauri::command]
async fn assistant_send(
    window: WebviewWindow,
    request: AssistantRequest,
    channel: Channel<Delta>,
    script: State<'_, Script>,
) -> Result<AssistantResult> {
    authorize(&window)?;
    let text = script.reply(&request)?;
    let request_id = request.request_id;
    channel
        .send(Delta {
            request_id: request_id.clone(),
            text: text.clone(),
        })
        .map_err(|_| Error::CANCELLED)?;
    Ok(AssistantResult {
        request_id: request_id.clone(),
        text,
        omitted: 0,
        partial_note: false,
        notes: request.notes,
        memories: request.memories,
        history: request.history,
        usage: Usage {
            request_id,
            service_id: request.service_id,
            recipient_id: request.recipient_id,
            model: "fixed".into(),
            purpose: request.purpose,
            started_at: 0,
            duration_ms: 0,
            status: "ok".into(),
            input_tokens: None,
            output_tokens: None,
            price: None,
            estimated_cost: None,
        },
    })
}

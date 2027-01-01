//! Native AI boundary. Only validated, registered services may
//! receive requests. Storage and OS credential operations run off the UI thread.
mod config;
mod context;
mod credentials;
mod local_agent;
mod transport;
mod types;

#[cfg(test)]
mod tests;

pub use types::*;

use context::{Context, Receipt};
use credentials::Credentials;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::task::spawn_blocking;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use AssistantError as Error;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgent {
    pub id: String,
    pub name: String,
    pub status: String,
    pub models: Vec<String>,
    pub default_model: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub reasoning_efforts: BTreeMap<String, Vec<String>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub default_efforts: BTreeMap<String, String>,
    pub account: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Area {
    Preferences,
    Usage,
    Memories,
}

pub struct Snapshot {
    pub version: String,
    pub content: String,
}

/// Preferences and Usage are private to native code. Only read saved notes by
/// registered identity, never arbitrary paths, renderer excerpts or drafts.
pub trait Storage: Send + Sync {
    fn get(&self, area: Area, key: &str) -> Result<Option<Value>>;
    fn put(&self, area: Area, key: &str, value: &Value) -> Result<()>;
    fn usage(&self) -> Result<Vec<Value>>;
    fn vaults(&self) -> Result<Vec<(String, String)>>;
    fn note(&self, vault_id: &str, doc_id: &str) -> Result<Snapshot>;
}

#[derive(Serialize, Deserialize)]
struct Record {
    usage: Usage,
    receipt: Option<Receipt>,
}

enum Target {
    Api(Zeroizing<String>),
    // Pin a catalog-checked model across preflight and the fresh turn process.
    Agent(Option<String>),
}

struct Prepared {
    service: Service,
    target: Target,
    context: Context,
    usage: Usage,
}

#[derive(Default)]
struct Requests {
    // None marks the instant a result has been accepted for durable storage.
    running: HashMap<String, Option<CancellationToken>>,
    early_cancels: HashMap<String, Instant>,
}

struct Active {
    id: String,
    token: CancellationToken,
    requests: Arc<Mutex<Requests>>,
}

impl Drop for Active {
    fn drop(&mut self) {
        if let Ok(mut requests) = self.requests.lock() {
            requests.running.remove(&self.id);
        }
        self.token.cancel();
    }
}

#[derive(Clone)]
pub struct Assistant {
    store: Arc<dyn Storage>,
    credentials: Arc<dyn Credentials>,
    #[cfg(test)]
    test_agent: Option<Arc<tests::Agent>>,
    requests: Arc<Mutex<Requests>>,
    gate: Arc<Mutex<()>>,
    timeout: Duration,
}

impl Assistant {
    /// Explicit settings action only. Run on the same blocking pool as saving a service.
    pub fn discover(&self) -> Vec<LocalAgent> {
        #[cfg(test)]
        if let Some(agent) = &self.test_agent {
            return agent.discover();
        }
        local_agent::discover()
    }

    /// Manual metadata refresh only. Independent of discovery and chat requests.
    pub fn codex_limits(&self) -> Result<CodexLimits> {
        local_agent::limits()
    }

    fn check_agent(&self, service: &Service) -> Result<()> {
        #[cfg(test)]
        if let Some(agent) = &self.test_agent {
            return agent.check(service, false).map(|_| ());
        }
        local_agent::check(service)
    }

    async fn generate_agent(
        &self,
        service: &Service,
        checked_model: Option<&str>,
        messages: Vec<Value>,
        probe: bool,
    ) -> Result<local_agent::Reply> {
        #[cfg(test)]
        if let Some(agent) = &self.test_agent {
            return agent
                .generate(service, checked_model, messages, probe, self.timeout)
                .await;
        }
        local_agent::generate(service, checked_model, messages, probe, self.timeout).await
    }

    pub fn new(store: Arc<dyn Storage>) -> Self {
        Self {
            store,
            credentials: Arc::new(credentials::Native),
            #[cfg(test)]
            test_agent: None,
            requests: Arc::default(),
            gate: Arc::default(),
            timeout: Duration::from_secs(120),
        }
    }

    fn start(&self, id: &str) -> Result<Active> {
        if !config::identifier(id) {
            return Err(Error::INVALID_INPUT);
        }
        let mut requests = self.requests.lock().map_err(|_| Error::INTERNAL)?;
        if requests.running.contains_key(id) {
            return Err(Error::DUPLICATE_REQUEST);
        }
        if requests
            .early_cancels
            .remove(id)
            .is_some_and(|at| at.elapsed() < Duration::from_secs(30))
        {
            return Err(Error::CANCELLED);
        }
        let token = CancellationToken::new();
        requests.running.insert(id.to_owned(), Some(token.clone()));
        Ok(Active {
            id: id.to_owned(),
            token,
            requests: self.requests.clone(),
        })
    }

    pub fn cancel(&self, id: &str) -> Result<bool> {
        if !config::identifier(id) {
            return Err(Error::INVALID_INPUT);
        }
        let mut requests = self.requests.lock().map_err(|_| Error::INTERNAL)?;
        if let Some(token) = requests.running.get(id) {
            let Some(token) = token else { return Ok(false) };
            token.cancel();
            return Ok(true);
        }
        // A stop IPC can overtake send before its future is polled.
        requests
            .early_cancels
            .retain(|_, at| at.elapsed() < Duration::from_secs(30));
        if requests.early_cancels.len() < 256 {
            requests.early_cancels.insert(id.to_owned(), Instant::now());
        }
        Ok(false)
    }

    fn cancel_all(&self) -> Result<()> {
        for token in self
            .requests
            .lock()
            .map_err(|_| Error::INTERNAL)?
            .running
            .values()
            .flatten()
        {
            token.cancel();
        }
        Ok(())
    }

    fn record(&self, id: &str) -> Result<Option<Record>> {
        self.store
            .get(Area::Usage, id)?
            .map(|v| serde_json::from_value(v).map_err(|_| Error::STATE))
            .transpose()
    }

    fn persist_record(&self, usage: &Usage, receipt: Option<Receipt>) -> Result<()> {
        let value = serde_json::to_value(Record {
            usage: usage.clone(),
            receipt,
        })
        .map_err(|_| Error::STATE)?;
        self.store.put(Area::Usage, &usage.request_id, &value)
    }

    pub fn usage(&self) -> Result<Vec<Usage>> {
        let mut records = self
            .store
            .usage()?
            .into_iter()
            .map(|v| {
                serde_json::from_value::<Record>(v)
                    .map(|r| r.usage)
                    .map_err(|_| Error::STATE)
            })
            .collect::<Result<Vec<_>>>()?;
        records.sort_by_key(|u| std::cmp::Reverse(u.started_at));
        Ok(records)
    }

    fn prepare(
        &self,
        mut request: AssistantRequest,
        probe: bool,
        token: CancellationToken,
    ) -> Result<Prepared> {
        if self.record(&request.request_id)?.is_some() {
            return Err(Error::DUPLICATE_REQUEST);
        }
        let settings = self.settings()?;
        let registered = settings.service(&request.service_id, &request.recipient_id)?;
        // Reorganizing retained memories has no active conversation to inherit.
        let chat_summary = request.model_choice.is_some() && request.purpose == Purpose::Organize;
        if chat_summary && request.history.is_empty() && request.notes.is_empty() {
            return Err(Error::INVALID_INPUT);
        }
        let service = registered.for_request(request.purpose, request.model_choice.take())?;
        let target = if service.is_agent() {
            let changed = service.model != registered.model;
            let checked = local_agent::inspect_request(&token, async {
                #[cfg(test)]
                if let Some(agent) = &self.test_agent {
                    return agent.preflight(&service, changed).await;
                }
                local_agent::verify(&service, changed).await
            })?;
            Target::Agent(checked)
        } else {
            Target::Api(credentials::load(self.credentials.as_ref(), &service)?)
        };
        // Account checks and keychain prompts can take time. Resolve sources after
        // access is granted, with no intervening changes to the service registry.
        let _gate = self.gate.lock().map_err(|_| Error::INTERNAL)?;
        if token.is_cancelled() {
            return Err(Error::CANCELLED);
        }
        if self.settings()?.revision != settings.revision {
            return Err(Error::RECIPIENT_CHANGED);
        }
        let id = request.request_id.clone();
        let purpose = request.purpose;
        let context = if probe {
            Context::probe()
        } else {
            context::build(self, request, &settings)?
        };
        // A forged or out-of-scope history entry cannot turn a retained-only
        // operation into a chat summary.
        if chat_summary && context.history.is_empty() && context.notes.is_empty() {
            return Err(Error::INVALID_INPUT);
        }
        if token.is_cancelled() {
            return Err(Error::CANCELLED);
        }
        let usage = Usage {
            request_id: id,
            service_id: service.id.clone(),
            recipient_id: service.recipient_id.clone(),
            model: match &target {
                Target::Agent(Some(model)) => model.clone(),
                _ => service.model.clone(),
            },
            purpose,
            started_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| Error::STATE)?
                .as_millis() as u64,
            duration_ms: 0,
            status: Error::INCOMPLETE.code.into(),
            input_tokens: None,
            output_tokens: None,
            price: service.price.clone(),
            estimated_cost: None,
        };
        // Reserve before contacting a potentially billable service. A crash leaves
        // an unknown cost, never a successful receipt or a replayable request.
        self.persist_record(&usage, None)?;
        Ok(Prepared {
            service,
            target,
            context,
            usage,
        })
    }

    fn complete(
        &self,
        mut prepared: Prepared,
        output: Result<transport::Output>,
        active: Active,
        started: Instant,
    ) -> Result<AssistantResult> {
        let _gate = self.gate.lock().map_err(|_| Error::INTERNAL)?;
        self.requests
            .lock()
            .map_err(|_| Error::INTERNAL)?
            .running
            .insert(active.id.clone(), None);
        let usage = &mut prepared.usage;
        usage.duration_ms = started.elapsed().as_millis() as u64;
        let context = &mut prepared.context;
        let outcome = if active.token.is_cancelled() {
            Err(Error::CANCELLED)
        } else {
            output.and_then(|output| {
                if let Some(receipt) = &mut context.receipt {
                    receipt.finish(usage.purpose, &output.text)?;
                }
                usage.input_tokens = output.tokens.prompt_tokens;
                usage.output_tokens = output.tokens.completion_tokens;
                usage.estimated_cost = estimate(usage);
                Ok(output.text)
            })
        };
        usage.status = outcome
            .as_ref()
            .map_or_else(|error| error.code, |_| "ok")
            .into();
        let receipt = if outcome.is_ok() {
            context.receipt.take()
        } else {
            None
        };
        self.persist_record(usage, receipt)?;
        Ok(AssistantResult {
            request_id: usage.request_id.clone(),
            text: outcome?,
            omitted: context.omitted,
            partial_note: context.partial_note,
            notes: prepared.context.notes,
            memories: prepared.context.memories,
            history: prepared.context.history,
            usage: prepared.usage,
        })
    }

    async fn run(
        &self,
        request: AssistantRequest,
        probe: bool,
        mut emit: impl FnMut(Delta) -> Result<()>,
    ) -> Result<AssistantResult> {
        let active = self.start(&request.request_id)?;
        let worker = self.clone();
        let token = active.token.clone();
        let mut prepared = spawn_blocking(move || worker.prepare(request, probe, token))
            .await
            .map_err(|_| Error::INTERNAL)??;
        let started = Instant::now();
        let messages = std::mem::take(&mut prepared.context.messages);
        // Keep both transports inside select! so cancellation drops the live
        // response or child process before finalizing the same usage record.
        let generate = async {
            match &prepared.target {
                Target::Agent(checked) => {
                    let reply = self
                        .generate_agent(&prepared.service, checked.as_deref(), messages, probe)
                        .await?;
                    prepared.usage.model = reply.model;
                    transport::Output::agent(reply.text, reply.tokens)
                }
                Target::Api(key) => {
                    transport::generate(
                        &prepared.service,
                        key,
                        messages,
                        probe,
                        self.timeout,
                        |text| {
                            if active.token.is_cancelled() {
                                return Err(Error::CANCELLED);
                            }
                            emit(Delta {
                                request_id: active.id.clone(),
                                text,
                            })
                        },
                    )
                    .await
                }
            }
        };
        let output = tokio::select! {
            biased;
            _ = active.token.cancelled() => Err(Error::CANCELLED),
            result = generate => result,
        };
        let worker = self.clone();
        spawn_blocking(move || worker.complete(prepared, output, active, started))
            .await
            .map_err(|_| Error::INTERNAL)?
    }

    pub async fn send(
        &self,
        request: AssistantRequest,
        emit: impl FnMut(Delta) -> Result<()>,
    ) -> Result<AssistantResult> {
        self.run(request, false, emit).await
    }

    pub async fn test(
        &self,
        request_id: String,
        service_id: String,
        recipient_id: String,
    ) -> Result<Usage> {
        let request = AssistantRequest {
            request_id,
            service_id,
            recipient_id,
            purpose: Purpose::Test,
            model_choice: None,
            scope: Scope::default(),
            input: String::new(),
            history: vec![],
            notes: vec![],
            memories: vec![],
        };
        self.run(request, true, |_| Ok(())).await.map(|r| r.usage)
    }
}

fn estimate(usage: &Usage) -> Option<f64> {
    let price = usage.price.as_ref()?;
    let input = usage.input_tokens? as f64;
    let output = usage.output_tokens? as f64;
    let total = (input * price.input_per_million + output * price.output_per_million) / 1_000_000.0;
    total.is_finite().then_some(total)
}

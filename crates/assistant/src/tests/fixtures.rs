use super::*;
use serde_json::json;
use std::{
    collections::VecDeque,
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Notify,
    task::JoinHandle,
};

#[derive(Default)]
pub struct Local {
    pub values: Mutex<HashMap<(Area, String), Value>>,
    pub documents: Mutex<HashMap<(String, String), Snapshot>>,
    pub fail_write: AtomicBool,
}

impl Storage for Local {
    fn get(&self, area: Area, key: &str) -> Result<Option<Value>> {
        Ok(self
            .values
            .lock()
            .unwrap()
            .get(&(area, key.into()))
            .cloned())
    }
    fn put(&self, area: Area, key: &str, value: &Value) -> Result<()> {
        if self.fail_write.load(Ordering::SeqCst) {
            return Err(Error::STATE);
        }
        self.values
            .lock()
            .unwrap()
            .insert((area, key.into()), value.clone());
        Ok(())
    }
    fn usage(&self) -> Result<Vec<Value>> {
        Ok(self
            .values
            .lock()
            .unwrap()
            .iter()
            .filter(|((area, _), _)| *area == Area::Usage)
            .map(|(_, v)| v.clone())
            .collect())
    }
    fn vaults(&self) -> Result<Vec<(String, String)>> {
        Ok(["v1", "v2", "v3"]
            .into_iter()
            .map(|v| (v.into(), v.into()))
            .collect())
    }
    fn note(&self, vault: &str, doc: &str) -> Result<Snapshot> {
        let documents = self.documents.lock().unwrap();
        let snapshot = documents
            .get(&(vault.into(), doc.into()))
            .ok_or(Error::STALE_NOTE)?;
        Ok(Snapshot {
            version: snapshot.version.clone(),
            content: snapshot.content.clone(),
        })
    }
}

impl Local {
    pub fn save(&self, vault: &str, doc: &str, text: &str) -> NoteRef {
        let revision = context::digest(text);
        self.documents.lock().unwrap().insert(
            (vault.into(), doc.into()),
            Snapshot {
                version: revision.clone(),
                content: text.into(),
            },
        );
        NoteRef {
            vault_id: vault.into(),
            doc_id: doc.into(),
            revision,
            start: 0,
            end: text.len(),
        }
    }
    pub fn forget(&self, key: &str) {
        self.values
            .lock()
            .unwrap()
            .remove(&(Area::Memories, key.into()));
    }
    pub fn remember(
        &self,
        id: &str,
        version: &str,
        request_id: &str,
        text: &str,
        enabled: bool,
    ) -> MemoryRef {
        self.put(
            Area::Memories,
            id,
            &json!({"conversationId":id,"items":[
                {"id":"i1","version":version,"requestId":request_id,"text":text,"enabled":enabled},
                {"id":"i2","version":"1","requestId":request_id,"text":"不要附上未选中的条目"}
            ]}),
        )
        .unwrap();
        MemoryRef {
            memory_id: id.into(),
            item_id: "i1".into(),
            version: version.into(),
        }
    }
}

#[derive(Default)]
pub struct Keys {
    pub slots: Mutex<HashMap<String, Vec<u8>>>,
    pub fail_remove: AtomicBool,
}

impl Credentials for Keys {
    fn read(&self, slot: &str) -> Result<Zeroizing<Vec<u8>>> {
        self.slots
            .lock()
            .unwrap()
            .get(slot)
            .cloned()
            .map(Zeroizing::new)
            .ok_or(Error::CREDENTIAL_MISSING)
    }
    fn write(&self, slot: &str, bytes: &[u8]) -> Result<()> {
        self.slots
            .lock()
            .unwrap()
            .insert(slot.to_owned(), bytes.to_owned());
        Ok(())
    }
    fn remove(&self, slot: &str) -> Result<()> {
        if self.fail_remove.load(Ordering::SeqCst) {
            return Err(Error::CREDENTIAL_STORE);
        }
        self.slots.lock().unwrap().remove(slot);
        Ok(())
    }
}

pub struct Server {
    pub endpoint: String,
    calls: Arc<Mutex<Vec<Value>>>,
    replies: Arc<Mutex<VecDeque<(String, bool)>>>,
    listener: JoinHandle<()>,
    pub received: Arc<Notify>,
    pub closed: Arc<Notify>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

impl Server {
    pub async fn listen() -> Self {
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/chat/completions", tcp.local_addr().unwrap());
        let calls = Arc::new(Mutex::new(vec![]));
        let replies = Arc::new(Mutex::new(VecDeque::<(String, bool)>::new()));
        let received = Arc::new(Notify::new());
        let closed = Arc::new(Notify::new());
        let listener = tokio::spawn({
            let (calls, replies, received, closed) = (
                calls.clone(),
                replies.clone(),
                received.clone(),
                closed.clone(),
            );
            async move {
                while let Ok((mut socket, _)) = tcp.accept().await {
                    let mut raw = vec![];
                    let mut buf = [0; 4096];
                    loop {
                        let n = socket.read(&mut buf).await.unwrap();
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        let Some(end) = raw.windows(4).position(|v| v == b"\r\n\r\n") else {
                            continue;
                        };
                        let headers = std::str::from_utf8(&raw[..end])
                            .unwrap()
                            .to_ascii_lowercase();
                        let len: usize = headers
                            .lines()
                            .find_map(|v| v.strip_prefix("content-length: "))
                            .unwrap()
                            .parse()
                            .unwrap();
                        if raw.len() < end + 4 + len {
                            continue;
                        }
                        assert!(headers.starts_with("post /v1/chat/completions "));
                        assert!(!headers.contains("authorization:"));
                        calls
                            .lock()
                            .unwrap()
                            .push(serde_json::from_slice(&raw[end + 4..]).unwrap());
                        break;
                    }
                    let (reply, stall) = replies
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or_else(|| ("HTTP/1.1 500 Error\r\n\r\n".into(), false));
                    received.notify_one();
                    let _ = socket.write_all(reply.as_bytes()).await;
                    if stall {
                        let _ = socket.read(&mut buf).await;
                        closed.notify_one();
                    }
                }
            }
        });
        Self {
            endpoint,
            calls,
            replies,
            listener,
            received,
            closed,
        }
    }

    pub fn reply(&self, status: u16, mime: &str, body: &str) {
        let response = format!("HTTP/1.1 {status} Result\r\nContent-Type: {mime}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len());
        self.replies.lock().unwrap().push_back((response, false));
    }
    pub fn completion(&self, text: &str) {
        let body = json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":10}});
        self.reply(200, "application/json", &body.to_string());
    }
    pub fn summary(&self, text: &str) {
        self.completion(&json!({"items":[{"text":text,"kind":"fact","quote":text}]}).to_string());
    }
    pub fn stall(&self, body: &str) {
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}"
        );
        self.replies.lock().unwrap().push_back((response, true));
    }
    pub fn disconnect(&self) {
        self.replies
            .lock()
            .unwrap()
            .push_back((String::new(), false));
    }
    pub fn redirect(&self, other: &Server) {
        let response = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: {}\r\nContent-Length: 0\r\n\r\n",
            other.endpoint
        );
        self.replies.lock().unwrap().push_back((response, false));
    }
    pub fn count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
    pub fn last(&self) -> Value {
        self.calls.lock().unwrap().last().unwrap().clone()
    }
}

pub struct Fixture {
    pub a: Server,
    pub b: Server,
    pub store: Arc<Local>,
    pub keys: Arc<Keys>,
    pub client: Assistant,
    pub first: Service,
    pub second: Service,
}

pub fn form(endpoint: &str) -> SaveService {
    SaveService {
        id: None,
        recipient_id: None,
        name: "虚构服务".into(),
        endpoint: endpoint.into(),
        account: "team".into(),
        model: "sample".into(),
        effort: None,
        stream: true,
        api_key: Some(Zeroizing::new("fixture-only".to_owned())),
        price: Some(Price {
            currency: "CNY".into(),
            version: "v1".into(),
            input_per_million: 1.0,
            output_per_million: 2.0,
        }),
    }
}

pub fn edit(service: &Service) -> SaveService {
    SaveService {
        id: Some(service.id.clone()),
        recipient_id: Some(service.recipient_id.clone()),
        account: service.account.clone(),
        api_key: None,
        ..form(&service.endpoint)
    }
}

pub fn request(service: &Service, id: &str) -> AssistantRequest {
    AssistantRequest {
        request_id: id.into(),
        service_id: service.id.clone(),
        recipient_id: service.recipient_id.clone(),
        purpose: Purpose::Answer,
        model_choice: None,
        scope: Scope {
            conversation_id: "c1".into(),
            vault_ids: vec!["v1".into(), "v2".into(), "v3".into()],
            ..Scope::default()
        },
        input: "本周安排".into(),
        history: vec![],
        memories: vec![],
        notes: vec![],
    }
}

pub fn with_model(
    mut request: AssistantRequest,
    model: &str,
    effort: Option<&str>,
) -> AssistantRequest {
    request.model_choice = Some(ModelChoice {
        model: model.into(),
        effort: effort.map(str::to_owned),
    });
    request
}

pub fn history(id: &str, text: &str) -> HistoryMessage {
    HistoryMessage {
        request_id: id.into(),
        role: Role::Assistant,
        text: text.into(),
    }
}

impl Fixture {
    pub async fn new() -> Self {
        let a = Server::listen().await;
        let b = Server::listen().await;
        let store = Arc::new(Local::default());
        let keys = Arc::new(Keys::default());
        let client = Assistant {
            credentials: keys.clone(),
            ..Assistant::new(store.clone())
        };
        let first = client.save_service(form(&a.endpoint), |_| true).unwrap();
        let second = client.save_service(form(&b.endpoint), |_| true).unwrap();
        let fixture = Self {
            a,
            b,
            store,
            keys,
            client,
            first,
            second,
        };
        fixture.routes(false);
        fixture
    }

    pub fn routes(&self, revoke: bool) {
        let mut bindings = vec![
            Binding {
                vault_id: "v2".into(),
                mode: Mode::Service,
                service_id: Some(self.second.id.clone()),
            },
            Binding {
                vault_id: "v3".into(),
                mode: Mode::Disabled,
                service_id: None,
            },
        ];
        if revoke {
            bindings.push(Binding {
                vault_id: "v1".into(),
                mode: Mode::Disabled,
                service_id: None,
            });
        }
        let revision = self.client.settings().unwrap().revision;
        self.client
            .set_routing(
                Routing {
                    default_service_id: Some(self.first.id.clone()),
                    bindings,
                },
                &revision,
                |_| true,
            )
            .unwrap();
    }

    pub fn restart(&self) -> Assistant {
        Assistant {
            credentials: self.keys.clone(),
            ..Assistant::new(self.store.clone())
        }
    }

    pub fn ask(&self, id: &str) -> AssistantRequest {
        request(&self.first, id)
    }

    pub async fn send(&self, request: AssistantRequest) -> Result<AssistantResult> {
        self.client.send(request, |_| Ok(())).await
    }
}

pub fn fails<T>(value: Result<T>, error: Error) {
    assert_eq!(value.err(), Some(error));
}

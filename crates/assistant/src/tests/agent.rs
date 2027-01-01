use super::*;
use std::sync::atomic::AtomicBool;
use tokio::sync::Notify;

mod choices;

// Per-client fixture: the tests never inspect a real CLI, keychain or account.
#[derive(Default)]
pub(crate) struct Agent {
    login: Mutex<Option<&'static str>>,
    calls: Mutex<Vec<Value>>,
    reply: Mutex<Option<Result<String>>>,
    stall_preflight: AtomicBool,
    checking: Notify,
    started: Notify,
    dropped: CancellationToken,
}

impl Agent {
    fn attach(client: &mut Assistant) -> Arc<Self> {
        let agent = Arc::new(Self::default());
        *agent.login.lock().unwrap() = Some("account-a");
        client.test_agent = Some(agent.clone());
        agent
    }

    pub(crate) fn discover(&self) -> Vec<LocalAgent> {
        let login = *self.login.lock().unwrap();
        vec![LocalAgent {
            id: "codex".into(),
            name: "Codex".into(),
            account: login.unwrap_or_default().into(),
            status: if login.is_some() {
                "ready"
            } else {
                "signedOut"
            }
            .into(),
            default_model: "example-model".into(),
            models: vec!["example-model".into()],
            reasoning_efforts: BTreeMap::from([(
                "example-model".into(),
                vec!["low".into(), "max".into(), "persistent".into()],
            )]),
            default_efforts: BTreeMap::from([("example-model".into(), "low".into())]),
        }]
    }

    pub(crate) fn check(&self, service: &Service, require_catalog: bool) -> Result<Option<String>> {
        assert_eq!(service.endpoint, "assistant://codex");
        let agent = &self.discover()[0];
        if agent.status != "ready" {
            return Err(Error::UNAUTHORIZED);
        }
        if agent.account != service.account {
            return Err(Error::RECIPIENT_CHANGED);
        }
        if require_catalog || service.effort.is_some() {
            return agent
                .resolve_model(&service.model, service.effort.as_deref())
                .map(Some);
        }
        Ok(None)
    }

    pub(crate) async fn preflight(
        &self,
        service: &Service,
        require_catalog: bool,
    ) -> Result<Option<String>> {
        if self.stall_preflight.swap(false, Ordering::SeqCst) {
            let _guard = self.dropped.clone().drop_guard();
            self.checking.notify_one();
            return std::future::pending().await;
        }
        self.check(service, require_catalog)
    }

    pub(crate) async fn generate(
        &self,
        service: &Service,
        checked_model: Option<&str>,
        messages: Vec<Value>,
        probe: bool,
        timeout: Duration,
    ) -> Result<local_agent::Reply> {
        assert!(!timeout.is_zero());
        assert_eq!(
            self.check(service, checked_model.is_some())?.as_deref(),
            checked_model
        );
        self.calls.lock().unwrap().push(json!({
            "probe": probe, "model": service.model, "configuredEffort": service.effort, "messages": messages
        }));
        self.started.notify_one();
        let reply = self.reply.lock().unwrap().take();
        let Some(reply) = reply else {
            let _guard = self.dropped.clone().drop_guard();
            return std::future::pending().await;
        };
        Ok(local_agent::Reply {
            model: if service.model == "default" {
                self.discover()[0].default_model.clone()
            } else {
                service.model.clone()
            },
            text: reply?,
            tokens: transport::Tokens {
                prompt_tokens: Some(7),
                completion_tokens: Some(4),
            },
        })
    }

    fn answer(&self, text: &str) {
        *self.reply.lock().unwrap() = Some(Ok(text.into()));
    }

    fn last(&self) -> Value {
        self.calls.lock().unwrap().last().unwrap().clone()
    }
}

fn agent_form() -> SaveService {
    SaveService {
        account: "account-a".into(),
        model: "default".into(),
        stream: false,
        price: None,
        api_key: None,
        ..form("assistant://codex")
    }
}

fn change_to_agent(service: &Service) -> SaveService {
    SaveService {
        id: Some(service.id.clone()),
        recipient_id: Some(service.recipient_id.clone()),
        ..agent_form()
    }
}

fn chosen(service: &Service, id: &str) -> AssistantRequest {
    let mut turn = request(service, id);
    turn.scope.selected_service_id = Some(service.id.clone());
    turn
}

fn organize(service: &Service, id: &str) -> AssistantRequest {
    let mut turn = chosen(service, id);
    turn.purpose = Purpose::Organize;
    turn.input.clear();
    turn
}

#[tokio::test]
async fn keyless_agent_round_trips_discovery_probe_and_native_confirmation() {
    // The test build's default Credentials errors on *any* read, write or delete.
    let store = Arc::new(Local::default());
    let mut client = Assistant::new(store.clone());
    let agent = Agent::attach(&mut client);
    assert_eq!(
        serde_json::to_value(client.discover()).unwrap(),
        json!([{
            "id":"codex", "name":"Codex", "status":"ready", "account":"account-a",
            "defaultModel":"example-model", "models":["example-model"],
            "reasoningEfforts":{"example-model":["low","max","persistent"]},
            "defaultEfforts":{"example-model":"low"}
        }])
    );
    fails(
        client.save_service(agent_form(), |_| false),
        Error::CANCELLED,
    );
    assert_eq!(client.settings().unwrap().revision, "initial");
    let saved = client
        .save_service(agent_form(), |prompt| {
            assert!(prompt.contains("外部助手 Codex") && prompt.contains("联网"));
            assert!(prompt.contains("account-a") && prompt.contains("助手默认"));
            true
        })
        .unwrap();
    let mut restart = Assistant::new(store);
    restart.test_agent = Some(agent.clone());
    let settings = restart.settings().unwrap();
    assert!(settings.resolve(None).is_none());
    let wire = serde_json::to_value(&settings).unwrap();
    assert!(wire.get("agents").is_none());
    assert_eq!(wire["services"][0]["endpoint"], "assistant://codex");
    assert!(wire["services"][0].get("apiKey").is_none());
    agent.answer("OK");
    let usage = restart
        .test("probe".into(), saved.id.clone(), saved.recipient_id.clone())
        .await
        .unwrap();
    assert_eq!(usage.status, "ok");
    assert_eq!(usage.input_tokens, Some(7));
    assert_eq!(usage.output_tokens, Some(4));
    assert!(usage.price.is_none() && usage.estimated_cost.is_none());
    assert!(restart.record("probe").unwrap().unwrap().receipt.is_none());
    assert_eq!(
        agent.last(),
        json!({"probe":true, "model":"default", "configuredEffort":null,
        "messages":[{"role":"user","content":"Reply only OK."}]})
    );
    restart
        .remove_service(&saved.id, &saved.recipient_id, |prompt| {
            assert!(prompt.contains("不会退出外部账户"));
            true
        })
        .unwrap();
    assert!(restart.settings().unwrap().services.is_empty());
}

#[test]
fn reject_untrusted_endpoints_input_options_and_unverified_accounts_before_confirmation() {
    let mut client = Assistant::new(Arc::new(Local::default()));
    let agent = Agent::attach(&mut client);
    let reject = |form, error| {
        fails(
            client.save_service(form, |_| panic!("unexpected dialog")),
            error,
        );
    };
    for endpoint in [
        "/tmp/codex",
        "file:///tmp/codex",
        "assistant://other",
        "assistant://codex/",
        "assistant://codex/extra",
        "assistant://codex?path=x",
        "assistant://user@codex",
        "assistant://codex#x",
        "assistant://CODEX",
        "assistant://codex:443",
        "assistant://codex\n",
        "assistant://%63odex",
    ] {
        reject(
            SaveService {
                endpoint: endpoint.into(),
                ..agent_form()
            },
            Error::INVALID_ENDPOINT,
        );
    }
    for model in ["", " ", "-c", "/tmp/model", "../model", "model --flag"] {
        reject(
            SaveService {
                model: model.into(),
                ..agent_form()
            },
            Error::INVALID_INPUT,
        );
    }
    for (model, effort) in [
        ("default", ""),
        ("default", "MAX"),
        ("default", "max\n"),
        ("default", "unknown"),
        ("default", "high"),
        ("custom-id", "max"),
    ] {
        reject(
            SaveService {
                model: model.into(),
                effort: Some(effort.into()),
                ..agent_form()
            },
            Error::INVALID_MODEL_SETTINGS,
        );
    }
    reject(
        SaveService {
            stream: true,
            ..agent_form()
        },
        Error::INVALID_INPUT,
    );
    reject(
        SaveService {
            price: form("").price,
            ..agent_form()
        },
        Error::INVALID_INPUT,
    );
    for key in ["", "fixture-only"] {
        reject(
            SaveService {
                api_key: Some(Zeroizing::new(key.into())),
                ..agent_form()
            },
            Error::INVALID_INPUT,
        );
    }
    reject(
        SaveService {
            account: "forged".into(),
            ..agent_form()
        },
        Error::RECIPIENT_CHANGED,
    );
    *agent.login.lock().unwrap() = None;
    reject(agent_form(), Error::UNAUTHORIZED);
    assert_eq!(client.settings().unwrap().revision, "initial");
    assert!(agent.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn effort_only_edits_keep_codex_identity_grants_and_prior_receipts() {
    let mut f = Fixture::new().await;
    let agent = Agent::attach(&mut f.client);
    let saved = f
        .client
        .save_service(change_to_agent(&f.second), |_| true)
        .unwrap();
    f.routes(false);
    let prior = f.client.settings().unwrap();
    agent.answer("旧回答");
    f.send(chosen(&saved, "first")).await.unwrap();
    let change = || SaveService {
        effort: Some("persistent".into()),
        ..change_to_agent(&saved)
    };
    fails(f.client.save_service(change(), |_| false), Error::CANCELLED);
    assert_eq!(f.client.settings().unwrap().revision, prior.revision);
    let updated = f
        .client
        .save_service(change(), |prompt| {
            prompt.contains("persistent") && prompt.contains("沿用") && prompt.contains("account-a")
        })
        .unwrap();
    assert_eq!(updated.recipient_id, saved.recipient_id);
    let reopened = f.restart().settings().unwrap();
    assert_eq!(reopened.resolve(Some("v2")), Some(saved.id.as_str()));
    assert_eq!(reopened.resolve(None), prior.resolve(None));
    assert_eq!(reopened.resolve(Some("v3")), None);
    let mut follow = chosen(&saved, "follow");
    follow.history.push(history("first", "旧回答"));
    follow.notes.push(f.store.save("v2", "doc", "获准资料"));
    agent.answer("新回答");
    let result = f.send(follow).await.unwrap();
    assert_eq!(
        (result.history.len(), result.notes.len(), result.omitted),
        (1, 1, 0)
    );
    assert_eq!(agent.last()["configuredEffort"], "persistent");
}

#[tokio::test]
async fn stale_efforts_block_send_and_probe_but_do_not_lock_out_repair_or_removal() {
    let mut f = Fixture::new().await;
    let agent = Agent::attach(&mut f.client);
    let codex = f
        .client
        .save_service(change_to_agent(&f.second), |_| true)
        .unwrap();
    f.routes(false);
    let key = "assistant.settings.v1";
    let mut raw = f.store.get(Area::Preferences, key).unwrap().unwrap();
    for item in raw["settings"]["services"].as_array_mut().unwrap() {
        item["effort"] = if item["id"] == codex.id {
            json!("high")
        } else {
            json!("obsolete")
        };
    }
    f.store.put(Area::Preferences, key, &raw).unwrap();
    assert_eq!(
        serde_json::to_value(f.client.settings().unwrap()).unwrap(),
        raw["settings"]
    );
    for service in [&f.first, &codex] {
        fails(
            f.send(chosen(service, "stale")).await,
            Error::INVALID_MODEL_SETTINGS,
        );
        fails(
            f.client
                .test(
                    "probe".into(),
                    service.id.clone(),
                    service.recipient_id.clone(),
                )
                .await,
            Error::INVALID_MODEL_SETTINGS,
        );
    }
    assert!(agent.calls.lock().unwrap().is_empty());
    assert!(f.client.usage().unwrap().is_empty());
    assert_eq!((f.a.count(), f.b.count()), (0, 0));
    fails(
        f.client
            .remove_service(&codex.id, &f.first.recipient_id, |_| true),
        Error::RECIPIENT_CHANGED,
    );
    let fixed = f
        .client
        .save_service(change_to_agent(&codex), |_| true)
        .unwrap();
    assert_eq!(fixed.recipient_id, codex.recipient_id);
    assert!(serde_json::to_value(&fixed)
        .unwrap()
        .get("effort")
        .is_none());
    agent.answer("恢复");
    f.send(chosen(&fixed, "stale")).await.unwrap();
    f.client
        .remove_service(&f.first.id, &f.first.recipient_id, |_| true)
        .unwrap();
    assert!(f.keys.slots.lock().unwrap().is_empty());
    let settings = f.client.settings().unwrap();
    assert_eq!(settings.resolve(None), None);
    assert_eq!(settings.resolve(Some("v2")), Some(codex.id.as_str()));
}

#[tokio::test]
async fn unrelated_retired_api_key_cannot_prevent_agent_management() {
    let mut f = Fixture::new().await;
    Agent::attach(&mut f.client);
    f.keys.fail_remove.store(true, Ordering::SeqCst);
    fails(
        f.client
            .remove_service(&f.second.id, &f.second.recipient_id, |_| true),
        Error::CREDENTIAL_STORE,
    );
    let service = f.client.save_service(agent_form(), |_| true).unwrap();
    let revision = f.client.settings().unwrap().revision;
    f.client
        .set_routing(
            Routing {
                default_service_id: Some(service.id.clone()),
                bindings: vec![],
            },
            &revision,
            |_| true,
        )
        .unwrap();
    f.client
        .remove_service(&service.id, &service.recipient_id, |_| true)
        .unwrap();
    assert_eq!(f.keys.slots.lock().unwrap().len(), 2);
    f.keys.fail_remove.store(false, Ordering::SeqCst);
    f.client.save_service(edit(&f.first), |_| true).unwrap();
    assert_eq!(f.keys.slots.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn changing_backend_or_external_account_revokes_routes_and_receipts() {
    let mut f = Fixture::new().await;
    let agent = Agent::attach(&mut f.client);
    let save = |form| f.client.save_service(form, |_| true).unwrap();
    let converted = save(change_to_agent(&f.second));
    assert_eq!(converted.id, f.second.id);
    assert_ne!(converted.recipient_id, f.second.recipient_id);
    assert!(f.client.settings().unwrap().resolve(Some("v2")).is_none());
    assert!(!f
        .keys
        .slots
        .lock()
        .unwrap()
        .contains_key(&f.second.recipient_id));
    f.routes(false);
    let updated = save(SaveService {
        model: "example-model".into(),
        ..change_to_agent(&converted)
    });
    assert_eq!(updated.recipient_id, converted.recipient_id);
    let mut settings = f.client.settings().unwrap();
    assert_eq!(settings.resolve(Some("v2")), Some(updated.id.as_str()));
    settings.routing.default_service_id = Some(updated.id.clone());
    f.client
        .set_routing(settings.routing, &settings.revision, |text| {
            text.contains("外部助手 Codex") && text.contains("可能联网")
        })
        .unwrap();
    agent.answer("旧账号独有");
    f.send(chosen(&updated, "before")).await.unwrap();
    assert_eq!(agent.last()["model"], "example-model");

    *agent.login.lock().unwrap() = None;
    fails(
        f.send(chosen(&updated, "signed-out")).await,
        Error::UNAUTHORIZED,
    );
    *agent.login.lock().unwrap() = Some("account-b");
    fails(
        f.send(chosen(&updated, "stale")).await,
        Error::RECIPIENT_CHANGED,
    );
    fails(
        f.client
            .test(
                "probe".into(),
                updated.id.clone(),
                updated.recipient_id.clone(),
            )
            .await,
        Error::RECIPIENT_CHANGED,
    );
    assert_eq!(agent.calls.lock().unwrap().len(), 1);
    let changed = save(SaveService {
        account: "account-b".into(),
        ..change_to_agent(&updated)
    });
    assert_ne!(changed.recipient_id, updated.recipient_id);
    let revoked = f.client.settings().unwrap();
    assert!(revoked.resolve(None).is_none() && revoked.resolve(Some("v2")).is_none());
    fails(
        f.send(chosen(&updated, "prior-id")).await,
        Error::RECIPIENT_CHANGED,
    );
    let mut new = chosen(&changed, "new-id");
    new.history.push(history("before", "旧账号独有"));
    new.notes.push(f.store.save("v2", "note", "以前授权的库"));
    agent.answer("新账号");
    assert_eq!(f.send(new).await.unwrap().omitted, 2);
    let body = agent.last().to_string();
    assert!(!body.contains("旧账号独有") && !body.contains("以前授权的库"));

    f.routes(false);
    let to_api = || SaveService {
        endpoint: f.b.endpoint.clone(),
        ..edit(&changed)
    };
    fails(
        f.client.save_service(to_api(), |_| true),
        Error::CREDENTIAL_MISSING,
    );
    // Converting an assistant back to an API must not retire a non-existent key.
    f.keys.fail_remove.store(true, Ordering::SeqCst);
    let api = save(SaveService {
        api_key: form("").api_key,
        ..to_api()
    });
    assert_ne!(api.recipient_id, changed.recipient_id);
    assert!(f.client.settings().unwrap().resolve(Some("v2")).is_none());
    assert!(f.keys.slots.lock().unwrap().contains_key(&api.recipient_id));
    assert_eq!((f.a.count(), f.b.count()), (0, 0));
}

#[test]
fn v1_custom_api_uses_original_slot_and_cannot_be_reinterpreted_as_an_agent() {
    let store = Arc::new(Local::default());
    let keys = Arc::new(Keys::default());
    let client = Assistant {
        credentials: keys.clone(),
        ..Assistant::new(store.clone())
    };
    let id = "c415a06c-9048-40d6-8508-48bba39d3199";
    let recipient = "2b38b015-b920-42f4-956c-949b10074540";
    let endpoint = "https://example.invalid/team/v1/chat/completions";
    let mut old = json!({
        "settings":{
            "services":[{"id":id,"name":"旧服务","endpoint":endpoint,"account":"team",
                         "model":"model-a","stream":false,"price":null,"recipientId":recipient}],
            "defaultServiceId":id,"revision":"previous",
            "bindings":[{"vaultId":"v2","mode":"disabled","serviceId":null}]
        },
        "retired":[]
    });
    let old_service = serde_json::from_value(old["settings"]["services"][0].clone()).unwrap();
    credentials::install(keys.as_ref(), &old_service, "fixture-only").unwrap();
    store
        .put(Area::Preferences, "assistant.settings.v1", &old)
        .unwrap();
    let settings = client.settings().unwrap();
    assert_eq!(serde_json::to_value(&settings).unwrap(), old["settings"]);
    let mut model = edit(settings.service(id, recipient).unwrap());
    model.model = "model-b".into();
    let changed = client
        .save_service(model, |text| text.contains(endpoint))
        .unwrap();
    assert_eq!(changed.recipient_id, recipient);
    assert_eq!(
        *credentials::load(keys.as_ref(), &changed).unwrap(),
        "fixture-only"
    );
    let settings = client.settings().unwrap();
    assert_eq!(settings.resolve(None), Some(id));
    assert!(settings.resolve(Some("v2")).is_none());
    old["settings"]["services"][0]["endpoint"] = json!("assistant://codex");
    store
        .put(Area::Preferences, "assistant.settings.v1", &old)
        .unwrap();
    fails(client.settings(), Error::STATE);
}

#[tokio::test]
async fn home_choice_keeps_only_the_chosen_recipients_grants_and_history() {
    let mut f = Fixture::new().await;
    let agent = Agent::attach(&mut f.client);
    let service = f
        .client
        .save_service(change_to_agent(&f.second), |_| true)
        .unwrap();
    f.routes(false);
    let original = f.client.settings().unwrap();
    let a = f.store.save("v1", "one", "默认服务资料");
    let b = f.store.save("v2", "two", "助手资料");
    let disabled = f.store.save("v3", "three", "已停用");
    let mut first = f.ask("api-answer");
    first.input = "仅给默认服务的提问".into();
    first.notes.push(a.clone());
    f.a.completion("默认服务回答");
    f.send(first).await.unwrap();
    let mut record = f.ask("api-record");
    record.purpose = Purpose::Record;
    record.input = "默认服务记忆".into();
    f.a.summary("默认服务记忆");
    f.send(record).await.unwrap();
    let memory = f
        .store
        .remember("c1", "1", "api-record", "默认服务记忆", true);
    let mut second = chosen(&service, "agent-answer");
    second.notes = vec![a, b, disabled];
    second.memories.push(memory.clone());
    second.history.push(HistoryMessage {
        request_id: "api-answer".into(),
        role: Role::User,
        text: "仅给默认服务的提问".into(),
    });
    second.history.push(history("api-answer", "默认服务回答"));
    agent.answer("助手回答");
    let result = f
        .client
        .send(second, |_| panic!("agent must not stream"))
        .await
        .unwrap();
    assert_eq!((result.notes.len(), result.omitted), (1, 5));
    assert_eq!(result.notes[0].vault_id, "v2");
    assert!(result.memories.is_empty() && result.history.is_empty());
    let payload = agent.last().to_string();
    assert!(payload.contains("助手资料"));
    assert!(!payload.contains("默认服务") && !payload.contains("已停用"));

    let mut summary = organize(&service, "agent-summary");
    summary.history.push(history("api-answer", "默认服务回答"));
    summary.history.push(history("agent-answer", "助手回答"));
    summary.memories.push(memory);
    agent.answer(r#"{"items":[{"text":"助手结论","kind":"suggestion","quote":""}]}"#);
    let result = f.send(summary).await.unwrap();
    assert_eq!((result.history.len(), result.omitted), (1, 2));
    assert_eq!(result.history[0].request_id, "agent-answer");
    let payload = agent.last().to_string();
    assert!(payload.contains("助手回答") && !payload.contains("默认服务"));
    assert_eq!(f.a.count(), 2);
    let mut back = f.ask("back");
    back.history.push(history("agent-answer", "助手回答"));
    back.memories.push(
        f.store
            .remember("c1", "2", "agent-summary", "助手结论", true),
    );
    f.a.completion("默认服务新回答");
    assert_eq!(f.send(back).await.unwrap().omitted, 2);
    assert!(!f.a.last().to_string().contains("助手"));
    assert_eq!(
        serde_json::to_value(f.client.settings().unwrap()).unwrap(),
        serde_json::to_value(original).unwrap()
    );
}

#[tokio::test]
async fn explicit_agent_answers_and_organizes_without_global_default_or_other_sources() {
    let store = Arc::new(Local::default());
    let mut client = Assistant::new(store.clone());
    let agent = Agent::attach(&mut client);
    let service = client.save_service(agent_form(), |_| true).unwrap();
    fails(
        client
            .send(request(&service, "missing-choice"), |_| Ok(()))
            .await,
        Error::PERMISSION_DENIED,
    );
    let mut answer = chosen(&service, "turn");
    answer.notes.push(store.save("v1", "doc", "无权资料"));
    agent.answer("被选中的回答");
    let result = client.send(answer, |_| Ok(())).await.unwrap();
    assert_eq!(result.omitted, 1);
    assert!(!agent.last().to_string().contains("无权资料"));
    let mut summary = organize(&service, "summary");
    summary.history.push(history("turn", "被选中的回答"));
    agent.answer(r#"{"items":[{"text":"建议","kind":"suggestion","quote":""}]}"#);
    let result = client.send(summary, |_| Ok(())).await.unwrap();
    assert_eq!(result.usage.recipient_id, service.recipient_id);
    assert!(agent.last().to_string().contains("被选中的回答"));
    assert!(client.settings().unwrap().resolve(None).is_none());
    client
        .remove_service(&service.id, &service.recipient_id, |_| true)
        .unwrap();
    fails(
        client.send(chosen(&service, "removed"), |_| Ok(())).await,
        Error::UNCONFIGURED,
    );
    assert_eq!(agent.calls.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn manual_selection_cannot_override_other_scopes_purposes_or_recipient_identity() {
    let f = Fixture::new().await;
    let mut mismatch = chosen(&f.first, "wrong-id");
    mismatch.scope.selected_service_id = Some(f.second.id.clone());
    fails(f.send(mismatch).await, Error::PERMISSION_DENIED);
    let mut stale = chosen(&f.second, "wrong-account");
    stale.recipient_id = f.first.recipient_id.clone();
    fails(f.send(stale).await, Error::RECIPIENT_CHANGED);
    for purpose in [Purpose::Append, Purpose::Record] {
        let mut turn = chosen(&f.first, "wrong-purpose");
        turn.purpose = purpose;
        fails(f.send(turn).await, Error::PERMISSION_DENIED);
    }
    for mut turn in [chosen(&f.first, "vault"), organize(&f.first, "summary")] {
        turn.scope.vault_id = Some("v1".into());
        fails(f.send(turn).await, Error::PERMISSION_DENIED);
    }
    let mut single = chosen(&f.first, "single");
    single.scope.vault_id = Some("v1".into());
    single.scope.doc_id = Some("doc".into());
    single.scope.vault_ids = vec!["v1".into()];
    single.notes.push(f.store.save("v1", "doc", "单篇原文"));
    fails(f.send(single).await, Error::PERMISSION_DENIED);
    let mut full = chosen(&f.first, "full");
    full.scope.full_document = true;
    fails(f.send(full).await, Error::PERMISSION_DENIED);
    assert_eq!((f.a.count(), f.b.count()), (0, 0));

    let mut anchored = f.ask("bound");
    anchored.scope.vault_id = Some("v1".into());
    f.a.completion("绑定库的回答");
    f.send(anchored).await.unwrap();
    let restart = f.restart();
    let mut spoof = request(&f.second, "changed-vault");
    spoof.scope.vault_id = Some("v2".into());
    fails(
        restart.send(spoof, |_| Ok(())).await,
        Error::PERMISSION_DENIED,
    );
    fails(
        restart
            .send(chosen(&f.second, "stripped"), |_| Ok(()))
            .await,
        Error::PERMISSION_DENIED,
    );
    assert_eq!(f.b.count(), 0);
}

#[tokio::test]
async fn agent_errors_and_invalid_text_never_generate_receipts_or_use_the_default_api() {
    let mut f = Fixture::new().await;
    let agent = Agent::attach(&mut f.client);
    let service = f.client.save_service(agent_form(), |_| true).unwrap();
    for (id, reply, expected) in [
        ("empty", Ok("  ".into()), Error::INCOMPLETE),
        ("large", Ok("x".repeat(256 * 1024 + 1)), Error::INCOMPLETE),
        ("timeout", Err(Error::TIMEOUT), Error::TIMEOUT),
        ("offline", Err(Error::OFFLINE), Error::OFFLINE),
    ] {
        *agent.reply.lock().unwrap() = Some(reply);
        fails(f.send(chosen(&service, id)).await, expected);
        let record = f.client.record(id).unwrap().unwrap();
        assert_eq!(record.usage.status, expected.code);
        assert!(record.receipt.is_none());
    }
    agent.answer("可整理");
    f.send(chosen(&service, "valid")).await.unwrap();
    let mut invalid = organize(&service, "invalid");
    invalid.history.push(history("valid", "可整理"));
    agent.answer(r#"{"items":[{"text":"异常","kind":"suggestion","quote":"","path":"out.md"}]}"#);
    fails(f.send(invalid).await, Error::INVALID_RESPONSE);
    assert!(f
        .client
        .record("invalid")
        .unwrap()
        .unwrap()
        .receipt
        .is_none());
    let mut empty = organize(&service, "empty-summary");
    empty.history.push(history("invalid", "异常"));
    fails(f.send(empty).await, Error::NO_CONTEXT);
    assert_eq!(agent.calls.lock().unwrap().len(), 6);
    assert_eq!((f.a.count(), f.b.count()), (0, 0));
    f.a.disconnect();
    fails(f.send(f.ask("api-offline")).await, Error::OFFLINE);
    assert_eq!(agent.calls.lock().unwrap().len(), 6);
}

#[tokio::test]
async fn cancelling_preflight_drops_the_check_without_sending_or_reserving_the_request() {
    for revoke in [false, true] {
        let mut f = Fixture::new().await;
        let agent = Agent::attach(&mut f.client);
        let service = f.client.save_service(agent_form(), |_| true).unwrap();
        agent.stall_preflight.store(true, Ordering::SeqCst);
        agent.answer("重试成功");
        let client = f.client.clone();
        let turn = with_model(chosen(&service, "checking"), "example-model", None);
        let task =
            tokio::spawn(async move { client.send(turn, |_| panic!("unexpected delta")).await });
        timeout(Duration::from_secs(2), agent.checking.notified())
            .await
            .unwrap();
        if revoke {
            f.routes(true);
        } else {
            assert!(f.client.cancel("checking").unwrap());
        }
        fails(
            timeout(Duration::from_secs(1), task)
                .await
                .unwrap()
                .unwrap(),
            Error::CANCELLED,
        );
        assert!(agent.dropped.is_cancelled());
        assert!(agent.calls.lock().unwrap().is_empty());
        assert_eq!((f.a.count(), f.b.count()), (0, 0));
        assert!(f.client.record("checking").unwrap().is_none());
        assert!(f
            .store
            .get(
                Area::Preferences,
                &format!("assistant.scope.{}", context::digest("c1"))
            )
            .unwrap()
            .is_none());

        // No reservation was made, so the same ID can pass a fresh identity check.
        let retry = f.send(chosen(&service, "checking")).await.unwrap();
        assert_eq!(retry.text, "重试成功");
        assert_eq!(agent.calls.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn cancelling_or_revoking_an_agent_request_drops_generation_before_completion() {
    for revoke in [false, true] {
        let mut f = Fixture::new().await;
        let agent = Agent::attach(&mut f.client);
        let service = f.client.save_service(agent_form(), |_| true).unwrap();
        let client = f.client.clone();
        let turn = with_model(chosen(&service, "busy"), "example-model", Some("low"));
        let task = tokio::spawn(async move { client.send(turn, |_| Ok(())).await });
        timeout(Duration::from_secs(2), agent.started.notified())
            .await
            .unwrap();
        if revoke {
            f.routes(true);
        } else {
            assert!(f.client.cancel("busy").unwrap());
        }
        fails(
            timeout(Duration::from_secs(2), task)
                .await
                .unwrap()
                .unwrap(),
            Error::CANCELLED,
        );
        assert!(agent.dropped.is_cancelled());
        let record = f.client.record("busy").unwrap().unwrap();
        assert_eq!(record.usage.status, "cancelled");
        assert_eq!(record.usage.model, "example-model");
        assert!(record.receipt.is_none());
        fails(
            f.send(chosen(&service, "busy")).await,
            Error::DUPLICATE_REQUEST,
        );
        assert_eq!(agent.calls.lock().unwrap().len(), 1);
        assert_eq!((f.a.count(), f.b.count()), (0, 0));
    }
}

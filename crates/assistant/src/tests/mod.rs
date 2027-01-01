use super::*;
use serde_json::json;
use std::sync::atomic::Ordering;
use tokio::time::timeout;

mod agent;
mod fixtures;
pub(super) use agent::Agent;
use fixtures::*;

#[test]
fn endpoints_are_canonical_and_never_accept_authority_or_query_credentials() {
    for bad in [
        "http://example.invalid/v1/chat/completions",
        "http://localhost:8000/v1",
        "http://127.1:8000/v1",
        "https://127.0.0.1:8000/",
        "https://[::ffff:127.0.0.1]/v1",
        "https://169.254.169.254/",
        "file://example.invalid/notes",
        "https://@example.invalid",
        "https://account:pass@example.invalid",
        "https://example.invalid/?key=fake",
        "https://example.invalid/#x",
        "https://example.invalid\\x",
        "https://example.invalid\n/test",
    ] {
        fails(transport::endpoint(bad), Error::INVALID_ENDPOINT);
    }
    let url =
        transport::endpoint("https://Example.invalid:443/team/A/v1/chat/completions").unwrap();
    assert_eq!(
        url.as_str(),
        "https://example.invalid/team/A/v1/chat/completions"
    );
}

#[tokio::test]
async fn api_effort_must_match_the_exact_preset_and_preserves_credentials_and_routes() {
    let f = Fixture::new().await;
    let endpoint = "https://api.openai.com/v1/chat/completions";
    let new = || SaveService {
        model: "gpt-5.4-mini".into(),
        effort: Some("none".into()),
        ..form(endpoint)
    };
    let revision = f.client.settings().unwrap().revision;
    for input in [
        SaveService {
            effort: Some("max".into()),
            ..new()
        },
        SaveService {
            model: "another".into(),
            ..new()
        },
        SaveService {
            endpoint: f.a.endpoint.clone(),
            ..new()
        },
        SaveService {
            endpoint: endpoint.replace("/v1", "/admin/../v1"),
            ..new()
        },
        SaveService {
            endpoint: endpoint.replace(".com", ".com.invalid"),
            ..new()
        },
    ] {
        fails(
            f.client
                .save_service(input, |_| panic!("unexpected dialog")),
            Error::INVALID_MODEL_SETTINGS,
        );
    }
    assert_eq!(f.client.settings().unwrap().revision, revision);
    assert_eq!(f.keys.slots.lock().unwrap().len(), 2);
    let saved = f
        .client
        .save_service(new(), |prompt| prompt.contains("none"))
        .unwrap();
    let mut settings = f.client.settings().unwrap();
    settings.routing.default_service_id = Some(saved.id.clone());
    let granted = f
        .client
        .set_routing(settings.routing, &settings.revision, |_| true)
        .unwrap();
    let keys = f.keys.slots.lock().unwrap().clone();
    let updated = f
        .client
        .save_service(
            SaveService {
                id: Some(saved.id.clone()),
                recipient_id: Some(saved.recipient_id.clone()),
                api_key: None,
                effort: Some("xhigh".into()),
                ..new()
            },
            |prompt| prompt.contains("xhigh") && prompt.contains("沿用"),
        )
        .unwrap();
    assert_eq!(updated.recipient_id, saved.recipient_id);
    assert_eq!(*f.keys.slots.lock().unwrap(), keys);
    let restored = f.restart().settings().unwrap();
    assert_eq!(
        serde_json::to_value(&restored.routing).unwrap(),
        serde_json::to_value(&granted.routing).unwrap()
    );
    assert_eq!(
        restored
            .service(&saved.id, &saved.recipient_id)
            .unwrap()
            .effort
            .as_deref(),
        Some("xhigh")
    );
    assert_eq!((f.a.count(), f.b.count()), (0, 0));
}

#[tokio::test]
async fn api_choice_uses_only_the_registered_model_and_exact_effort_preset() {
    let f = Fixture::new().await;
    let registered = f
        .client
        .save_service(
            SaveService {
                model: "gpt-5.4-mini".into(),
                effort: Some("high".into()),
                ..form("https://api.openai.com/v1/chat/completions")
            },
            |_| true,
        )
        .unwrap();
    let settings = serde_json::to_value(f.client.settings().unwrap()).unwrap();
    let keys = f.keys.slots.lock().unwrap().clone();
    for (model, effort) in [
        ("another", None),
        ("gpt-5.4-mini", Some("max")),
        ("gpt-5.4-mini", Some("high ")),
    ] {
        fails(
            f.send(with_model(request(&registered, "invalid"), model, effort))
                .await,
            Error::INVALID_MODEL_SETTINGS,
        );
    }
    fails(
        f.send(with_model(f.ask("unknown"), &f.first.model, Some("low")))
            .await,
        Error::INVALID_MODEL_SETTINGS,
    );
    assert!(f.client.usage().unwrap().is_empty());

    // Inspect the prepared request without dispatching to the external URL.
    for (id, level) in [
        ("reset", None),
        ("disabled", Some("none")),
        ("low", Some("low")),
    ] {
        let mut turn = with_model(request(&registered, id), &registered.model, level);
        turn.scope.selected_service_id = Some(registered.id.clone());
        let prepared = f
            .client
            .prepare(turn, false, CancellationToken::new())
            .unwrap();
        assert_eq!(prepared.service.effort.as_deref(), level);
        assert_eq!(prepared.usage.model, registered.model);
        assert_eq!(prepared.usage.price.unwrap().version, "v1");
    }
    f.a.completion("收到");
    let result = f
        .send(with_model(f.ask("compatible"), &f.first.model, None))
        .await
        .unwrap();
    assert_eq!(result.usage.estimated_cost, Some(0.00007));
    assert_eq!(f.a.last()["model"], f.first.model);
    assert!(f.a.last().get("reasoning_effort").is_none());
    assert_eq!(
        serde_json::to_value(f.restart().settings().unwrap()).unwrap(),
        settings
    );
    assert_eq!(*f.keys.slots.lock().unwrap(), keys);
    assert_eq!((f.a.count(), f.b.count()), (1, 0));
}

#[tokio::test]
async fn credentials_are_scoped_to_recipient_and_never_saved_with_settings() {
    let f = Fixture::new().await;
    let mut change = edit(&f.first);
    change.model = "second-model".into();
    let same = f.client.save_service(change, |_| true).unwrap();
    assert_eq!(same.recipient_id, f.first.recipient_id);
    let mut changed_url = edit(&same);
    changed_url.endpoint = format!("{}/tenant", f.a.endpoint);
    fails(
        f.client.save_service(changed_url, |_| true),
        Error::CREDENTIAL_MISSING,
    );
    let mut changed_account = edit(&same);
    changed_account.account = "another".into();
    fails(
        f.client.save_service(changed_account, |_| true),
        Error::CREDENTIAL_MISSING,
    );
    let mut new_key = edit(&same);
    new_key.api_key = Some(Zeroizing::new("replaced-sample".to_owned()));
    let rotated = f.client.save_service(new_key, |_| true).unwrap();
    assert_ne!(rotated.recipient_id, same.recipient_id);
    assert!(f.client.settings().unwrap().resolve(None).is_none());
    assert!(!f
        .keys
        .slots
        .lock()
        .unwrap()
        .contains_key(&same.recipient_id));
    fails(f.send(f.ask("old")).await, Error::RECIPIENT_CHANGED);
    fails(
        f.send(request(&rotated, "new")).await,
        Error::PERMISSION_DENIED,
    );
    let mut other = edit(&rotated);
    other.account = "another".into();
    other.endpoint = f.b.endpoint.clone();
    other.api_key = Some(Zeroizing::new("fixture-only".to_owned()));
    let different = f.client.save_service(other, |_| true).unwrap();
    assert_ne!(different.recipient_id, rotated.recipient_id);
    let state = serde_json::to_string(&f.client.settings().unwrap()).unwrap();
    assert!(!state.contains("apiKey") && !state.contains("fixture-only"));
    assert_eq!(f.a.count() + f.b.count(), 0);
    f.client
        .remove_service(&different.id, &different.recipient_id, |_| true)
        .unwrap();
    assert!(!f
        .keys
        .slots
        .lock()
        .unwrap()
        .contains_key(&different.recipient_id));
}

#[tokio::test]
async fn a_swapped_slot_or_unconfirmed_config_cannot_release_a_key() {
    let f = Fixture::new().await;
    let old = f.client.settings().unwrap();
    fails(
        f.client.save_service(form(&f.a.endpoint), |_| false),
        Error::CANCELLED,
    );
    fails(
        f.client
            .set_routing(Routing::default(), &old.revision, |_| false),
        Error::CANCELLED,
    );
    assert_eq!(old.revision, f.client.settings().unwrap().revision);
    f.routes(true);
    fails(
        f.client.set_routing(old.routing, &old.revision, |_| true),
        Error::RECIPIENT_CHANGED,
    );
    let other = f.keys.read(&f.second.recipient_id).unwrap();
    f.keys.write(&f.first.recipient_id, &other).unwrap();
    fails(f.send(f.ask("swapped")).await, Error::CREDENTIAL_MISSING);
    f.keys.remove(&f.first.recipient_id).unwrap();
    fails(f.send(f.ask("missing")).await, Error::CREDENTIAL_MISSING);
    assert_eq!(f.a.count(), 0);
}

#[tokio::test]
async fn failed_save_rolls_back_new_slot_and_retired_slots_stay_unroutable() {
    let f = Fixture::new().await;
    f.store.fail_write.store(true, Ordering::SeqCst);
    fails(
        f.client.save_service(form(&f.a.endpoint), |_| true),
        Error::STATE,
    );
    assert_eq!(f.keys.slots.lock().unwrap().len(), 2);
    f.store.fail_write.store(false, Ordering::SeqCst);
    f.keys.fail_remove.store(true, Ordering::SeqCst);
    fails(
        f.client
            .remove_service(&f.second.id, &f.second.recipient_id, |_| true),
        Error::CREDENTIAL_STORE,
    );
    assert!(f
        .restart()
        .settings()
        .unwrap()
        .resolve(Some("v2"))
        .is_none());
    fails(
        f.send(request(&f.second, "removed")).await,
        Error::UNCONFIGURED,
    );
    f.keys.fail_remove.store(false, Ordering::SeqCst);
    f.client.save_service(edit(&f.first), |_| true).unwrap();
    assert_eq!(f.keys.slots.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn two_services_only_receive_exact_permitted_utf8_excerpt() {
    let f = Fixture::new().await;
    let mut a = f.store.save("v1", "d1", "雪松盘点这段不发");
    a.end = "雪松盘点".len();
    let b = f.store.save("v2", "d2", "红枫配送");
    let c = f.store.save("v3", "d3", "本地资料");
    let stale = f.store.save("v1", "changed", "原先版本");
    f.store.save("v1", "changed", "外部改动");
    let mut split = a.clone();
    split.start = 1;
    let mut first = f.ask("q1");
    first.notes = vec![a.clone(), b.clone(), c, stale, split];
    f.a.completion("雪松回复");
    let result = f.send(first).await.unwrap();
    assert_eq!((result.notes.len(), result.omitted), (1, 4));
    assert_eq!(result.usage.estimated_cost, Some(0.00007));
    let sent = f.a.last().to_string();
    assert!(sent.contains("雪松盘点"));
    for denied in [
        "红枫",
        "这段不发",
        "本地资料",
        "外部改动",
        "原先版本",
        "fixture-only",
        &a.revision,
        &f.first.recipient_id,
    ] {
        assert!(!sent.contains(denied));
    }
    let mut second = request(&f.second, "q2");
    second.notes = vec![a, b];
    second.purpose = Purpose::Append;
    second.scope.vault_id = Some("v1".into());
    second.history.push(history("q1", "雪松回复"));
    f.b.completion("答复");
    let reply = f.send(second).await.unwrap();
    assert_eq!(reply.omitted, 2);
    let sent = f.b.last().to_string();
    assert!(sent.contains("红枫配送"));
    assert!(!sent.contains("雪松"));
    assert_eq!((f.a.count(), f.b.count()), (1, 1));
    let usage = f.store.usage().unwrap();
    let stored = serde_json::to_string(&usage).unwrap();
    for denied in ["雪松", "本周安排", "fixture-only", "红枫"] {
        assert!(!stored.contains(denied));
    }
}

#[tokio::test]
async fn direct_record_with_manual_choice_never_takes_ambient_material() {
    let f = Fixture::new().await;
    f.b.completion("先前答复");
    let mut first = request(&f.second, "q1");
    first.scope.vault_id = Some("v2".into());
    f.send(first).await.unwrap();
    let mut record = request(&f.second, "r1");
    record.purpose = Purpose::Record;
    record.notes.push(f.store.save("v2", "d2", "不应传出"));
    record.history.push(history("q1", "先前答复"));
    record
        .memories
        .push(f.store.remember("c1", "1", "q1", "先前答复", true));
    f.b.summary("本周安排");
    assert_eq!(f.send(record).await.unwrap().omitted, 3);
    let sent = f.b.last().to_string();
    assert!(sent.contains("本周安排") && !sent.contains("不应传出") && !sent.contains("先前答复"));
    let mut mismatch = f.ask("r2");
    mismatch.purpose = Purpose::Record;
    mismatch.scope.vault_id = Some("v2".into());
    fails(f.send(mismatch).await, Error::PERMISSION_DENIED);
    assert_eq!(f.a.count(), 0);
}

#[tokio::test]
async fn single_note_is_version_locked_and_never_crosses_conversations_or_documents() {
    let f = Fixture::new().await;
    let note = f.store.save("v1", "doc", "本篇版本");
    let other = f.store.save("v1", "other", "邻栏资料");
    let mut normal = f.ask("n1");
    normal.scope.conversation_id = "other".into();
    f.a.completion("普通聊天");
    f.send(normal).await.unwrap();
    let single = |id: &str| {
        let mut r = f.ask(id);
        r.scope.vault_ids = vec!["v1".into()];
        r.scope.vault_id = Some("v1".into());
        r.scope.doc_id = Some("doc".into());
        r.notes.push(note.clone());
        r
    };
    let mut first = single("s1");
    first.notes.push(other.clone());
    first.history.push(history("n1", "普通聊天"));
    first
        .memories
        .push(f.store.remember("other", "1", "n1", "普通聊天", true));
    f.a.completion("本篇答复");
    let result = f.send(first).await.unwrap();
    assert_eq!(result.omitted, 3);
    let sent = f.a.last().to_string();
    assert!(sent.contains("本篇版本") && !sent.contains("普通聊天") && !sent.contains("邻栏资料"));
    let mut follow = single("s2");
    follow.history.push(history("s1", "本篇答复"));
    f.a.completion("继续");
    assert_eq!(f.send(follow).await.unwrap().history.len(), 1);
    let mut switch = single("s3");
    switch.scope.doc_id = Some("other".into());
    switch.notes = vec![other];
    fails(f.send(switch).await, Error::PERMISSION_DENIED);
    fails(f.send(f.ask("loose")).await, Error::PERMISSION_DENIED);
    f.store.save("v1", "doc", "外部改写");
    fails(f.send(single("stale")).await, Error::STALE_NOTE);
    let mut organize = single("stale-summary");
    organize.purpose = Purpose::Organize;
    organize.input.clear();
    fails(f.send(organize).await, Error::STALE_NOTE);
    assert_eq!(f.a.count(), 3);
}

#[tokio::test]
async fn partial_note_is_marked_and_full_document_never_truncated() {
    let f = Fixture::new().await;
    let note = f
        .store
        .save("v1", "doc", &format!("{}越界末尾", "猫".repeat(16384)));
    let single = |id: &str, full| {
        let mut r = f.ask(id);
        r.scope.vault_ids = vec!["v1".into()];
        r.scope.vault_id = Some("v1".into());
        r.scope.doc_id = Some("doc".into());
        r.scope.full_document = full;
        r.notes.push(note.clone());
        r
    };
    f.a.completion("部分");
    let result = f.send(single("partial", false)).await.unwrap();
    assert!(result.partial_note);
    assert_eq!(result.notes[0].end, 16384 * 3);
    assert!(!f.a.last().to_string().contains("越界末尾"));
    fails(f.send(single("full", true)).await, Error::CONTEXT_TOO_LARGE);
    let mut missing = single("missing", false);
    missing.notes.clear();
    fails(f.send(missing).await, Error::STALE_NOTE);
    assert_eq!(f.a.count(), 1);
}

#[tokio::test]
async fn deleting_a_cross_chat_source_invalidates_answers_and_derived_summaries_after_restart() {
    let f = Fixture::new().await;
    let mut original = f.ask("record");
    original.purpose = Purpose::Record;
    original.scope.vault_id = Some("v1".into());
    original.input = "冬青结论".into();
    f.a.summary("冬青结论");
    f.send(original).await.unwrap();
    // No source conversation is present. Only the retained memory may be selected.
    let source = f.store.remember("c1", "1", "record", "冬青结论", true);
    let mut follow = f.ask("follow");
    follow.scope.conversation_id = "c2".into();
    follow.memories.push(source.clone());
    f.a.completion("冬青派生答复");
    let used = f.send(follow).await.unwrap();
    assert_eq!(used.memories.len(), 1);
    assert!(f.a.last().to_string().contains("冬青结论"));
    assert!(!f.a.last().to_string().contains("不要附上未选中的条目"));

    let mut derived = f.ask("derived");
    derived.scope.conversation_id = "c2".into();
    derived.history.push(history("follow", "冬青派生答复"));
    derived.purpose = Purpose::Organize;
    derived.input.clear();
    f.a.summary("冬青派生记忆");
    assert_eq!(f.send(derived).await.unwrap().history.len(), 1);
    let secondary = f.store.remember("c2", "1", "derived", "冬青派生记忆", true);
    let mut next = f.ask("third");
    next.scope.conversation_id = "c3".into();
    next.memories.push(secondary.clone());
    f.a.completion("冬青二次引用");
    assert_eq!(f.send(next).await.unwrap().memories.len(), 1);

    let restart = f.restart();
    let mixed = |id: &str| {
        let mut turn = f.ask(id);
        turn.scope.conversation_id = "c3".into();
        turn.history.push(history("third", "冬青二次引用"));
        turn.memories = vec![source.clone(), secondary.clone()];
        turn
    };
    f.store.remember("c1", "1", "record", "冬青结论", false);
    f.a.completion("跳过已停用");
    let result = restart.send(mixed("disabled"), |_| Ok(())).await.unwrap();
    assert_eq!(result.omitted, 3);
    assert!(!f.a.last().to_string().contains("冬青"));

    f.store.remember("c1", "2", "record", "冬青结论", true);
    f.a.completion("跳过旧版");
    assert_eq!(
        restart
            .send(mixed("updated"), |_| Ok(()))
            .await
            .unwrap()
            .omitted,
        3
    );
    f.store.remember("c1", "1", "record", "伪造同版", true);
    f.a.completion("跳过改动");
    assert_eq!(
        restart
            .send(mixed("tampered"), |_| Ok(()))
            .await
            .unwrap()
            .omitted,
        3
    );
    f.store.remember("c1", "1", "record", "冬青结论", true);
    f.routes(true);
    f.a.completion("跳过撤权");
    assert_eq!(
        restart
            .send(mixed("revoked"), |_| Ok(()))
            .await
            .unwrap()
            .omitted,
        3
    );
    assert!(!f.a.last().to_string().contains("冬青"));
    f.routes(false);
    f.store.forget("c1");
    f.a.completion("跳过已删除");
    assert_eq!(
        restart
            .send(mixed("deleted"), |_| Ok(()))
            .await
            .unwrap()
            .omitted,
        3
    );
    assert!(!f.a.last().to_string().contains("冬青"));
    let mut summary = mixed("blocked");
    summary.input.clear();
    summary.purpose = Purpose::Organize;
    let before = f.a.count();
    fails(restart.send(summary, |_| Ok(())).await, Error::NO_CONTEXT);
    assert_eq!(f.a.count(), before);

    let mut permitted = mixed("summary");
    permitted.input.clear();
    permitted.purpose = Purpose::Organize;
    permitted.history.push(history("deleted", "跳过已删除"));
    f.a.summary("新结论");
    let result = restart.send(permitted, |_| Ok(())).await.unwrap();
    assert_eq!((result.omitted, result.history.len()), (3, 1));
    assert!(!f.a.last().to_string().contains("冬青"));

    // A separately saved Markdown note can be retrieved on its own authority.
    let mut fresh = f.ask("independent");
    fresh.notes.push(f.store.save("v1", "saved", "冬青归档"));
    f.a.completion("笔记依据");
    f.send(fresh).await.unwrap();
    assert!(f.a.last().to_string().contains("冬青归档"));
}

#[tokio::test]
async fn forged_history_and_unauthorized_document_dependencies_are_omitted_atomically() {
    let f = Fixture::new().await;
    let mut first = f.ask("first");
    first.notes.push(f.store.save("v1", "doc", "一次资料"));
    f.a.completion("一次回答");
    f.send(first).await.unwrap();
    let mut second = f.ask("second");
    second.history.push(history("first", "一次回答"));
    second.history.push(history("first", "伪造原文"));
    second.history.push(history("nonexistent", "不存在"));
    f.a.completion("二次回答");
    assert_eq!(f.send(second).await.unwrap().omitted, 2);
    let mixed = |id: &str| {
        let mut m = f.ask(id);
        m.history.push(history("second", "二次回答"));
        m.history.push(history("first", "一次回答"));
        m
    };
    let mut narrow = mixed("narrow");
    narrow.scope.vault_ids.clear();
    f.a.completion("仅提问");
    assert_eq!(f.send(narrow).await.unwrap().omitted, 2);
    f.store.save("v1", "doc", "外部改写");
    f.a.completion("新答复");
    assert_eq!(f.send(mixed("changed")).await.unwrap().omitted, 2);
    assert!(!f.a.last().to_string().contains("次回答"));
}

#[tokio::test]
async fn a_model_change_preserves_receipts_but_rotating_credentials_isolates_them() {
    let f = Fixture::new().await;
    f.a.completion("先前内容");
    f.send(f.ask("before")).await.unwrap();
    let mut change = edit(&f.first);
    change.model = "another-model".into();
    let same = f.client.save_service(change, |_| true).unwrap();
    let mut follow = request(&same, "model");
    follow.history.push(history("before", "先前内容"));
    f.a.completion("同账户答复");
    assert_eq!(f.send(follow).await.unwrap().history.len(), 1);
    assert_eq!(f.a.last()["model"], "another-model");

    let mut rotate = edit(&same);
    rotate.api_key = Some(Zeroizing::new("different-example".to_owned()));
    let changed = f.client.save_service(rotate, |_| true).unwrap();
    f.routes(false);
    let mut isolated = request(&changed, "isolated");
    isolated.history.push(history("before", "先前内容"));
    f.a.completion("新账户");
    assert_eq!(f.send(isolated).await.unwrap().omitted, 1);
    assert!(!f.a.last().to_string().contains("先前内容"));
}

#[tokio::test]
async fn manual_connection_test_has_no_context_and_supports_unpriced_results() {
    let f = Fixture::new().await;
    let mut change = edit(&f.first);
    change.stream = false;
    change.price = None;
    let same = f.client.save_service(change, |_| true).unwrap();
    f.a.completion("OK");
    let usage = f
        .client
        .test("probe".into(), same.id, same.recipient_id)
        .await
        .unwrap();
    assert!(usage.purpose == Purpose::Test);
    assert_eq!(usage.input_tokens, Some(50));
    assert_eq!(usage.estimated_cost, None);
    assert_eq!(
        f.a.last()["messages"],
        json!([{"role":"user","content":"Reply only OK."}])
    );
    assert_eq!(f.a.last()["stream"], false);
    let mut forged = f.ask("forged");
    forged.purpose = Purpose::Test;
    fails(f.send(forged).await, Error::INVALID_INPUT);
    assert_eq!(f.a.count(), 1);
}

#[tokio::test]
async fn redirects_and_errors_do_not_retry_or_disclose_provider_details() {
    let f = Fixture::new().await;
    f.a.redirect(&f.b);
    fails(f.send(f.ask("redirect")).await, Error::REDIRECT);
    for (status, error) in [
        (401, Error::UNAUTHORIZED),
        (403, Error::UNAUTHORIZED),
        (429, Error::RATE_LIMITED),
        (504, Error::TIMEOUT),
        (500, Error::SERVICE_ERROR),
    ] {
        f.a.reply(status, "application/json", "private error body");
        let id = format!("err-{status}");
        fails(f.send(f.ask(&id)).await, error);
        let usage = f.client.record(&id).unwrap().unwrap().usage;
        assert_eq!(usage.status, error.code);
        assert!(usage.estimated_cost.is_none());
        assert!(!serde_json::to_string(&error).unwrap().contains("private"));
    }
    assert_eq!((f.a.count(), f.b.count()), (6, 0));
    fails(
        f.restart().send(f.ask("err-429"), |_| Ok(())).await,
        Error::DUPLICATE_REQUEST,
    );
    assert_eq!(f.a.count(), 6);
}

#[tokio::test]
async fn stream_reports_deltas_and_terminal_usage_without_inventing_missing_costs() {
    let f = Fixture::new().await;
    let event = concat!(
        "\u{feff}: comment\r\n\r\n",
        "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\r\n\r\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"春\"}}]}\r\n\r\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"风\"},\r\ndata: \"finish_reason\":\"stop\"}]}\r\n\r\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":60,\"completion_tokens\":5}}\n\n",
        "data: [DONE]\n\n",
    );
    f.a.reply(200, "text/event-stream; charset=utf-8", event);
    let mut parts = Vec::new();
    let result = f
        .client
        .send(f.ask("events"), |d| {
            assert_eq!(d.request_id, "events");
            parts.push(d.text);
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(parts, ["春", "风"]);
    assert_eq!(result.text, "春风");
    assert_eq!(result.usage.estimated_cost, Some(0.00007));
    f.a.reply(
        200,
        "application/json",
        r#"{"choices":[{"message":{"content":"整段"},"finish_reason":"stop"}]}"#,
    );
    let unpriced = f.send(f.ask("unpriced")).await.unwrap();
    assert!(unpriced.usage.input_tokens.is_none() && unpriced.usage.estimated_cost.is_none());
}

const PARTIAL: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"已生成\"}}]}\n\n";

#[tokio::test]
async fn cancellation_drops_the_connection_and_keeps_partial_text_out_of_history() {
    let f = Fixture::new().await;
    f.a.stall(PARTIAL);
    let client = f.client.clone();
    let mut parts = vec![];
    let result = timeout(
        Duration::from_secs(3),
        f.client.send(f.ask("stream"), |d| {
            assert!(client.cancel(&d.request_id)?);
            parts.push(d.text);
            Ok(())
        }),
    )
    .await
    .unwrap();
    fails(result, Error::CANCELLED);
    assert_eq!(parts, ["已生成"]);
    timeout(Duration::from_secs(2), f.a.closed.notified())
        .await
        .unwrap();
    let saved = f.restart().record("stream").unwrap().unwrap();
    assert_eq!(saved.usage.status, "cancelled");
    assert!(saved.usage.estimated_cost.is_none() && saved.receipt.is_none());
    let mut retry = f.ask("fresh");
    retry.history.push(history("stream", "已生成"));
    f.a.completion("正常");
    assert_eq!(f.send(retry).await.unwrap().omitted, 1);
    assert!(!f.a.last().to_string().contains("已生成"));
    assert!(!f.client.cancel("early").unwrap());
    fails(f.send(f.ask("early")).await, Error::CANCELLED);
    assert_eq!(f.a.count(), 2);
}

#[tokio::test]
async fn a_route_change_cancels_in_flight_work_and_prevents_duplicate_dispatch() {
    let f = Fixture::new().await;
    f.a.stall("");
    let client = f.client.clone();
    let queued = f.ask("busy");
    let task = tokio::spawn(async move { client.send(queued, |_| Ok(())).await });
    timeout(Duration::from_secs(2), f.a.received.notified())
        .await
        .unwrap();
    fails(f.send(f.ask("busy")).await, Error::DUPLICATE_REQUEST);
    f.routes(true);
    fails(
        timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap(),
        Error::CANCELLED,
    );
    timeout(Duration::from_secs(2), f.a.closed.notified())
        .await
        .unwrap();
    assert_eq!(f.a.count(), 1);
}

#[tokio::test]
async fn timeouts_and_interrupted_commits_are_neither_replayed_nor_priced() {
    let mut f = Fixture::new().await;
    f.client.timeout = Duration::from_millis(160);
    f.a.stall("");
    fails(f.send(f.ask("slow")).await, Error::TIMEOUT);
    let usage = f.client.usage().unwrap().pop().unwrap();
    assert_eq!(usage.status, "timeout");
    assert!(usage.estimated_cost.is_none());
    f.a.reply(
        200,
        "text/event-stream",
        &format!("{PARTIAL}data: [DONE]\n\n"),
    );
    let result = f
        .client
        .send(f.ask("no-space"), |_| {
            f.store.fail_write.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await;
    fails(result, Error::STATE);
    f.store.fail_write.store(false, Ordering::SeqCst);
    let saved = f.restart().record("no-space").unwrap().unwrap();
    assert_eq!(saved.usage.status, "incomplete");
    assert!(saved.receipt.is_none() && saved.usage.estimated_cost.is_none());
    fails(f.send(f.ask("no-space")).await, Error::DUPLICATE_REQUEST);
    assert_eq!(f.a.count(), 2);
}

#[tokio::test]
async fn malformed_or_partial_outputs_never_create_receipts() {
    let f = Fixture::new().await;
    let cases = [
        ("text/event-stream", PARTIAL, Error::INCOMPLETE),
        (
            "text/event-stream",
            "event: error\ndata: raw\n\n",
            Error::SERVICE_ERROR,
        ),
        ("application/json", "not json", Error::INVALID_RESPONSE),
        (
            "application/json",
            r#"{"choices":[{"message":{"content":"截断"},"finish_reason":"length"}]}"#,
            Error::INCOMPLETE,
        ),
        (
            "application/json",
            r#"{"choices":[{"message":{"content":"fixture-only"},"finish_reason":"stop"}]}"#,
            Error::INVALID_RESPONSE,
        ),
        (
            "application/json",
            r#"{"choices":[{"message":{"tool_calls":[{}]},"finish_reason":"stop"}]}"#,
            Error::INVALID_RESPONSE,
        ),
    ];
    for (i, (mime, body, error)) in cases.into_iter().enumerate() {
        let id = format!("bad-{i}");
        f.a.reply(200, mime, body);
        fails(f.send(f.ask(&id)).await, error);
        assert!(f.client.record(&id).unwrap().unwrap().receipt.is_none());
    }
    let mut record = f.ask("injected");
    record.purpose = Purpose::Record;
    f.a.completion(
        r#"{"items":[{"text":"片段","kind":"fact","quote":"片段","path":"outside.md"}]}"#,
    );
    fails(f.send(record).await, Error::INVALID_RESPONSE);
    assert!(f
        .client
        .record("injected")
        .unwrap()
        .unwrap()
        .receipt
        .is_none());
}

#[tokio::test]
async fn a_retained_item_can_be_reorganized_in_place_without_revalidating_stale_copies() {
    let f = Fixture::new().await;
    let mut original = f.ask("original");
    original.purpose = Purpose::Record;
    f.a.summary("原结论");
    f.send(original).await.unwrap();
    let old = f.store.remember("c1", "1", "original", "原结论", true);
    let mut quoted = f.ask("quoted");
    quoted.scope.conversation_id = "c2".into();
    quoted.memories.push(old.clone());
    f.a.completion("转述原结论");
    f.send(quoted).await.unwrap();

    let mut edit = f.ask("edit");
    edit.purpose = Purpose::Organize;
    edit.input.clear();
    edit.memories.push(old.clone());
    let mut forbidden = with_model(f.ask("retained"), &f.first.model, None);
    forbidden.purpose = Purpose::Organize;
    forbidden.input.clear();
    forbidden.memories.push(old.clone());
    fails(f.send(forbidden).await, Error::INVALID_INPUT);
    assert!(f.client.record("retained").unwrap().is_none());
    let mut forged = with_model(f.ask("forged"), &f.first.model, None);
    forged.purpose = Purpose::Organize;
    forged.input.clear();
    forged.memories.push(old.clone());
    forged.history.push(history("unknown", "伪造历史"));
    fails(f.send(forged).await, Error::INVALID_INPUT);
    assert!(f.client.record("forged").unwrap().is_none());
    f.a.summary("修订后");
    assert_eq!(f.send(edit).await.unwrap().memories.len(), 1);
    let updated = f.store.remember("c1", "2", "edit", "修订后", true);
    let mut follow = f.ask("follow");
    follow.scope.conversation_id = "c2".into();
    follow.memories = vec![old, updated];
    follow.history.push(history("quoted", "转述原结论"));
    f.a.completion("新回复");
    let result = f.send(follow).await.unwrap();
    assert_eq!((result.omitted, result.memories.len()), (2, 1));
    let body = f.a.last().to_string();
    assert!(body.contains("修订后") && !body.contains("原结论"));
}

#[tokio::test]
async fn ipc_request_and_response_shapes_stay_camel_case_and_input_only_fields_are_rejected() {
    let f = Fixture::new().await;
    let mut body = json!({
        "requestId":"ipc","serviceId":f.first.id,"recipientId":f.first.recipient_id,"purpose":"answer",
        "scope":{"conversationId":"c1","vaultId":null,"docId":null,"vaultIds":[]},
        "input":"本周安排","history":[],"notes":[],"memories":[]
    });
    let request: AssistantRequest = serde_json::from_value(body.clone()).unwrap();
    assert!(request.model_choice.is_none());
    for effort in [None, Some("none"), Some("high")] {
        let mut explicit = body.clone();
        explicit["modelChoice"] = json!({"model":"sample", "effort":effort});
        let turn: AssistantRequest = serde_json::from_value(explicit).unwrap();
        let choice = turn.model_choice.unwrap();
        assert_eq!(choice.model, "sample");
        assert_eq!(choice.effort.as_deref(), effort);
    }
    for choice in [
        json!({"model":"sample"}),
        json!({"effort":null}),
        json!({"model":1,"effort":"low"}),
        json!({"model":"sample","effort":["low"]}),
        json!({"model":"sample","effort":null,"endpoint":"https://another.invalid"}),
        json!({"model":"sample","effort":null,"recipientId":"other"}),
        json!({"model":"sample","effort":null,"apiKey":"fake"}),
        json!({"model":"sample","effort":null,"reasoningEfforts":["high"]}),
    ] {
        let mut forged = body.clone();
        forged["modelChoice"] = choice;
        assert!(serde_json::from_value::<AssistantRequest>(forged).is_err());
    }
    let mut forged = body.clone();
    forged["scope"]["modelChoice"] = json!({"model":"sample","effort":null});
    assert!(serde_json::from_value::<AssistantRequest>(forged).is_err());
    assert!(serde_json::to_value(&request.scope)
        .unwrap()
        .get("selectedServiceId")
        .is_none());
    let mut selected = body.clone();
    selected["requestId"] = json!("selected");
    selected["serviceId"] = json!(f.second.id);
    selected["recipientId"] = json!(f.second.recipient_id);
    selected["scope"]["selectedServiceId"] = json!(f.second.id);
    let selected: AssistantRequest = serde_json::from_value(selected).unwrap();
    assert_eq!(
        selected.scope.selected_service_id.as_ref(),
        Some(&f.second.id)
    );
    let mut forged = body.clone();
    forged["effort"] = json!("high");
    assert!(serde_json::from_value::<AssistantRequest>(forged).is_err());
    body["endpoint"] = json!(f.b.endpoint);
    assert!(serde_json::from_value::<AssistantRequest>(body).is_err());
    f.a.completion("完成");
    let value = serde_json::to_value(f.send(request).await.unwrap()).unwrap();
    assert_eq!(value["usage"]["recipientId"], f.first.recipient_id);
    assert_eq!(value["usage"]["inputTokens"], 50);
    assert_eq!(value["usage"]["price"]["inputPerMillion"], 1.0);
    assert_eq!(value["usage"]["estimatedCost"], 0.00007);
    assert_eq!(value["partialNote"], false);
    let settings = serde_json::to_value(f.client.settings().unwrap()).unwrap();
    assert_eq!(settings["defaultServiceId"], f.first.id);
    assert_eq!(settings["bindings"][0]["serviceId"], f.second.id);
    assert!(settings["services"][0].get("apiKey").is_none());
    let service = &settings["services"][0];
    assert!(service.get("effort").is_none());
    assert!(serde_json::from_value::<SaveService>(service.clone())
        .unwrap()
        .effort
        .is_none());
    for (field, value) in [
        ("effort", json!(["high"])),
        ("reasoningEfforts", json!({"sample":["high"]})),
        ("reasoning_effort", json!("high")),
    ] {
        let mut forged = service.clone();
        forged[field] = value;
        assert!(serde_json::from_value::<SaveService>(forged.clone()).is_err());
        assert!(serde_json::from_value::<Service>(forged).is_err());
    }
    assert_eq!(f.b.count(), 0);
    f.b.completion("改选");
    let result = f.send(selected).await.unwrap();
    assert_eq!(result.usage.recipient_id, f.second.recipient_id);
    assert_eq!((f.a.count(), f.b.count()), (1, 1));
}

#[tokio::test]
async fn network_loss_never_probes_a_different_service_or_replays_the_turn() {
    let f = Fixture::new().await;
    f.a.disconnect();
    fails(f.send(f.ask("offline")).await, Error::OFFLINE);
    let usage = f.restart().usage().unwrap().pop().unwrap();
    assert_eq!(usage.status, "offline");
    assert_eq!(usage.estimated_cost, None);
    assert_eq!((f.a.count(), f.b.count()), (1, 0));
    f.a.completion("手动重试");
    assert_eq!(f.send(f.ask("manual")).await.unwrap().text, "手动重试");
    assert_eq!((f.a.count(), f.b.count()), (2, 0));
}

#[tokio::test]
async fn a_disabled_vault_does_not_fall_back_to_default_and_a_narrow_scope_omits_documents() {
    let f = Fixture::new().await;
    let mut disabled = f.ask("disabled");
    disabled.scope.vault_id = Some("v3".into());
    fails(f.send(disabled).await, Error::PERMISSION_DENIED);
    let mut narrow = f.ask("narrow");
    narrow.scope.vault_ids.clear();
    narrow.notes.push(f.store.save("v1", "d1", "范围外"));
    f.a.completion("仅输入");
    assert_eq!(f.send(narrow).await.unwrap().omitted, 1);
    assert!(!f.a.last().to_string().contains("范围外"));
    assert_eq!(f.a.count(), 1);
}

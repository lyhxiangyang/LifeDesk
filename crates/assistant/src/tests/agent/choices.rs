use super::*;

#[tokio::test]
async fn answer_and_organize_keep_the_recipient_and_never_edit_defaults() {
    let mut f = Fixture::new().await;
    let agent = Agent::attach(&mut f.client);
    let saved = f
        .client
        .save_service(
            SaveService {
                effort: Some("max".into()),
                ..change_to_agent(&f.second)
            },
            |_| true,
        )
        .unwrap();
    f.routes(false);
    let settings = serde_json::to_value(f.client.settings().unwrap()).unwrap();
    let keys = f.keys.slots.lock().unwrap().clone();
    for single in [false, true] {
        let id = if single { "single" } else { "vault" };
        let note = f.store.save("v2", "note", "获准资料");
        let turn = |request_id| {
            let mut r = request(&saved, request_id);
            r.scope.conversation_id = id.into();
            r.scope.vault_ids = vec!["v2".into()];
            r.scope.vault_id = Some("v2".into());
            r.scope.doc_id = single.then(|| "note".into());
            r.notes.push(note.clone());
            r
        };
        agent.answer("原始回答");
        let response = f
            .send(with_model(turn(id), "example-model", None))
            .await
            .unwrap();
        assert_eq!(response.usage.model, "example-model");
        assert_eq!(response.usage.recipient_id, saved.recipient_id);
        assert!(response.usage.price.is_none() && response.usage.estimated_cost.is_none());
        assert_eq!(agent.last()["model"], "example-model");
        assert!(agent.last()["configuredEffort"].is_null());
        assert!(agent.last().to_string().contains("获准资料"));

        let mut summary = with_model(turn(&format!("{id}-summary")), "default", Some("low"));
        summary.purpose = Purpose::Organize;
        summary.input.clear();
        summary.history.push(history(id, "原始回答"));
        agent.answer(r#"{"items":[{"text":"建议","kind":"suggestion","quote":""}]}"#);
        let summary = f.send(summary).await.unwrap();
        assert_eq!(summary.history.len(), 1);
        assert_eq!(summary.usage.model, "example-model");
        assert_eq!(agent.last()["configuredEffort"], "low");
    }
    agent.answer("跟随服务设置");
    let plain = f.send(chosen(&saved, "again")).await.unwrap();
    assert_eq!(plain.usage.model, "example-model");
    assert_eq!(agent.last()["model"], "default");
    assert_eq!(agent.last()["configuredEffort"], "max");
    assert_eq!(
        serde_json::to_value(f.restart().settings().unwrap()).unwrap(),
        settings
    );
    assert_eq!(*f.keys.slots.lock().unwrap(), keys);
    assert_eq!((f.a.count(), f.b.count()), (0, 0));
}

#[tokio::test]
async fn invalid_or_unauthorized_overrides_stop_before_reservation() {
    let mut f = Fixture::new().await;
    let agent = Agent::attach(&mut f.client);
    let saved = f
        .client
        .save_service(
            SaveService {
                model: "manual".into(),
                ..change_to_agent(&f.second)
            },
            |_| true,
        )
        .unwrap();
    f.routes(false);
    let choose = || with_model(request(&saved, "rejected"), "example-model", None);
    let prior = f.store.values.lock().unwrap().clone();
    for purpose in [Purpose::Test, Purpose::Record, Purpose::Append] {
        let mut turn = choose();
        turn.purpose = purpose;
        fails(f.send(turn).await, Error::INVALID_INPUT);
    }
    for (model, level) in [
        ("unknown", None),
        ("manual", Some("max")),
        ("example-model", Some("high")),
    ] {
        let invalid = with_model(chosen(&saved, "invalid"), model, level);
        fails(f.send(invalid).await, Error::INVALID_MODEL_SETTINGS);
    }
    fails(
        f.send(with_model(chosen(&saved, "bad"), "--flag", None))
            .await,
        Error::INVALID_INPUT,
    );
    for vault in ["v1", "v3"] {
        let mut turn = choose();
        turn.scope.vault_id = Some(vault.into());
        turn.scope.vault_ids = vec![vault.into()];
        turn.scope.doc_id = Some("doc".into());
        turn.notes.push(f.store.save(vault, "doc", "未获授权"));
        fails(f.send(turn).await, Error::PERMISSION_DENIED);
    }
    let mut stale = choose();
    stale.recipient_id = f.first.recipient_id.clone();
    fails(f.send(stale).await, Error::RECIPIENT_CHANGED);
    *agent.login.lock().unwrap() = Some("account-b");
    fails(f.send(choose()).await, Error::RECIPIENT_CHANGED);
    assert!(agent.calls.lock().unwrap().is_empty());
    assert!(*f.store.values.lock().unwrap() == prior);
    *agent.login.lock().unwrap() = Some("account-a");
    agent.answer("仍可使用手填模型");
    let result = f
        .send(with_model(chosen(&saved, "manual"), "manual", None))
        .await
        .unwrap();
    assert_eq!(result.usage.model, "manual");
    *agent.reply.lock().unwrap() = Some(Err(Error::OFFLINE));
    fails(
        f.send(with_model(chosen(&saved, "failed"), "default", None))
            .await,
        Error::OFFLINE,
    );
    let failed = f.client.record("failed").unwrap().unwrap();
    assert!(failed.receipt.is_none() && failed.usage.estimated_cost.is_none());
    assert_eq!(failed.usage.model, "example-model");
    assert_eq!(agent.calls.lock().unwrap().len(), 2);
    assert_eq!((f.a.count(), f.b.count()), (0, 0));
}

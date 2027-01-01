use super::*;
use crate::context::digest;
use serde_json::json;
use std::{fs, path::Path};
use tokio::time::{sleep, timeout};

fn service() -> Service {
    Service {
        id: "s".into(),
        name: "synthetic".into(),
        endpoint: "assistant://codex".into(),
        account: format!("ChatGPT · {}", &digest("codex/chatgpt/A/W")[..24]),
        model: "m1".into(),
        effort: None,
        stream: false,
        price: None,
        recipient_id: "r".into(),
    }
}

async fn mock(workspace: &Workspace, mode: &str) -> Result<Client> {
    let mut command = workspace.command(Path::new("/usr/bin/python3"));
    command.args(["-I", "-B", "-c", include_str!("mock_cli.py"), mode]);
    Client::connect(process::Process::start(&mut command)?).await
}

async fn run(workspace: &Workspace, mode: &str) -> Result<Reply> {
    let mut selected = service();
    if mode == "default" {
        selected.model = "default".into();
    }
    run_with(workspace, mode, &selected).await
}

async fn run_with(workspace: &Workspace, mode: &str, selected: &Service) -> Result<Reply> {
    run_checked(workspace, mode, selected, None).await
}

async fn run_checked(
    workspace: &Workspace,
    mode: &str,
    selected: &Service,
    preflight_model: Option<&str>,
) -> Result<Reply> {
    let mut client = mock(workspace, mode).await?;
    let messages = vec![
        json!({"role":"system","content":"Return a JSON object."}),
        json!({"role":"user","content":"private-input\n--model evil"}),
    ];
    let result = client
        .generate(
            &workspace.cwd,
            selected,
            preflight_model,
            messages,
            matches!(mode, "probe" | "probe-max"),
        )
        .await?;
    client.finish().await?;
    Ok(result)
}

#[test]
fn only_exact_keyless_service_shapes() {
    let mut item = service();
    for endpoint in ["assistant://other", "assistant://codex/extra", "/tmp/codex"] {
        item.endpoint = endpoint.into();
        assert_eq!(validate(&item), Err(Error::INVALID_ENDPOINT));
    }
    let mut item = service();
    for model in ["--flag", ".config", "", "args here", "name\n", "../model"] {
        item.model = model.into();
        assert_eq!(validate(&item), Err(Error::INVALID_INPUT));
    }
    let mut item = service();
    item.stream = true;
    assert_eq!(validate(&item), Err(Error::INVALID_INPUT));
    item.stream = false;
    item.account.clear();
    assert_eq!(validate(&item), Err(Error::INVALID_INPUT));
}

#[test]
fn never_execute_an_unlisted_copy_or_wrapper() {
    let ws = Workspace::new().unwrap();
    let fake = ws.cwd.join("codex");
    std::os::unix::fs::symlink("/usr/bin/true", &fake).unwrap();
    assert_eq!(launcher::trusted(&fake), Err(UNSUPPORTED));
    assert_eq!(
        launcher::trusted(Path::new("/usr/bin/true")),
        Err(UNSUPPORTED)
    );
}

#[tokio::test]
async fn account_and_visible_text_models_only() {
    let ws = Workspace::new().unwrap();
    let mut client = mock(&ws, "catalog").await.unwrap();
    let account = client.identity().await.unwrap();
    assert_eq!(account, service().account);
    let agent = client.catalog(account).await.unwrap();
    assert_eq!(
        serde_json::to_value(agent).unwrap(),
        json!({
            "id":"codex", "name":"Codex", "status":"ready", "account":service().account,
            "models":["m5","m1","m4"], "defaultModel":"m1",
            "reasoningEfforts":{
                "m1":["low","medium","high","xhigh","max","ultra","persistent"],
                "m4":["none","minimal","low"]
            },
            "defaultEfforts":{"m1":"medium"}
        })
    );
    client.finish().await.unwrap();
    assert!(!ws.cwd.parent().unwrap().join("limits").exists());
}

#[tokio::test]
async fn limits_only_expose_the_matching_codex_windows_and_pseudonymous_account() {
    for (mode, windows) in [
        (
            "limits-current",
            json!([
                {"windowMinutes":300, "remainingPercent":72},
                {"windowMinutes":10080, "remainingPercent":0}
            ]),
        ),
        (
            "limits-legacy",
            json!([{"windowMinutes":300, "remainingPercent":100}]),
        ),
    ] {
        let ws = Workspace::new().unwrap();
        let limits = mock(&ws, mode).await.unwrap().limits().await.unwrap();
        assert_eq!(
            serde_json::to_value(limits).unwrap(),
            json!({
                "account": service().account,
                "windows": windows,
            })
        );
        let root = ws.cwd.parent().unwrap();
        assert!(root.join("limits").exists());
        assert!(!root.join("thread").exists() && !root.join("sent").exists());
    }
}

#[tokio::test]
async fn uncertain_limits_are_never_published_or_treated_as_model_discovery() {
    for (mode, expected) in [
        ("signedOut", SIGNED_OUT),
        ("apiKey", UNSUPPORTED),
        ("reroute", UNSUPPORTED),
        ("limits-user", Error::RECIPIENT_CHANGED),
        ("limits-workspace", Error::RECIPIENT_CHANGED),
        ("limits-account", Error::RECIPIENT_CHANGED),
        ("limits-logout", SIGNED_OUT),
        ("limits-error", Error::SERVICE_ERROR),
        ("limits-exit", Error::SERVICE_ERROR),
        ("limits-missing", Error::INVALID_RESPONSE),
        ("limits-duration", Error::INVALID_RESPONSE),
        ("limits-zero", Error::INVALID_RESPONSE),
        ("limits-overflow", Error::INVALID_RESPONSE),
        ("limits-duplicate", Error::INVALID_RESPONSE),
        ("limits-unrelated", Error::INVALID_RESPONSE),
        ("limits-alias", Error::INVALID_RESPONSE),
        ("limits-model", Error::INVALID_RESPONSE),
        ("limits-empty", Error::INVALID_RESPONSE),
        ("limits-range", Error::INVALID_RESPONSE),
        ("limits-negative", Error::INVALID_RESPONSE),
        ("limits-fraction", Error::INVALID_RESPONSE),
    ] {
        let ws = Workspace::new().unwrap();
        let result = mock(&ws, mode).await.unwrap().limits().await;
        assert_eq!(result.err(), Some(expected), "{mode}");
        let root = ws.cwd.parent().unwrap();
        assert_eq!(root.join("limits").exists(), mode.starts_with("limits-"));
        assert!(!root.join("thread").exists() && !root.join("sent").exists());
    }
    let ws = Workspace::new().unwrap();
    let mut client = mock(&ws, "catalog").await.unwrap();
    let account = client.identity().await.unwrap();
    assert_eq!(client.catalog(account).await.unwrap().status, "ready");
    client.finish().await.unwrap();
    assert!(!ws.cwd.parent().unwrap().join("limits").exists());
}

#[tokio::test]
async fn limits_timeout_reaps_the_process_group_without_sending_a_turn() {
    let ws = Workspace::new().unwrap();
    let root = ws.cwd.parent().unwrap();
    let marker = root.join("pids");
    let mut pending = Box::pin(mock(&ws, "limits-hang").await.unwrap().limits());
    let pids = tokio::select! {
        _ = &mut pending => panic!("premature exit"),
        pids = fixture_pids(&marker) => pids,
    };
    assert!(timeout(Duration::from_millis(15), pending).await.is_err());
    assert_group_reaped(pids).await;
    assert!(!root.join("thread").exists() && !root.join("sent").exists());
}

#[tokio::test]
async fn manual_models_without_an_override_skip_catalog_but_cannot_be_replaced() {
    let ws = Workspace::new().unwrap();
    let selected = Service {
        model: "custom-id".into(),
        ..service()
    };
    let mut check = mock(&ws, "check-manual").await.unwrap();
    assert_eq!(check.verify(&selected, false).await.unwrap(), None);
    check.finish().await.unwrap();
    assert_eq!(
        run_with(&ws, "manual-mismatch", &selected).await.err(),
        Some(Error::INVALID_MODEL_SETTINGS)
    );
    assert!(!ws.cwd.parent().unwrap().join("sent").exists());
    run_with(&ws, "manual", &selected).await.unwrap();
}

#[tokio::test]
async fn model_switches_pin_the_signed_catalog_even_at_model_default_effort() {
    for (mode, model, expected) in [
        ("pick-plain", "m5", "m5"), // a text model with no effort list
        ("pick-default", "default", "m1"),
        ("none", "m4", "m4"),
    ] {
        let ws = Workspace::new().unwrap();
        let selected = Service {
            model: model.into(),
            effort: (mode == "none").then(|| "none".into()),
            ..service()
        };
        let mut check = mock(&ws, "check").await.unwrap();
        let pinned = check.verify(&selected, true).await.unwrap();
        check.finish().await.unwrap();
        assert_eq!(pinned.as_deref(), Some(expected));
        assert!(!ws.cwd.parent().unwrap().join("thread").exists());
        let reply = run_checked(&ws, mode, &selected, pinned.as_deref())
            .await
            .unwrap();
        assert_eq!(reply.model, expected);
        assert!(ws.cwd.parent().unwrap().join("sent").exists());
    }
}

#[tokio::test]
async fn changed_catalog_identity_or_runtime_model_blocks_a_switch_before_input() {
    for (mode, model, pinned, error) in [
        (
            "unlisted",
            "invented",
            "invented",
            Error::INVALID_MODEL_SETTINGS,
        ),
        ("unlisted", "m2", "m2", Error::INVALID_MODEL_SETTINGS),
        ("unlisted", "m3", "m3", Error::INVALID_MODEL_SETTINGS),
        ("unmarked", "default", "m1", Error::INVALID_MODEL_SETTINGS),
        ("pick-retired", "m5", "m5", Error::INVALID_MODEL_SETTINGS),
        ("pick-drift", "default", "m1", Error::INVALID_MODEL_SETTINGS),
        (
            "changed-default",
            "default",
            "m1",
            Error::INVALID_MODEL_SETTINGS,
        ),
        ("pick-wrong", "m5", "m5", Error::INVALID_MODEL_SETTINGS),
        ("pick-switch", "m5", "m5", Error::RECIPIENT_CHANGED),
    ] {
        let ws = Workspace::new().unwrap();
        let selected = Service {
            model: model.into(),
            ..service()
        };
        assert_eq!(
            run_checked(&ws, mode, &selected, Some(pinned)).await.err(),
            Some(error),
            "{mode}"
        );
        let root = ws.cwd.parent().unwrap();
        assert_eq!(
            root.join("thread").exists(),
            matches!(mode, "changed-default" | "pick-wrong" | "pick-switch")
        );
        assert!(!root.join("sent").exists());
    }
}

#[tokio::test]
async fn checked_effort_is_only_sent_on_real_turns() {
    for (mode, model, effort) in [
        ("none", "m4", "none"),
        ("default-max", "default", "max"),
        ("ultra", "m1", "ultra"),
        ("persistent", "m1", "persistent"),
        ("probe-max", "m1", "max"),
    ] {
        let ws = Workspace::new().unwrap();
        let selected = Service {
            model: model.into(),
            effort: Some(effort.into()),
            ..service()
        };
        let mut check = mock(&ws, "check").await.unwrap();
        check.verify(&selected, false).await.unwrap();
        check.finish().await.unwrap();
        assert!(!ws.cwd.parent().unwrap().join("thread").exists());
        run_with(&ws, mode, &selected).await.unwrap();
        assert!(ws.cwd.parent().unwrap().join("sent").exists());
    }
}

#[tokio::test]
async fn reject_unlisted_models_stale_efforts_and_changed_defaults_before_user_text() {
    for (mode, model, effort) in [
        ("unlisted", "invented", "max"),
        ("unlisted", "m2", "max"),
        ("unlisted", "m3", "max"),
        ("unlisted", "m5", "max"),
        ("unlisted", "m4", "persistent"),
        ("unlisted", "m1", "unknown"),
        ("stale", "m1", "max"),
        ("unmarked", "default", "max"),
        ("changed-default", "default", "max"),
        ("changed-default", "default", "low"),
        ("probe-max", "m1", "none"),
    ] {
        let ws = Workspace::new().unwrap();
        let selected = Service {
            model: model.into(),
            effort: Some(effort.into()),
            ..service()
        };
        assert_eq!(
            run_with(&ws, mode, &selected).await.err(),
            Some(Error::INVALID_MODEL_SETTINGS),
            "{mode} {model} {effort:?}"
        );
        let root = ws.cwd.parent().unwrap();
        assert_eq!(root.join("thread").exists(), mode == "changed-default");
        assert!(!root.join("sent").exists());
    }
}

#[tokio::test]
async fn explicit_effort_rejects_ambiguous_catalogs_and_rechecks_identity_after_thread_start() {
    for (mode, error) in [
        ("duplicate-model", Error::INVALID_RESPONSE),
        ("two-defaults", Error::INVALID_RESPONSE),
        ("switch-max", Error::RECIPIENT_CHANGED),
    ] {
        let ws = Workspace::new().unwrap();
        let selected = Service {
            effort: Some("max".into()),
            ..service()
        };
        assert_eq!(run_with(&ws, mode, &selected).await.err(), Some(error));
        assert!(!ws.cwd.parent().unwrap().join("sent").exists());
    }
}

#[tokio::test]
async fn only_final_text_without_logs_or_deltas_and_total_usage() {
    for mode in ["normal", "default", "probe", "legacy", "early"] {
        let ws = Workspace::new().unwrap();
        let reply = run(&ws, mode).await.unwrap();
        assert_eq!(reply.text, r#"{"items":[]}"#);
        assert_eq!(reply.model, "m1");
        let usage = reply.tokens;
        assert_eq!(
            (usage.prompt_tokens, usage.completion_tokens),
            (Some(80), Some(21))
        );
        let root = ws.cwd.parent().unwrap().to_owned();
        drop(ws);
        assert!(!root.exists());
    }
}

#[tokio::test]
async fn no_turn_on_unverifiable_identity_wrong_model_or_missing_isolation() {
    for (mode, expected) in [
        ("old", UNSUPPORTED),
        ("apiKey", UNSUPPORTED),
        ("reroute", UNSUPPORTED),
        ("signedOut", SIGNED_OUT),
        ("switch", Error::RECIPIENT_CHANGED),
        ("workspace", Error::RECIPIENT_CHANGED),
        ("wrong-model", Error::INVALID_MODEL_SETTINGS),
        ("tools", UNSUPPORTED),
        ("network", UNSUPPORTED),
    ] {
        let ws = Workspace::new().unwrap();
        assert_eq!(run(&ws, mode).await.err(), Some(expected), "{mode}");
        assert!(!ws.cwd.parent().unwrap().join("sent").exists());
    }
}

#[tokio::test]
async fn no_partial_success_on_tool_event_malformed_or_oversize_output_or_process_failure() {
    for mode in [
        "tool",
        "request",
        "truncated",
        "late",
        "failed",
        "exit",
        "malformed",
        "wrong-turn",
        "missing",
        "duplicate",
        "unknown",
        "mismatch",
        "ansi",
        "bad-usage",
        "long",
        "flood",
    ] {
        let ws = Workspace::new().unwrap();
        let error = run(&ws, mode).await.err().expect(mode);
        assert!(matches!(
            error,
            Error::INVALID_RESPONSE | Error::SERVICE_ERROR | Error::INCOMPLETE
        ));
        assert!(!error.message.contains("private"));
    }
}

async fn fixture_pids(marker: &Path) -> Vec<i32> {
    timeout(Duration::from_secs(5), async {
        loop {
            let list = fs::read_to_string(marker).unwrap_or_default();
            let ids: Vec<i32> = list
                .split_whitespace()
                .map(|s| s.parse().unwrap())
                .collect();
            if ids.len() == 2 {
                break ids;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

async fn assert_group_reaped(pids: Vec<i32>) {
    for pid in pids {
        timeout(Duration::from_secs(2), async {
            // SAFETY: signal zero only queries the fixture process's existence.
            while unsafe { libc::kill(pid, 0) } == 0 {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("group member survived cancellation");
    }
}

#[tokio::test]
async fn cancelling_account_or_model_read_reaps_the_preflight_group_before_sending() {
    for mode in ["preflight", "catalog-hang"] {
        let ws = Workspace::new().unwrap();
        let root = ws.cwd.parent().unwrap().to_owned();
        let token = CancellationToken::new();
        let worker_token = token.clone();
        let task = tokio::task::spawn_blocking(move || {
            let result = inspect_request(&worker_token, async {
                let mut client = mock(&ws, mode).await?;
                client.verify(&service(), true).await?;
                client.finish().await
            });
            (result, ws)
        });
        let pids = fixture_pids(&root.join("pids")).await;
        token.cancel();
        let (result, ws) = timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, Err(Error::CANCELLED));
        assert!(!root.join("sent").exists());
        assert_group_reaped(pids).await;
        drop(ws);
        assert!(!root.exists());
    }
}

#[tokio::test]
async fn abort_and_timeout_kill_the_group_and_reap_the_child() {
    for cancel in [true, false] {
        let ws = Workspace::new().unwrap();
        let marker = ws.cwd.parent().unwrap().join("pids");
        let mut pending = Box::pin(run(&ws, "hang"));
        let pids = tokio::select! {
            _ = &mut pending => panic!("premature exit"),
            pids = fixture_pids(&marker) => pids,
        };
        if cancel {
            drop(pending);
        } else {
            assert!(timeout(Duration::from_millis(15), pending).await.is_err());
        }
        assert_group_reaped(pids).await;
    }
}

#[cfg(feature = "manual-codex-tests")]
#[test]
#[ignore = "Manual Mac check. Only requests official account and model metadata."]
fn installed_codex_metadata() {
    let agent = inspect(discover_codex()).unwrap();
    assert_eq!(agent.status, "ready");
    assert!(!agent.models.is_empty());
    assert!(!agent.account.is_empty());
}

#[cfg(feature = "manual-codex-tests")]
#[test]
#[ignore = "Manual Mac check using synthetic home. Never starts a turn."]
fn installed_codex_accepts_no_tools_and_ignores_invalid_user_config() {
    let home = tempfile::tempdir_in("/private/tmp").unwrap();
    let dir = home.path().join(".codex");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("config.toml"), "!!! invalid TOML").unwrap();
    fs::write(
        dir.join("installation_id"),
        uuid::Uuid::new_v4().to_string(),
    )
    .unwrap();
    inspect(async {
        let ws = Workspace::new()?;
        let mut client = Client::connect(ws.launch_for(home.path()).await?).await?;
        assert_eq!(client.identity().await, Err(SIGNED_OUT));
        client
            .isolated_thread(&ws.cwd, "default", None, "Answer text only.")
            .await?;
        client.finish().await
    })
    .unwrap();
}

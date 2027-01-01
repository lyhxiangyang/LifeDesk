//! Codex app-server v2, one fresh stdio connection. Never return stderr, RPC
//! diagnostics, account details or provisional output to the renderer.
use super::{codex, known_effort, process::Process, Error, Reply, Result, SIGNED_OUT, UNSUPPORTED};
use crate::{
    config::identifier, context::digest, transport::Tokens, CodexLimits, CodexWindow, LocalAgent,
    Service,
};
use serde_json::{json, Value};
use std::path::Path;

const INVALID: Error = Error::INVALID_RESPONSE;
const PAGE_SIZE: usize = 100;
const MAX_MODEL_PAGES: usize = 10;

pub(super) fn valid_model(model: &str) -> bool {
    identifier(model) && model.as_bytes()[0].is_ascii_alphanumeric()
}

#[derive(PartialEq, Eq)]
struct Identity {
    tag: String,
    workspace: String,
}

fn account(info: &Value) -> Result<Identity> {
    let account = info.get("account").ok_or(INVALID)?;
    if info["requiresOpenaiAuth"] != true {
        return Err(UNSUPPORTED);
    }
    if account.is_null() {
        return Err(SIGNED_OUT);
    }
    let route = &info["workspaceRouting"];
    let user = info["userId"].as_str().ok_or(UNSUPPORTED)?;
    let workspace = route["chatgptAccountId"].as_str().ok_or(UNSUPPORTED)?;
    if account["type"] != "chatgpt"
        || !identifier(user)
        || !identifier(workspace)
        || !matches!(
            route["backendOrigin"].as_str(),
            Some("https://chatgpt.com" | "https://chatgpt.com/backend-api")
        )
    {
        return Err(UNSUPPORTED);
    }
    let tag = digest(&format!("codex/chatgpt/{user}/{workspace}"));
    Ok(Identity {
        tag: format!("ChatGPT · {}", &tag[..24]),
        workspace: workspace.to_owned(),
    })
}

// Only the ordinary Codex bucket is meaningful here. Never use a model alias,
// a reset credit, a banner or a notification as the account's quota.
fn quota_windows(response: &Value) -> Result<Vec<CodexWindow>> {
    let bucket = match &response["rateLimitsByLimitId"] {
        Value::Null => &response["rateLimits"],
        Value::Object(buckets) => buckets.get("codex").ok_or(INVALID)?,
        _ => return Err(INVALID),
    };
    if !bucket["normalModelSlug"].is_null()
        || (!bucket["limitId"].is_null() && bucket["limitId"] != "codex")
    {
        return Err(INVALID);
    }
    let mut windows: Vec<CodexWindow> = Vec::new();
    for key in ["primary", "secondary"] {
        let window = &bucket[key];
        if window.is_null() {
            continue;
        }
        let minutes = window["windowDurationMins"].as_u64().ok_or(INVALID)?;
        let window_minutes = u32::try_from(minutes).map_err(|_| INVALID)?;
        let used = window["usedPercent"].as_u64().ok_or(INVALID)?;
        if window_minutes == 0
            || used > 100
            || windows.iter().any(|w| w.window_minutes == window_minutes)
        {
            return Err(INVALID);
        }
        windows.push(CodexWindow {
            window_minutes,
            remaining_percent: 100 - used as u8,
        });
    }
    if windows.is_empty() {
        return Err(INVALID);
    }
    Ok(windows)
}

fn add_models(agent: &mut LocalAgent, response: &Value) -> Result<()> {
    let entries = response["data"].as_array().ok_or(INVALID)?;
    if entries.len() > PAGE_SIZE {
        return Err(INVALID);
    }
    for model in entries {
        let id = model["model"].as_str().ok_or(INVALID)?;
        if model["hidden"] != false
            || !valid_model(id)
            || id == "default"
            || !model["inputModalities"]
                .as_array()
                .is_some_and(|m| m.iter().any(|x| x == "text"))
        {
            continue;
        }
        if agent.models.iter().any(|m| m == id) {
            return Err(INVALID);
        }
        if model["isDefault"] == true {
            if !agent.default_model.is_empty() {
                return Err(INVALID);
            }
            agent.default_model = id.to_owned();
        }
        agent.models.push(id.to_owned());
        let Some(options) = model["supportedReasoningEfforts"].as_array() else {
            continue;
        };
        let mut efforts = Vec::new();
        for option in options {
            if let Some(level) = option["reasoningEffort"].as_str() {
                if known_effort(level) && !efforts.iter().any(|e| e == level) {
                    efforts.push(level.to_owned());
                }
            }
        }
        if let Some(level) = model["defaultReasoningEffort"].as_str() {
            if efforts.iter().any(|e| e == level) {
                agent
                    .default_efforts
                    .insert(id.to_owned(), level.to_owned());
            }
        }
        if !efforts.is_empty() {
            agent.reasoning_efforts.insert(id.to_owned(), efforts);
        }
    }
    Ok(())
}

fn parse(line: &[u8]) -> Result<Value> {
    let frame: Value = serde_json::from_slice(line).map_err(|_| INVALID)?;
    if !frame.is_object() {
        return Err(INVALID);
    }
    if frame.get("error").is_some() || frame["method"] == "error" {
        return Err(failure(&frame["params"]["error"]));
    }
    // Reject server-initiated RPCs, including approvals and tool requests.
    if frame.get("id").is_some() == frame.get("method").is_some() {
        return Err(INVALID);
    }
    Ok(frame)
}

fn failure(error: &Value) -> Error {
    match error["codexErrorInfo"].as_str() {
        Some("unauthorized") => Error::UNAUTHORIZED,
        Some("contextWindowExceeded") => Error::CONTEXT_TOO_LARGE,
        Some("usageLimitExceeded" | "rateLimitExceeded") => Error::RATE_LIMITED,
        _ => Error::SERVICE_ERROR,
    }
}

fn notice(frame: &Value) -> Result<()> {
    let params = &frame["params"];
    match frame["method"].as_str().ok_or(INVALID)? {
        "account/updated" if params["reason"] == "workspaceRoutingReady" => Ok(()),
        "account/updated" | "model/rerouted" => Err(Error::RECIPIENT_CHANGED),
        "thread/status/changed" if params["status"]["type"] == "systemError" => {
            Err(Error::SERVICE_ERROR)
        }
        "remoteControl/status/changed"
        | "account/rateLimits/updated"
        | "thread/status/changed"
        | "thread/started"
        | "thread/closed"
        | "thread/name/updated"
        | "thread/readState/changed"
        | "thread/settings/updated"
        | "model/safetyBuffering/updated" => Ok(()),
        _ => Err(INVALID),
    }
}

pub(super) struct Client {
    process: Process,
    id: u32,
}

impl Client {
    pub(super) async fn connect(process: Process) -> Result<Self> {
        let mut client = Self { process, id: 0 };
        let init = client
            .call(
                "initialize",
                json!({
                    "clientInfo":{"name":"lifedesk","version":env!("CARGO_PKG_VERSION")},
                    "capabilities":{"experimentalApi":true}
                }),
            )
            .await?;
        // Pin the experimental protocol. Older builds can silently ignore
        // isolatedDynamicTools. The live thread still has to attest to it.
        if !init["userAgent"]
            .as_str()
            .is_some_and(|ua| ua.starts_with("lifedesk/0.179.0 "))
        {
            return Err(UNSUPPORTED);
        }
        client
            .send(json!({"method":"initialized","params":{}}))
            .await?;
        Ok(client)
    }

    async fn send(&mut self, frame: Value) -> Result<()> {
        let mut buf = serde_json::to_vec(&frame).map_err(|_| Error::INVALID_INPUT)?;
        buf.push(b'\n');
        self.process.send(&buf).await
    }

    async fn next(&mut self) -> Result<Value> {
        parse(&self.process.line().await?)
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.request(method, params, |frame| notice(&frame)).await
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        mut notification: impl FnMut(Value) -> Result<()>,
    ) -> Result<Value> {
        self.id += 1;
        self.send(json!({"id":self.id,"method":method,"params":params}))
            .await?;
        loop {
            let mut frame = self.next().await?;
            if let Some(id) = frame.get("id") {
                if id != self.id || !frame["result"].is_object() {
                    return Err(INVALID);
                }
                return Ok(frame["result"].take());
            }
            notification(frame)?;
        }
    }

    async fn read_account(&mut self) -> Result<Identity> {
        account(
            &self
                .call("account/read", json!({"refreshToken":false}))
                .await?,
        )
    }

    pub(super) async fn identity(&mut self) -> Result<String> {
        Ok(self.read_account().await?.tag)
    }

    pub(super) async fn limits(mut self) -> Result<CodexLimits> {
        let before = self.read_account().await?;
        let snapshot = self
            .call(
                "account/rateLimits/read",
                json!({"excludeResetCreditDetails":true,"supportsLunaReserve":false}),
            )
            .await?;
        if self.read_account().await? != before
            || (!snapshot["accountId"].is_null() && snapshot["accountId"] != before.workspace)
        {
            return Err(Error::RECIPIENT_CHANGED);
        }
        let windows = quota_windows(&snapshot)?;
        self.finish().await?;
        Ok(CodexLimits {
            account: before.tag,
            windows,
        })
    }

    async fn verify_identity(&mut self, service: &Service) -> Result<String> {
        let account = self.identity().await?;
        if account != service.account {
            return Err(Error::RECIPIENT_CHANGED);
        }
        Ok(account)
    }

    pub(super) async fn verify(
        &mut self,
        service: &Service,
        require_catalog: bool,
    ) -> Result<Option<String>> {
        let account = self.verify_identity(service).await?;
        // Preserve unchanged manual IDs. All model switches, including an
        // explicit model default without an effort, need the signed catalog.
        if !require_catalog && service.effort.is_none() {
            return Ok(None);
        }
        self.catalog(account)
            .await?
            .resolve_model(&service.model, service.effort.as_deref())
            .map(Some)
    }

    pub(super) async fn catalog(&mut self, account: String) -> Result<LocalAgent> {
        let mut agent = codex("ready", account);
        let mut params = json!({"modelProvider":"openai","includeHidden":false,"limit":PAGE_SIZE});
        // A partial list could hide the default or an ambiguous duplicate.
        // Bound the number of RPCs as well as the process-wide output size.
        for _ in 0..MAX_MODEL_PAGES {
            let page = self.call("model/list", params.clone()).await?;
            add_models(&mut agent, &page)?;
            match &page["nextCursor"] {
                Value::Null => {
                    if agent.models.is_empty() {
                        return Err(Error::INVALID_MODEL_SETTINGS);
                    }
                    if agent.default_model.is_empty() {
                        agent.default_model = "default".into();
                    }
                    return Ok(agent);
                }
                Value::String(cursor) if !cursor.is_empty() => params["cursor"] = json!(cursor),
                _ => return Err(INVALID),
            }
        }
        Err(INVALID)
    }

    pub(super) async fn finish(self) -> Result<()> {
        self.process.finish(|line| notice(&parse(line)?)).await
    }

    pub(super) async fn isolated_thread(
        &mut self,
        cwd: &Path,
        model: &str,
        checked_model: Option<&str>,
        instructions: &str,
    ) -> Result<(String, String)> {
        let requested = (model != "default").then_some(model);
        let start = self.call("thread/start", json!({
            "ephemeral":true, "environments":[], "isolatedDynamicTools":true, "dynamicTools":[],
            "modelProvider":"openai", "model":requested, "allowProviderModelFallback":false,
            "sandbox":"read-only", "approvalPolicy":"never", "cwd":cwd,
            "baseInstructions":"You are a text assistant. Use only the supplied conversation. Do not invoke tools, access files or run commands.",
            "developerInstructions":instructions
        })).await?;
        let thread = &start["thread"];
        let resolved = start["model"].as_str().ok_or(INVALID)?;
        let id = thread["id"].as_str().ok_or(INVALID)?;
        if !identifier(id)
            || start["isolatedDynamicTools"] != true
            || start["modelProvider"] != "openai"
            || thread["modelProvider"] != "openai"
            || start["sandbox"]["type"] != "readOnly"
            || start["sandbox"]["networkAccess"] != false
            || start["approvalPolicy"] != "never"
            || start["cwd"] != json!(cwd)
            || thread["cwd"] != start["cwd"]
            || start["instructionSources"] != json!([])
            || start["runtimeWorkspaceRoots"] != json!([])
            || thread["ephemeral"] != true
            || thread["turns"] != json!([])
            || !thread["path"].is_null()
            || !valid_model(resolved)
            || resolved == "default"
        {
            return Err(UNSUPPORTED);
        }
        // An override attested for the catalog default cannot be transferred
        // to a different runtime default, even if both advertise the level.
        if requested.is_some_and(|m| m != resolved) || checked_model.is_some_and(|m| m != resolved)
        {
            return Err(Error::INVALID_MODEL_SETTINGS);
        }
        Ok((id.to_owned(), resolved.to_owned()))
    }

    pub(super) async fn generate(
        &mut self,
        cwd: &Path,
        service: &Service,
        preflight_model: Option<&str>,
        messages: Vec<Value>,
        probe: bool,
    ) -> Result<Reply> {
        let (instructions, input) = prompt(&messages, probe)?;
        let checked = self.verify(service, preflight_model.is_some()).await?;
        if preflight_model.is_some() && checked.as_deref() != preflight_model {
            return Err(Error::INVALID_MODEL_SETTINGS);
        }
        let (thread, model) = self
            .isolated_thread(cwd, &service.model, checked.as_deref(), instructions)
            .await?;
        // Re-read the same process's identity immediately before passing it
        // any user text. A previous settings probe is never authorization.
        self.verify_identity(service).await?;
        let mut params = json!({
            "threadId":thread, "environments":[],
            "input":[{"type":"text","text":input}]
        });
        if !probe {
            if let Some(effort) = &service.effort {
                params["effort"] = json!(effort);
            }
        }
        // A thread listener can publish turn/started before the RPC reply.
        // Bind early notifications to the returned turn ID before using any.
        let mut early = Vec::new();
        let response = self
            .request("turn/start", params, |frame| {
                if early.len() >= 128 {
                    return Err(INVALID);
                }
                early.push(frame);
                Ok(())
            })
            .await?;
        let turn = &response["turn"];
        let id = turn["id"].as_str().ok_or(INVALID)?;
        if !identifier(id)
            || turn["status"] != "inProgress"
            || !turn["error"].is_null()
            || turn["items"] != json!([])
        {
            return Err(INVALID);
        }
        let mut result = Answer::default();
        let mut early = early.into_iter();
        loop {
            let frame = match early.next() {
                Some(frame) => frame,
                None => self.next().await?,
            };
            if result.accept(&frame, &thread, id)? {
                for trailing in early {
                    notice(&trailing)?;
                }
                let (text, tokens) = result.finish()?;
                return Ok(Reply {
                    model,
                    text,
                    tokens,
                });
            }
        }
    }
}

// Only the native context builder creates the first system message. Keep the
// remaining roles as JSON data; never concatenate history into instructions.
fn prompt(messages: &[Value], probe: bool) -> Result<(&str, String)> {
    if probe {
        return Ok(("Reply only OK.", "Reply only OK.".into()));
    }
    let (system, data) = messages.split_first().ok_or(Error::INVALID_INPUT)?;
    if system["role"] != "system"
        || !data.last().is_some_and(|m| m["role"] == "user")
        || data.iter().any(|m| {
            !matches!(m["role"].as_str(), Some("user" | "assistant")) || !m["content"].is_string()
        })
    {
        return Err(Error::INVALID_INPUT);
    }
    let text = serde_json::to_string(data).map_err(|_| Error::INVALID_INPUT)?;
    if text.len() > 128 * 1024 {
        return Err(Error::CONTEXT_TOO_LARGE);
    }
    Ok((
        system["content"].as_str().ok_or(Error::INVALID_INPUT)?,
        text,
    ))
}

#[derive(Default)]
struct Answer {
    message: Option<Value>,
    usage: Tokens,
}

impl Answer {
    fn accept(&mut self, frame: &Value, thread: &str, turn: &str) -> Result<bool> {
        let p = &frame["params"];
        let method = frame["method"].as_str().ok_or(INVALID)?;
        match method {
            "turn/started" | "turn/completed" => {
                let data = &p["turn"];
                if p["threadId"] != thread || data["id"] != turn {
                    return Err(INVALID);
                }
                if !data["error"].is_null() {
                    return Err(failure(&data["error"]));
                }
                return match (method, data["status"].as_str()) {
                    ("turn/started", Some("inProgress")) if data["items"] == json!([]) => Ok(false),
                    ("turn/completed", Some("completed")) => {
                        self.confirm_final(data)?;
                        Ok(true)
                    }
                    _ => Err(Error::INCOMPLETE),
                };
            }
            "item/started" | "item/completed" | "thread/tokenUsage/updated" => {
                if p["threadId"] != thread || p["turnId"] != turn {
                    return Err(INVALID);
                }
                if method == "thread/tokenUsage/updated" {
                    let usage = &p["tokenUsage"]["total"];
                    self.usage = Tokens {
                        prompt_tokens: Some(usage["inputTokens"].as_u64().ok_or(INVALID)?),
                        completion_tokens: Some(usage["outputTokens"].as_u64().ok_or(INVALID)?),
                    };
                } else {
                    self.item(&p["item"], method == "item/completed")?;
                }
            }
            "item/agentMessage/delta"
            | "item/reasoning/textDelta"
            | "item/reasoning/summaryTextDelta"
            | "item/reasoning/summaryPartAdded"
            | "turn/moderationMetadata" => (),
            _ => notice(frame)?,
        }
        Ok(false)
    }

    fn item(&mut self, item: &Value, completed: bool) -> Result<()> {
        match item["type"].as_str() {
            Some("userMessage" | "reasoning") => Ok(()),
            Some("agentMessage") if !completed => Ok(()),
            Some("agentMessage") => match item["phase"].as_str() {
                Some("commentary" | "partial_answer") => Ok(()),
                Some("final_answer") | None
                    if self.message.is_none()
                        && item["id"].as_str().is_some_and(|id| !id.is_empty())
                        && (item["phase"].is_null() || item["phase"].is_string())
                        && item["delivery"].is_null()
                        && item["moderation"]["moderated"] != true
                        && item["questions"].is_null() =>
                {
                    let text = item["text"].as_str().ok_or(INVALID)?;
                    if text.trim().is_empty() || text.len() > 256 * 1024 {
                        return Err(Error::INCOMPLETE);
                    }
                    if text
                        .chars()
                        .any(|c| c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
                    {
                        return Err(INVALID);
                    }
                    self.message = Some(item.clone());
                    Ok(())
                }
                _ => Err(INVALID),
            },
            _ => Err(INVALID),
        }
    }

    // 0.179.0 may omit phase on older models. Only a matching terminal
    // summary can promote such a completed item to an answer.
    fn confirm_final(&self, turn: &Value) -> Result<()> {
        let item = self.message.as_ref().ok_or(Error::INCOMPLETE)?;
        match turn["items"].as_array().ok_or(INVALID)?.as_slice() {
            [] if item["phase"] == "final_answer" => Ok(()),
            [last]
                if turn["itemsView"] == "summary"
                    && last["type"] == "agentMessage"
                    && last["id"] == item["id"]
                    && last["text"] == item["text"]
                    && last["phase"] == item["phase"]
                    && last["moderation"]["moderated"] != true =>
            {
                Ok(())
            }
            _ => Err(INVALID),
        }
    }

    fn finish(self) -> Result<(String, Tokens)> {
        let mut message = self.message.ok_or(Error::INCOMPLETE)?;
        let Value::String(text) = message["text"].take() else {
            return Err(INVALID);
        };
        Ok((text, self.usage))
    }
}

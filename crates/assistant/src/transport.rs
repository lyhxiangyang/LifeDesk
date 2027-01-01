use crate::{AssistantError as Error, Result, Service};
use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    header::{ACCEPT, CONTENT_TYPE},
    redirect, retry, Client, Url,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{net::IpAddr, sync::LazyLock, time::Duration};

const MAX_RESPONSE: usize = 2 * 1024 * 1024;
const MAX_TEXT: usize = 256 * 1024;
const OPENAI: &str = "https://api.openai.com/v1/chat/completions";
const DEEPSEEK: &str = "https://api.deepseek.com/chat/completions";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApiModel {
    endpoint: String,
    model: String,
    efforts: Vec<String>,
}

// This allowlist is shared with the settings UI. Never accept a
// capability list or a provider name from the renderer.
pub(crate) fn validate_effort(url: &str, model: &str, effort: &str) -> Result<()> {
    static MODELS: LazyLock<serde_json::Result<Vec<ApiModel>>> =
        LazyLock::new(|| serde_json::from_str(include_str!("../api-efforts.json")));
    let models = MODELS.as_ref().map_err(|_| Error::INTERNAL)?;
    if models.iter().any(|entry| {
        url == entry.endpoint
            && model == entry.model
            && entry.efforts.iter().any(|level| level == effort)
    }) {
        Ok(())
    } else {
        Err(Error::INVALID_MODEL_SETTINGS)
    }
}

fn permitted(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    !ip.is_unspecified()
        && !ip.is_loopback()
        && !ip.is_multicast()
        && match ip {
            IpAddr::V4(v4) => !v4.is_link_local() && !v4.is_broadcast(),
            IpAddr::V6(v6) => !v6.is_unicast_link_local(),
        }
}

// Filter the actual socket candidates, without a separate DNS preflight.
struct Resolver;
impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((name.as_str().to_owned(), 0)).await?;
            let filtered: Addrs = Box::new(addrs.filter(|addr| permitted(addr.ip())));
            Ok(filtered)
        })
    }
}

pub(crate) fn endpoint(raw: &str) -> Result<Url> {
    let invalid = Error::INVALID_ENDPOINT;
    if raw.len() > 2048
        || raw.contains(['\\', '?', '#'])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(invalid);
    }
    let (_, rest) = raw.split_once("://").ok_or(invalid)?;
    let authority = rest.split('/').next().ok_or(invalid)?;
    if authority.is_empty() || authority.contains('@') {
        return Err(invalid);
    }
    let url = Url::parse(raw).map_err(|_| invalid)?;
    let host = url.host_str().ok_or(invalid)?.trim_matches(['[', ']']);
    let ip = host.parse::<IpAddr>().ok();
    #[cfg(test)]
    if url.scheme() == "http"
        && ip.is_some_and(|ip| ip.is_loopback())
        && authority.parse::<std::net::SocketAddr>().is_ok()
        && url.port().is_some()
    {
        return Ok(url);
    }
    if url.scheme() != "https"
        || url.port() == Some(0)
        || ip.is_some_and(|ip| !permitted(ip))
        || host.trim_end_matches('.').ends_with(".localhost")
        || host.trim_end_matches('.') == "localhost"
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid);
    }
    Ok(url)
}

fn network(error: reqwest::Error) -> Error {
    if error.is_timeout() {
        Error::TIMEOUT
    } else if error.is_body() || error.is_decode() {
        Error::INCOMPLETE
    } else {
        Error::OFFLINE
    }
}

#[derive(Default, Deserialize)]
pub(crate) struct Tokens {
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct Message {
    content: Option<String>,
    tool_calls: Option<Value>,
    function_call: Option<Value>,
    refusal: Option<Value>,
}

#[derive(Deserialize)]
struct Choice {
    index: Option<usize>,
    message: Option<Message>,
    delta: Option<Message>,
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct Completion {
    #[serde(default)]
    choices: Vec<Choice>,
    error: Option<Value>,
    usage: Option<Tokens>,
}

enum Finish {
    Stop,
    ProbeLimit,
}

#[derive(Default)]
pub(crate) struct Output {
    pub text: String,
    pub tokens: Tokens,
    finish: Option<Finish>,
    published: usize,
}

impl Output {
    // The adapter returns a final message, not a Chat Completions event. It
    // has no API secret to check for reflection and never publishes deltas.
    pub(crate) fn agent(text: String, tokens: Tokens) -> Result<Self> {
        if text.len() > MAX_TEXT || text.trim().is_empty() {
            return Err(Error::INCOMPLETE);
        }
        Ok(Self {
            text,
            tokens,
            finish: Some(Finish::Stop),
            published: 0,
        })
    }

    fn accept(
        &mut self,
        bytes: &[u8],
        streaming: bool,
        allow_probe_limit: bool,
        secret: &str,
        emit: &mut impl FnMut(String) -> Result<()>,
    ) -> Result<()> {
        let response: Completion =
            serde_json::from_slice(bytes).map_err(|_| Error::INVALID_RESPONSE)?;
        if response.error.is_some() {
            return Err(Error::SERVICE_ERROR);
        }
        let has_usage = response.usage.is_some();
        if let Some(usage) = response.usage {
            self.tokens = usage;
        }
        if streaming && has_usage && response.choices.is_empty() {
            return Ok(());
        }
        if response.choices.len() != 1 || self.finish.is_some() {
            return Err(Error::INVALID_RESPONSE);
        }
        let choice = response
            .choices
            .into_iter()
            .next()
            .ok_or(Error::INVALID_RESPONSE)?;
        if choice.index.unwrap_or(0) != 0 {
            return Err(Error::INVALID_RESPONSE);
        }
        let message = if streaming {
            choice.delta
        } else {
            choice.message
        };
        self.finish = match choice.finish_reason.as_deref() {
            Some("stop") => Some(Finish::Stop),
            Some("length") if allow_probe_limit && message.is_some() => Some(Finish::ProbeLimit),
            None if streaming => None,
            _ => return Err(Error::INCOMPLETE),
        };
        if let Some(message) = message {
            if message.tool_calls.is_some()
                || message.function_call.is_some()
                || message.refusal.is_some()
            {
                return Err(Error::INVALID_RESPONSE);
            }
            if let Some(fragment) = message.content {
                if self.text.len() + fragment.len() > MAX_TEXT {
                    return Err(Error::INCOMPLETE);
                }
                self.text.push_str(&fragment);
                // Even a provider reflecting the Authorization header across events
                // must not put that credential into a channel or a saved answer.
                let pending = &self.text[self.published..];
                if pending.contains(secret) {
                    return Err(Error::INVALID_RESPONSE);
                }
                if streaming {
                    let hold = (1..=pending.len().min(secret.len()))
                        .rev()
                        .find(|&len| pending.ends_with(&secret[..len]))
                        .unwrap_or(0);
                    let ready = pending.len() - hold;
                    if ready > 0 {
                        emit(pending[..ready].to_owned())?;
                        self.published += ready;
                    }
                }
            }
        } else if self.finish.is_none() {
            return Err(Error::INVALID_RESPONSE);
        }
        Ok(())
    }

    fn finish(self, streaming: bool, emit: &mut impl FnMut(String) -> Result<()>) -> Result<Self> {
        // A capped reasoning probe can spend its entire budget before the
        // first visible token. Require actual generation evidence in that case.
        let generated = matches!(self.finish, Some(Finish::ProbeLimit))
            && self.tokens.completion_tokens.is_some_and(|n| n > 0);
        if self.text.trim().is_empty() && !generated {
            return Err(Error::INCOMPLETE);
        }
        if streaming && self.published < self.text.len() {
            emit(self.text[self.published..].to_owned())?;
        }
        Ok(self)
    }
}

#[derive(Default)]
struct Events {
    line: Vec<u8>,
    data: Vec<u8>,
    cr: bool,
    output: Output,
    allow_probe_limit: bool,
}

impl Events {
    // Work in bytes so TCP chunk boundaries can split CRLF, a field or a UTF-8 character.
    fn feed(
        &mut self,
        bytes: &[u8],
        secret: &str,
        emit: &mut impl FnMut(String) -> Result<()>,
    ) -> Result<bool> {
        for &byte in bytes {
            let cr = self.cr;
            self.cr = byte == b'\r';
            if cr && byte == b'\n' {
                continue;
            }
            if !matches!(byte, b'\r' | b'\n') {
                self.line.push(byte);
                continue;
            }
            if self.line.is_empty() && !self.data.is_empty() {
                if self.data == b"[DONE]" {
                    return Ok(true);
                }
                self.output
                    .accept(&self.data, true, self.allow_probe_limit, secret, emit)?;
                self.data.clear();
            } else {
                let line = self
                    .line
                    .strip_prefix(b"\xef\xbb\xbf")
                    .unwrap_or(&self.line);
                if let Some(value) = line.strip_prefix(b"data:") {
                    if !self.data.is_empty() {
                        self.data.push(b'\n');
                    }
                    self.data
                        .extend_from_slice(value.strip_prefix(b" ").unwrap_or(value));
                } else if line
                    .strip_prefix(b"event:")
                    .is_some_and(|v| v == b" error" || v == b"error")
                {
                    return Err(Error::SERVICE_ERROR);
                }
            }
            self.line.clear();
        }
        Ok(false)
    }
}

fn request_body(
    url: &str,
    model: &str,
    effort: Option<&str>,
    messages: Vec<Value>,
    stream: bool,
    probe: bool,
) -> Result<(Value, bool)> {
    if let Some(effort) = effort {
        validate_effort(url, model, effort)?;
    }
    let mut body = json!({"model": model, "messages": messages, "stream": stream});
    if stream {
        body["stream_options"] = json!({"include_usage": true});
    }
    // Exact canonical destinations only. A compatible server may reject
    // provider-specific fields even if its model happens to share the name.
    let mut allow_probe_limit = false;
    if probe {
        match (url, model) {
            (OPENAI, "gpt-5.4-mini") => {
                body["max_completion_tokens"] = json!(32);
            }
            (DEEPSEEK, "deepseek-flash") => {
                body["max_tokens"] = json!(32);
                body["thinking"] = json!({"type": "disabled"});
            }
            ("https://opencode.ai/inference/openai/v1/chat/completions", "deepseek-v4-pro") => {
                body["max_tokens"] = json!(64);
                allow_probe_limit = true;
            }
            _ => body["max_tokens"] = json!(8),
        }
    } else if let Some(effort) = effort {
        body["reasoning_effort"] = json!(effort);
        if url == DEEPSEEK {
            body["thinking"] = json!({"type": "enabled"});
        }
    }
    Ok((body, allow_probe_limit))
}

pub(crate) async fn generate(
    service: &Service,
    key: &str,
    messages: Vec<Value>,
    probe: bool,
    timeout: Duration,
    mut emit: impl FnMut(String) -> Result<()>,
) -> Result<Output> {
    let url = endpoint(&service.endpoint)?;
    // Test binaries can dispatch only to literal loopback fixtures, without auth.
    #[cfg(test)]
    if url.scheme() != "http" {
        return Err(Error::INVALID_ENDPOINT);
    }
    let client = Client::builder()
        .no_proxy()
        .dns_resolver(Resolver)
        .https_only(!cfg!(test))
        .redirect(redirect::Policy::none())
        .retry(retry::never())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(45))
        .timeout(timeout)
        .build()
        .map_err(|_| Error::INTERNAL)?;
    let (body, allow_probe_limit) = request_body(
        url.as_str(),
        &service.model,
        service.effort.as_deref(),
        messages,
        service.stream,
        probe,
    )?;
    let https = url.scheme() == "https";
    let mut request = client
        .post(url)
        .header(ACCEPT, "application/json, text/event-stream")
        .json(&body);
    if https {
        request = request.bearer_auth(key);
    }
    let mut response = request.send().await.map_err(network)?;
    match response.status().as_u16() {
        200 => (),
        300..=399 => return Err(Error::REDIRECT),
        401 | 403 => return Err(Error::UNAUTHORIZED),
        408 | 504 => return Err(Error::TIMEOUT),
        429 => return Err(Error::RATE_LIMITED),
        _ => return Err(Error::SERVICE_ERROR),
    }
    let streaming = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"));
    let mut events = Events {
        allow_probe_limit,
        ..Events::default()
    };
    let mut json = Vec::new();
    let mut size = 0;
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        size += chunk.len();
        if size > MAX_RESPONSE {
            return Err(Error::INCOMPLETE);
        }
        if streaming {
            if events.feed(&chunk, key, &mut emit)? {
                return events.output.finish(true, &mut emit);
            }
        } else {
            json.extend_from_slice(&chunk);
        }
    }
    if streaming || json.is_empty() {
        return Err(Error::INCOMPLETE);
    }
    let mut output = Output::default();
    output.accept(&json, false, allow_probe_limit, key, &mut emit)?;
    output.finish(false, &mut emit)
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPENCODE: &str = "https://opencode.ai/inference/openai/v1/chat/completions";

    #[test]
    fn only_exact_preset_probes_change_the_compatible_request() {
        let compatible = json!({"max_tokens":8});
        for (url, model, options, limited) in [
            (
                OPENAI,
                "gpt-5.4-mini",
                json!({"max_completion_tokens":32}),
                false,
            ),
            (
                DEEPSEEK,
                "deepseek-flash",
                json!({"max_tokens":32,"thinking":{"type":"disabled"}}),
                false,
            ),
            (OPENCODE, "deepseek-v4-pro", json!({"max_tokens":64}), true),
            (
                "https://api.openai.com.example.invalid/v1/chat/completions",
                "gpt-5.4-mini",
                compatible.clone(),
                false,
            ),
            (
                "https://api.deepseek.com/team/chat/completions",
                "deepseek-flash",
                compatible.clone(),
                false,
            ),
            (OPENCODE, "another-model", compatible.clone(), false),
            (
                "https://example.invalid/chat/completions",
                "deepseek-v4-pro",
                compatible,
                false,
            ),
        ] {
            let messages = vec![json!({"role":"user","content":"Reply only OK."})];
            let mut expected = json!({"model":model,"messages":messages,"stream":true,
                "stream_options":{"include_usage":true}});
            assert_eq!(
                request_body(url, model, None, messages.clone(), true, false).unwrap(),
                (expected.clone(), false)
            );
            expected
                .as_object_mut()
                .unwrap()
                .extend(options.as_object().unwrap().clone());
            assert_eq!(
                request_body(url, model, None, messages, true, true).unwrap(),
                (expected, limited)
            );
        }
    }

    #[test]
    fn exact_api_efforts_are_explicit_and_do_not_override_probe_budgets() {
        for (url, model, efforts, probe) in [
            (
                OPENAI,
                "gpt-5.4-mini",
                &["none", "low", "medium", "high", "xhigh"][..],
                json!({"max_completion_tokens":32}),
            ),
            (
                DEEPSEEK,
                "deepseek-flash",
                &["low", "high", "max"][..],
                json!({"max_tokens":32,"thinking":{"type":"disabled"}}),
            ),
        ] {
            let messages = vec![json!({"role":"user","content":"Reply only OK."})];
            for stream in [true, false] {
                let mut base = json!({"model":model, "messages":messages, "stream":stream});
                if stream {
                    base["stream_options"] = json!({"include_usage":true});
                }
                let body = |effort, test| {
                    request_body(url, model, effort, messages.clone(), stream, test).unwrap()
                };
                assert_eq!(body(None, false), (base.clone(), false));
                let mut test = base.clone();
                test.as_object_mut()
                    .unwrap()
                    .extend(probe.as_object().unwrap().clone());
                for &level in efforts {
                    let mut expected = base.clone();
                    expected["reasoning_effort"] = json!(level);
                    if url == DEEPSEEK {
                        expected["thinking"] = json!({"type":"enabled"});
                    }
                    assert_eq!(body(Some(level), false), (expected, false));
                    assert_eq!(body(Some(level), true), (test.clone(), false));
                }
            }
        }
    }

    #[test]
    fn incompatible_model_endpoint_or_level_never_builds_a_request_with_an_override() {
        for (url, model, effort) in [
            (OPENAI, "gpt-5.4-mini", "max"),
            (OPENAI, "gpt-5.4-mini", " high"),
            (OPENAI, "other", "high"),
            (DEEPSEEK, "deepseek-flash", "medium"),
            (DEEPSEEK, "deepseek-flash", "none"),
            (DEEPSEEK, "gpt-5.4-mini", "high"),
            (OPENCODE, "deepseek-v4-pro", "high"),
            (
                "https://api.openai.com.invalid/v1/chat/completions",
                "gpt-5.4-mini",
                "high",
            ),
            (
                "https://api.deepseek.com/team/chat/completions",
                "deepseek-flash",
                "max",
            ),
        ] {
            for probe in [false, true] {
                assert_eq!(
                    request_body(url, model, Some(effort), vec![], true, probe),
                    Err(Error::INVALID_MODEL_SETTINGS)
                );
            }
        }
    }

    #[test]
    fn length_requires_a_valid_capped_probe_and_evidence_of_output() {
        let capped = br#"{"choices":[{"message":{"content":null},"finish_reason":"length"}],"usage":{"completion_tokens":64}}"#;
        let parse = |bytes: &[u8], limited| {
            let mut output = Output::default();
            output.accept(bytes, false, limited, "fixture-only", &mut |_| Ok(()))?;
            output.finish(false, &mut |_| Ok(()))
        };
        assert_eq!(
            parse(capped, true).unwrap().tokens.completion_tokens,
            Some(64)
        );
        assert_eq!(parse(capped, false).err(), Some(Error::INCOMPLETE));
        for invalid in [
            r#"{"choices":[{"message":{},"finish_reason":"length"}]}"#,
            r#"{"choices":[{"message":{},"finish_reason":"stop"}],"usage":{"completion_tokens":64}}"#,
            r#"{"choices":[{"message":{"tool_calls":[]},"finish_reason":"length"}],"usage":{"completion_tokens":64}}"#,
            r#"{"choices":[{"message":{"content":"fixture-only"},"finish_reason":"length"}]}"#,
            r#"{"choices":[{"message":{"content":"x"},"finish_reason":"content_filter"}]}"#,
        ] {
            assert!(parse(invalid.as_bytes(), true).is_err());
        }
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"completion_tokens\":64}}\n\n",
            "data: [DONE]\n\n",
        );
        let mut events = Events {
            allow_probe_limit: true,
            ..Events::default()
        };
        assert!(events
            .feed(sse.as_bytes(), "fixture-only", &mut |_| Ok(()))
            .unwrap());
        assert!(events.output.finish(true, &mut |_| Ok(())).is_ok());
        assert_eq!(
            Events::default().feed(sse.as_bytes(), "fixture-only", &mut |_| Ok(())),
            Err(Error::INCOMPLETE)
        );
    }

    #[test]
    fn every_byte_can_be_a_separate_event_stream_chunk() {
        let bytes = concat!(
            "\u{feff}data: {\"choices\":[{\"delta\":{\"content\":\"候鸟🕊\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data:[DONE]\r\r"
        );
        let mut events = Events::default();
        let mut output = String::new();
        let mut done = false;
        for byte in bytes.as_bytes() {
            done = events
                .feed(&[*byte], "fixture-only", &mut |part| {
                    output.push_str(&part);
                    Ok(())
                })
                .unwrap();
        }
        assert!(done);
        assert_eq!(output, "候鸟🕊");
    }

    #[test]
    fn reflected_credentials_cannot_span_callback_boundaries() {
        let mut events = Events::default();
        let mut output = String::new();
        let mut emit = |part: String| {
            output.push_str(&part);
            Ok(())
        };
        let prefix = b"data: {\"choices\":[{\"delta\":{\"content\":\"answer fixture-\"}}]}\n\n";
        let suffix = b"data: {\"choices\":[{\"delta\":{\"content\":\"only\"}}]}\n\n";
        events.feed(prefix, "fixture-only", &mut emit).unwrap();
        assert_eq!(
            events.feed(suffix, "fixture-only", &mut emit),
            Err(Error::INVALID_RESPONSE)
        );
        assert_eq!(output, "answer ");
    }
}

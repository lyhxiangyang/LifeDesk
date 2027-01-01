//! The Mac preview supports a pinned, signed Codex CLI. Do not let a saved
//! URI, helper in PATH or an unavailable assistant select another provider.
use crate::{transport::Tokens, AssistantError as Error, CodexLimits, LocalAgent, Result, Service};
use serde_json::Value;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[cfg(target_os = "macos")]
mod launcher;
#[cfg(target_os = "macos")]
mod process;
#[cfg(target_os = "macos")]
mod protocol;
#[cfg(all(test, target_os = "macos"))]
mod tests;

#[cfg(target_os = "macos")]
use {launcher::Workspace, protocol::Client};

const UNSUPPORTED: Error = Error {
    code: "assistantUnsupported",
    message: "无法确认 Codex 的身份或无工具模式，请检查版本和登录方式。",
};

#[cfg(target_os = "macos")]
const SIGNED_OUT: Error = Error {
    code: "assistantSignedOut",
    message: "请先在 Codex 登录 ChatGPT，再重新检测。",
};

pub(crate) fn known_effort(value: &str) -> bool {
    matches!(
        value,
        "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent"
    )
}

pub(crate) struct Reply {
    pub model: String,
    pub text: String,
    pub tokens: Tokens,
}

#[cfg(any(target_os = "macos", test))]
impl LocalAgent {
    pub(crate) fn resolve_model(&self, model: &str, effort: Option<&str>) -> Result<String> {
        let selected = if model == "default" {
            &self.default_model
        } else {
            model
        };
        // Some text models have no reasoning settings. An unmarked default
        // cannot be pinned to a concrete model across two CLI processes.
        if !self.models.iter().any(|id| id == selected)
            || effort.is_some_and(|level| {
                !self
                    .reasoning_efforts
                    .get(selected)
                    .is_some_and(|options| options.iter().any(|value| value == level))
            })
        {
            return Err(Error::INVALID_MODEL_SETTINGS);
        }
        Ok(selected.to_owned())
    }
}

#[cfg(target_os = "macos")]
fn validate(service: &Service) -> Result<()> {
    if !service.is_agent() {
        return Err(Error::INVALID_ENDPOINT);
    }
    if service.stream
        || service.price.is_some()
        || service.account.is_empty()
        || !protocol::valid_model(&service.model)
    {
        return Err(Error::INVALID_INPUT);
    }
    Ok(())
}

// Only called off the UI thread for metadata and service preparation.
fn inspect<T>(future: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Error::INTERNAL)?
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(20), future)
                .await
                .map_err(|_| Error::TIMEOUT)?
        })
}

// Cancel inside the blocking worker's runtime. Dropping the check here reaps
// the process group before prepare returns, even while waiting for account/read.
pub(super) fn inspect_request<T>(
    token: &CancellationToken,
    check: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    inspect(async {
        tokio::select! {
            biased;
            _ = token.cancelled() => Err(Error::CANCELLED),
            result = check => result,
        }
    })
}

#[cfg(target_os = "macos")]
async fn discover_codex() -> Result<LocalAgent> {
    let workspace = Workspace::new()?;
    let mut client = Client::connect(workspace.launch().await?).await?;
    let account = client.identity().await?;
    let agent = client.catalog(account).await?;
    client.finish().await?;
    Ok(agent)
}

#[cfg(target_os = "macos")]
fn codex(status: &str, account: String) -> LocalAgent {
    LocalAgent {
        id: "codex".into(),
        name: "Codex".into(),
        status: status.into(),
        models: Vec::new(),
        default_model: String::new(),
        reasoning_efforts: Default::default(),
        default_efforts: Default::default(),
        account,
    }
}

pub(crate) fn discover() -> Vec<LocalAgent> {
    #[cfg(target_os = "macos")]
    if launcher::installed().is_some() {
        return vec![inspect(discover_codex()).unwrap_or_else(|err| {
            let status = match err {
                SIGNED_OUT => "signedOut",
                UNSUPPORTED => "unsupported",
                _ => "unavailable",
            };
            codex(status, String::new())
        })];
    }
    Vec::new()
}

pub(crate) fn limits() -> Result<CodexLimits> {
    #[cfg(target_os = "macos")]
    {
        inspect(async {
            let workspace = Workspace::new()?;
            let client = Client::connect(workspace.launch().await?).await?;
            client.limits().await
        })
    }
    #[cfg(not(target_os = "macos"))]
    Err(UNSUPPORTED)
}

pub(crate) fn check(service: &Service) -> Result<()> {
    inspect(verify(service, false)).map(|_| ())
}

pub(super) async fn verify(service: &Service, require_catalog: bool) -> Result<Option<String>> {
    #[cfg(target_os = "macos")]
    {
        validate(service)?;
        let workspace = Workspace::new()?;
        let mut client = Client::connect(workspace.launch().await?).await?;
        let model = client.verify(service, require_catalog).await?;
        client.finish().await?;
        Ok(model)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, require_catalog);
        Err(UNSUPPORTED)
    }
}

pub(crate) async fn generate(
    service: &Service,
    checked_model: Option<&str>,
    messages: Vec<Value>,
    probe: bool,
    timeout: Duration,
) -> Result<Reply> {
    #[cfg(target_os = "macos")]
    {
        validate(service)?;
        tokio::time::timeout(timeout, async {
            let workspace = Workspace::new()?;
            let mut client = Client::connect(workspace.launch().await?).await?;
            let output = client
                .generate(&workspace.cwd, service, checked_model, messages, probe)
                .await?;
            client.finish().await?;
            Ok(output)
        })
        .await
        .map_err(|_| Error::TIMEOUT)?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, checked_model, messages, probe, timeout);
        Err(UNSUPPORTED)
    }
}

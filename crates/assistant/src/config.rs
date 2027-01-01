use crate::{
    credentials, local_agent, transport, Area, Assistant, AssistantError as Error, Mode,
    ModelChoice, Purpose, Result, Routing, SaveService, Service, Settings,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const SETTINGS: &str = "assistant.settings.v1";
const CODEX: &str = "assistant://codex";

#[derive(Serialize, Deserialize)]
struct Configuration {
    settings: Settings,
    // An API slot must never turn into a keyless recipient just because an
    // endpoint in a restored service list changed. Old v1 files have no agents.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    agents: HashMap<String, AgentIdentity>,
    // A failed OS deletion may be retried, but the slot is no longer routable.
    retired: Vec<String>,
}

#[derive(Serialize, Deserialize, PartialEq)]
struct AgentIdentity {
    recipient_id: String,
    account: String,
}

// Failed key deletions are retried on the next API edit only. A standalone
// agent or routing change must not prompt for an unrelated OS credential.
enum KeyChange<'a> {
    None,
    Cleanup,
    Install(&'a Service, &'a str),
}

fn id() -> String {
    Uuid::new_v4().to_string()
}

pub(crate) fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.trim() == s
        && !s.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

impl Service {
    pub(crate) fn is_agent(&self) -> bool {
        self.endpoint == CODEX
    }

    fn agent_identity(&self) -> Option<AgentIdentity> {
        self.is_agent().then(|| AgentIdentity {
            recipient_id: self.recipient_id.clone(),
            account: self.account.clone(),
        })
    }

    fn validate(&self) -> Result<()> {
        if !label(&self.name)
            || !label(&self.account)
            || !label(&self.model)
            || Uuid::parse_str(&self.id).is_err()
            || Uuid::parse_str(&self.recipient_id).is_err()
        {
            return Err(Error::INVALID_INPUT);
        }
        if self.is_agent() {
            if self.stream
                || self.price.is_some()
                || !identifier(&self.model)
                || !self.model.as_bytes()[0].is_ascii_alphanumeric()
            {
                return Err(Error::INVALID_INPUT);
            }
            return Ok(());
        }
        if let Some(price) = &self.price {
            if price.currency.len() != 3
                || !price.currency.bytes().all(|b| b.is_ascii_uppercase())
                || !label(&price.version)
                || [price.input_per_million, price.output_per_million]
                    .iter()
                    .any(|n| !n.is_finite() || *n < 0.0)
            {
                return Err(Error::INVALID_INPUT);
            }
        }
        if transport::endpoint(&self.endpoint)?.as_str() != self.endpoint {
            return Err(Error::INVALID_ENDPOINT);
        }
        Ok(())
    }

    // A stale choice must remain editable and removable. Check it on new
    // submissions and before use, never when looking up the previous recipient.
    pub(crate) fn validate_effort(&self) -> Result<()> {
        match self.effort.as_deref() {
            None => Ok(()),
            Some(effort) if !self.is_agent() => {
                transport::validate_effort(&self.endpoint, &self.model, effort)
            }
            // The signed CLI also has to advertise it for this model.
            Some(effort) if local_agent::known_effort(effort) => Ok(()),
            Some(_) => Err(Error::INVALID_MODEL_SETTINGS),
        }
    }

    // The caller has already matched the registered service and recipient.
    // Keep routing, account and credential identity exclusively in native state.
    pub(crate) fn for_request(
        &self,
        purpose: Purpose,
        choice: Option<ModelChoice>,
    ) -> Result<Self> {
        let mut service = self.clone();
        if let Some(choice) = choice {
            if !matches!(purpose, Purpose::Answer | Purpose::Organize) {
                return Err(Error::INVALID_INPUT);
            }
            if choice.model != self.model {
                if !self.is_agent() {
                    return Err(Error::INVALID_MODEL_SETTINGS);
                }
                service.model = choice.model;
                service.price = None;
                service.validate()?;
            }
            service.effort = choice.effort;
        }
        service.validate_effort()?;
        Ok(service)
    }

    fn destination(&self) -> String {
        if self.is_agent() {
            let model = if self.model == "default" {
                "助手默认"
            } else {
                &self.model
            };
            return format!(
                "外部助手 Codex（账户 {}，模型 {model}，可能联网处理）",
                self.account
            );
        }
        format!(
            "{} （账户 {}，模型 {}）",
            self.endpoint, self.account, self.model
        )
    }
}

impl Settings {
    pub(crate) fn service(&self, id: &str, recipient: &str) -> Result<&Service> {
        let service = self
            .services
            .iter()
            .find(|s| s.id == id)
            .ok_or(Error::UNCONFIGURED)?;
        if service.recipient_id != recipient {
            return Err(Error::RECIPIENT_CHANGED);
        }
        service.validate()?;
        Ok(service)
    }

    pub(crate) fn resolve(&self, vault_id: Option<&str>) -> Option<&str> {
        if let Some(binding) = self
            .routing
            .bindings
            .iter()
            .find(|b| Some(b.vault_id.as_str()) == vault_id)
        {
            match binding.mode {
                Mode::Disabled => return None,
                Mode::Service => return binding.service_id.as_deref(),
                Mode::Default => (),
            }
        }
        self.routing.default_service_id.as_deref()
    }

    fn detach(&mut self, service_id: &str) {
        if self.routing.default_service_id.as_deref() == Some(service_id) {
            self.routing.default_service_id = None;
        }
        for binding in &mut self.routing.bindings {
            if binding.service_id.as_deref() == Some(service_id) {
                binding.mode = Mode::Disabled;
                binding.service_id = None;
            }
        }
    }

    fn validate_routing(&self) -> Result<()> {
        let known = |id: &str| self.services.iter().any(|service| service.id == id);
        if self
            .routing
            .default_service_id
            .as_deref()
            .is_some_and(|id| !known(id))
        {
            return Err(Error::UNCONFIGURED);
        }
        let mut seen = HashSet::new();
        for binding in &self.routing.bindings {
            if !seen.insert(&binding.vault_id)
                || !identifier(&binding.vault_id)
                || (binding.mode == Mode::Service) != binding.service_id.is_some()
                || binding.service_id.as_deref().is_some_and(|id| !known(id))
            {
                return Err(Error::INVALID_INPUT);
            }
        }
        Ok(())
    }
}

impl Assistant {
    fn configuration(&self) -> Result<Configuration> {
        let Some(value) = self.store.get(Area::Preferences, SETTINGS)? else {
            return Ok(Configuration {
                settings: Settings {
                    services: vec![],
                    revision: "initial".into(),
                    routing: Routing::default(),
                },
                agents: HashMap::new(),
                retired: vec![],
            });
        };
        let config: Configuration = serde_json::from_value(value).map_err(|_| Error::STATE)?;
        config.settings.validate_routing()?;
        for service in &config.settings.services {
            if config.agents.get(&service.id) != service.agent_identity().as_ref() {
                return Err(Error::STATE);
            }
        }
        Ok(config)
    }

    pub fn settings(&self) -> Result<Settings> {
        Ok(self.configuration()?.settings)
    }

    fn persist(&self, config: &Configuration) -> Result<()> {
        let value = serde_json::to_value(config).map_err(|_| Error::STATE)?;
        self.store.put(Area::Preferences, SETTINGS, &value)
    }

    // Confirm before taking the send gate. On return, compare the entire revision
    // under that gate so a stale dialog cannot undo a concurrent revocation.
    fn commit(
        &self,
        mut config: Configuration,
        keys: KeyChange<'_>,
        confirm: impl FnOnce() -> bool,
    ) -> Result<Settings> {
        if !confirm() {
            return Err(Error::CANCELLED);
        }
        let _gate = self.gate.lock().map_err(|_| Error::INTERNAL)?;
        if config.settings.revision != self.settings()?.revision {
            return Err(Error::RECIPIENT_CHANGED);
        }
        if let KeyChange::Install(service, key) = keys {
            credentials::install(self.credentials.as_ref(), service, key)?;
        }
        config.settings.revision = id();
        if let Err(error) = self.persist(&config) {
            if let KeyChange::Install(service, _) = keys {
                let _ = self.credentials.remove(&service.recipient_id);
            }
            return Err(error);
        }
        self.cancel_all()?;
        if !matches!(keys, KeyChange::None) && !config.retired.is_empty() {
            for slot in &config.retired {
                self.credentials.remove(slot)?;
            }
            config.retired.clear();
            self.persist(&config)?;
        }
        Ok(config.settings)
    }

    pub fn save_service(
        &self,
        input: SaveService,
        confirm: impl FnOnce(&str) -> bool,
    ) -> Result<Service> {
        let mut config = self.configuration()?;
        let settings = &mut config.settings;
        let endpoint = if input.endpoint == CODEX {
            if input.api_key.is_some() {
                return Err(Error::INVALID_INPUT);
            }
            input.endpoint
        } else {
            let canonical = transport::endpoint(&input.endpoint)?.to_string();
            if input.effort.is_some() && canonical != input.endpoint {
                return Err(Error::INVALID_MODEL_SETTINGS);
            }
            canonical
        };
        let previous = match (&input.id, &input.recipient_id) {
            (Some(id), Some(recipient)) => Some(settings.service(id, recipient)?.clone()),
            (None, None) => None,
            _ => return Err(Error::INVALID_INPUT),
        };
        let recipient_id = match &previous {
            Some(old)
                if input.api_key.is_none()
                    && old.endpoint == endpoint
                    && old.account == input.account =>
            {
                old.recipient_id.clone()
            }
            _ if endpoint == CODEX || input.api_key.is_some() => id(),
            _ => return Err(Error::CREDENTIAL_MISSING),
        };
        let service = Service {
            id: input.id.unwrap_or_else(id),
            recipient_id,
            name: input.name,
            endpoint,
            account: input.account,
            model: input.model,
            effort: input.effort,
            stream: input.stream,
            price: input.price,
        };
        service.validate()?;
        service.validate_effort()?;
        if service.is_agent() {
            self.check_agent(&service)?;
        }
        if let Some(key) = input.api_key.as_deref() {
            if key.len() >= 8
                && [
                    &service.name,
                    &service.endpoint,
                    &service.account,
                    &service.model,
                ]
                .into_iter()
                .any(|field| field.contains(key.as_str()))
            {
                return Err(Error::INVALID_INPUT);
            }
        }
        let was_api = previous.as_ref().is_some_and(|s| !s.is_agent());
        let same_recipient = previous
            .as_ref()
            .is_some_and(|s| s.recipient_id == service.recipient_id);
        if let Some(previous) = previous {
            if !same_recipient {
                settings.detach(&previous.id);
                if was_api {
                    config.retired.push(previous.recipient_id);
                }
            }
            settings.services.retain(|s| s.id != previous.id);
            config.agents.remove(&previous.id);
        }
        if let Some(identity) = service.agent_identity() {
            config.agents.insert(service.id.clone(), identity);
        }
        settings.services.push(service.clone());
        let (keys, note) = if let Some(key) = input.api_key.as_deref() {
            (
                KeyChange::Install(&service, key),
                "密钥将存入系统凭据库。请重新确认资料授权。",
            )
        } else if !service.is_agent() {
            (KeyChange::Cleanup, "沿用此接收方的密钥及授权。")
        } else if was_api {
            (
                KeyChange::Cleanup,
                "改用本机 Codex 的现有登录，将删除原 API 密钥及资料授权。",
            )
        } else if same_recipient {
            (KeyChange::None, "沿用此接收方的 Codex 登录及资料授权。")
        } else {
            (
                KeyChange::None,
                "使用本机 Codex 的现有登录，无需填写密钥。更换接收方后需重新授权。",
            )
        };
        let effort = service.effort.as_deref().unwrap_or("跟随模型默认");
        let prompt = format!(
            "保存以下 AI 服务？\n{}\n推理强度：{effort}\n{note}",
            service.destination()
        );
        self.commit(config, keys, || confirm(&prompt))?;
        Ok(service)
    }

    pub fn remove_service(
        &self,
        service_id: &str,
        recipient_id: &str,
        confirm: impl FnOnce(&str) -> bool,
    ) -> Result<()> {
        let mut config = self.configuration()?;
        let service = config.settings.service(service_id, recipient_id)?;
        let (keys, prompt) = if service.is_agent() {
            config.agents.remove(service_id);
            (
                KeyChange::None,
                format!(
                    "移除此助手及对应的资料授权？不会退出外部账户。\n{}",
                    service.destination()
                ),
            )
        } else {
            config.retired.push(recipient_id.to_owned());
            (
                KeyChange::Cleanup,
                format!(
                    "删除以下 AI 服务、密钥及对应的资料授权？\n{}",
                    service.destination()
                ),
            )
        };
        config.settings.detach(service_id);
        config.settings.services.retain(|s| s.id != service_id);
        self.commit(config, keys, || confirm(&prompt))?;
        Ok(())
    }

    pub fn set_routing(
        &self,
        routing: Routing,
        revision: &str,
        confirm: impl FnOnce(&str) -> bool,
    ) -> Result<Settings> {
        let mut config = self.configuration()?;
        let settings = &mut config.settings;
        if settings.revision != revision {
            return Err(Error::RECIPIENT_CHANGED);
        }
        settings.routing = routing;
        settings.validate_routing()?;
        let vaults = self.store.vaults()?;
        if settings
            .routing
            .bindings
            .iter()
            .any(|b| !vaults.iter().any(|(id, _)| *id == b.vault_id))
        {
            return Err(Error::INVALID_INPUT);
        }
        let describe = |vault: Option<&str>| {
            settings
                .services
                .iter()
                .find(|s| Some(s.id.as_str()) == settings.resolve(vault))
                .map_or_else(|| "停用".to_owned(), Service::destination)
        };
        let mut prompt = format!(
            "允许提问时把选中的资料发往以下服务？\n默认（含新库）：{}",
            describe(None)
        );
        for (id, name) in vaults {
            let name = if label(&name) { &name } else { &id };
            prompt.push_str(&format!("\n{name}：{}", describe(Some(&id))));
        }
        self.commit(config, KeyChange::None, || confirm(&prompt))
    }
}

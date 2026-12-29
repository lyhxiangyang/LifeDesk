use crate::{
    credentials, transport, Area, Assistant, AssistantError as Error, Mode, Result, Routing,
    SaveService, Service, Settings,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

const SETTINGS: &str = "assistant.settings.v1";

#[derive(Serialize, Deserialize)]
struct Configuration {
    settings: Settings,
    // A failed OS deletion may be retried, but the slot is no longer routable.
    retired: Vec<String>,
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
    fn validate(&self) -> Result<()> {
        if !label(&self.name)
            || !label(&self.account)
            || !label(&self.model)
            || Uuid::parse_str(&self.id).is_err()
            || Uuid::parse_str(&self.recipient_id).is_err()
        {
            return Err(Error::INVALID_INPUT);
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

    fn destination(&self) -> String {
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
                retired: vec![],
            });
        };
        let config: Configuration = serde_json::from_value(value).map_err(|_| Error::STATE)?;
        config.settings.validate_routing()?;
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
        new_key: Option<(&Service, &str)>,
        confirm: impl FnOnce() -> bool,
    ) -> Result<Settings> {
        if !confirm() {
            return Err(Error::CANCELLED);
        }
        let _gate = self.gate.lock().map_err(|_| Error::INTERNAL)?;
        if config.settings.revision != self.settings()?.revision {
            return Err(Error::RECIPIENT_CHANGED);
        }
        if let Some((service, key)) = new_key {
            credentials::install(self.credentials.as_ref(), service, key)?;
        }
        config.settings.revision = id();
        if let Err(error) = self.persist(&config) {
            if let Some((service, _)) = new_key {
                let _ = self.credentials.remove(&service.recipient_id);
            }
            return Err(error);
        }
        self.cancel_all()?;
        if !config.retired.is_empty() {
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
        let endpoint = transport::endpoint(&input.endpoint)?.to_string();
        let previous = match (&input.id, &input.recipient_id) {
            (Some(id), Some(recipient)) => Some(settings.service(id, recipient)?.clone()),
            (None, None) => None,
            _ => return Err(Error::INVALID_INPUT),
        };
        let rotate = input.api_key.is_some();
        let recipient_id = if rotate {
            id()
        } else {
            let previous = previous.as_ref().ok_or(Error::CREDENTIAL_MISSING)?;
            if previous.endpoint != endpoint || previous.account != input.account {
                return Err(Error::CREDENTIAL_MISSING);
            }
            previous.recipient_id.clone()
        };
        let service = Service {
            id: input.id.unwrap_or_else(id),
            recipient_id,
            name: input.name,
            endpoint,
            account: input.account,
            model: input.model,
            stream: input.stream,
            price: input.price,
        };
        service.validate()?;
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
        if let Some(previous) = previous {
            if rotate {
                settings.detach(&previous.id);
                config.retired.push(previous.recipient_id);
            }
            settings.services.retain(|s| s.id != previous.id);
        }
        settings.services.push(service.clone());
        let note = if rotate {
            "密钥将存入系统凭据库。请重新确认资料授权。"
        } else {
            "沿用此接收方的密钥及授权。"
        };
        let prompt = format!("保存以下 AI 服务？\n{}\n{}", service.destination(), note);
        self.commit(
            config,
            input.api_key.as_ref().map(|key| (&service, key.as_str())),
            || confirm(&prompt),
        )?;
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
        let prompt = format!(
            "删除以下 AI 服务、密钥及对应的资料授权？\n{}",
            service.destination()
        );
        config.settings.detach(service_id);
        config.settings.services.retain(|s| s.id != service_id);
        config.retired.push(recipient_id.to_owned());
        self.commit(config, None, || confirm(&prompt))?;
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
        self.commit(config, None, || confirm(&prompt))
    }
}

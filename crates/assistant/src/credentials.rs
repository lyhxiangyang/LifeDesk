use crate::{AssistantError as Error, Result, Service};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub(crate) trait Credentials: Send + Sync {
    fn read(&self, slot: &str) -> Result<Zeroizing<Vec<u8>>>;
    fn write(&self, slot: &str, bytes: &[u8]) -> Result<()>;
    fn remove(&self, slot: &str) -> Result<()>;
}

pub(crate) struct Native;

#[cfg(all(not(test), any(target_os = "macos", target_os = "windows")))]
fn entry(slot: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("app.lifedesk.desktop.chat", slot).map_err(|_| Error::CREDENTIAL_STORE)
}

#[cfg(all(not(test), any(target_os = "macos", target_os = "windows")))]
impl Credentials for Native {
    fn read(&self, slot: &str) -> Result<Zeroizing<Vec<u8>>> {
        entry(slot)?
            .get_secret()
            .map(Zeroizing::new)
            .map_err(|error| match error {
                keyring::Error::NoEntry => Error::CREDENTIAL_MISSING,
                _ => Error::CREDENTIAL_STORE,
            })
    }

    fn write(&self, slot: &str, bytes: &[u8]) -> Result<()> {
        entry(slot)?
            .set_secret(bytes)
            .map_err(|_| Error::CREDENTIAL_STORE)
    }

    fn remove(&self, slot: &str) -> Result<()> {
        match entry(slot)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(Error::CREDENTIAL_STORE),
        }
    }
}

// Unsupported targets never fall back to a local file or an in-process keyring.
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
impl Credentials for Native {
    fn read(&self, _: &str) -> Result<Zeroizing<Vec<u8>>> {
        Err(Error::CREDENTIAL_STORE)
    }
    fn write(&self, _: &str, _: &[u8]) -> Result<()> {
        Err(Error::CREDENTIAL_STORE)
    }
    fn remove(&self, _: &str) -> Result<()> {
        Err(Error::CREDENTIAL_STORE)
    }
}

// Bind the credential to the canonical destination, not to the editable model name.
// Both the tag and key stay in the OS store. Fail closed if the slot was replaced,
// or a restored settings database points a slot at a different account or tenant.
fn tag(service: &Service, key: &[u8]) -> [u8; 32] {
    let mut digest = Sha256::new();
    for value in [
        "chat-completions",
        &service.id,
        &service.recipient_id,
        &service.endpoint,
        &service.account,
    ] {
        digest.update(value.as_bytes());
        digest.update([0]);
    }
    digest.update(key);
    digest.finalize().into()
}

fn valid(key: &[u8]) -> bool {
    (1..=1024).contains(&key.len()) && key.iter().all(u8::is_ascii_graphic)
}

pub(crate) fn install(store: &dyn Credentials, service: &Service, key: &str) -> Result<()> {
    if !valid(key.as_bytes()) {
        return Err(Error::INVALID_INPUT);
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(32 + key.len()));
    bytes.extend_from_slice(&tag(service, key.as_bytes()));
    bytes.extend_from_slice(key.as_bytes());
    store.write(&service.recipient_id, &bytes)
}

pub(crate) fn load(store: &dyn Credentials, service: &Service) -> Result<Zeroizing<String>> {
    let bytes = store.read(&service.recipient_id)?;
    let (stored, key) = bytes
        .split_at_checked(32)
        .ok_or(Error::CREDENTIAL_MISSING)?;
    if !valid(key) || stored != tag(service, key) {
        return Err(Error::CREDENTIAL_MISSING);
    }
    Ok(Zeroizing::new(
        std::str::from_utf8(key)
            .map_err(|_| Error::CREDENTIAL_MISSING)?
            .to_owned(),
    ))
}

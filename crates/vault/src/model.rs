use std::{fmt, io};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub type VaultResult<T> = Result<T, VaultError>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultError {
    pub code: String,
    pub message: String,
    pub batch_id: Option<String>,
}

impl VaultError {
    pub(crate) fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            batch_id: None,
        }
    }

    pub(crate) fn invalid() -> Self {
        Self::new("invalidInput", "请核对输入内容和操作编号")
    }
    pub(crate) fn path() -> Self {
        Self::new("unsafePath", "路径、文件类型或目录身份不符合要求")
    }
    pub(crate) fn missing() -> Self {
        Self::new("notFound", "找不到对应记录或文件")
    }
    pub(crate) fn exists() -> Self {
        Self::new("alreadyExists", "存在同名文件或目录")
    }
    pub(crate) fn readonly() -> Self {
        Self::new("readOnly", "文件或目录不可写")
    }
    pub(crate) fn conflict() -> Self {
        Self::new("conflict", "磁盘内容或文件身份已变化，请核对版本")
    }
    pub(crate) fn draft() -> Self {
        Self::new("draftConflict", "存在未保存的编辑，请先核对草稿")
    }
    pub(crate) fn busy() -> Self {
        Self::new("busy", "文件正在使用中")
    }
    pub(crate) fn space() -> Self {
        Self::new("noSpace", "磁盘空间不足，请腾出空间或另存")
    }
    pub(crate) fn state() -> Self {
        Self::new("state", "无法安全使用本机状态，请检查或从备份恢复")
    }

    pub(crate) fn batch(mut self, id: &str) -> Self {
        self.batch_id = Some(id.to_owned());
        self
    }
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}
impl std::error::Error for VaultError {}

impl From<io::Error> for VaultError {
    fn from(e: io::Error) -> Self {
        #[cfg(windows)]
        match e.raw_os_error() {
            Some(32 | 33) => return Self::busy(),
            Some(39 | 112) => return Self::space(),
            _ => {}
        }
        use io::ErrorKind::*;
        match e.kind() {
            NotFound => Self::missing(),
            PermissionDenied | ReadOnlyFilesystem => Self::readonly(),
            AlreadyExists => Self::exists(),
            WouldBlock | ResourceBusy => Self::busy(),
            StorageFull | QuotaExceeded => Self::space(),
            InvalidInput | IsADirectory | NotADirectory => Self::path(),
            _ => Self::new("io", "文件操作未完成，请检查磁盘和文件状态"),
        }
    }
}

impl From<rusqlite::Error> for VaultError {
    fn from(e: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode::*;
        match e.sqlite_error_code() {
            Some(DiskFull) => Self::space(),
            Some(DatabaseBusy | DatabaseLocked) => Self::busy(),
            Some(ReadOnly) => Self::readonly(),
            _ => Self::state(),
        }
    }
}

impl From<serde_json::Error> for VaultError {
    fn from(_: serde_json::Error) -> Self {
        Self::state()
    }
}

pub(crate) fn new_id() -> VaultResult<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| VaultError::state())?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}

pub(crate) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn fingerprint(value: &impl Serialize) -> VaultResult<String> {
    Ok(hash(&serde_json::to_vec(value)?))
}

pub(crate) fn check_id(id: &str) -> VaultResult<()> {
    if id.trim().is_empty() || id.len() > 512 || id.chars().any(char::is_control) {
        return Err(VaultError::invalid());
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub id: String,
    pub name: String,
    pub root: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub directories: Vec<String>,
    pub notes: Vec<NoteInfo>,
    pub skipped: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteInfo {
    pub vault_id: String,
    pub id: String,
    pub path: String,
    pub version: String,
    pub read_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteSnapshot {
    pub info: NoteInfo,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub vault_id: String,
    pub note_id: String,
    pub tab_id: String,
    pub base_version: String,
    pub content: String,
    #[serde(default)]
    pub paused: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRequest {
    pub vault_id: String,
    pub note_id: String,
    pub tab_id: String,
    pub base_version: String,
    pub content: String,
    pub operation_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub path: String,
    pub relative_path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub id: String,
    pub vault_id: String,
    pub note_id: Option<String>,
    pub path: String,
    pub base_version: Option<String>,
    pub content: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    pub source_version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewItem {
    pub change: Change,
    pub before: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub id: String,
    pub version: String,
    pub items: Vec<PreviewItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmRequest {
    pub preview_id: String,
    pub version: String,
    pub selected: Vec<String>,
    pub operation_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BatchResult {
    pub id: String,
    pub preview_id: String,
    pub version: String,
    pub operation_id: String,
    pub status: String,
    pub items: Vec<ItemResult>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ItemResult {
    pub id: String,
    pub vault_id: String,
    pub note_id: String,
    pub path: String,
    pub before_version: Option<String>,
    pub target_version: String,
    pub status: String,
    pub error: Option<VaultError>,
    pub source_version: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StateArea {
    Preferences,
    Schedule,
    Projects,
    Conversations,
    Memories,
    Usage,
    Imports,
    Workspace,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateEntry {
    pub key: String,
    pub value: serde_json::Value,
}

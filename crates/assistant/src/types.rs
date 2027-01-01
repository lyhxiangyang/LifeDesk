use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub type Result<T> = std::result::Result<T, AssistantError>;

// Fixed messages only. Provider, storage and IPC errors may contain private data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct AssistantError {
    pub code: &'static str,
    pub message: &'static str,
}

macro_rules! errors {
    ($($name:ident: $code:literal, $message:literal;)*) => {
        impl AssistantError {
            $(pub const $name: Self = Self { code: $code, message: $message };)*
        }
    };
}

errors! {
    STALE_NOTE: "staleNote", "本篇内容已变化或不可用，请重新打开并核对后再发送。";
    INVALID_INPUT: "invalidInput", "请检查输入、模型和服务设置。";
    INVALID_MODEL_SETTINGS: "invalidModelSettings", "当前模型或推理强度不可用，请在模型服务中重新选择。";
    INVALID_ENDPOINT: "invalidEndpoint", "请填写完整的 HTTPS 接口地址，不含账户、查询或片段。";
    UNCONFIGURED: "unconfigured", "请先选择已配置的 AI 服务。";
    RECIPIENT_CHANGED: "recipientChanged", "服务或授权已变化，请重新确认接收方和资料范围。";
    PERMISSION_DENIED: "permissionDenied", "当前服务未获此范围的授权，请在设置中核对。";
    CREDENTIAL_MISSING: "credentialMissing", "缺少匹配的密钥，请在服务设置中重新填写。";
    CREDENTIAL_STORE: "credentialStore", "无法操作系统凭据，请解锁后检查服务设置。";
    CANCELLED: "cancelled", "操作已取消。";
    DUPLICATE_REQUEST: "duplicateRequest", "此请求已处理或正在处理，请勿重复发送。";
    NO_CONTEXT: "noContext", "没有可发送的内容，请核对来源和授权。";
    CONTEXT_TOO_LARGE: "contextTooLarge", "内容过长，请缩小资料范围或减少引用。";
    OFFLINE: "offline", "连接失败，请检查网络和服务地址后重试。";
    TIMEOUT: "timeout", "等待服务超时，请稍后手动重试。";
    RATE_LIMITED: "rateLimited", "服务请求过于频繁，请稍后重试。";
    UNAUTHORIZED: "unauthorized", "服务拒绝了请求，请检查账户、密钥和模型权限。";
    SERVICE_ERROR: "serviceError", "服务未能完成请求，请检查设置或稍后重试。";
    REDIRECT: "redirect", "服务返回了重定向，已停止发送。请核对接收地址。";
    INCOMPLETE: "incomplete", "回答不完整，已保留输入，请手动重试。";
    INVALID_RESPONSE: "invalidResponse", "服务返回的内容无法识别，请核对接口格式。";
    STATE: "state", "本机状态无法读取或保存，请检查存储和权限。";
    INTERNAL: "internal", "本机 AI 服务暂时不可用，请稍后重试。";
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Price {
    pub currency: String,
    pub version: String,
    pub input_per_million: f64,
    pub output_per_million: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Service {
    pub id: String,
    pub name: String,
    pub endpoint: String,
    pub account: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub stream: bool,
    pub price: Option<Price>,
    pub recipient_id: String,
}

// Deliberately input-only. Never derive Debug, Serialize or Clone for this value.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveService {
    pub id: Option<String>,
    pub recipient_id: Option<String>,
    pub name: String,
    pub endpoint: String,
    pub account: String,
    pub model: String,
    #[serde(default)]
    pub effort: Option<String>,
    pub stream: bool,
    pub price: Option<Price>,
    pub api_key: Option<Zeroizing<String>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Default,
    Service,
    Disabled,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub vault_id: String,
    pub mode: Mode,
    pub service_id: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Routing {
    pub default_service_id: Option<String>,
    pub bindings: Vec<Binding>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub services: Vec<Service>,
    pub revision: String,
    #[serde(flatten)]
    pub routing: Routing,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Purpose {
    Answer,
    Append,
    Record,
    Organize,
    Test,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NoteRef {
    pub vault_id: String,
    pub doc_id: String,
    pub revision: String,
    /// Half-open byte offsets in the exact UTF-8 source version.
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRef {
    pub memory_id: String,
    pub item_id: String,
    pub version: String,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryMessage {
    pub request_id: String,
    pub role: Role,
    pub text: String,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scope {
    pub conversation_id: String,
    pub vault_id: Option<String>,
    pub doc_id: Option<String>,
    pub vault_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_service_id: Option<String>,
    #[serde(default)]
    pub full_document: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelChoice {
    pub model: String,
    // A choice must say explicitly whether to omit the effort on the wire.
    // null is the model default, "none" is a concrete capability.
    #[serde(deserialize_with = "Option::deserialize")]
    pub effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssistantRequest {
    pub request_id: String,
    pub service_id: String,
    pub recipient_id: String,
    pub purpose: Purpose,
    #[serde(default)]
    pub model_choice: Option<ModelChoice>,
    pub scope: Scope,
    pub input: String,
    pub history: Vec<HistoryMessage>,
    pub notes: Vec<NoteRef>,
    pub memories: Vec<MemoryRef>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub request_id: String,
    pub service_id: String,
    pub recipient_id: String,
    pub model: String,
    pub purpose: Purpose,
    pub started_at: u64,
    pub duration_ms: u64,
    pub status: String,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub price: Option<Price>,
    pub estimated_cost: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantResult {
    pub request_id: String,
    pub text: String,
    pub omitted: usize,
    pub partial_note: bool,
    pub notes: Vec<NoteRef>,
    pub memories: Vec<MemoryRef>,
    pub history: Vec<HistoryMessage>,
    pub usage: Usage,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLimits {
    pub account: String,
    pub windows: Vec<CodexWindow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexWindow {
    pub window_minutes: u32,
    pub remaining_percent: u8,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delta {
    pub request_id: String,
    pub text: String,
}

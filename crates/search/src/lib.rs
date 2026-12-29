//! Rebuildable local Markdown search and source-preserving link transformations.
//!
//! A query is limited to explicit vault IDs. Hits describe an indexed snapshot.
//! The host must check live revisions and destination permissions before sharing
//! an excerpt, and independently verify filesystem identity before applying edits.
#![forbid(unsafe_code)]

mod index;
mod links;
mod paths;
mod query;
mod text;

use serde::{Deserialize, Serialize};

pub use index::{IndexedNote, SearchIndex};
pub use links::{
    convert_wiki_links, parse_references, rewrite_links_on_rename, IssueKind, LinkIssue, Reference,
    ReferenceKind, ReferenceReport, RewriteReport,
};
pub use paths::{markdown_path, VaultPaths};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("expected non-empty IDs and revision and a vault-relative document path")]
    InvalidDocument,
    #[error("document does not belong to the vault being rebuilt")]
    WrongVault,
    #[error("a document filter requires exactly one vault")]
    InvalidScope,
    #[error("unrecognized database or unsupported search index format")]
    InvalidIndex,
    #[error("search cancelled")]
    Cancelled,
    #[error("search index database error")]
    Database(#[from] rusqlite::Error),
    #[error("search index payload error")]
    Payload(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub vault_id: String,
    pub doc_id: String,
    pub path: String,
    pub revision: String,
    pub text: String,
}

/// Zero-based, half-open source offsets in bytes (Rust) and UTF-16 units (JS).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRange {
    pub start: usize,
    pub end: usize,
    pub start_utf16: usize,
    pub end_utf16: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchQuery {
    pub query: String,
    pub vault_ids: Vec<String>,
    /// Ordering only. Never widens the allow-list.
    pub preferred_vault_id: Option<String>,
    pub doc_id: Option<String>,
    pub limit: usize,
    pub per_document: usize,
    /// Total Unicode scalar values in snippets. Token budgeting stays with the caller.
    pub char_budget: usize,
}

impl Default for SearchQuery {
    fn default() -> Self {
        Self {
            query: String::new(),
            vault_ids: Vec::new(),
            preferred_vault_id: None,
            doc_id: None,
            limit: 6,
            per_document: 2,
            char_budget: 4096,
        }
    }
}

impl SearchQuery {
    pub fn new(
        query: impl Into<String>,
        vault_ids: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            query: query.into(),
            vault_ids: vault_ids.into_iter().map(Into::into).collect(),
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchField {
    Title,
    Path,
    Body,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub vault_id: String,
    pub doc_id: String,
    pub path: String,
    pub title: String,
    pub revision: String,
    pub section: Option<String>,
    /// Content-based locator within this document. Verify the revision before use.
    pub block_id: Option<String>,
    pub field: MatchField,
    /// In the original title, relative path, or document text, according to `field`.
    pub range: TextRange,
    pub snippet: String,
    /// Always in the original document text, including for metadata matches.
    pub snippet_range: TextRange,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentReferences {
    pub vault_id: String,
    pub doc_id: String,
    pub path: String,
    pub revision: String,
    pub report: ReferenceReport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub vault_id: String,
    pub doc_id: String,
    pub path: String,
    pub revision: String,
    pub reference: Reference,
}

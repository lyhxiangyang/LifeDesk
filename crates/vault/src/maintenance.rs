//! Maintenance reads the selected root again. Search results and cached note
//! versions cannot establish that a reference has disappeared.

use std::collections::BTreeSet;

use percent_encoding::percent_decode_str;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::{
    journal::Plan,
    model::hash,
    paths::{component, folded, markdown, read_text, Kind, Root, MAX_DEPTH},
    platform::{identity, Dir},
    Store, VaultError, VaultResult,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceIssue {
    pub path: String,
    pub error: VaultError,
}

impl MaintenanceIssue {
    pub(crate) fn new(path: &str, error: VaultError) -> Self {
        Self {
            path: path.into(),
            error,
        }
    }
}

pub(crate) fn bitmap(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "jpg" | "jpeg" | "png" | "gif" | "webp"
        )
    })
}

#[derive(Default)]
pub(crate) struct Inventory {
    pub files: BTreeSet<String>,
    pub blockers: Vec<MaintenanceIssue>,
}

impl Inventory {
    pub fn load(root: &Root) -> VaultResult<Self> {
        let mut inventory = Self::default();
        inventory.walk(&root.dir()?, "")?;
        Ok(inventory)
    }

    fn walk(&mut self, dir: &Dir, prefix: &str) -> VaultResult<()> {
        if prefix.matches('/').count() >= MAX_DEPTH {
            return Err(VaultError::path());
        }
        for entry in dir.entries()? {
            let path = format!("{prefix}{}", entry.to_string_lossy());
            let result = (|| {
                let name = entry.to_str().ok_or_else(VaultError::path)?;
                match dir.kind(name)? {
                    Some(Kind::Dir) => {
                        component(name)?;
                        self.walk(&dir.child(name)?, &format!("{path}/"))?;
                    }
                    Some(Kind::File) => {
                        if component(name).is_ok() {
                            self.files.insert(path.clone());
                        } else if name.to_ascii_lowercase().ends_with(".md") {
                            return Err(VaultError::path());
                        }
                    }
                    // A linked bitmap is never traversed or eligible. Other
                    // unreadable branches could conceal referring notes.
                    Some(Kind::Other) if bitmap(name) => (),
                    _ => return Err(VaultError::path()),
                }
                Ok(())
            })();
            if let Err(error) = result {
                self.blockers.push(MaintenanceIssue::new(&path, error));
            }
        }
        Ok(())
    }
}

pub(crate) struct DiskNote {
    pub text: String,
    pub version: String,
    pub file_id: String,
    pub parent_id: String,
}

impl DiskNote {
    pub fn read(dir: &Dir, name: &str) -> VaultResult<Self> {
        let mut file = dir.regular(name, false)?;
        let text = read_text(&mut file)?;
        Ok(Self {
            version: hash(text.as_bytes()),
            file_id: identity(&file)?,
            parent_id: identity(&dir.handle)?,
            text,
        })
    }
}

impl Store {
    pub(crate) fn note_at(&self, vault: &str, path: &str) -> VaultResult<Option<String>> {
        Ok(self
            .db
            .query_row(
                "SELECT id FROM notes WHERE vault_id=?1 AND path=?2 AND active=1",
                [vault, path],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Drafts survive disappearance of their original files. Their registered
    /// relative paths still matter when resolving attachment references.
    pub(crate) fn visit_drafts(
        &self,
        vault: &str,
        mut visit: impl FnMut(&str, &str, &str),
    ) -> VaultResult<()> {
        let mut stmt = self.db.prepare(
            "SELECT n.id,n.path,d.content FROM drafts d JOIN notes n ON n.id=d.note_id
             WHERE n.vault_id=?1 ORDER BY d.rowid",
        )?;
        let mut rows = stmt.query([vault])?;
        while let Some(row) = rows.next()? {
            let path: String = row.get(1)?;
            markdown(&path)?;
            visit(&row.get::<_, String>(0)?, &path, &row.get::<_, String>(2)?);
        }
        Ok(())
    }

    pub(crate) fn visit_pending(
        &self,
        vault: &str,
        mut visit: impl FnMut(&str, &str),
    ) -> VaultResult<()> {
        let mut inspect = |plan: &Plan| {
            let c = &plan.preview.change;
            if c.vault_id == vault {
                visit(&c.path, &c.content);
                if let Some(before) = &plan.preview.before {
                    visit(&c.path, before);
                }
            }
        };
        for proposal in self.previews.values() {
            for plan in &proposal.plans {
                inspect(plan);
            }
        }
        for proposal in self.renames.values() {
            for plan in &proposal.plans {
                inspect(plan);
            }
        }
        let mut stmt = self.db.prepare(
            "SELECT result,recovery FROM items WHERE recovery IS NOT NULL AND json_extract(result,'$.vaultId')=?1",
        )?;
        let mut rows = stmt.query([vault])?;
        while let Some(row) = rows.next()? {
            let plan: Plan = serde_json::from_str(&row.get::<_, String>(1)?)?;
            let c = &plan.preview.change;
            if c.vault_id != vault {
                return Err(VaultError::state());
            }
            markdown(&c.path)?;
            visit(&c.path, &c.content);
            if let Some(before) = &plan.preview.before {
                visit(&c.path, before);
            }
            if plan.issued && plan.original_id.is_some() {
                let step = crate::journal::Step {
                    item: serde_json::from_str(&row.get::<_, String>(0)?)?,
                    plan,
                };
                if let Some(movement) = &step.plan.rename {
                    let (dir, _) = step.parent(self)?;
                    if let Some(text) = movement.temporary_text(&dir, &step.item.path)? {
                        visit(&step.item.path, &text);
                    }
                }
                if !step.unchanged() {
                    let (dir, _) = step.parent(self)?;
                    let backup = Dir::backup_name(&step.plan.tmp);
                    if dir.kind(&backup)?.is_some() {
                        visit(
                            &step.item.path,
                            &read_text(&mut dir.regular(&backup, false)?)?,
                        );
                    }
                }
            }
        }
        Ok(())
    }
}

// Limit uncertainty to the names actually mentioned by an unsupported
// construct. Decode once for URL spellings, also keeping the raw form.
pub(crate) fn spellings(text: &str) -> String {
    let decoded = percent_decode_str(text).decode_utf8_lossy();
    folded(&format!("{text}\n{decoded}"))
}

pub(crate) fn leaf(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

pub(crate) fn sibling(path: &str, name: &str) -> String {
    path.rsplit_once('/')
        .map_or_else(|| name.into(), |(prefix, _)| format!("{prefix}/{name}"))
}

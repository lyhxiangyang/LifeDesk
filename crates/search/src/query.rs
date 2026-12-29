use crate::text::{find_run, fold, original_range, runs, terms};
use crate::{Error, MatchField, Result, SearchHit, SearchIndex, SearchQuery, TextRange};
use rusqlite::{params, OptionalExtension, Row, Transaction};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};

const EXCERPT: usize = 320;
const SCAN_BATCH: usize = 256;

impl SearchIndex {
    pub fn search(&self, query: &SearchQuery) -> Result<Vec<SearchHit>> {
        self.search_cancellable(query, &AtomicBool::new(false))
    }

    /// For single Han characters, stream the allowed title, path and body rows
    /// in that order. Check cancellation between batches even on a miss.
    pub fn search_cancellable(
        &self,
        query: &SearchQuery,
        cancelled: &AtomicBool,
    ) -> Result<Vec<SearchHit>> {
        check_cancelled(cancelled)?;
        let needle = fold(&query.query);
        if query.vault_ids.is_empty()
            || needle.is_empty()
            || query.limit == 0
            || query.per_document == 0
            || query.char_budget == 0
        {
            return Ok(vec![]);
        }
        if query.doc_id.is_some() && query.vault_ids.len() != 1 {
            return Err(Error::InvalidScope);
        }
        let plan = Plan::new(&needle);
        let tx = self.db.unchecked_transaction()?;
        let mut results = Results {
            query,
            hits: Vec::new(),
            budget: query.char_budget,
            counts: HashMap::new(),
            metadata: HashSet::new(),
            snippets: HashSet::new(),
        };
        let (preferred, rest): (Vec<_>, Vec<_>) = query
            .vault_ids
            .iter()
            .partition(|vault| Some(*vault) == query.preferred_vault_id.as_ref());
        for vaults in [preferred, rest] {
            if vaults.is_empty() || results.full() {
                continue;
            }
            let scope = serde_json::to_string(&vaults)?;
            if plan.tokens.is_empty() {
                results.scan_literal(&tx, &scope, &needle, cancelled)?;
            } else {
                results.ranked(&tx, &scope, &plan, false, cancelled)?;
                if plan.expand && !results.full() {
                    results.ranked(&tx, &scope, &plan, true, cancelled)?;
                }
            }
        }
        check_cancelled(cancelled)?;
        Ok(results.hits)
    }
}

fn check_cancelled(cancelled: &AtomicBool) -> Result<()> {
    if cancelled.load(Ordering::Relaxed) {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}

struct Plan<'a> {
    needle: &'a str,
    runs: Vec<&'a str>,
    tokens: Vec<String>,
    expand: bool,
}

impl<'a> Plan<'a> {
    fn new(needle: &'a str) -> Self {
        let runs: Vec<_> = runs(needle).collect();
        let mut tokens = Vec::new();
        // Bound the FTS expression for pasted paragraphs. We verify candidates
        // against the entire query in source order before choosing a location.
        for run in &runs {
            terms(run, |term| {
                if tokens.len() < 64 && !tokens.iter().any(|s| s == term) {
                    tokens.push(term.to_owned());
                }
            });
        }
        // Long questions rarely occur verbatim. Preserve strict short lookups,
        // then add partial matches for sentences after all full matches.
        let expand = tokens.len() >= 4
            || (tokens.len() >= 2 && needle.contains(['?', '!', '。', ',', '、']));
        Self {
            needle,
            runs,
            tokens,
            expand,
        }
    }

    fn expression(&self, partial: bool) -> String {
        self.tokens
            .iter()
            .map(|token| format!("\"{token}\""))
            .collect::<Vec<_>>()
            .join(if partial { " OR " } else { " AND " })
    }

    fn locate(&self, text: &str, partial: bool) -> Option<Range<usize>> {
        if let Some(i) = find_run(text, self.needle) {
            return Some(i..i + self.needle.len());
        }
        if partial {
            return self
                .tokens
                .iter()
                .filter_map(|token| find_run(text, token).map(|i| i..i + token.len()))
                .min_by_key(|range| range.start);
        }
        let mut first: Option<Range<usize>> = None;
        for run in &self.runs {
            let i = find_run(text, run)?;
            match &mut first {
                Some(range) if i >= range.end && text[range.end..i].trim().is_empty() => {
                    range.end = i + run.len();
                }
                Some(range) if range.start <= i => (),
                _ => first = Some(i..i + run.len()),
            }
        }
        first
    }
}

struct Results<'a> {
    query: &'a SearchQuery,
    hits: Vec<SearchHit>,
    budget: usize,
    counts: HashMap<i64, usize>,
    metadata: HashSet<i64>,
    snippets: HashSet<(i64, String)>,
}

impl Results<'_> {
    fn full(&self) -> bool {
        self.hits.len() >= self.query.limit || self.budget == 0
    }

    fn eligible(&self, doc: i64, field: i32) -> bool {
        self.counts.get(&doc).copied().unwrap_or_default() < self.query.per_document
            && (field == 2 || !self.metadata.contains(&doc))
    }

    fn ranked(
        &mut self,
        tx: &Transaction<'_>,
        scope: &str,
        plan: &Plan<'_>,
        partial: bool,
        cancelled: &AtomicBool,
    ) -> Result<()> {
        check_cancelled(cancelled)?;
        let expression = plan.expression(partial);
        let mut statement = tx.prepare_cached(
            "SELECT b.id,b.document,b.field,b.folded
             FROM search_terms f JOIN search_blocks b ON b.id=f.rowid
             JOIN search_docs d ON d.id=b.document
             WHERE search_terms MATCH ?1
               AND d.vault_id IN (SELECT value FROM json_each(?2))
               AND (?3 IS NULL OR d.doc_id=?3)
             ORDER BY b.field, (b.folded=?4) DESC, (instr(b.folded,?4)>0) DESC,
                      bm25(search_terms),d.vault_id,d.path,b.start",
        )?;
        let mut rows =
            statement.query(params![expression, scope, self.query.doc_id, plan.needle])?;
        while !self.full() {
            let Some(row) = rows.next()? else { break };
            check_cancelled(cancelled)?;
            let doc = row.get(1)?;
            let field = row.get(2)?;
            if self.eligible(doc, field) {
                let folded: String = row.get(3)?;
                if let Some(span) = plan.locate(&folded, partial) {
                    self.push(tx, row.get(0)?, doc, field, span)?;
                }
            }
        }
        Ok(())
    }

    fn scan_literal(
        &mut self,
        tx: &Transaction<'_>,
        scope: &str,
        needle: &str,
        cancelled: &AtomicBool,
    ) -> Result<()> {
        // The placeholder in the projection lets SQLite measure the hit without
        // copying an entire paragraph into Rust for each negative test.
        let mut statement = tx.prepare_cached(
            "SELECT b.id,b.document,CASE WHEN instr(b.folded,?1)>0 THEN b.folded END
             FROM search_blocks b JOIN search_docs d ON d.id=b.document
             WHERE b.field=?2 AND b.id>?3
               AND d.vault_id IN (SELECT value FROM json_each(?4))
               AND (?5 IS NULL OR d.doc_id=?5)
             ORDER BY b.id LIMIT ?6",
        )?;
        for field in 0..=2 {
            let mut after = 0i64;
            while !self.full() {
                check_cancelled(cancelled)?;
                let mut rows = statement.query(params![
                    needle,
                    field,
                    after,
                    scope,
                    self.query.doc_id,
                    SCAN_BATCH
                ])?;
                let mut count = 0;
                while !self.full() {
                    let Some(row) = rows.next()? else { break };
                    count += 1;
                    after = row.get(0)?;
                    let doc = row.get(1)?;
                    if self.eligible(doc, field) {
                        if let Some(folded) = row.get::<_, Option<String>>(2)? {
                            if let Some(i) = folded.find(needle) {
                                self.push(tx, after, doc, field, i..i + needle.len())?;
                            }
                        }
                    }
                }
                if count < SCAN_BATCH {
                    break;
                }
            }
        }
        Ok(())
    }

    fn push(
        &mut self,
        tx: &Transaction<'_>,
        id: i64,
        doc: i64,
        field: i32,
        span: Range<usize>,
    ) -> Result<()> {
        let mut lookup = tx.prepare_cached(
            "SELECT b.value,b.start,b.start16,b.section,b.anchor,d.vault_id,d.doc_id,d.revision,d.path,d.title
             FROM search_blocks b JOIN search_docs d ON b.document=d.id WHERE b.id=?1"
        )?;
        let (matched, mut hit) = lookup.query_row([id], |row| {
            Ok((
                Block::read(row)?,
                SearchHit {
                    vault_id: row.get(5)?,
                    doc_id: row.get(6)?,
                    revision: row.get(7)?,
                    path: row.get(8)?,
                    title: row.get(9)?,
                    section: None,
                    block_id: None,
                    field: match field {
                        0 => MatchField::Title,
                        1 => MatchField::Path,
                        _ => MatchField::Body,
                    },
                    range: TextRange::default(),
                    snippet: String::new(),
                    snippet_range: TextRange::default(),
                },
            ))
        })?;
        let Some(local) = original_range(&matched.value, span) else {
            return Ok(());
        };
        hit.range = matched.range(local.clone());
        if field == 2
            && self.hits.iter().any(|old| {
                old.doc_id == hit.doc_id
                    && old.vault_id == hit.vault_id
                    && old.snippet_range.start <= hit.range.start
                    && old.snippet_range.end >= hit.range.end
            })
        {
            return Ok(());
        }
        let (block, focus) = if field == 2 {
            (matched, local)
        } else {
            let first = tx
                .prepare_cached(
                    "SELECT value,start,start16,section,anchor FROM search_blocks
                 WHERE document=?1 AND field=2 ORDER BY heading,start LIMIT 1",
                )?
                .query_row([doc], Block::read)
                .optional()?
                .unwrap_or_default();
            (first, 0..0)
        };
        let window = excerpt(&block.value, focus, self.budget);
        hit.snippet_range = block.range(window.clone());
        hit.snippet = block.value[window].to_owned();
        if !self.snippets.insert((doc, fold(&hit.snippet))) {
            return Ok(());
        }
        hit.section = block.section;
        hit.block_id = block.anchor;
        self.budget -= hit.snippet.chars().count();
        *self.counts.entry(doc).or_default() += 1;
        if field != 2 {
            self.metadata.insert(doc);
        }
        self.hits.push(hit);
        Ok(())
    }
}

#[derive(Default)]
struct Block {
    value: String,
    start: usize,
    start16: usize,
    section: Option<String>,
    anchor: Option<String>,
}

impl Block {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            value: row.get(0)?,
            start: row.get(1)?,
            start16: row.get(2)?,
            section: row.get(3)?,
            anchor: row.get(4)?,
        })
    }

    fn range(&self, local: Range<usize>) -> TextRange {
        TextRange::in_block(&self.value, local, self.start, self.start16)
    }
}

fn excerpt(text: &str, focus: Range<usize>, budget: usize) -> Range<usize> {
    let matched = text[focus.clone()].chars().count();
    let take = budget.min(EXCERPT.max(matched));
    let left = take.saturating_sub(matched) / 2;
    let start = text[..focus.start]
        .char_indices()
        .rev()
        .nth(left)
        .map_or(0, |(i, c)| i + c.len_utf8());
    let end = text[start..]
        .char_indices()
        .nth(take)
        .map_or(text.len(), |(i, _)| start + i);
    start..end
}

-- Only derived data belongs here. The host keeps its identity store separate.
CREATE TABLE search_docs (
    id INTEGER PRIMARY KEY,
    vault_id TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    issues TEXT NOT NULL,
    UNIQUE (vault_id, doc_id),
    UNIQUE (vault_id, path)
) STRICT;

CREATE TABLE search_blocks (
    id INTEGER PRIMARY KEY,
    document INTEGER NOT NULL REFERENCES search_docs(id) ON DELETE CASCADE,
    field INTEGER NOT NULL CHECK (field IN (0, 1, 2)),
    value TEXT NOT NULL,
    folded TEXT NOT NULL,
    start INTEGER NOT NULL,
    start16 INTEGER NOT NULL,
    section TEXT,
    anchor TEXT,
    heading INTEGER NOT NULL
) STRICT;
CREATE INDEX document_blocks ON search_blocks(document, field, heading, start);
CREATE INDEX field_blocks ON search_blocks(field, id);

-- Terms are separated explicitly by the Rust tokenizer. Avoid retokenizing
-- pairs with a second language-dependent tokenizer.
CREATE VIRTUAL TABLE search_terms USING fts5(terms, tokenize='ascii');
CREATE TRIGGER drop_terms AFTER DELETE ON search_blocks BEGIN
    DELETE FROM search_terms WHERE rowid = old.id;
END;

CREATE TABLE search_links (
    document INTEGER NOT NULL REFERENCES search_docs(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    resolved_path TEXT,
    wiki_source TEXT,
    reference TEXT NOT NULL,
    PRIMARY KEY(document, ordinal)
) STRICT;
CREATE INDEX link_target ON search_links(resolved_path, document);

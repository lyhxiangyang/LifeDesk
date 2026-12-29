CREATE TABLE roots (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  root TEXT NOT NULL UNIQUE,
  identity TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE notes (
  id TEXT PRIMARY KEY NOT NULL,
  vault_id TEXT NOT NULL REFERENCES roots,
  path TEXT NOT NULL,
  version TEXT NOT NULL,
  identity TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE UNIQUE INDEX live_path ON notes(vault_id, path) WHERE active = 1;

CREATE TABLE drafts (
  note_id TEXT NOT NULL REFERENCES notes,
  tab_id TEXT NOT NULL,
  base_version TEXT NOT NULL,
  content TEXT NOT NULL,
  paused INTEGER NOT NULL,
  PRIMARY KEY (note_id, tab_id)
) STRICT;

CREATE TABLE images (
  vault_id TEXT NOT NULL REFERENCES roots,
  path TEXT NOT NULL,
  note_id TEXT NOT NULL REFERENCES notes,
  version TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY (vault_id, path)
) STRICT;

CREATE TABLE batches (
  id TEXT PRIMARY KEY NOT NULL,
  preview_id TEXT NOT NULL UNIQUE,
  version TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL
) STRICT;

CREATE TABLE items (
  batch_id TEXT NOT NULL REFERENCES batches,
  position INTEGER NOT NULL,
  result TEXT NOT NULL,
  recovery TEXT,
  PRIMARY KEY(batch_id, position)
) STRICT;

CREATE TABLE operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL REFERENCES batches
) STRICT;

CREATE TABLE applied (
  note_id TEXT NOT NULL REFERENCES notes,
  source_version TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES batches,
  PRIMARY KEY(note_id, source_version)
) STRICT;

CREATE TABLE local_state (
  area TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY(area, key)
) STRICT;

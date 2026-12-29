-- Existing images have a content hash but no verified file or parent
-- identity. Leave them protected; never infer ownership during migration.
ALTER TABLE images ADD COLUMN identity TEXT;
ALTER TABLE images ADD COLUMN parent_id TEXT;
ALTER TABLE images ADD COLUMN pending INTEGER NOT NULL DEFAULT 1;
ALTER TABLE images ADD COLUMN recycled INTEGER NOT NULL DEFAULT 0;
CREATE INDEX pending_publications ON items(position) WHERE recovery IS NOT NULL;

CREATE TABLE registered_imports (
  vault_id TEXT NOT NULL PRIMARY KEY REFERENCES roots
) STRICT;
INSERT INTO registered_imports SELECT id FROM roots;

CREATE TABLE cleanups (
  id TEXT PRIMARY KEY NOT NULL,
  vault_id TEXT NOT NULL REFERENCES roots,
  preview_id TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL
) STRICT;

CREATE TABLE cleanup_items (
  cleanup_id TEXT NOT NULL REFERENCES cleanups,
  path TEXT NOT NULL,
  tmp TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY(cleanup_id, path)
) STRICT;

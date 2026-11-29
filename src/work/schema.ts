export const workSchemaSql = `
CREATE TABLE nous_work (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  identifier TEXT NOT NULL UNIQUE
) STRICT;
CREATE TABLE nous_work_revisions (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES nous_work(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  state_json TEXT NOT NULL CHECK (json_valid(state_json)),
  body_ref TEXT NOT NULL REFERENCES artifacts(ref),
  fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
  recorded_at TEXT NOT NULL,
  UNIQUE (work_id, ordinal)
) STRICT;
CREATE TABLE nous_work_links (
  revision_id TEXT NOT NULL REFERENCES nous_work_revisions(id),
  artifact_ref TEXT NOT NULL REFERENCES artifacts(ref),
  PRIMARY KEY (revision_id, artifact_ref)
) STRICT;
CREATE TABLE nous_work_uses (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES nous_work_revisions(id),
  purpose TEXT NOT NULL,
  decision_key TEXT,
  selections_json TEXT NOT NULL CHECK (json_valid(selections_json)),
  evidence_ref TEXT REFERENCES artifacts(ref),
  ranks_json TEXT NOT NULL CHECK (json_valid(ranks_json)),
  reading_ref TEXT REFERENCES artifacts(ref),
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX nous_work_uses_revision ON nous_work_uses(revision_id, recorded_at);
CREATE TABLE nous_work_used_materials (
  use_id TEXT NOT NULL REFERENCES nous_work_uses(id),
  artifact_ref TEXT NOT NULL REFERENCES artifacts(ref),
  PRIMARY KEY (use_id, artifact_ref)
) STRICT;
`;

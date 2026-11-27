/** Domain tables owned by Nous. Content and storage tables are installed first. */
export const nousSchemaSql = `
CREATE TABLE nous_namespaces (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  created_seq INTEGER NOT NULL REFERENCES commits(seq),
  recorded_at TEXT NOT NULL
) STRICT;

CREATE TABLE nous_namespace_selection (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  namespace_id INTEGER NOT NULL REFERENCES nous_namespaces(id)
) STRICT;

CREATE TABLE nous_records (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  namespace_id INTEGER NOT NULL REFERENCES nous_namespaces(id),
  kind TEXT NOT NULL CHECK (kind IN ('note', 'journal')),
  recall INTEGER NOT NULL CHECK (recall IN (0, 1)),
  archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
  head_ordinal INTEGER CHECK (head_ordinal IS NULL OR head_ordinal >= 1),
  created_seq INTEGER NOT NULL REFERENCES commits(seq),
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX nous_records_namespace ON nous_records(namespace_id, kind, identifier);

CREATE TABLE nous_revisions (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  record_id INTEGER NOT NULL REFERENCES nous_records(id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  title TEXT,
  body_ref TEXT NOT NULL REFERENCES artifacts(ref),
  author TEXT,
  viewpoint TEXT,
  purpose TEXT,
  occurred_json TEXT NOT NULL CHECK (json_valid(occurred_json)),
  observed_json TEXT NOT NULL CHECK (json_valid(observed_json)),
  formed_json TEXT NOT NULL CHECK (json_valid(formed_json)),
  valid_json TEXT NOT NULL CHECK (json_valid(valid_json)),
  recorded_at TEXT NOT NULL,
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq),
  UNIQUE (record_id, ordinal)
) STRICT;
CREATE INDEX nous_revisions_record ON nous_revisions(record_id, ordinal);

CREATE TABLE nous_support_groups (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  required_roots_json TEXT NOT NULL CHECK (json_valid(required_roots_json)),
  basis_refs_json TEXT NOT NULL CHECK (json_valid(basis_refs_json)),
  kind TEXT NOT NULL CHECK (kind IN ('source', 'interpretation', 'hypothesis', 'imagination')),
  origin_ref TEXT NOT NULL
) STRICT;

CREATE TABLE nous_sources (
  id INTEGER PRIMARY KEY,
  revision_id INTEGER NOT NULL REFERENCES nous_revisions(id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  group_id INTEGER NOT NULL REFERENCES nous_support_groups(id),
  role TEXT NOT NULL CHECK (role IN ('reference', 'current_basis', 'inspiration')),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('revision', 'artifact')),
  target_record TEXT,
  target_ordinal INTEGER,
  artifact_ref TEXT,
  range_json TEXT CHECK (range_json IS NULL OR json_valid(range_json)),
  label TEXT,
  UNIQUE (revision_id, ordinal)
) STRICT;
CREATE INDEX nous_sources_target ON nous_sources(target_record, target_ordinal);

CREATE TABLE nous_drafts (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  namespace_id INTEGER NOT NULL REFERENCES nous_namespaces(id),
  intent TEXT NOT NULL,
  basis_record TEXT,
  basis_ordinal INTEGER,
  body_ref TEXT NOT NULL REFERENCES artifacts(ref),
  sources_json TEXT NOT NULL CHECK (json_valid(sources_json)),
  title TEXT,
  author TEXT,
  viewpoint TEXT,
  purpose TEXT,
  time_json TEXT NOT NULL CHECK (json_valid(time_json)),
  adopted_record TEXT,
  adopted_ordinal INTEGER,
  supersedes TEXT,
  created_seq INTEGER NOT NULL REFERENCES commits(seq),
  recorded_at TEXT NOT NULL
) STRICT;

CREATE TABLE nous_concepts (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  namespace_id INTEGER NOT NULL REFERENCES nous_namespaces(id),
  head_ordinal INTEGER CHECK (head_ordinal IS NULL OR head_ordinal >= 1),
  created_seq INTEGER NOT NULL REFERENCES commits(seq)
) STRICT;
CREATE INDEX nous_concepts_namespace ON nous_concepts(namespace_id, identifier);

CREATE TABLE nous_concept_senses (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  concept_id INTEGER NOT NULL REFERENCES nous_concepts(id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  statement TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq),
  UNIQUE (concept_id, ordinal)
) STRICT;

CREATE TABLE nous_annotation_proposals (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  namespace_id INTEGER NOT NULL REFERENCES nous_namespaces(id),
  record_identifier TEXT NOT NULL,
  revision_ordinal INTEGER NOT NULL,
  range_json TEXT NOT NULL CHECK (json_valid(range_json)),
  concept_identifier TEXT,
  sense_ordinal INTEGER,
  proposed_label TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'adopted', 'rejected')),
  result_ref TEXT,
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq)
) STRICT;

CREATE TABLE nous_annotations (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  proposal_id INTEGER REFERENCES nous_annotation_proposals(id),
  record_id INTEGER NOT NULL REFERENCES nous_records(id),
  revision_id INTEGER NOT NULL REFERENCES nous_revisions(id),
  concept_id INTEGER NOT NULL REFERENCES nous_concepts(id),
  sense_id INTEGER NOT NULL REFERENCES nous_concept_senses(id),
  range_json TEXT NOT NULL CHECK (json_valid(range_json)),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq)
) STRICT;
CREATE INDEX nous_annotations_revision ON nous_annotations(revision_id, active);

CREATE TABLE nous_feedback (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  namespace_id INTEGER NOT NULL REFERENCES nous_namespaces(id),
  category TEXT NOT NULL,
  value_json TEXT CHECK (value_json IS NULL OR json_valid(value_json)),
  opinion TEXT,
  target_json TEXT NOT NULL CHECK (json_valid(target_json)),
  query_json TEXT CHECK (query_json IS NULL OR json_valid(query_json)),
  status TEXT NOT NULL CHECK (status IN ('recorded', 'resolved')),
  correction_revision_id INTEGER REFERENCES nous_revisions(id),
  needs_review INTEGER NOT NULL CHECK (needs_review IN (0, 1)),
  recorded_at TEXT NOT NULL,
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq)
) STRICT;

CREATE TABLE nous_embeddings (
  id INTEGER PRIMARY KEY,
  space_key TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('document', 'query')),
  input_key TEXT NOT NULL,
  vector_blob TEXT NOT NULL REFERENCES blobs(ref),
  dimension INTEGER NOT NULL CHECK (dimension > 0),
  model_ref TEXT NOT NULL,
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq),
  UNIQUE (space_key, purpose, input_key)
) STRICT;

CREATE TABLE nous_snapshots (
  id INTEGER PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  namespace_id INTEGER NOT NULL REFERENCES nous_namespaces(id),
  profile TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  cut TEXT NOT NULL,
  recipe_json TEXT NOT NULL CHECK (json_valid(recipe_json)),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  current_pointer INTEGER NOT NULL CHECK (current_pointer IN (0, 1)),
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq)
) STRICT;
CREATE INDEX nous_snapshots_current ON nous_snapshots(namespace_id, profile, current_pointer);

CREATE TABLE nous_pending_maintenance (
  id INTEGER PRIMARY KEY,
  record_identifier TEXT NOT NULL,
  revision_ref TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq)
) STRICT;

CREATE VIRTUAL TABLE nous_terms USING fts5(
  namespace_id UNINDEXED,
  record_identifier UNINDEXED,
  revision_ordinal UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 0'
);
`;

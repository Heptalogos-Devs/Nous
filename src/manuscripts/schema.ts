import { changeKinds, manuscriptKinds, sourceUsages, writingIntents } from "./contracts.js";

const sqlEnum = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
const randomUuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;

/** Installs the manuscript owner's tables after the Themelios Content contribution. */
export const manuscriptSchemaSql = `
CREATE TABLE nous_namespaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0)
) STRICT;
INSERT INTO nous_namespaces (id, name) VALUES (${randomUuid}, 'default');

CREATE TABLE nous_manuscript_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  default_namespace_id TEXT NOT NULL REFERENCES nous_namespaces(id)
) STRICT;
INSERT INTO nous_manuscript_settings (singleton, default_namespace_id)
  SELECT 1, id FROM nous_namespaces WHERE name = 'default';

CREATE TABLE nous_manuscripts (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL REFERENCES nous_namespaces(id),
  identifier TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN (${sqlEnum(manuscriptKinds)})),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  remember INTEGER NOT NULL CHECK (remember IN (0, 1)),
  head_id TEXT NOT NULL,
  FOREIGN KEY (id, head_id) REFERENCES nous_revisions(record_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX nous_manuscripts_scope ON nous_manuscripts(namespace_id, archived, remember, kind);

CREATE TABLE nous_documents (
  id TEXT PRIMARY KEY,
  body_ref TEXT NOT NULL REFERENCES artifacts(ref)
) STRICT;

CREATE TABLE nous_revisions (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES nous_manuscripts(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  parent_id TEXT,
  document_id TEXT NOT NULL REFERENCES nous_documents(id),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  result_ref TEXT REFERENCES artifacts(ref),
  change_kind TEXT NOT NULL CHECK (change_kind IN (${sqlEnum(["create", ...changeKinds])})),
  reason TEXT,
  committed_generation INTEGER NOT NULL CHECK (committed_generation >= 0),
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq),
  UNIQUE (record_id, ordinal),
  UNIQUE (record_id, id),
  FOREIGN KEY (record_id, parent_id) REFERENCES nous_revisions(record_id, id),
  CHECK ((ordinal = 1) = (parent_id IS NULL))
) STRICT;
CREATE INDEX nous_revisions_document ON nous_revisions(document_id);

CREATE TABLE nous_citation_bindings (
  document_id TEXT NOT NULL REFERENCES nous_documents(id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  local_key TEXT NOT NULL,
  owner_revision_id TEXT REFERENCES nous_revisions(id),
  usage TEXT NOT NULL CHECK (usage IN (${sqlEnum(sourceUsages)})),
  name TEXT,
  PRIMARY KEY (document_id, ordinal),
  UNIQUE (document_id, local_key),
  CHECK (usage != 'current_basis' OR owner_revision_id IS NOT NULL)
) STRICT;
CREATE INDEX nous_current_basis ON nous_citation_bindings(owner_revision_id, document_id) WHERE usage = 'current_basis';

CREATE TABLE nous_citation_targets (
  document_id TEXT NOT NULL,
  binding_ordinal INTEGER NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  artifact_ref TEXT NOT NULL REFERENCES artifacts(ref),
  range_json TEXT CHECK (range_json IS NULL OR json_valid(range_json)),
  PRIMARY KEY (document_id, binding_ordinal, ordinal),
  FOREIGN KEY (document_id, binding_ordinal) REFERENCES nous_citation_bindings(document_id, ordinal)
) STRICT;

CREATE TABLE nous_corrections (
  invalidated_revision_id TEXT PRIMARY KEY REFERENCES nous_revisions(id),
  corrected_revision_id TEXT NOT NULL UNIQUE REFERENCES nous_revisions(id)
) STRICT;

CREATE TABLE nous_write_receipts (
  record_id TEXT NOT NULL REFERENCES nous_manuscripts(id),
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  PRIMARY KEY (record_id, request_key),
  FOREIGN KEY (record_id, revision_id) REFERENCES nous_revisions(record_id, id)
) STRICT;

CREATE TABLE nous_drafts (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL REFERENCES nous_namespaces(id),
  identifier TEXT NOT NULL UNIQUE,
  document_id TEXT NOT NULL REFERENCES nous_documents(id),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
  feedback_json TEXT NOT NULL CHECK (json_valid(feedback_json)),
  intent TEXT NOT NULL CHECK (intent IN (${sqlEnum(writingIntents)})),
  change_kind TEXT NOT NULL CHECK (change_kind IN (${sqlEnum(changeKinds)})),
  reason TEXT,
  base_revision_id TEXT REFERENCES nous_revisions(id),
  parent_id TEXT REFERENCES nous_drafts(id),
  result_ref TEXT REFERENCES artifacts(ref),
  composition_result_ref TEXT REFERENCES artifacts(ref),
  adopted_revision_id TEXT REFERENCES nous_revisions(id),
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq),
  request_key TEXT,
  fingerprint TEXT,
  UNIQUE (namespace_id, request_key),
  CHECK ((request_key IS NULL) = (fingerprint IS NULL)),
  CHECK ((intent IN ('edit', 'rewrite')) = (base_revision_id IS NOT NULL))
) STRICT;
`;

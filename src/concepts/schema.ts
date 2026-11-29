/** Owns the immutable meaning revisions and selected manuscript annotations. */
export const conceptSchemaSql = `
CREATE TABLE nous_concepts (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL REFERENCES nous_namespaces(id),
  identifier TEXT NOT NULL UNIQUE,
  head_id TEXT NOT NULL,
  FOREIGN KEY (id, head_id) REFERENCES nous_concept_revisions(concept_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX nous_concepts_namespace ON nous_concepts(namespace_id);

CREATE TABLE nous_concept_revisions (
  id TEXT PRIMARY KEY,
  concept_id TEXT NOT NULL REFERENCES nous_concepts(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  label TEXT NOT NULL,
  description TEXT NOT NULL,
  aliases_json TEXT NOT NULL CHECK (json_valid(aliases_json)),
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq),
  UNIQUE (concept_id, id),
  UNIQUE (concept_id, ordinal)
) STRICT;

CREATE TABLE nous_annotations (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  revision_id TEXT NOT NULL REFERENCES nous_revisions(id),
  body_ref TEXT NOT NULL REFERENCES artifacts(ref),
  result_ref TEXT NOT NULL REFERENCES artifacts(ref),
  parser_profile TEXT NOT NULL,
  adoption_key TEXT NOT NULL UNIQUE,
  occurrences_json TEXT NOT NULL CHECK (json_valid(occurrences_json)),
  paths_json TEXT NOT NULL CHECK (json_valid(paths_json)),
  recorded_seq INTEGER NOT NULL REFERENCES commits(seq),
  UNIQUE (revision_id, id)
) STRICT;

CREATE TABLE nous_annotation_bindings (
  annotation_id TEXT NOT NULL REFERENCES nous_annotations(id),
  local_key TEXT NOT NULL,
  meaning_id TEXT NOT NULL REFERENCES nous_concept_revisions(id),
  PRIMARY KEY (annotation_id, local_key)
) STRICT;

CREATE TABLE nous_annotation_heads (
  revision_id TEXT PRIMARY KEY REFERENCES nous_revisions(id),
  annotation_id TEXT NOT NULL UNIQUE,
  FOREIGN KEY (revision_id, annotation_id) REFERENCES nous_annotations(revision_id, id)
) STRICT;
`;

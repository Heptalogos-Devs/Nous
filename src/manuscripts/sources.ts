import { randomUUID } from "node:crypto";
import type { Materials } from "@themelios/content";
import {
  appError,
  isJsonMedia,
  isTextMedia,
  mediaRangeFits,
  rangeSchema,
  selectionRangeKey,
  type ArtifactRef,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import type { Database, ReadSql, WriteTransaction } from "@themelios/storage";
import type {
  Namespace,
  RevisionRef,
  SourceBinding,
  SourceChanges,
  SourceChoice,
  SourceViews,
} from "./contracts.js";
import { recordTargetIn, referenceRevision, revisionRef, type RecordRow } from "./identities.js";

function bodyOfRevisionIn(sql: ReadSql, id: string): ArtifactRef {
  return sql
    .query<{ body_ref: ArtifactRef }, [string]>(
      `
    SELECT d.body_ref FROM nous_revisions r JOIN nous_documents d ON d.id = r.document_id WHERE r.id = ?
  `,
    )
    .get(id)!.body_ref;
}

type PreparedTarget = Pick<SourceBinding, "selections" | "ownerRevision">;

function revisionTargetIn(
  sql: ReadSql,
  ns: Namespace,
  key: string,
  target: Parameters<typeof recordTargetIn>[2],
  ranges?: Selection[],
): PreparedTarget {
  const found = recordTargetIn(sql, ns.ref.instanceId, target, ns.ref);
  const ownerRevision = found.exact ?? referenceRevision(sql, found.row.head_id, ns.ref.instanceId);
  const bodyRef = bodyOfRevisionIn(sql, ownerRevision.id);
  const selections = ranges ?? [{ ref: bodyRef }];
  for (const selection of selections) {
    if (selection.ref !== bodyRef || (selection.range && selection.range.kind !== "text")) {
      throw appError("cognition.source_owner_mismatch", {
        details: { key, revision: ownerRevision.identifier, artifact: selection.ref },
      });
    }
  }
  return { selections, ownerRevision };
}

function sourceTargetIn(
  sql: ReadSql,
  ns: Namespace,
  key: string,
  target: SourceChoice["target"],
): PreparedTarget {
  if (typeof target === "string") {
    // Content's resolver owns both canonical and readable artifact addresses.
    return target.startsWith("art_")
      ? { selections: [{ ref: target }] }
      : revisionTargetIn(sql, ns, key, target);
  }
  if ("ref" in target) return { selections: [target] };
  if ("revision" in target)
    return revisionTargetIn(sql, ns, key, target.revision, target.selections);
  if ("selections" in target) return { selections: target.selections };
  return revisionTargetIn(sql, ns, key, target);
}

function localSourceKeys(
  inputs: readonly SourceChoice[],
  reserved: readonly string[],
  prefix: string,
) {
  const keys = new Set(reserved);
  for (const { key } of inputs) {
    if (key === undefined) continue;
    if (keys.has(key)) throw appError("input.duplicate_source", { details: { key } });
    keys.add(key);
  }
  let next = 1;
  return (explicit?: string) => {
    if (explicit !== undefined) return explicit;
    let key: string;
    do key = `${prefix}${next++}`;
    while (keys.has(key));
    keys.add(key);
    return key;
  };
}

/** Freezes every logical source in the same snapshot before reading any CAS bytes. */
export async function freezeSources(
  database: Database,
  materials: Materials,
  ns: Namespace,
  inputs: readonly SourceChoice[],
  reserved: readonly string[],
  call?: CallOptions,
  prefix = "S",
): Promise<SourceBinding[]> {
  const allocateKey = localSourceKeys(inputs, reserved, prefix);
  const frozen = database.read(({ sql }) =>
    inputs.map((input) => {
      const key = allocateKey(input.key);
      const usage = input.usage ?? "reference";
      const selected = sourceTargetIn(sql, ns, key, input.target);
      if (usage === "current_basis" && selected.ownerRevision === undefined)
        throw appError("cognition.current_basis_owner_required", { details: { key } });
      return {
        key,
        usage,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...selected,
      } satisfies SourceBinding;
    }),
  );
  return Promise.all(
    frozen.map(async (binding) => {
      const selections = await Promise.all(
        binding.selections.map(async (selection) => {
          const canonical = { ...selection, ref: materials.resolve(selection.ref) };
          const info = materials.inspect(canonical.ref);
          const range = canonical.range;
          if (range?.kind === "text" || range?.kind === "json") {
            await materials.text(canonical, call);
          } else if (range && !mediaRangeFits(range, info.extent)) {
            throw appError("content.range_invalid", {
              details: { ref: canonical.ref, range, extent: info.extent },
            });
          }
          return canonical;
        }),
      );
      return { ...binding, selections };
    }),
  );
}

export async function modifySources(
  database: Database,
  materials: Materials,
  ns: Namespace,
  original: readonly SourceBinding[],
  changes?: SourceChanges,
  call?: CallOptions,
): Promise<SourceBinding[]> {
  if (!changes) return [...original];
  const originalKeys = new Set(original.map(({ key }) => key));
  const remove = new Set(changes.remove);
  if (remove.size !== changes.remove?.length && changes.remove !== undefined)
    throw appError("input.duplicate_source");
  for (const key of remove)
    if (!originalKeys.has(key)) throw appError("cognition.source_unknown", { details: { key } });
  const kept = changes.preserve === false ? [] : original.filter(({ key }) => !remove.has(key));
  return [
    ...kept,
    ...(await freezeSources(
      database,
      materials,
      ns,
      changes.add ?? [],
      kept.map(({ key }) => key),
      call,
    )),
  ];
}

/** Own the markdown and all citation targets through application foreign keys. */
export function saveDocumentIn(
  { sql }: WriteTransaction,
  ns: Namespace,
  bodyRef: ArtifactRef,
  bindings: readonly SourceBinding[],
): string {
  const documentId = randomUUID();
  sql.run("INSERT INTO nous_documents (id, body_ref) VALUES (?, ?)", documentId, bodyRef);
  const bind = sql.prepare(
    "INSERT INTO nous_citation_bindings (document_id, ordinal, local_key, owner_revision_id, usage, name) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const target = sql.prepare(
    "INSERT INTO nous_citation_targets (document_id, binding_ordinal, ordinal, artifact_ref, range_json) VALUES (?, ?, ?, ?, ?)",
  );
  for (const [i, binding] of bindings.entries()) {
    const owner = binding.ownerRevision;
    if (owner) {
      // Sources were frozen during preparation. Recheck ownership under the writing transaction.
      const fixed = recordTargetIn(sql, ns.ref.instanceId, owner, ns.ref).exact!;
      const body = bodyOfRevisionIn(sql, fixed.id);
      if (binding.selections.some(({ ref }) => ref !== body))
        throw appError("cognition.source_owner_mismatch", {
          details: { key: binding.key, revision: fixed.identifier },
        });
    }
    bind.run(documentId, i, binding.key, owner?.id ?? null, binding.usage, binding.name ?? null);
    for (const [j, selection] of binding.selections.entries()) {
      target.run(documentId, i, j, selection.ref, selectionRangeKey(selection.range) || null);
    }
  }
  return documentId;
}

interface CitationRow {
  document_id: string;
  local_key: string;
  usage: SourceBinding["usage"];
  name: string | null;
  revision_id: string | null;
  revision_ordinal: bigint | null;
  owner_id: string | null;
  owner_identifier: string | null;
  owner_kind: RecordRow["kind"] | null;
  owner_namespace: string | null;
  artifact_ref: ArtifactRef;
  range_json: string | null;
}

export function citationSetsIn(
  sql: ReadSql,
  ns: Namespace,
  documentIds: readonly string[],
): Map<string, SourceBinding[]> {
  const sets = new Map<string, SourceBinding[]>();
  if (documentIds.length === 0) return sets;
  const rows = sql
    .query<CitationRow, [string]>(
      `
    SELECT b.document_id, b.local_key, b.usage, b.name, r.id AS revision_id, r.ordinal AS revision_ordinal,
      m.id AS owner_id, m.identifier AS owner_identifier, m.kind AS owner_kind, m.namespace_id AS owner_namespace,
      t.artifact_ref, t.range_json
    FROM nous_citation_bindings b
    JOIN json_each(?) docs ON docs.value = b.document_id
    JOIN nous_citation_targets t ON t.document_id = b.document_id AND t.binding_ordinal = b.ordinal
    LEFT JOIN nous_revisions r ON r.id = b.owner_revision_id
    LEFT JOIN nous_manuscripts m ON m.id = r.record_id
    ORDER BY b.document_id, b.ordinal, t.ordinal
  `,
    )
    .all(JSON.stringify([...new Set(documentIds)]));
  for (const row of rows) {
    let bindings = sets.get(row.document_id);
    if (!bindings) sets.set(row.document_id, (bindings = []));
    let binding = bindings.at(-1);
    if (binding?.key !== row.local_key) {
      let ownerRevision: RevisionRef | undefined;
      if (row.revision_id) {
        ownerRevision = revisionRef(
          {
            instanceId: ns.ref.instanceId,
            namespaceId: row.owner_namespace!,
            id: row.owner_id!,
            identifier: row.owner_identifier!,
            kind: row.owner_kind!,
          },
          { id: row.revision_id, ordinal: row.revision_ordinal! },
        );
      }
      binding = {
        key: row.local_key,
        usage: row.usage,
        selections: [],
        ...(ownerRevision && { ownerRevision }),
        ...(row.name !== null && { name: row.name }),
      };
      bindings.push(binding);
    }
    binding.selections.push({
      ref: row.artifact_ref,
      ...(row.range_json !== null && { range: rangeSchema.parse(JSON.parse(row.range_json)) }),
    });
  }
  return sets;
}

export async function expandSources(
  materials: Materials,
  citations: readonly SourceBinding[],
  call?: CallOptions,
): Promise<SourceViews> {
  const entries = await Promise.all(
    citations.map(
      async ({ key, selections }) =>
        [
          key,
          await Promise.all(
            selections.map(async (selection) => {
              const info = materials.inspect(selection.ref);
              if (!isTextMedia(info.mediaType)) return { selection, info };
              const textSelection: Selection =
                selection.range || isJsonMedia(info.mediaType)
                  ? selection
                  : { ...selection, range: { kind: "text", start: 0, end: info.sizeBytes } };
              return { selection, info, text: await materials.text(textSelection, call) };
            }),
          ),
        ] as const,
    ),
  );
  return Object.fromEntries(entries);
}

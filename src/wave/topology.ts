import { createHash } from "node:crypto";
import type { Candidate, Concept, PathRef, RiverEvidence, Source } from "@heptalogos/nexus";
import type { Materials } from "@themelios/content";
import { appError, throwIfAborted, type CallOptions, type Selection } from "@themelios/core";
import type { AnnotationView, ConceptRevisionView } from "../concepts/contracts.js";
import type { ConceptServices } from "../concepts/index.js";
import type { RevisionRef, RevisionSummary } from "../manuscripts/index.js";
import type { WaveHit } from "./contracts.js";
import { pathPassage, type Passage } from "./passages.js";
import type { CollectionCue } from "./collections/contracts.js";

type Native = typeof import("@heptalogos/nexus");

export type AnnotationReader = Pick<ConceptServices["annotations"], "capture" | "read">;

interface Occurrence {
  concept: bigint;
  selection: Selection;
}

interface Path {
  key: string;
  label: string;
  occurrences: Occurrence[];
}

interface RevisionSource {
  ref: RevisionRef;
  annotation?: AnnotationView;
  paths: Path[];
}

export class NativeIdentity {
  private readonly issued = new Map<bigint, string>();

  id(kind: string, businessRef: string): bigint {
    const key = kind + ":" + businessRef;
    const id = createHash("sha256").update(key).digest().readBigUInt64BE();
    const earlier = this.issued.get(id);
    if (earlier !== undefined && earlier !== key) {
      throw appError("nous.wave_identity_conflict", { details: { first: earlier, second: key } });
    }
    this.issued.set(id, key);
    return id;
  }
}

function includes(selection: Selection, occurrence: Selection): boolean {
  if (selection.ref !== occurrence.ref) return false;
  if (!selection.range) return true;
  return (
    selection.range.kind === "text" &&
    occurrence.range?.kind === "text" &&
    selection.range.start <= occurrence.range.start &&
    selection.range.end >= occurrence.range.end
  );
}

/** Bind only adopted paths, exact concept revisions, and real citation ancestry. */
export class CorpusTopology {
  private readonly keys = new NativeIdentity();
  private readonly concepts = new Map<bigint, ConceptRevisionView>();
  private readonly sources = new Map<bigint, Source>();
  private readonly revisions = new Map<bigint, RevisionSource>();

  constructor(records: RevisionSummary[], annotations: AnnotationView[], requirePath: boolean) {
    const selected = new Map(annotations.map((annotation) => [annotation.revision.id, annotation]));
    for (const record of records) this.bindRevision(record, selected.get(record.revision.id));
    if (requirePath && ![...this.revisions.values()].some(({ paths }) => paths.length > 0)) {
      throw appError("nous.wave_topology_missing");
    }
  }

  private bindRevision(record: RevisionSummary, annotation?: AnnotationView) {
    const id = this.sourceId(record.revision);
    const paths = annotation ? this.annotationPaths(annotation) : [];
    const parents = this.citationParents(record, id);
    for (const source of parents) {
      if (!this.sources.has(source))
        this.sources.set(source, { id: source, origin: "unknown", paths: [] });
    }
    this.sources.set(id, {
      id,
      paths: paths.map((path) => path.occurrences.map(({ concept }) => concept)),
      ...(parents.size ? { origin: "derived", parents: [...parents] } : { origin: "independent" }),
    });
    this.revisions.set(id, { ref: record.revision, ...(annotation && { annotation }), paths });
  }

  private citationParents(record: RevisionSummary, id: bigint) {
    const parents = new Set<bigint>();
    for (const citation of record.citations) {
      if (citation.usage === "inspiration") continue;
      if (!citation.ownerRevision) {
        for (const { ref } of citation.selections) parents.add(this.keys.id("artifact", ref));
        continue;
      }
      const source = this.sourceId(citation.ownerRevision);
      if (source === id) continue;
      parents.add(source);
      if (!this.revisions.has(source))
        this.revisions.set(source, { ref: citation.ownerRevision, paths: [] });
    }
    return parents;
  }

  get embeddingTexts(): string[] {
    return Array.from(this.concepts.values(), ({ label, description, aliases }) =>
      [label, description, ...aliases].join("\n"),
    );
  }

  core(keys: string[]) {
    return keys.map((key) => {
      const exact = [...this.concepts].find(([, concept]) =>
        [
          concept.ref.id,
          concept.ref.identifier,
          concept.ref.concept.id,
          concept.ref.concept.identifier,
        ].includes(key),
      );
      if (exact) return exact[0];
      const matches = [...this.concepts].filter(([, { label, aliases }]) =>
        [label, ...aliases].includes(key),
      );
      if (matches.length !== 1) {
        throw appError("nous.wave_collection_invalid", {
          details: {
            reason: matches.length ? "ambiguous core concept" : "unknown core concept",
            value: key,
          },
        });
      }
      return matches[0]![0];
    });
  }

  get pathCount() {
    return [...this.revisions.values()].reduce((count, source) => count + source.paths.length, 0);
  }

  async *passages(materials: Materials, record: RevisionSummary, options?: CallOptions) {
    const source = this.revisions.get(this.sourceId(record.revision))!;
    for (const { occurrences } of source.paths) {
      const candidate = await pathPassage(
        materials,
        record,
        occurrences.map(({ selection }) => selection),
        options,
      );
      if (candidate) yield candidate;
    }
  }

  async rank(
    native: Native,
    candidates: Passage[],
    matrix: { direction: Float32Array; values: Float32Array; dimension: number },
    text: string,
    readout: "river" | "tagMemo" | "dtsc",
    coreConcepts: bigint[],
    cues: CollectionCue[],
    options?: CallOptions,
  ) {
    const run = options?.signal ? { signal: options.signal } : {};
    const { dimension, values, direction } = matrix;
    const vector = (index: number) => values.subarray(index * dimension, (index + 1) * dimension);
    const concepts: Concept[] = Array.from(this.concepts.entries(), ([id, concept], index) => ({
      id,
      label: concept.label,
      aliases: concept.aliases,
      vector: vector(candidates.length + index),
    }));
    const model = await native.createModel(
      { dimension, concepts, sources: [...this.sources.values()] },
      run,
    );
    const passages = new Map<bigint, Passage>();
    const rows: Candidate[] = candidates.map((passage, index) => {
      const { record, selection } = passage;
      const range = selection.range;
      const id = this.keys.id("passage", JSON.stringify([record.revision.id, range ?? null]));
      const source = this.sourceId(record.revision);
      const paths: PathRef[] = [];
      for (const [path, data] of this.revisions.get(source)!.paths.entries()) {
        const positions = data.occurrences.flatMap(({ selection: occurrence }, position) =>
          includes(selection, occurrence) ? [position] : [],
        );
        if (positions.length) paths.push({ source, path, positions });
      }
      passages.set(id, passage);
      return {
        id,
        documentId: this.keys.id("record", record.ref.id),
        vector: vector(index),
        sources: [source],
        paths,
      };
    });
    throwIfAborted(options?.signal);
    const catalog = await model.bindCandidates(rows, run);
    const observed = await model.observe(
      {
        vector: direction,
        text,
        coreConcepts,
        anchors: cues.map(({ is_core }, index) => ({
          role: is_core ? "core" : "related",
          vector: vector(candidates.length + concepts.length + index),
        })),
      },
      run,
    );
    const recall = {
      dimension,
      ids: rows.map(({ id }) => id),
      values: values.subarray(0, rows.length * dimension),
    };
    const lanes = [];
    for (const { vector } of observed.recallVectors()) {
      const ranked = await native.cosineScores(vector, recall, run);
      lanes.push({ ids: ranked.map(({ id }) => id), weight: 1 });
    }
    const pool = await native.reciprocalRankFusion(lanes, run);
    const result = await observed.evaluate(catalog, {
      ...run,
      candidateIds: pool.map(({ id }) => id),
      readout,
    });
    const seen = new Set<string>();
    const hits: WaveHit[] = [];
    const lane = readout === "river" ? "topology" : readout === "tagMemo" ? "tagmemo" : "dtsc";
    for (const row of result.rows) {
      const { record, text, selection } = passages.get(row.id)!;
      if (seen.has(record.ref.id)) continue;
      seen.add(record.ref.id);
      hits.push({
        revision: record.revision,
        title: record.title,
        score: row.value,
        channels: { [lane]: row.value },
        bases: { [lane]: selection },
        selection,
        passage: { text, selection },
        ...(row.river && { topology: this.evidence(row.river) }),
      });
    }
    const { dtscApplied, dtscFallback } = result.summary;
    const dtsc =
      dtscApplied === undefined
        ? undefined
        : { applied: dtscApplied, ...(dtscFallback && { fallback: dtscFallback }) };
    return { hits, dtsc };
  }

  private annotationPaths(annotation: AnnotationView): Path[] {
    const locations = new Map(
      annotation.occurrences.map(({ key, conceptKey, selection }) => {
        const exact = annotation.bindings[conceptKey]!;
        const concept = this.keys.id("concept", exact.ref.id);
        this.concepts.set(concept, exact);
        return [key, { concept, selection }] as const;
      }),
    );
    return annotation.paths.map(({ key, label, occurrenceKeys }) => ({
      key,
      label,
      occurrences: occurrenceKeys.map((location) => locations.get(location)!),
    }));
  }

  private sourceId(revision: RevisionRef) {
    return this.keys.id("revision", revision.id);
  }

  private evidence(data: RiverEvidence): NonNullable<WaveHit["topology"]> {
    const chosen = data.selectedPath;
    const source = chosen && this.revisions.get(chosen.source)!;
    const path = source && source.paths[chosen!.path]!;
    const exact = (id: bigint) => this.concepts.get(id)!.ref;
    return {
      baseline: data.baselineValue,
      pathBonus: data.pathBonus,
      graphBonus: data.graphBonus,
      ...(source &&
        path &&
        chosen && {
          path: {
            annotation: source.annotation!.ref,
            revision: source.ref,
            key: path.key,
            label: path.label,
            occurrences: chosen.positions.map((position) => {
              const { concept, selection } = path.occurrences[position]!;
              return { concept: exact(concept), selection };
            }),
          },
        }),
      witnesses: data.witnesses.map(({ from, to, third, sourceA, sourceB, support }) => ({
        from: exact(from),
        to: exact(to),
        third: exact(third),
        sources: [this.revisions.get(sourceA)!.ref, this.revisions.get(sourceB)!.ref],
        support,
      })),
    };
  }
}

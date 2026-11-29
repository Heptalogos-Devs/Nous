import type { Candidate, Concept, Relation, Source } from "@heptalogos/nexus";
import { NativeIdentity } from "../topology.js";
import type { CollectionCandidate, CollectionData, CollectionPath } from "./contracts.js";

type GraphCorpus = Pick<
  CollectionData,
  "documents" | "candidates" | "concepts" | "associations" | "support_groups" | "source_sequences"
>;

export function graphInputs(
  data: GraphCorpus,
  selected: CollectionCandidate[],
  values: Float32Array,
  dimension: number,
) {
  const id = new NativeIdentity();
  const vector = (position: number) =>
    values.subarray(position * dimension, (position + 1) * dimension);
  const conceptIds = new Map(data.concepts.map(({ key }) => [key, id.id("concept", key)]));
  const concepts: Concept[] = data.concepts.map(({ key, label, aliases }, index) => ({
    id: conceptIds.get(key)!,
    label,
    aliases,
    vector: vector(selected.length + index),
  }));
  const docId = (key: string) => id.id("document", key);
  const sources = new Map<bigint, Source>();
  for (const document of data.documents) {
    const parents = document.parents.map(docId);
    if (document.group) {
      const group = id.id("root", document.group);
      sources.set(group, { id: group, origin: "independent", paths: [] });
      parents.push(group);
    }
    const source = docId(document.key);
    sources.set(source, {
      id: source,
      origin: parents.length ? "derived" : "independent",
      parents,
      paths: data.source_sequences
        .filter((sequence) => sequence.document === document.key && sequence.ordered)
        .map((sequence) => sequence.concepts.map((key) => conceptIds.get(key)!)),
    });
  }
  const paths = new Map<bigint, Map<number, CollectionPath>>();
  const references = new Map(
    data.candidates.map((candidate) => {
      const sourceId = docId(candidate.content_document);
      const source = sources.get(sourceId)!;
      const candidateId = id.id("candidate", candidate.key);
      const declared = new Map<number, CollectionPath>();
      paths.set(candidateId, declared);
      const refs = candidate.paths.map((path) => {
        const pathIndex = source.paths.length;
        source.paths.push(path.steps.map((step) => conceptIds.get(step.concept)!));
        declared.set(pathIndex, path);
        return { source: sourceId, path: pathIndex };
      });
      const metadata: Omit<Candidate, "vector"> = {
        id: candidateId,
        documentId: docId(candidate.document),
        sources: [sourceId],
        paths: refs,
      };
      return [candidate.key, metadata] as const;
    }),
  );
  const candidates: Candidate[] = selected.map((candidate, position) => ({
    ...references.get(candidate.key)!,
    vector: vector(position),
  }));
  const relations = supportedRelations(data, id, sources, docId, conceptIds);
  const named = new Map(candidates.map(({ id }, position) => [id, selected[position]!]));
  const conceptNames = new Map(Array.from(conceptIds, ([key, id]) => [id, key]));
  return {
    model: { dimension, concepts, sources: [...sources.values()], relations },
    candidates,
    conceptIds,
    conceptNames,
    paths,
    named,
  };
}

function supportedRelations(
  data: GraphCorpus,
  id: NativeIdentity,
  sources: Map<bigint, Source>,
  docId: (key: string) => bigint,
  conceptIds: Map<string, bigint>,
) {
  const relations: Relation[] = [];
  for (const group of data.support_groups) {
    const positive = data.associations.filter(
      (item) => item.support_group === group.key && item.polarity === "positive",
    );
    if (!positive.length || !group.required_sources.length) continue;
    const source = id.id("support", group.key);
    sources.set(source, {
      id: source,
      origin: "derived",
      parents: group.required_sources.map(docId),
      paths: [],
    });
    for (const item of positive) {
      const from = conceptIds.get(item.source)!;
      const to = conceptIds.get(item.target)!;
      const support = item.strength * item.confidence;
      if (support === 0 || from === to) continue;
      relations.push({ from, to, support, source });
      if (!item.directed) relations.push({ from: to, to: from, support, source });
    }
  }
  return relations;
}

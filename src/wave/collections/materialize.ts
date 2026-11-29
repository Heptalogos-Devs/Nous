import type { Materials } from "@themelios/content";
import {
  appError,
  inlineText,
  rangeSchema,
  throwIfAborted,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import type { ConceptServices } from "../../concepts/index.js";
import { markdownForSearch } from "../../manuscripts/index.js";
import type {
  CollectionBuildInput,
  CollectionCandidate,
  CollectionManifest,
  CollectionPath,
  CollectionReader,
  SourceSelector,
} from "./contracts.js";

export type PrepareCollectionText = (
  selections: readonly Selection[],
  options?: CallOptions,
) => Promise<{ text: Selection; origins: Selection[] }[]>;

export interface CollectionMaterializer {
  materials: Materials;
  annotations: Pick<ConceptServices["annotations"], "read">;
  prepareText?: PrepareCollectionText;
}

export function invalid(reason: string, value?: string): never {
  throw appError("nous.wave_collection_invalid", {
    details: { reason, ...(value !== undefined && { value }) },
  });
}

export function lookup<T extends { key: string }>(
  items: readonly T[],
  key: string,
  kind: string,
): T {
  const result = items.find((item) => item.key === key);
  if (!result) invalid("unknown " + kind, key);
  return result;
}

function checkUnique<T extends { key: string }>(kind: string, values: readonly T[]) {
  if (new Set(values.map(({ key }) => key)).size !== values.length)
    invalid("duplicate " + kind + " key");
}

/** Resolves line and byte selectors into Foundation's original UTF-8 coordinate system. */
export async function selections(
  materials: Materials,
  base: Selection,
  selector?: SourceSelector,
  call?: CallOptions,
): Promise<Selection[]> {
  if (!selector) return [base];
  const ranges = await selectorRanges(materials, base.ref, selector, call);
  if (!ranges.length) return [base];
  return ranges.map((value) => {
    const selected = { ref: base.ref, range: rangeSchema.parse(value) };
    if (!covers(base, selected)) invalid("selection is outside its containing source", base.ref);
    return selected;
  });
}

function lineRange(text: string, startLine?: number, endLine?: number): Selection["range"] {
  const starts = [0];
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? [])
    starts.push(starts.at(-1)! + Buffer.byteLength(line));
  const start = starts[(startLine ?? 1) - 1];
  const end = starts[endLine ?? starts.length - 1];
  if (start === undefined || end === undefined || end < start)
    invalid("line selection is outside the source");
  return { kind: "text", start, end };
}

async function selectorRanges(
  materials: Materials,
  ref: string,
  selector: SourceSelector,
  call?: CallOptions,
): Promise<Selection["range"][]> {
  if ("kind" in selector) return [selector];
  if (selector.pages)
    return selector.pages.map((page) => ({ kind: "pages", start: page, end: page + 1 }));
  if (selector.start_ms !== undefined || selector.end_ms !== undefined) {
    if (selector.end_ms === undefined) invalid("a timed selection requires end_ms");
    return [{ kind: "time", startMs: selector.start_ms ?? 0, endMs: selector.end_ms }];
  }
  if (selector.start_line !== undefined || selector.end_line !== undefined) {
    return [lineRange(await materials.text({ ref }, call), selector.start_line, selector.end_line)];
  }
  if (selector.start_byte !== undefined || selector.end_byte !== undefined) {
    return [
      {
        kind: "text",
        start: selector.start_byte ?? 0,
        end: selector.end_byte ?? materials.inspect(ref).sizeBytes,
      },
    ];
  }
  return [];
}

function parentClosure(documents: readonly CollectionReader[]) {
  const memo = new Map<string, string[]>();
  const processing = new Set<string>();
  function roots(key: string): string[] {
    const cached = memo.get(key);
    if (cached) return cached;
    if (processing.has(key)) invalid("document derivation contains a cycle", key);
    processing.add(key);
    const source = lookup(documents, key, "document");
    const result = source.parents.length
      ? [...new Set(source.parents.flatMap(roots))]
      : [source.group ?? source.key];
    processing.delete(key);
    memo.set(key, result);
    return result;
  }
  for (const { key } of documents) roots(key);
  return memo;
}
export { parentClosure as documentRoots };

async function localBlocks(
  materials: Materials,
  selection: Selection,
  budget: number,
  call?: CallOptions,
) {
  const blocks = await materials.structure(selection.ref, call);
  const within = blocks.flatMap(({ selection: block }) => {
    const range = block.range;
    if (range?.kind !== "text") return [];
    if (
      selection.range?.kind === "text" &&
      (range.start < selection.range.start || range.end > selection.range.end)
    )
      return [];
    return [range];
  });
  const ranges: Selection[] = [];
  let start: number | undefined;
  let end = 0;
  for (const block of within) {
    if (start !== undefined && block.end - start > budget) {
      ranges.push({ ref: selection.ref, range: { kind: "text", start, end } });
      start = undefined;
    }
    start ??= block.start;
    end = block.end;
  }
  if (start !== undefined) ranges.push({ ref: selection.ref, range: { kind: "text", start, end } });
  return ranges;
}

function covers(container: Selection, part: Selection): boolean {
  if (container.ref !== part.ref) return false;
  if (!container.range) return true;
  return (
    container.range.kind === "text" &&
    part.range?.kind === "text" &&
    container.range.start <= part.range.start &&
    part.range.end <= container.range.end
  );
}

type CandidateDeclaration = CollectionManifest["candidates"][number];
type DocumentDeclaration = CollectionManifest["documents"][number];
type Capture = (selection: Selection) => void;

async function documentInput(
  materials: Materials,
  item: DocumentDeclaration,
  file: string | undefined,
  capture: Capture,
  call?: CallOptions,
) {
  const { input } = item;
  if (input.artifact !== undefined) return { ref: materials.resolve(input.artifact) };
  if (input.file !== undefined && file === undefined)
    invalid("missing local file binding", item.key);
  const selection = await materials.accept(
    file === undefined
      ? {
          ...inlineText(input.text!),
          mediaType: "text/markdown",
        }
      : { file },
    call,
  );
  capture(selection);
  return selection;
}

async function documentText(
  dependencies: CollectionMaterializer,
  root: Selection,
  item: DocumentDeclaration,
  capture: Capture,
  call?: CallOptions,
) {
  const { materials, prepareText } = dependencies;
  const origins = await selections(materials, root, item.input.selector, call);
  if (materials.inspect(root.ref).mediaType.startsWith("text/"))
    return { text: origins[0]!, origins };
  const output = await prepareText?.(origins, call);
  if (!output?.length) invalid("a non-text source needs a text representation", item.key);
  if (output.length === 1) return output[0]!;
  const parts = await Promise.all(output.map((part) => materials.text(part.text, call)));
  const text = await materials.accept(inlineText(parts.join("\n\n")), call);
  capture(text);
  return { text, origins: output.flatMap((part) => part.origins) };
}

async function captureDocuments(
  dependencies: CollectionMaterializer,
  manifest: CollectionManifest,
  bindings: CollectionBuildInput["files"],
  capture: Capture,
  call?: CallOptions,
) {
  const documents: CollectionReader[] = [];
  const contents = new Map<string, string>();
  const supplied = new Set(Object.keys(bindings ?? {}));
  for (const item of manifest.documents) {
    throwIfAborted(call?.signal);
    if (item.evidence_group && item.derived_from.length)
      invalid("a derived document cannot declare an independent evidence group", item.key);
    const file = item.input.file === undefined ? undefined : bindings?.[item.key];
    if (file !== undefined) supplied.delete(item.key);
    const root = await documentInput(dependencies.materials, item, file, capture, call);
    const prepared = await documentText(dependencies, root, item, capture, call);
    documents.push({
      key: item.key,
      title: item.title ?? null,
      ...prepared,
      parents: item.derived_from,
      group: item.evidence_group ?? null,
      times: item.times ?? null,
    });
    contents.set(item.key, await dependencies.materials.text(prepared.text, call));
  }
  if (supplied.size) invalid("unexpected file binding", [...supplied][0]);
  return { documents, contents };
}

function adoptedPaths(
  annotations: CollectionMaterializer["annotations"],
  item: CandidateDeclaration,
  target: string,
  base: Selection,
): CollectionPath[] {
  if (item.paths?.length || item.occurrences.length)
    invalid("use adopted annotation or inline paths", target);
  const view = annotations.read({ target });
  if (view.bodyRef !== base.ref) invalid("annotation belongs to a different artifact", target);
  return view.paths.map((path) => ({
    key: path.key,
    label: path.label,
    steps: path.occurrenceKeys.map((key) => {
      const occurrence = lookup(view.occurrences, key, "annotation occurrence");
      const concept = item.annotation_concepts[occurrence.conceptKey] ?? occurrence.conceptKey;
      return { concept, selections: [occurrence.selection] };
    }),
  }));
}

function declaredPaths(item: CandidateDeclaration) {
  if (item.paths) return item.paths;
  if (item.occurrences.length) return [{ key: "occurrences", label: "", steps: item.occurrences }];
  if (!item.concepts?.length) return [];
  return [
    {
      key: "concepts",
      label: "",
      steps: item.concepts.map((concept) => ({ concept, selections: [{}] })),
    },
  ];
}

async function candidatePaths(
  dependencies: CollectionMaterializer,
  item: CandidateDeclaration,
  base: Selection,
  call?: CallOptions,
) {
  if (item.annotation_ref)
    return adoptedPaths(dependencies.annotations, item, item.annotation_ref, base);
  return Promise.all(
    declaredPaths(item).map(async ({ key, label, steps }) => ({
      key,
      label,
      steps: await Promise.all(
        steps.map(async ({ concept, selections: ranges }) => ({
          concept,
          selections: (
            await Promise.all(
              ranges.map((range) => selections(dependencies.materials, base, range, call)),
            )
          ).flat(),
        })),
      ),
    })),
  );
}

function pathsInside(paths: CollectionPath[], range: Selection) {
  return paths.flatMap((path) => {
    const steps = path.steps.filter((step) =>
      step.selections.every((selection) => covers(range, selection)),
    );
    return steps.length ? [{ ...path, steps }] : [];
  });
}

async function checkCandidateText(
  materials: Materials,
  candidate: CollectionCandidate,
  call?: CallOptions,
) {
  await materials.text(candidate.selection, call);
  for (const part of candidate.paths.flatMap(({ steps }) =>
    steps.flatMap(({ selections }) => selections),
  )) {
    await materials.text(part, call);
  }
}

async function expandCandidate(
  dependencies: CollectionMaterializer,
  manifest: CollectionManifest,
  documents: CollectionReader[],
  item: CandidateDeclaration,
  call?: CallOptions,
) {
  const { materials } = dependencies;
  const owner = lookup(documents, item.document, "document");
  const content = item.kind === "exact" ? item.content : undefined;
  const body = content ? lookup(documents, content.document, "content document") : owner;
  const group = item.group_key ?? owner.key;
  const title = manifest.groups.find(({ key }) => key === group)?.title ?? owner.title;
  const base = (await selections(materials, body.text, content?.selector, call))[0]!;
  const paths = await candidatePaths(dependencies, item, base, call);
  checkUnique("path", paths);
  const concepts = [
    ...new Set([
      ...(item.concepts ?? []),
      ...paths.flatMap((path) => path.steps.map(({ concept }) => concept)),
    ]),
  ];
  for (const concept of concepts) lookup(manifest.concepts, concept, "concept");
  const entry = { group, document: owner.key, content_document: body.key, title, concepts };
  const built: CollectionCandidate[] = [];
  if (item.kind === "exact" || item.whole)
    built.push({
      key: item.kind === "exact" ? item.key : group,
      ...entry,
      selection: base,
      paths,
    });
  if (item.kind === "document" && item.local_layout) {
    const local = await localBlocks(materials, base, item.local_layout.target_bytes, call);
    built.push(
      ...local.map((selection, index) => ({
        key: group + ":" + (index + 1),
        ...entry,
        selection,
        paths: pathsInside(paths, selection),
      })),
    );
  }
  for (const candidate of built) await checkCandidateText(materials, candidate, call);
  return built;
}

function defaultCandidates(documents: CollectionReader[]): CandidateDeclaration[] {
  return documents.map(({ key }) => ({
    kind: "exact",
    key,
    document: key,
    content: { document: key },
    occurrences: [],
    annotation_concepts: {},
  }));
}

function validateGroups(manifest: CollectionManifest, candidates: CollectionCandidate[]) {
  checkUnique("candidate", candidates);
  const grouped = new Map<string, string>();
  for (const { group, document } of candidates) {
    if (grouped.has(group) && grouped.get(group) !== document)
      invalid("candidate group contains different documents", group);
    grouped.set(group, document);
  }
  for (const group of manifest.groups) {
    if (grouped.get(group.key) !== group.document_key)
      invalid("group and candidate documents differ", group.key);
  }
}

async function validateSupport(
  materials: Materials,
  documents: CollectionReader[],
  manifest: CollectionManifest,
  call?: CallOptions,
) {
  for (const group of manifest.support_groups) {
    validatePremises(group);
    for (const key of group.required_sources) lookup(documents, key, "required source");
    for (const basis of [...group.basis_refs, ...(group.origin_ref ? [group.origin_ref] : [])]) {
      const entry = lookup(documents, basis.document, "basis source");
      for (const selection of await selections(materials, entry.text, basis.selector, call))
        await materials.text(selection, call);
    }
  }
}

function validatePremises(group: CollectionManifest["support_groups"][number]) {
  if (
    (group.kind === "source" || group.kind === "interpretation") &&
    !group.required_sources.length
  )
    invalid("support requires source premises", group.key);
  if (group.kind === "interpretation" && !group.origin_ref)
    invalid("interpretation requires an origin", group.key);
}

function validateGraphFacts(documents: CollectionReader[], manifest: CollectionManifest) {
  for (const sequence of manifest.source_sequences) {
    lookup(documents, sequence.document, "source sequence document");
    for (const key of sequence.concepts) lookup(manifest.concepts, key, "source sequence concept");
  }
  for (const association of manifest.associations) {
    lookup(manifest.concepts, association.source, "association source");
    lookup(manifest.concepts, association.target, "association target");
    lookup(manifest.support_groups, association.support_group, "support group");
  }
}

export async function materialize(
  dependencies: CollectionMaterializer,
  manifest: CollectionManifest,
  bindings: CollectionBuildInput["files"],
  capture: Capture,
  call?: CallOptions,
) {
  checkUnique("document", manifest.documents);
  checkUnique("group", manifest.groups);
  checkUnique("concept", manifest.concepts);
  checkUnique("association", manifest.associations);
  checkUnique("support group", manifest.support_groups);
  const { documents, contents } = await captureDocuments(
    dependencies,
    manifest,
    bindings,
    capture,
    call,
  );
  const roots = parentClosure(documents);
  const declarations = manifest.candidates.length
    ? manifest.candidates
    : defaultCandidates(documents);
  const candidates: CollectionCandidate[] = [];
  for (const item of declarations)
    candidates.push(...(await expandCandidate(dependencies, manifest, documents, item, call)));
  validateGroups(manifest, candidates);
  validateGraphFacts(documents, manifest);
  await validateSupport(dependencies.materials, documents, manifest, call);
  return { documents, candidates, contents, rootCount: new Set([...roots.values()].flat()).size };
}

export function embeddingText(candidate: CollectionCandidate, body: string) {
  return [candidate.title, markdownForSearch(body).trim()].filter(Boolean).join("\n\n");
}

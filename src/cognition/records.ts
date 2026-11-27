import {
  AppError,
  appError,
  artifactRefSchema,
  decodeUtf8,
  type CallOptions,
  type Clock,
  type Range,
} from "@themelios/core";
import type { Materials } from "@themelios/content";
import type { Execution } from "@themelios/runtime";
import type { Database, ReadSql, WriteTransaction } from "@themelios/storage";
import type {
  CreateRecordInput,
  PatchRecordInput,
  ReadResult,
  ReplaceRecordInput,
  RevisionView,
  SourceInput,
  WriteResult,
} from "./contracts.ts";
import {
  assertNamespaceName,
  assertSameInstance,
  identifierType,
  newIdentifier,
  parsePublicRef,
  revisionRef,
} from "./identity.ts";
import {
  bump,
  findNamespace,
  member,
  namespaceView,
  readRevision,
  readSources,
  selectedNamespace,
  sourceView,
  toView,
  type Kind,
  type NamespaceRow,
  type RevisionRow,
  type SourceRow,
} from "./record-store.ts";
import {
  applyByteEdits,
  assertTextRange,
  readStream,
  sameBytes,
  textDiff,
  type TextHunk,
} from "./text-view.ts";
import { axesFrom, recordedTime, sameTime, type ManuscriptTime } from "./time.ts";

interface ResolvedSource {
  role: SourceRow["role"];
  kind: SourceRow["kind"];
  joint: string;
  targetKind: "revision" | "artifact";
  targetRecord: string | null;
  targetOrdinal: number | null;
  artifactRef: string | null;
  rangeJson: string | null;
  label: string | null;
  root: string;
  target: string;
}

interface Prepared {
  bytes: Uint8Array;
  title: string | null;
  author: string | null;
  viewpoint: string | null;
  purpose: string | null;
  time: ManuscriptTime;
  recall: boolean;
  mode: "inherit" | "clear" | "replace" | "append" | "remove";
  resolved: ResolvedSource[];
  remove: number[];
}

export interface NamespaceView {
  identifier: string;
  name: string;
  generation: string;
}

export interface ListedRecord {
  record: string;
  ref: string;
  kind: Kind;
  title?: string;
  ordinal: number;
  recall: boolean;
  archived: boolean;
}

export interface HistoryEntry {
  ordinal: number;
  ref: string;
  revision: string;
  recordedAt: string;
  title?: string;
}

export interface DiffView {
  from: string;
  to: string;
  hunks: TextHunk[];
}

export interface RecordsOptions {
  database: Database;
  materials: Materials;
  execution: Execution;
  clock: Clock;
  instanceId: string;
  backgroundAccepted(): boolean;
  maintenanceMode(): "none" | "wait" | "background";
  indexRevision?(revision: RevisionView): Promise<void>;
}

type StageMode = "skip" | "wait" | "background";

function allocate(prefix: string, insert: (identifier: string) => boolean): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const identifier = newIdentifier(prefix);
    if (insert(identifier)) return identifier;
  }
  throw appError("nous.identifier_exhausted", { details: { prefix } });
}

export class Records {
  constructor(private readonly options: RecordsOptions) {}

  ensureDefault(call?: CallOptions): Promise<NamespaceView> {
    return this.options.execution.run(
      "namespace.ensure",
      async () =>
        this.options.database.write((tx) => {
          let row = findNamespace(tx, "default", false);
          if (!row) {
            const identifier = allocate("ns", (candidate) =>
              tx.sql.run(
                `INSERT INTO nous_namespaces (identifier, name, generation, created_seq, recorded_at)
                 VALUES (?, 'default', 0, ?, ?) ON CONFLICT(identifier) DO NOTHING`,
                candidate,
                tx.seq,
                tx.recordedAt,
              ).changes === 1,
            );
            row = findNamespace(tx, identifier, true);
          }
          tx.sql.run(
            `INSERT INTO nous_namespace_selection (singleton, namespace_id) VALUES (1, ?)
             ON CONFLICT(singleton) DO NOTHING`,
            row!.id,
          );
          return namespaceView(row!);
        }),
      call,
    );
  }

  createNamespace(name: string, call?: CallOptions): Promise<NamespaceView> {
    return this.options.execution.run(
      "namespace.create",
      async () => {
        assertNamespaceName(name);
        return this.options.database.write((tx) => {
          if (findNamespace(tx, name, false)) {
            throw appError("nous.namespace_conflict", { details: { name } });
          }
          const identifier = allocate("ns", (candidate) =>
            tx.sql.run(
              `INSERT INTO nous_namespaces (identifier, name, generation, created_seq, recorded_at)
               VALUES (?, ?, 0, ?, ?) ON CONFLICT(identifier) DO NOTHING`,
              candidate,
              name,
              tx.seq,
              tx.recordedAt,
            ).changes === 1,
          );
          return namespaceView(findNamespace(tx, identifier, true)!);
        });
      },
      call,
    );
  }

  listNamespaces(call?: CallOptions): Promise<NamespaceView[]> {
    return this.options.execution.run(
      "namespace.list",
      async () =>
        this.options.database.read((tx) =>
          tx.sql
            .query<NamespaceRow>(
              "SELECT id, identifier, name, generation FROM nous_namespaces ORDER BY name",
            )
            .all()
            .map(namespaceView),
        ),
      call,
    );
  }

  renameNamespace(target: string, name: string, call?: CallOptions): Promise<NamespaceView> {
    return this.options.execution.run(
      "namespace.rename",
      async () => {
        assertNamespaceName(name);
        return this.options.database.write((tx) => {
          const current = this.requireNamespace(tx, target);
          const other = findNamespace(tx, name, false);
          if (other && other.id !== current.id) {
            throw appError("nous.namespace_conflict", { details: { name } });
          }
          tx.sql.run("UPDATE nous_namespaces SET name = ? WHERE id = ?", name, current.id);
          return namespaceView({ ...current, name });
        });
      },
      call,
    );
  }

  selectNamespace(target: string, call?: CallOptions): Promise<NamespaceView> {
    return this.options.execution.run(
      "namespace.select",
      async () =>
        this.options.database.write((tx) => {
          const namespace = this.requireNamespace(tx, target);
          tx.sql.run(
            `INSERT INTO nous_namespace_selection (singleton, namespace_id) VALUES (1, ?)
             ON CONFLICT(singleton) DO UPDATE SET namespace_id = excluded.namespace_id`,
            namespace.id,
          );
          return namespaceView(namespace);
        }),
      call,
    );
  }

  create(kind: Kind, input: CreateRecordInput, call?: CallOptions): Promise<WriteResult> {
    return this.options.execution.run(
      `record.create.${kind}`,
      async (signal) => {
        const request = this.maintenance(input.afterWrite);
        const namespace = this.namespace(input.namespace);
        const bytes = new TextEncoder().encode(input.body);
        const sources = await this.resolveSources(input.sources ?? [], bytes, undefined, signal);
        const saved = await this.options.materials.adopt(
          this.material(kind, bytes, input.title),
          (tx, selection) => {
            const space = this.requireNamespace(tx, namespace.identifier);
            const recall = input.recall ?? kind === "journal";
            const record = allocate(kind === "note" ? "note" : "jrn", (candidate) =>
              tx.sql.run(
                `INSERT INTO nous_records
                 (identifier, namespace_id, kind, recall, archived, head_ordinal, created_seq, recorded_at)
                 VALUES (?, ?, ?, ?, 0, NULL, ?, ?) ON CONFLICT(identifier) DO NOTHING`,
                candidate,
                space.id,
                kind,
                recall ? 1 : 0,
                tx.seq,
                tx.recordedAt,
              ).changes === 1,
            );
            const recordId = tx.sql
              .query<{ id: bigint }, [string]>("SELECT id FROM nous_records WHERE identifier = ?")
              .get(record)!.id;
            const revision = this.insertRevision(tx, {
              recordId,
              ordinal: 1,
              title: input.title ?? null,
              bodyRef: selection.ref,
              author: input.author ?? null,
              viewpoint: input.viewpoint ?? null,
              purpose: input.purpose ?? null,
              time: axesFrom(input.time),
            });
            tx.sql.run("UPDATE nous_records SET head_ordinal = 1 WHERE id = ?", recordId);
            this.insertSources(tx, revision, sources);
            if (member(kind, recall ? 1 : 0, 0)) bump(tx, space.id);
            return toView(readRevision(tx, record, 1));
          },
          { signal },
        );
        return this.finish(saved, true, request);
      },
      call,
    );
  }

  replace(kind: Kind, input: ReplaceRecordInput, call?: CallOptions): Promise<WriteResult> {
    return this.edit(
      kind,
      input,
      async (current, signal) =>
        this.prepare(current, input, new TextEncoder().encode(input.body), signal),
      call,
    );
  }

  patch(kind: Kind, input: PatchRecordInput, call?: CallOptions): Promise<WriteResult> {
    return this.edit(kind, input, async (current, signal) => {
      const bytes = applyByteEdits(await this.bytesOf(current.bodyRef, signal), input.edits);
      return this.prepare(current, input, bytes, signal);
    }, call);
  }

  read(
    input: { target: string; namespace?: string; blocks?: boolean; sources?: boolean },
    call?: CallOptions,
  ): Promise<ReadResult> {
    return this.options.execution.run(
      "record.read",
      async (signal) => {
        const revision = this.revisionFor(input.target, input.namespace);
        const bytes = await this.bytesOf(revision.bodyRef, signal);
        const rows = input.sources === false ? undefined : this.sourcesOf(revision.revisionId);
        const blocks =
          input.blocks === false
            ? undefined
            : (await this.options.materials.structure(revision.bodyRef, { signal })).map(
                (block, index) => ({
                  key: `B${index + 1}`,
                  kind: block.kind,
                  ...(block.depth === undefined ? {} : { depth: block.depth }),
                  text: block.text,
                  range: block.selection.range ?? {
                    kind: "text" as const,
                    start: 0,
                    end: bytes.byteLength,
                  },
                }),
              );
        return {
          ...toView(revision),
          body: decodeUtf8(bytes),
          time: { ...revision.time, recorded: recordedTime(revision.recordedAt) },
          ...(blocks ? { blocks } : {}),
          ...(rows ? { sourceList: rows.map(sourceView) } : {}),
        };
      },
      call,
    );
  }

  list(
    kind: Kind | undefined,
    input: { namespace?: string; limit: number },
    call?: CallOptions,
  ): Promise<ListedRecord[]> {
    return this.options.execution.run(
      "record.list",
      async () => {
        const namespace = this.namespace(input.namespace);
        return this.options.database.read((tx) =>
          tx.sql
            .query<
              {
                identifier: string;
                kind: Kind;
                recall: number;
                archived: number;
                head_ordinal: bigint;
                title: string | null;
              },
              Array<bigint | string | number | null>
            >(
              `SELECT r.identifier, r.kind, r.recall, r.archived, r.head_ordinal, v.title
               FROM nous_records r
               JOIN nous_revisions v ON v.record_id = r.id AND v.ordinal = r.head_ordinal
               WHERE r.namespace_id = ? AND (? IS NULL OR r.kind = ?)
               ORDER BY r.identifier LIMIT ?`,
            )
            .all(namespace.id, kind ?? null, kind ?? null, input.limit)
            .map((row) => ({
              record: row.identifier,
              ref: revisionRef(row.identifier, Number(row.head_ordinal)),
              kind: row.kind,
              ...(row.title === null ? {} : { title: row.title }),
              ordinal: Number(row.head_ordinal),
              recall: Number(row.recall) === 1,
              archived: Number(row.archived) === 1,
            })),
        );
      },
      call,
    );
  }

  history(input: { target: string; namespace?: string }, call?: CallOptions): Promise<HistoryEntry[]> {
    return this.options.execution.run(
      "record.history",
      async () => {
        const revision = this.revisionFor(input.target, input.namespace, true);
        return this.options.database.read((tx) =>
          tx.sql
            .query<
              { ordinal: bigint; identifier: string; recorded_at: string; title: string | null },
              [bigint]
            >(
              "SELECT ordinal, identifier, recorded_at, title FROM nous_revisions WHERE record_id = ? ORDER BY ordinal",
            )
            .all(revision.recordId)
            .map((row) => ({
              ordinal: Number(row.ordinal),
              revision: row.identifier,
              ref: revisionRef(revision.recordIdentifier, Number(row.ordinal)),
              recordedAt: row.recorded_at,
              ...(row.title === null ? {} : { title: row.title }),
            })),
        );
      },
      call,
    );
  }

  diff(
    input: { target: string; from: number; to?: number; namespace?: string },
    call?: CallOptions,
  ): Promise<DiffView> {
    return this.options.execution.run(
      "record.diff",
      async (signal) => {
        const head = this.revisionFor(input.target, input.namespace, true);
        const to = input.to ?? head.headOrdinal;
        const older = this.options.database.read((tx) =>
          readRevision(tx, head.recordIdentifier, input.from),
        );
        const newer = this.options.database.read((tx) =>
          readRevision(tx, head.recordIdentifier, to),
        );
        const [before, after] = await Promise.all([
          this.bytesOf(older.bodyRef, signal),
          this.bytesOf(newer.bodyRef, signal),
        ]);
        return {
          from: revisionRef(head.recordIdentifier, input.from),
          to: revisionRef(head.recordIdentifier, to),
          hunks: textDiff(before, after),
        };
      },
      call,
    );
  }

  setState(
    input: {
      target: string;
      expected: string;
      namespace?: string;
      afterWrite?: CreateRecordInput["afterWrite"];
    },
    next: (row: RevisionRow) => { recall: number; archived: number },
    call?: CallOptions,
  ): Promise<WriteResult> {
    return this.options.execution.run(
      "record.state",
      async () => {
        const request = this.maintenance(input.afterWrite);
        const head = this.revisionFor(input.target, input.namespace, true);
        const expected = this.expected(input.expected, head.recordIdentifier);
        const saved = this.options.database.write((tx) => {
          const current = readRevision(tx, head.recordIdentifier, head.headOrdinal);
          if (current.ordinal !== expected) {
            throw appError("nous.revision_conflict", { details: { current: toView(current).ref } });
          }
          const flags = next(current);
          const changed = flags.recall !== current.recall || flags.archived !== current.archived;
          if (!changed) return { view: toView(current), changed };
          tx.sql.run(
            "UPDATE nous_records SET recall = ?, archived = ? WHERE id = ?",
            flags.recall,
            flags.archived,
            current.recordId,
          );
          if (
            member(current.kind, current.recall, current.archived) !==
            member(current.kind, flags.recall, flags.archived)
          ) {
            bump(tx, current.namespaceId);
          }
          return {
            view: toView(readRevision(tx, current.recordIdentifier, current.ordinal)),
            changed,
          };
        });
        return this.finish(
          saved.view,
          saved.changed,
          saved.changed ? request : { annotation: "skip", refresh: "skip" },
        );
      },
      call,
    );
  }

  private edit(
    kind: Kind,
    input: ReplaceRecordInput | PatchRecordInput,
    prepare: (current: RevisionRow, signal: AbortSignal) => Promise<Prepared & { old: Uint8Array }>,
    call?: CallOptions,
  ): Promise<WriteResult> {
    return this.options.execution.run(
      `record.edit.${kind}`,
      async (signal) => {
        const request = this.maintenance(input.afterWrite);
        const current = this.revisionFor(input.target, input.namespace, true);
        if (current.kind !== kind) {
          throw appError("nous.cross_object", { details: { target: input.target, kind } });
        }
        const expected = this.expected(input.expected, current.recordIdentifier);
        const prepared = await prepare(current, signal);
        if (current.ordinal !== expected) {
          const recovery = await this.saveDraft(current, input, prepared.bytes, signal);
          throw appError("nous.revision_conflict", {
            details: { current: toView(current).ref, recovery },
          });
        }
        if (this.unchanged(current, prepared.old, prepared)) {
          try {
            const view = this.options.database.write((tx) => {
              const fresh = readRevision(tx, current.recordIdentifier, current.headOrdinal);
              if (fresh.revisionId !== current.revisionId) {
                throw appError("nous.revision_conflict", {
                  details: { current: toView(fresh).ref },
                });
              }
              return toView(fresh);
            });
            return this.finish(view, false, { annotation: "skip", refresh: "skip" });
          } catch (error) {
            if (!(error instanceof AppError) || error.code !== "nous.revision_conflict") throw error;
            const recovery = await this.saveDraft(current, input, prepared.bytes, signal);
            const details = error.details && typeof error.details === "object" ? error.details : {};
            throw appError(error.code, { details: { ...details, recovery }, cause: error });
          }
        }
        const recovery = await this.saveDraft(current, input, prepared.bytes, signal);
        try {
          const saved = this.options.database.write((tx) =>
            this.promote(tx, current, expected, prepared, recovery),
          );
          return await this.finish(saved, true, request);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          const details = error.details && typeof error.details === "object" ? error.details : {};
          throw appError(error.code, { details: { ...details, recovery }, cause: error });
        }
      },
      call,
    );
  }

  private unchanged(current: RevisionRow, old: Uint8Array, prepared: Prepared): boolean {
    return (
      prepared.mode === "inherit" &&
      sameBytes(old, prepared.bytes) &&
      prepared.title === current.title &&
      prepared.author === current.author &&
      prepared.viewpoint === current.viewpoint &&
      prepared.purpose === current.purpose &&
      prepared.recall === (current.recall === 1) &&
      sameTime(prepared.time, current.time)
    );
  }

  private async prepare(
    current: RevisionRow,
    input: ReplaceRecordInput | PatchRecordInput,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<Prepared & { old: Uint8Array }> {
    const change = input.sources ?? { mode: "inherit" as const };
    const resolved =
      change.mode === "replace" || change.mode === "append"
        ? await this.resolveSources(change.sources, bytes, current.recordIdentifier, signal)
        : [];
    return {
      bytes,
      old: await this.bytesOf(current.bodyRef, signal),
      title: input.title === undefined ? current.title : input.title,
      author: input.author === undefined ? current.author : input.author,
      viewpoint: input.viewpoint === undefined ? current.viewpoint : input.viewpoint,
      purpose: input.purpose === undefined ? current.purpose : input.purpose,
      time: input.time ? axesFrom(input.time) : current.time,
      recall: input.recall ?? current.recall === 1,
      mode: change.mode,
      resolved,
      remove: change.mode === "remove" ? change.ordinals : [],
    };
  }

  private promote(
    tx: WriteTransaction,
    seen: RevisionRow,
    expected: number,
    prepared: Prepared,
    recovery: string,
  ): RevisionView {
    const current = readRevision(tx, seen.recordIdentifier, seen.headOrdinal);
    if (current.revisionId !== seen.revisionId || current.ordinal !== expected) {
      throw appError("nous.revision_conflict", {
        details: { current: toView(current).ref, recovery },
      });
    }
    const ordinal = current.ordinal + 1;
    const bodyRef = tx.sql
      .query<{ body_ref: string }, [string]>("SELECT body_ref FROM nous_drafts WHERE identifier = ?")
      .get(recovery)!.body_ref;
    const revision = this.insertRevision(tx, {
      recordId: current.recordId,
      ordinal,
      title: prepared.title,
      bodyRef,
      author: prepared.author,
      viewpoint: prepared.viewpoint,
      purpose: prepared.purpose,
      time: prepared.time,
    });
    const revisionId = tx.sql
      .query<{ id: bigint }, [string]>("SELECT id FROM nous_revisions WHERE identifier = ?")
      .get(revision)!.id;
    if (prepared.mode === "inherit" || prepared.mode === "append" || prepared.mode === "remove") {
      const removed = new Set(prepared.remove);
      for (const row of readSources(tx, current.revisionId)) {
        if (removed.has(row.ordinal)) continue;
        this.keepRange(prepared.bytes, current.recordIdentifier, row);
        tx.sql.run(
          `INSERT INTO nous_sources
           (revision_id, ordinal, group_id, role, target_kind, target_record, target_ordinal, artifact_ref, range_json, label)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          revisionId,
          row.ordinal,
          row.groupId,
          row.role,
          row.targetKind,
          row.targetRecord,
          row.targetOrdinal,
          row.artifactRef,
          row.rangeJson,
          row.label,
        );
      }
    }
    if (prepared.mode === "replace" || prepared.mode === "append") {
      this.insertSources(tx, revision, prepared.resolved, revisionId);
    }
    tx.sql.run(
      "UPDATE nous_records SET head_ordinal = ?, recall = ? WHERE id = ?",
      ordinal,
      prepared.recall ? 1 : 0,
      current.recordId,
    );
    tx.sql.run(
      "UPDATE nous_drafts SET adopted_record = ?, adopted_ordinal = ? WHERE identifier = ?",
      current.recordIdentifier,
      ordinal,
      recovery,
    );
    const was = member(current.kind, current.recall, current.archived);
    const now = member(current.kind, prepared.recall ? 1 : 0, current.archived);
    if (was !== now || now) bump(tx, current.namespaceId);
    return toView(readRevision(tx, current.recordIdentifier, ordinal));
  }

  private async saveDraft(
    current: RevisionRow,
    input: ReplaceRecordInput | PatchRecordInput,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<string> {
    return this.options.materials.adopt(
      this.material(current.kind, bytes, input.title ?? current.title ?? undefined),
      (tx, selection) =>
        allocate("drf", (candidate) =>
          tx.sql.run(
            `INSERT INTO nous_drafts
             (identifier, namespace_id, intent, basis_record, basis_ordinal, body_ref, sources_json,
              title, author, viewpoint, purpose, time_json, created_seq, recorded_at)
             VALUES (?, ?, 'recovery', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(identifier) DO NOTHING`,
            candidate,
            current.namespaceId,
            current.recordIdentifier,
            current.ordinal,
            selection.ref,
            JSON.stringify(input.sources ?? { mode: "inherit" }),
            input.title ?? current.title,
            input.author ?? current.author,
            input.viewpoint ?? current.viewpoint,
            input.purpose ?? current.purpose,
            JSON.stringify(input.time ? axesFrom(input.time) : current.time),
            tx.seq,
            tx.recordedAt,
          ).changes === 1,
        ),
      { signal },
    );
  }

  private async resolveSources(
    inputs: readonly SourceInput[],
    bytes: Uint8Array,
    selfRecord: string | undefined,
    signal: AbortSignal,
  ): Promise<ResolvedSource[]> {
    const resolved: ResolvedSource[] = [];
    for (const [index, source] of inputs.entries()) {
      const artifact = artifactRefSchema.safeParse(source.target);
      if (artifact.success) {
        if (source.role === "current_basis") {
          throw appError("nous.basis_unfixed", { details: { target: source.target } });
        }
        if (source.range?.kind === "text") {
          assertTextRange(await this.bytesOf(artifact.data, signal), source.range);
        }
        resolved.push(this.resolved(source, index, {
          targetKind: "artifact",
          targetRecord: null,
          targetOrdinal: null,
          artifactRef: artifact.data,
          root: artifact.data,
          target: artifact.data,
        }));
        continue;
      }
      const ref = parsePublicRef(source.target);
      assertSameInstance(ref, this.options.instanceId);
      const record = this.record(ref.identifier);
      const ordinal = ref.ordinal ?? record.headOrdinal;
      if (!ordinal) throw appError("nous.revision_not_found", { details: { target: source.target } });
      if (source.role === "current_basis" && ref.ordinal === undefined) {
        throw appError("nous.basis_unfixed", { details: { target: source.target } });
      }
      const revision = this.options.database.read((tx) => readRevision(tx, record.identifier, ordinal));
      if (source.range?.kind === "text") {
        const body =
          record.identifier === selfRecord && ref.ordinal === undefined
            ? bytes
            : await this.bytesOf(revision.bodyRef, signal);
        assertTextRange(body, source.range);
      }
      resolved.push(this.resolved(source, index, {
        targetKind: "revision",
        targetRecord: record.identifier,
        targetOrdinal: ordinal,
        artifactRef: null,
        root: record.identifier,
        target: revisionRef(record.identifier, ordinal),
      }));
    }
    return resolved;
  }

  private resolved(
    source: SourceInput,
    index: number,
    target: Omit<ResolvedSource, "role" | "kind" | "joint" | "rangeJson" | "label">,
  ): ResolvedSource {
    return {
      ...target,
      role: source.role,
      kind: source.kind,
      joint: source.joint ?? `solo:${index}`,
      rangeJson: source.range ? JSON.stringify(source.range) : null,
      label: source.label ?? null,
    };
  }

  private insertSources(
    tx: WriteTransaction,
    originRef: string,
    sources: readonly ResolvedSource[],
    knownRevision?: bigint,
  ): void {
    const revisionId =
      knownRevision ??
      tx.sql
        .query<{ id: bigint }, [string]>("SELECT id FROM nous_revisions WHERE identifier = ?")
        .get(originRef)!.id;
    const groups = new Map<string, ResolvedSource[]>();
    for (const source of sources) {
      groups.set(source.joint, [...(groups.get(source.joint) ?? []), source]);
    }
    let ordinal = Number(
      tx.sql
        .query<{ next: bigint }, [bigint]>(
          "SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM nous_sources WHERE revision_id = ?",
        )
        .get(revisionId)!.next,
    );
    for (const members of groups.values()) {
      const kind = members[0]!.kind;
      if (members.some((member) => member.kind !== kind)) {
        throw appError("nous.support_invalid", { details: { joint: members[0]!.joint } });
      }
      const roots = [...new Set(members.map((member) => member.root))].sort();
      const group = allocate("grp", (candidate) =>
        tx.sql.run(
          `INSERT INTO nous_support_groups
           (identifier, required_roots_json, basis_refs_json, kind, origin_ref)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(identifier) DO NOTHING`,
          candidate,
          JSON.stringify(roots),
          JSON.stringify(members.map((member) => ({
            target: member.target,
            role: member.role,
            ...(member.rangeJson ? { range: JSON.parse(member.rangeJson) as Range } : {}),
          }))),
          kind,
          originRef,
        ).changes === 1,
      );
      const groupId = tx.sql
        .query<{ id: bigint }, [string]>("SELECT id FROM nous_support_groups WHERE identifier = ?")
        .get(group)!.id;
      for (const member of members) {
        tx.sql.run(
          `INSERT INTO nous_sources
           (revision_id, ordinal, group_id, role, target_kind, target_record, target_ordinal, artifact_ref, range_json, label)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          revisionId,
          ordinal,
          groupId,
          member.role,
          member.targetKind,
          member.targetRecord,
          member.targetOrdinal,
          member.artifactRef,
          member.rangeJson,
          member.label,
        );
        ordinal += 1;
      }
    }
  }

  private insertRevision(
    tx: WriteTransaction,
    revision: {
      recordId: bigint;
      ordinal: number;
      title: string | null;
      bodyRef: string;
      author: string | null;
      viewpoint: string | null;
      purpose: string | null;
      time: ManuscriptTime;
    },
  ): string {
    return allocate("rev", (candidate) =>
      tx.sql.run(
        `INSERT INTO nous_revisions
         (identifier, record_id, ordinal, title, body_ref, author, viewpoint, purpose,
          occurred_json, observed_json, formed_json, valid_json, recorded_at, recorded_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(identifier) DO NOTHING`,
        candidate,
        revision.recordId,
        revision.ordinal,
        revision.title,
        revision.bodyRef,
        revision.author,
        revision.viewpoint,
        revision.purpose,
        JSON.stringify(revision.time.occurred),
        JSON.stringify(revision.time.observed),
        JSON.stringify(revision.time.formed),
        JSON.stringify(revision.time.valid),
        tx.recordedAt,
        tx.seq,
      ).changes === 1,
    );
  }

  private keepRange(bytes: Uint8Array, record: string, row: SourceRow): void {
    if (row.targetRecord !== record || !row.rangeJson) return;
    const range = JSON.parse(row.rangeJson) as Range;
    if (range.kind !== "text") return;
    try {
      assertTextRange(bytes, range);
    } catch (error) {
      throw appError("nous.source_dangling", {
        details: { target: record, ordinal: row.ordinal },
        cause: error,
      });
    }
  }

  private async finish(
    revision: RevisionView,
    changed: boolean,
    request: { annotation: StageMode; refresh: StageMode },
  ): Promise<WriteResult> {
    if (changed && this.options.indexRevision) {
      try {
        await this.options.indexRevision(revision);
      } catch (error) {
        return {
          changed: true,
          partial: true,
          revision,
          maintenance: {
            status: "failed",
            issues: [
              {
                stage: "refresh",
                code: "nous.index_failed",
                message: error instanceof Error ? error.message : "index failed",
              },
            ],
          },
        };
      }
    }
    if (!changed || (request.annotation === "skip" && request.refresh === "skip")) {
      return { changed, partial: false, revision, maintenance: { status: "not_requested" } };
    }
    const stages = (["annotation", "refresh"] as const).filter((stage) => request[stage] !== "skip");
    const recordPending = () => {
      this.options.database.write((tx) => {
        for (const stage of stages) {
          tx.sql.run(
            `INSERT INTO nous_pending_maintenance
             (record_identifier, revision_ref, stage, status, detail, recorded_seq)
             VALUES (?, ?, ?, 'not_started', NULL, ?)`,
            revision.record,
            revision.ref,
            stage,
            BigInt(revision.recordedSeq),
          );
        }
      });
    };
    if (stages.some((stage) => request[stage] === "background")) {
      this.options.execution.start("nous.maintenance", async () => recordPending());
      return { changed, partial: false, revision, maintenance: { status: "started" } };
    }
    recordPending();
    return { changed, partial: false, revision, maintenance: { status: "not_started" } };
  }

  private maintenance(input: { annotation?: StageMode; refresh?: StageMode } | undefined) {
    const mode = this.options.maintenanceMode();
    const fallback: StageMode = mode === "none" ? "skip" : mode;
    const annotation = input?.annotation ?? fallback;
    const refresh = input?.refresh ?? fallback;
    if ((annotation === "background" || refresh === "background") && !this.options.backgroundAccepted()) {
      throw appError("nous.background_unavailable");
    }
    return { annotation, refresh };
  }

  private material(kind: Kind, bytes: Uint8Array, title?: string) {
    return {
      bytes,
      mediaType: kind === "journal" ? "text/markdown" : "text/plain",
      ...(title ? { name: title } : {}),
      origin: {
        kind: "application" as const,
        capturedAt: this.options.clock.now(),
        metadata: { nous: "manuscript", kind },
      },
    };
  }

  private namespace(token?: string): NamespaceRow {
    return this.options.database.read((tx) =>
      token ? this.requireNamespace(tx, token) : selectedNamespace(tx),
    );
  }

  private requireNamespace(tx: { sql: ReadSql }, token: string): NamespaceRow {
    const row = identifierType(token)
      ? findNamespace(tx, token, true)
      : findNamespace(tx, token, false);
    if (!row) throw appError("nous.namespace_not_found", { details: { name: token } });
    return row;
  }

  private revisionFor(target: string, namespace: string | undefined, head = false): RevisionRow {
    const ref = parsePublicRef(target);
    assertSameInstance(ref, this.options.instanceId);
    const space = this.namespace(namespace ?? ref.namespace);
    const token = namespace ?? ref.namespace;
    if (token && token !== space.name && token !== space.identifier) {
      throw appError("nous.cross_object", { details: { namespace: token } });
    }
    const record = this.record(ref.identifier, space.id);
    const ordinal = head ? record.headOrdinal : (ref.ordinal ?? record.headOrdinal);
    if (!ordinal) throw appError("nous.revision_not_found", { details: { target } });
    return this.options.database.read((tx) => readRevision(tx, record.identifier, ordinal));
  }

  private expected(expected: string, record: string): number {
    const ref = parsePublicRef(expected);
    assertSameInstance(ref, this.options.instanceId);
    if (ref.identifier !== record || ref.ordinal === undefined) {
      throw appError("nous.cross_object", { details: { expected, target: record } });
    }
    return ref.ordinal;
  }

  private record(identifier: string, namespaceId?: bigint) {
    const row = this.options.database.read((tx) =>
      tx.sql
        .query<
          { id: bigint; identifier: string; namespace_id: bigint; kind: Kind; head_ordinal: bigint | null },
          [string]
        >("SELECT id, identifier, namespace_id, kind, head_ordinal FROM nous_records WHERE identifier = ?")
        .get(identifier),
    );
    if (!row || (namespaceId !== undefined && row.namespace_id !== namespaceId)) {
      throw appError("nous.record_not_found", { details: { target: identifier } });
    }
    return {
      id: row.id,
      identifier: row.identifier,
      namespaceId: row.namespace_id,
      kind: row.kind,
      headOrdinal: row.head_ordinal === null ? 0 : Number(row.head_ordinal),
    };
  }

  private sourcesOf(revisionId: bigint): SourceRow[] {
    return this.options.database.read((tx) => readSources(tx, revisionId));
  }

  private async bytesOf(ref: string, signal?: AbortSignal): Promise<Uint8Array> {
    const opened = await this.options.materials.read(ref, signal ? { signal } : {});
    return readStream(opened.body, signal);
  }
}

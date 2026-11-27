import { appError, decodeUtf8, type CallOptions, type Clock } from "@themelios/core";
import type { Materials } from "@themelios/content";
import type { Execution } from "@themelios/runtime";
import type { Database } from "@themelios/storage";
import type { SourceInput, WriteResult } from "../cognition/contracts.ts";
import {
  newIdentifier,
  parsePublicRef,
  revisionRef,
} from "../cognition/identity.ts";
import type { Records } from "../cognition/records.ts";
import { findNamespace, selectedNamespace } from "../cognition/record-store.ts";
import { readStream } from "../cognition/text-view.ts";
import { axesFrom } from "../cognition/time.ts";

export type DraftIntent = "new" | "edit" | "rewrite" | "reflection";

export interface DraftView {
  draft: string;
  intent: DraftIntent;
  namespace: string;
  body: string;
  title?: string;
  basis?: string;
  supersedes?: string;
  adopted?: string;
}

function allocate(insert: (identifier: string) => boolean): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const identifier = newIdentifier("drf");
    if (insert(identifier)) return identifier;
  }
  throw appError("nous.identifier_exhausted", { details: { prefix: "drf" } });
}

export class Drafts {
  constructor(
    private readonly options: {
      database: Database;
      materials: Materials;
      records: Records;
      execution: Execution;
      clock: Clock;
    },
  ) {}

  create(
    input: {
      intent: DraftIntent;
      body: string;
      title?: string;
      namespace?: string;
      basis?: string;
      sources?: SourceInput[];
    },
    call?: CallOptions,
  ): Promise<DraftView> {
    return this.options.execution.run(
      "draft.create",
      async (signal) => {
        if ((input.intent === "edit" || input.intent === "rewrite") && !input.basis) {
          throw appError("nous.basis_unfixed", { details: { intent: input.intent } });
        }
        const namespace = this.namespace(input.namespace);
        const basis = input.basis ? parsePublicRef(input.basis) : undefined;
        const identifier = await this.save(
          {
            intent: input.intent,
            namespaceId: namespace.id,
            namespaceName: namespace.name,
            body: input.body,
            title: input.title ?? null,
            basisRecord: basis?.identifier ?? null,
            basisOrdinal: basis?.ordinal ?? null,
            sources: input.sources ?? [],
            supersedes: null,
          },
          signal,
        );
        return this.read({ target: identifier });
      },
      call,
    );
  }

  read(input: { target: string }, call?: CallOptions): Promise<DraftView> {
    return this.options.execution.run(
      "draft.read",
      async (signal) => {
        const row = this.row(input.target);
        const opened = await this.options.materials.read(row.body_ref, { signal });
        return this.present(row, decodeUtf8(await readStream(opened.body, signal)));
      },
      call,
    );
  }

  revise(
    input: { target: string; body: string; title?: string },
    call?: CallOptions,
  ): Promise<DraftView> {
    return this.options.execution.run(
      "draft.revise",
      async (signal) => {
        const current = this.row(input.target);
        const identifier = await this.save(
          {
            intent: current.intent,
            namespaceId: current.namespace_id,
            namespaceName: current.namespace_name,
            body: input.body,
            title: input.title === undefined ? current.title : input.title,
            basisRecord: current.basis_record,
            basisOrdinal: current.basis_ordinal === null ? null : Number(current.basis_ordinal),
            sources: JSON.parse(current.sources_json) as SourceInput[],
            supersedes: current.identifier,
          },
          signal,
        );
        return this.read({ target: identifier });
      },
      call,
    );
  }

  adopt(input: { target: string }, call?: CallOptions): Promise<WriteResult> {
    return this.options.execution.run(
      "draft.adopt",
      async (signal) => {
        const draft = this.row(input.target);
        if (draft.adopted_record && draft.adopted_ordinal !== null) {
          const existing = await this.options.records.read(
            {
              target: revisionRef(draft.adopted_record, Number(draft.adopted_ordinal)),
              blocks: false,
              sources: false,
            },
            { signal },
          );
          const { body: _body, time: _time, blocks: _blocks, sourceList: _sources, ...revision } =
            existing;
          return {
            changed: false,
            partial: false,
            revision,
            maintenance: { status: "not_requested" },
          };
        }
        const opened = await this.options.materials.read(draft.body_ref, { signal });
        const body = decodeUtf8(await readStream(opened.body, signal));
        const sources = JSON.parse(draft.sources_json) as SourceInput[];
        let saved: WriteResult;
        try {
          saved =
            draft.intent === "edit" || draft.intent === "rewrite"
              ? await this.options.records.replace(
                  "journal",
                  {
                    target: draft.basis_record ?? "",
                    expected: revisionRef(
                      draft.basis_record ?? "",
                      Number(draft.basis_ordinal ?? 0),
                    ),
                    namespace: draft.namespace_name,
                    body,
                    ...(draft.title ? { title: draft.title } : {}),
                    ...(sources.length
                      ? { sources: { mode: "replace" as const, sources } }
                      : {}),
                  },
                  { signal },
                )
              : await this.options.records.create(
                  "journal",
                  {
                    namespace: draft.namespace_name,
                    body,
                    ...(draft.title ? { title: draft.title } : {}),
                    ...(sources.length ? { sources } : {}),
                  },
                  { signal },
                );
        } catch (error) {
          throw error;
        }
        this.options.database.write((tx) => {
          tx.sql.run(
            "UPDATE nous_drafts SET adopted_record = ?, adopted_ordinal = ? WHERE identifier = ?",
            saved.revision.record,
            saved.revision.ordinal,
            draft.identifier,
          );
        });
        return saved;
      },
      call,
    );
  }

  private async save(
    draft: {
      intent: DraftIntent;
      namespaceId: bigint;
      namespaceName: string;
      body: string;
      title: string | null;
      basisRecord: string | null;
      basisOrdinal: number | null;
      sources: SourceInput[];
      supersedes: string | null;
    },
    signal: AbortSignal,
  ): Promise<string> {
    return this.options.materials.adopt(
      {
        bytes: new TextEncoder().encode(draft.body),
        mediaType: "text/markdown",
        ...(draft.title ? { name: draft.title } : {}),
        origin: {
          kind: "application",
          capturedAt: this.options.clock.now(),
          metadata: { nous: "draft", intent: draft.intent },
        },
      },
      (tx, selection) =>
        allocate((candidate) =>
          tx.sql.run(
            `INSERT INTO nous_drafts
             (identifier, namespace_id, intent, basis_record, basis_ordinal, body_ref, sources_json,
              title, time_json, supersedes, created_seq, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(identifier) DO NOTHING`,
            candidate,
            draft.namespaceId,
            draft.intent,
            draft.basisRecord,
            draft.basisOrdinal,
            selection.ref,
            JSON.stringify(draft.sources),
            draft.title,
            JSON.stringify(axesFrom()),
            draft.supersedes,
            tx.seq,
            tx.recordedAt,
          ).changes === 1,
        ),
      { signal },
    );
  }

  private namespace(token?: string) {
    return this.options.database.read((tx) => {
      if (!token) return selectedNamespace(tx);
      const row = findNamespace(tx, token, token.includes("("));
      if (!row) throw appError("nous.namespace_not_found", { details: { name: token } });
      return row;
    });
  }

  private row(target: string) {
    const row = this.options.database.read((tx) =>
      tx.sql
        .query<
          {
            identifier: string;
            namespace_id: bigint;
            namespace_name: string;
            intent: DraftIntent;
            basis_record: string | null;
            basis_ordinal: bigint | null;
            body_ref: string;
            sources_json: string;
            title: string | null;
            supersedes: string | null;
            adopted_record: string | null;
            adopted_ordinal: bigint | null;
          },
          [string]
        >(
          `SELECT d.identifier, d.namespace_id, n.name AS namespace_name, d.intent, d.basis_record,
                  d.basis_ordinal, d.body_ref, d.sources_json, d.title, d.supersedes,
                  d.adopted_record, d.adopted_ordinal
           FROM nous_drafts d JOIN nous_namespaces n ON n.id = d.namespace_id
           WHERE d.identifier = ?`,
        )
        .get(target),
    );
    if (!row) throw appError("nous.draft_not_found", { details: { target } });
    return row;
  }

  private present(
    row: {
      identifier: string;
      intent: DraftIntent;
      namespace_name: string;
      title: string | null;
      basis_record: string | null;
      basis_ordinal: bigint | null;
      supersedes: string | null;
      adopted_record: string | null;
      adopted_ordinal: bigint | null;
    },
    body: string,
  ): DraftView {
    return {
      draft: row.identifier,
      intent: row.intent,
      namespace: row.namespace_name,
      body,
      ...(row.title ? { title: row.title } : {}),
      ...(row.basis_record && row.basis_ordinal !== null
        ? { basis: revisionRef(row.basis_record, Number(row.basis_ordinal)) }
        : {}),
      ...(row.supersedes ? { supersedes: row.supersedes } : {}),
      ...(row.adopted_record && row.adopted_ordinal !== null
        ? { adopted: revisionRef(row.adopted_record, Number(row.adopted_ordinal)) }
        : {}),
    };
  }
}

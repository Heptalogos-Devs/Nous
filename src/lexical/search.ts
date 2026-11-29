import { Database as Sqlite } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  appError,
  selectionSchema,
  throwIfAborted,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import type { Materials, TextBlock } from "@themelios/content";
import PQueue from "p-queue";
import { z } from "zod";
import {
  markdownForSearch,
  namespaceSelectorSchema,
  namespaceSchema,
  revisionRefSchema,
  type createManuscripts,
} from "../manuscripts/index.js";

type Manuscripts = ReturnType<typeof createManuscripts>;
type Capture = ReturnType<Manuscripts["captureIndex"]>;
type Summary = Capture["records"][number];

export const lexicalSearchInput = z.strictObject({
  text: z.string().trim().min(1).max(8_192),
  namespace: namespaceSelectorSchema.optional(),
  limit: z.int().min(1).max(100).optional(),
});
const hitSchema = z.strictObject({
  revision: revisionRefSchema,
  title: z.string().nullable(),
  score: z.number(),
  passage: z.strictObject({ text: z.string(), selection: selectionSchema }).optional(),
});
export const lexicalSearchResult = z.strictObject({
  namespace: namespaceSchema,
  mode: z.literal("lexical"),
  scoreKind: z.literal("bm25"),
  hits: z.array(hitSchema),
});
export type LexicalSearchInput = z.input<typeof lexicalSearchInput>;
export type LexicalSearchResult = z.output<typeof lexicalSearchResult>;
type Hit = z.output<typeof hitSchema>;

const segmenter = new Intl.Segmenter("en", { granularity: "word" });
const defaultLimit = 10;
export const maxMatchTerms = 128;
export const ftsTokenizer = "unicode61 remove_diacritics 2 categories 'L* N* Co M*'";
export const ftsContentWeights = "3, 1";
const passageCharacters = 260;

export function terms(text: string): string[] {
  const result: string[] = [];
  for (const item of segmenter.segment(text.normalize("NFKC").toLowerCase())) {
    if (item.isWordLike) result.push(item.segment);
  }
  return result;
}

export function matchTerms(tokens: Iterable<string>) {
  return [...tokens].map((token) => '"' + token.replaceAll('"', '""') + '"').join(" OR ");
}

function indexEntries(db: Sqlite) {
  return db
    .query<{ rowid: number; record: string; revision: string }, []>(
      "SELECT rowid, record, revision FROM terms",
    )
    .all();
}

function matches(db: Sqlite, expression: string, limit: number) {
  return db
    .query<{ record: string; rank: number }, [string, number]>(
      `SELECT record, bm25(terms, 0, 0, ${ftsContentWeights}) AS rank
       FROM terms WHERE terms MATCH ? ORDER BY rank, record LIMIT ?`,
    )
    .all(expression, limit);
}

/** Maintains a replaceable BM25 projection of one exact current manuscript snapshot at a time. */
export class LexicalSearch {
  private readonly queue = new PQueue({ concurrency: 1 });

  constructor(
    private readonly manuscripts: Manuscripts,
    private readonly materials: Materials,
    private readonly root: string,
  ) {}

  async search(input: LexicalSearchInput, options?: CallOptions): Promise<LexicalSearchResult> {
    const { namespace } = lexicalSearchInput.parse(input);
    return this.searchCaptured(input, this.manuscripts.captureIndex({ namespace }), options);
  }

  async searchCaptured(
    input: LexicalSearchInput,
    snapshot: Capture,
    options?: CallOptions,
    projection?: { context?: readonly string[]; snapshotKey?: string },
  ): Promise<LexicalSearchResult> {
    const { text, limit = defaultLimit } = lexicalSearchInput.parse(input);
    const query = new Set(terms(text));
    if (query.size === 0 || query.size > maxMatchTerms)
      throw appError("nous.lexical_query_invalid");
    for (const part of projection?.context ?? []) {
      for (const token of terms(part)) {
        if (query.size === maxMatchTerms) break;
        query.add(token);
      }
    }
    const expression = matchTerms(query);
    const byId = new Map(snapshot.records.map((record) => [record.ref.id, record]));
    const rows = await this.withIndex(
      snapshot,
      byId,
      (db) => matches(db, expression, limit),
      options,
      projection?.snapshotKey,
    );

    const hits = await Promise.all(
      rows.map(async ({ record, rank }): Promise<Hit> => {
        const summary = byId.get(record)!;
        const blocks = await this.materials.structure(summary.bodyRef, options);
        return {
          revision: summary.revision,
          title: summary.title,
          score: -rank,
          passage: bestPassage(blocks, query),
        };
      }),
    );
    return { namespace: snapshot.namespace, mode: "lexical", scoreKind: "bm25", hits };
  }

  async refreshCaptured(snapshot: Capture, options?: CallOptions): Promise<void> {
    const byId = new Map(snapshot.records.map((record) => [record.ref.id, record]));
    await this.withIndex(snapshot, byId, () => undefined, options);
  }

  private withIndex<T>(
    snapshot: Capture,
    byId: Map<string, Summary>,
    use: (db: Sqlite) => T,
    options?: CallOptions,
    snapshotKey?: string,
  ): Promise<T> {
    return this.queue.add(async () => {
      throwIfAborted(options?.signal);
      await mkdir(this.root, { recursive: true });
      const name = snapshotKey
        ? snapshot.namespace.ref.id + "-" + snapshotKey
        : snapshot.namespace.ref.id;
      const db = new Sqlite(join(this.root, name + ".sqlite"), { create: true });
      try {
        db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(
          record UNINDEXED, revision UNINDEXED, title, body,
          tokenize = "${ftsTokenizer}"
        )`);
        await this.update(db, byId, options);
        throwIfAborted(options?.signal);
        return use(db);
      } finally {
        db.close();
      }
    });
  }

  private async update(db: Sqlite, records: Map<string, Summary>, options?: CallOptions) {
    const cached = indexEntries(db);
    const previous = new Map(cached.map((row) => [row.record, row.revision]));
    const remove = cached.filter((row) => records.get(row.record)?.revision.id !== row.revision);
    const insert: Array<{ id: string; revision: string; title: string; body: string }> = [];
    for (const [id, summary] of records) {
      if (previous.get(id) === summary.revision.id) continue;
      throwIfAborted(options?.signal);
      const body = await this.materials.text({ ref: summary.bodyRef }, options);
      insert.push({
        id,
        revision: summary.revision.id,
        title: terms(summary.title ?? "").join(" "),
        body: terms(markdownForSearch(body)).join(" "),
      });
    }
    if (remove.length === 0 && insert.length === 0) return;
    const del = db.query("DELETE FROM terms WHERE rowid = ?");
    const add = db.query("INSERT INTO terms (record, revision, title, body) VALUES (?, ?, ?, ?)");
    db.transaction(() => {
      for (const row of remove) del.run(row.rowid);
      for (const row of insert) add.run(row.id, row.revision, row.title, row.body);
    })();
  }
}

function bestPassage(blocks: TextBlock[], query: Set<string>): Hit["passage"] {
  let best: TextBlock | undefined;
  let score = -1;
  for (const block of blocks) {
    const matches = new Set(terms(markdownForSearch(block.text)).filter((word) => query.has(word)));
    if (matches.size > score) {
      best = block;
      score = matches.size;
    }
  }
  if (!best || best.selection.range?.kind !== "text") return undefined;
  return slicePassage(best.text, best.selection, query);
}

function slicePassage(text: string, selection: Selection, query: Set<string>): Hit["passage"] {
  const range = selection.range;
  if (range?.kind !== "text") return undefined;
  if (text.length <= passageCharacters) return { text, selection };
  let index = 0;
  for (const token of segmenter.segment(text)) {
    if (token.isWordLike && query.has(token.segment.normalize("NFKC").toLowerCase())) {
      index = token.index;
      break;
    }
  }
  const prefix = Array.from(text.slice(0, index));
  const head = prefix
    .slice(0, Math.max(0, prefix.length - Math.floor(passageCharacters / 3)))
    .join("");
  const snippet = Array.from(text.slice(head.length)).slice(0, passageCharacters).join("");
  const start = range.start + Buffer.byteLength(head);
  const end = start + Buffer.byteLength(snippet);
  return { text: snippet, selection: { ref: selection.ref, range: { kind: "text", start, end } } };
}

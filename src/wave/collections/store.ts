import type { Results } from "@themelios/content";
import {
  appError,
  parseJson,
  parseValue,
  selectionRangeKey,
  type ArtifactRef,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import type { Database, WriteTransaction } from "@themelios/storage";
import {
  collectionData,
  type CollectionData,
  type CollectionQueryResult,
  type CollectionSummary,
} from "./contracts.js";

export const collectionSchemaSql = `
  CREATE TABLE nous_wave_collections (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    material_ref TEXT NOT NULL REFERENCES artifacts(ref),
    current INTEGER NOT NULL CHECK(current IN (0, 1)),
    recorded_seq INTEGER NOT NULL REFERENCES commits(seq)
  ) STRICT, WITHOUT ROWID;
  CREATE UNIQUE INDEX nous_wave_collection_current ON nous_wave_collections(name) WHERE current = 1;
`;

const producer = { kind: "application", name: "nous.wave.collection" } as const;
interface Row {
  id: string;
  identifier: string;
  name: string;
  material_ref: ArtifactRef;
  current: bigint;
}

function promote(tx: WriteTransaction, name: string, id: string) {
  tx.sql.run("UPDATE nous_wave_collections SET current = 0 WHERE name = ? AND current = 1", name);
  tx.sql.run("UPDATE nous_wave_collections SET current = 1 WHERE id = ?", id);
}

export function summary(data: CollectionData, current: boolean): CollectionSummary {
  const { snapshot, collection, createdAt, statistics, space } = data;
  return { snapshot, collection, createdAt, statistics, space, current };
}

/** Keeps exact immutable collection manifests alive through Content ownership. */
export class Collections {
  readonly #readers = new Map<string, number>();

  constructor(
    private readonly database: Database,
    private readonly results: Results,
    private readonly instanceId: string,
  ) {}

  #row(ref: string) {
    return this.database.read(({ sql }) =>
      sql
        .query<Row, [string, string, string]>(
          `SELECT * FROM nous_wave_collections WHERE id = ? OR identifier = ? OR (name = ? AND current = 1)
       ORDER BY current DESC LIMIT 1`,
        )
        .get(ref, ref, ref),
    );
  }

  async #read(row: Row, options?: CallOptions) {
    const stored = await this.results.read(row.material_ref, options);
    if (stored.producer.kind !== producer.kind || stored.producer.name !== producer.name)
      throw appError("nous.wave_collection_invalid", { details: { ref: row.material_ref } });
    const data = parseValue(collectionData, stored.value, "nous.wave_collection_invalid");
    if (
      data.snapshot.id !== row.id ||
      data.snapshot.instanceId !== this.instanceId ||
      data.collection !== row.name
    )
      throw appError("nous.wave_collection_invalid", { details: { ref: row.material_ref } });
    return data;
  }

  async withSnapshot<T>(
    ref: string,
    use: (data: CollectionData, current: boolean) => Promise<T> | T,
    options?: CallOptions,
  ) {
    const row = this.#row(ref);
    if (!row) throw appError("nous.wave_snapshot_missing", { details: { snapshot: ref } });
    this.#readers.set(row.id, (this.#readers.get(row.id) ?? 0) + 1);
    try {
      return await use(await this.#read(row, options), Boolean(row.current));
    } finally {
      const readers = this.#readers.get(row.id)! - 1;
      if (readers === 0) this.#readers.delete(row.id);
      else this.#readers.set(row.id, readers);
    }
  }

  async publish(data: CollectionData, options?: CallOptions): Promise<CollectionSummary> {
    const existing = this.#row(data.snapshot.id);
    if (!existing) {
      const selections = [
        ...data.documents.flatMap(({ origins, text }) => [...origins, text]),
        ...data.candidates.flatMap(({ selection, paths }) => [
          selection,
          ...paths.flatMap(({ steps }) => steps.flatMap((step) => step.selections)),
        ]),
      ];
      const unique = new Map<string, Selection>();
      for (const selection of selections)
        unique.set(selection.ref + selectionRangeKey(selection.range), selection);
      await this.results.adopt(
        {
          value: parseJson(data),
          files: [],
          producer,
          inputs: [...unique.values()].map((source) => ({
            source,
            delivered: [source],
            role: "primary",
          })),
        },
        (tx, { ref }) => {
          tx.sql.run(
            "INSERT OR IGNORE INTO nous_wave_collections VALUES (?, ?, ?, ?, 0, ?)",
            data.snapshot.id,
            data.snapshot.identifier,
            data.collection,
            ref,
            tx.seq,
          );
          promote(tx, data.collection, data.snapshot.id);
        },
        options,
      );
    } else {
      this.database.write((tx) => promote(tx, data.collection, data.snapshot.id));
    }
    return this.withSnapshot(data.snapshot.id, (data) => summary(data, true), options);
  }

  async list(options?: CallOptions) {
    const rows = this.database.read(({ sql }) =>
      sql.query<Row>("SELECT * FROM nous_wave_collections ORDER BY name, recorded_seq DESC").all(),
    );
    const collections = await Promise.all(
      rows.map((row) => this.withSnapshot(row.id, summary, options)),
    );
    return { collections };
  }

  async cleanup(keepRecent: number, retain: string[], options?: CallOptions) {
    const protectedIds = new Set(
      retain.map((ref) => {
        const row = this.#row(ref);
        if (!row) throw appError("nous.wave_snapshot_missing", { details: { snapshot: ref } });
        return row.id;
      }),
    );
    const rows = this.database.read(({ sql }) =>
      sql
        .query<Row>(
          "SELECT * FROM nous_wave_collections WHERE current = 0 ORDER BY name, recorded_seq DESC",
        )
        .all(),
    );
    const skipped = new Map<string, number>();
    const removing: Row[] = [];
    for (const row of rows) {
      const preceding = skipped.get(row.name) ?? 0;
      if (preceding < keepRecent) skipped.set(row.name, preceding + 1);
      else if (!protectedIds.has(row.id) && !this.#readers.has(row.id)) removing.push(row);
    }
    const snapshots = this.database.write((tx) => {
      const removed: CollectionQueryResult["snapshot"][] = [];
      for (const row of removing) {
        options?.signal?.throwIfAborted();
        if (this.#readers.has(row.id)) continue;
        const removedRow = tx.sql
          .query("DELETE FROM nous_wave_collections WHERE id = ? AND current = 0 RETURNING id")
          .get(row.id);
        if (removedRow)
          removed.push({ instanceId: this.instanceId, id: row.id, identifier: row.identifier });
      }
      return removed;
    });
    return { snapshots };
  }
}

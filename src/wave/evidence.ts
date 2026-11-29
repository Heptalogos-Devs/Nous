import type { Materials, Results } from "@themelios/content";
import {
  appError,
  parseJson,
  parseValue,
  type ArtifactRef,
  type CallOptions,
} from "@themelios/core";
import type { Database } from "@themelios/storage";
import { z } from "zod";
import {
  waveCapture,
  waveQueryResult,
  type WaveCapture,
  type WaveQueryResult,
} from "./contracts.js";

const producer = { kind: "application", name: "nous.wave.evidence" } as const;
const evidenceRecord = z.strictObject({
  view: waveQueryResult,
  capture: waveCapture,
});

export const evidenceSchemaSql = `
  CREATE TABLE nous_wave_evidence (
    ref TEXT PRIMARY KEY REFERENCES artifacts(ref),
    snapshot TEXT NOT NULL,
    recorded_seq INTEGER NOT NULL REFERENCES commits(seq)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX nous_wave_evidence_by_snapshot ON nous_wave_evidence(snapshot, recorded_seq);
`;

/** Publishes a Wave capture and evidence in one Content adoption. */
export class Evidence {
  constructor(
    private readonly database: Database,
    private readonly materials: Materials,
    private readonly results: Results,
  ) {}

  async save(view: WaveQueryResult, capture: WaveCapture, options?: CallOptions) {
    const context = view.context ? [...view.context.fields, ...view.context.active] : [];
    const fragments = view.fragments?.flatMap(({ selections }) => selections) ?? [];
    const saved = await this.results.adopt(
      {
        value: parseJson({ view, capture }),
        inputs: [
          ...view.hits.map(({ selection, bases }) => ({
            source: { ref: selection.ref },
            delivered: [selection, ...Object.values(bases).filter((value) => value !== undefined)],
            role: "context" as const,
          })),
          ...context.map(({ selection }) => ({
            source: selection,
            delivered: [selection],
            role: "context" as const,
          })),
          ...fragments.map((selection) => ({
            source: selection,
            delivered: [selection],
            role: "context" as const,
          })),
        ],
        files: [],
        producer,
      },
      (tx, { ref }) => {
        tx.sql.run(
          "INSERT OR IGNORE INTO nous_wave_evidence (ref, snapshot, recorded_seq) VALUES (?, ?, ?)",
          ref,
          view.snapshot,
          tx.seq,
        );
        return { ref, view };
      },
      options,
    );
    return saved;
  }

  async read(identifier: string, options?: CallOptions) {
    const ref = this.materials.resolve(identifier);
    const found = this.database.read(({ sql }) =>
      sql.query("SELECT ref FROM nous_wave_evidence WHERE ref = ?").get(ref),
    );
    if (!found) throw appError("nous.wave_evidence_invalid", { details: { ref } });
    return { ref, view: (await this.readRecord(ref, options)).view };
  }

  async snapshot(id: string, options?: CallOptions) {
    const found = this.database.read(({ sql }) =>
      sql
        .query<{ ref: ArtifactRef }, [string]>(
          "SELECT ref FROM nous_wave_evidence WHERE snapshot = ? ORDER BY recorded_seq, ref LIMIT 1",
        )
        .get(id),
    );
    if (!found) throw appError("nous.wave_snapshot_missing", { details: { snapshot: id } });
    return this.readRecord(found.ref, options);
  }

  private async readRecord(ref: ArtifactRef, options?: CallOptions) {
    const saved = await this.results.read(ref, options);
    if (saved.producer.kind !== producer.kind || saved.producer.name !== producer.name) {
      throw appError("nous.wave_evidence_invalid", { details: { ref } });
    }
    return parseValue(evidenceRecord, saved.value, "nous.wave_evidence_invalid");
  }
}

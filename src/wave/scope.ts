import { appError } from "@themelios/core";
import { utcPoint, type TemporalValue } from "@themelios/core/time";
import type { RevisionSummary } from "../manuscripts/index.js";
import type { CollectionFilter } from "./collections/contracts.js";
import { scopeMatcher, type DomainProvider } from "./collections/time.js";

function at(
  record: RevisionSummary,
  axis: CollectionFilter["times"][number]["axis"],
): TemporalValue {
  if (axis === "recorded") return { kind: "instant", at: utcPoint(record.recordedAt) };
  if (axis !== "valid") {
    const point = record.times[axis];
    return point ? { kind: "instant", at: point } : { kind: "unknown" };
  }
  const { validFrom: start, validUntil: end } = record.times;
  const domain = start?.domain ?? end?.domain;
  return domain
    ? {
        kind: "interval",
        domain,
        meaning: "duration",
        start: start ? { kind: "known", point: start } : { kind: "unbounded" },
        end: end ? { kind: "known", point: end } : { kind: "unbounded" },
      }
    : { kind: "unknown" };
}

/** Restricts a resolved capture without changing the saved snapshot's membership. */
export function manuscriptScope(
  records: RevisionSummary[],
  filter?: CollectionFilter,
  domains?: DomainProvider,
) {
  if (!filter) return records;
  const wanted = filter.candidate_keys && new Set(filter.candidate_keys);
  const conditions = filter.times.map(({ axis, range }) => ({
    axis,
    apply: scopeMatcher(range, domains),
  }));
  const known = new Set<string>();
  const matches = records.filter((record) => {
    if (wanted) {
      const ids = [
        record.ref.id,
        record.ref.identifier,
        record.revision.id,
        record.revision.identifier,
      ];
      if (!ids.some((id) => wanted.has(id))) return false;
      for (const id of ids) if (wanted.has(id)) known.add(id);
    }
    return conditions.every(({ axis, apply }) => {
      const status = apply(at(record, axis));
      return status === "matches" || (status === "unknown" && filter.include_unknown);
    });
  });
  if (wanted) {
    const missing = [...wanted].filter((key) => !known.has(key));
    if (missing.length)
      throw appError("nous.wave_collection_invalid", {
        details: { reason: "unknown manuscript candidate", missing },
      });
  }
  return matches;
}

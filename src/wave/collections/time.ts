import { appError } from "@themelios/core";
import {
  UTC_TIME_DOMAIN,
  comparePoints,
  matchRange,
  utcPoint,
  type TemporalValue,
  type TimeDomain,
  type TimePoint,
  type TimeRangeQuery,
} from "@themelios/core/time";
import type { CollectionCandidate, CollectionData, CollectionFilter } from "./contracts.js";
import { lookup } from "./materialize.js";

export type DomainProvider = () => readonly TimeDomain[];
type Axis = CollectionFilter["times"][number]["axis"];

function domainKind(id: string, domains?: DomainProvider): TimeDomain["kind"] {
  if (id === UTC_TIME_DOMAIN.id) return UTC_TIME_DOMAIN.kind;
  const domain = domains?.().find((domain) => domain.id === id);
  if (!domain) throw appError("time.domain_unknown", { details: { domain: id } });
  return domain.kind;
}

export function temporalAt(
  data: CollectionData,
  candidate: CollectionCandidate,
  axis: Axis,
): TemporalValue {
  const document = lookup(data.documents, candidate.document, "document");
  const times = data.groups.find(({ key }) => key === candidate.group)?.times ?? document.times;
  if (axis === "valid") return validity(times);
  return (
    times?.[axis] ??
    (axis === "recorded" ? { kind: "instant", at: utcPoint(data.createdAt) } : { kind: "unknown" })
  );
}

function validity(times: CollectionData["documents"][number]["times"]): TemporalValue {
  const value = times?.valid;
  if (value && "kind" in value) return value;
  const start = value?.start ?? times?.validFrom;
  const end = value?.end ?? times?.validUntil;
  const domain = start?.domain ?? end?.domain;
  if (!domain) return { kind: "unknown" };
  return {
    kind: "interval",
    domain,
    meaning: "duration",
    start: start ? { kind: "known", point: start } : { kind: "unbounded" },
    end: end ? { kind: "known", point: end } : { kind: "unbounded" },
  };
}

export function scopeMatcher(range: TimeRangeQuery, domains?: DomainProvider) {
  const kind = domainKind(range.domain, domains);
  return (value: TemporalValue) => {
    if (value.kind === "instant") domainKind(value.at.domain, domains);
    if (value.kind === "interval") domainKind(value.domain, domains);
    return matchRange(value, range, kind);
  };
}

export function sortPoint(value: TemporalValue): TimePoint | undefined {
  if (value.kind === "instant") return value.at;
  if (value.kind === "interval" && value.start.kind === "known") return value.start.point;
}

export function compareCollectionPoints(
  left: TimePoint,
  right: TimePoint,
  domains?: DomainProvider,
) {
  return comparePoints(left, right, domainKind(left.domain, domains));
}

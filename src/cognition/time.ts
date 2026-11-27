import {
  utcPoint,
  type TemporalValue,
  temporalValueSchema,
} from "@themelios/core";

export interface ManuscriptTime {
  occurred: TemporalValue;
  observed: TemporalValue;
  formed: TemporalValue;
  valid: TemporalValue;
}

export function unknownTime(): TemporalValue {
  return { kind: "unknown" };
}

export function recordedTime(instant: string): TemporalValue {
  return { kind: "instant", at: utcPoint(instant) };
}

export function axesFrom(
  input?: {
    occurred?: TemporalValue;
    observed?: TemporalValue;
    formed?: TemporalValue;
    valid?: TemporalValue;
  },
): ManuscriptTime {
  return {
    occurred: input?.occurred ?? unknownTime(),
    observed: input?.observed ?? unknownTime(),
    formed: input?.formed ?? unknownTime(),
    valid: input?.valid ?? unknownTime(),
  };
}

export function parseAxes(raw: {
  occurred_json: string;
  observed_json: string;
  formed_json: string;
  valid_json: string;
}): ManuscriptTime {
  return {
    occurred: temporalValueSchema.parse(JSON.parse(raw.occurred_json)),
    observed: temporalValueSchema.parse(JSON.parse(raw.observed_json)),
    formed: temporalValueSchema.parse(JSON.parse(raw.formed_json)),
    valid: temporalValueSchema.parse(JSON.parse(raw.valid_json)),
  };
}

export function sameTime(left: ManuscriptTime, right: ManuscriptTime): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

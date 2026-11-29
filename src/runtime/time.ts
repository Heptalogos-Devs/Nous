import { Temporal } from "@js-temporal/polyfill";
import { AppError, appError, parseValue } from "@themelios/core";
import {
  temporalValueSchema,
  timeDomainIdSchema,
  timeDomainSchema,
  ticksSchema,
  UTC_TIME_DOMAIN,
  utcPoint,
  type TemporalValue,
  type TimeDomain,
  type TimePoint,
} from "@themelios/core/time";
import { z } from "zod";

const utc = UTC_TIME_DOMAIN.id;
const calendar = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const datePrefix = /^\d{4}-\d/;
const integer = /^[+-]?\d+$/;
export const parseTimeInput = z.strictObject({
  value: z.union([z.string().max(4096), z.int(), z.null()]),
  domain: timeDomainIdSchema.default(utc),
  timezone: z.string().min(1).optional(),
  fold: z.union([z.literal(0), z.literal(1)]).optional(),
});
export const parsedTimeSchema = z.strictObject({
  input: parseTimeInput.shape.value,
  domain: timeDomainIdSchema,
  timezone: z.string().min(1),
  value: temporalValueSchema,
});
export const timeDomainList = z.array(timeDomainSchema);

function asPoint(value: Temporal.Instant): TimePoint {
  if (value.epochNanoseconds % 1000n !== 0n)
    throw appError("time.precision_unsupported", {
      details: { supportedPrecision: "microseconds" },
    });
  return utcPoint(value.toString({ fractionalSecondDigits: 6 }));
}

function localize(
  value: Temporal.PlainDateTime,
  timezone: string,
  fold: 0 | 1 | undefined,
): Temporal.Instant {
  const earlier = value.toZonedDateTime(timezone, { disambiguation: "earlier" });
  const later = value.toZonedDateTime(timezone, { disambiguation: "later" });
  if (!earlier.toPlainDateTime().equals(value) || !later.toPlainDateTime().equals(value)) {
    throw appError("time.local_missing", { details: { local: value.toString(), timezone } });
  }
  if (earlier.epochNanoseconds !== later.epochNanoseconds && fold === undefined) {
    throw appError("time.local_ambiguous", { details: { local: value.toString(), timezone } });
  }
  return (fold === 1 ? later : earlier).toInstant();
}

function calendarInterval(
  date: RegExpExecArray,
  sourceText: string,
  timezone: string,
): TemporalValue {
  const [, year, month, day] = date;
  const precision = day ? "day" : month ? "month" : "year";
  const start = Temporal.PlainDate.from(`${year}-${month ?? "01"}-${day ?? "01"}`);
  const end = start.add({ [precision + "s"]: 1 });
  return {
    kind: "interval",
    domain: utc,
    meaning: "uncertain_instant",
    precision,
    sourceText,
    start: {
      kind: "known",
      point: asPoint(localize(start.toPlainDateTime(), timezone, undefined)),
    },
    end: { kind: "known", point: asPoint(localize(end.toPlainDateTime(), timezone, undefined)) },
  };
}

function utcValue(sourceText: string, timezone: string, fold: 0 | 1 | undefined): TemporalValue {
  const text = sourceText.trim();
  if (!text) return { kind: "unknown", ...(sourceText ? { sourceText } : {}) };
  const date = calendar.exec(text);
  if (date) return calendarInterval(date, sourceText, timezone);
  let instant: Temporal.Instant;
  try {
    instant = Temporal.Instant.from(text);
  } catch {
    let local: Temporal.PlainDateTime;
    try {
      local = Temporal.PlainDateTime.from(text);
    } catch (cause) {
      if (datePrefix.test(text))
        throw appError("time.invalid", { details: { value: sourceText }, cause });
      return { kind: "unknown", sourceText };
    }
    instant = localize(local, timezone, fold);
  }
  return { kind: "instant", at: asPoint(instant), sourceText };
}

export function createTimeTools(domains: () => readonly TimeDomain[], timezoneFor: () => string) {
  return {
    domains: () => [...domains()],
    parse(raw: z.input<typeof parseTimeInput>): z.output<typeof parsedTimeSchema> {
      const {
        value: input,
        domain,
        timezone = timezoneFor(),
        fold,
      } = parseValue(parseTimeInput, raw, "input.invalid");
      if (!domains().some(({ id }) => id === domain))
        throw appError("time.domain_unknown", { details: { domain } });
      let value: TemporalValue;
      try {
        new Intl.DateTimeFormat("en", { timeZone: timezone });
        if (input === null) value = { kind: "unknown" };
        else if (typeof input === "number" || (domain !== utc && integer.test(input))) {
          const ticks = parseValue(ticksSchema, BigInt(input).toString(), "time.invalid");
          value = { kind: "instant", at: { domain, ticks }, sourceText: String(input) };
        } else if (domain === utc) value = utcValue(input, timezone, fold);
        else throw appError("time.invalid", { details: { domain, value: input } });
      } catch (cause) {
        if (cause instanceof AppError) throw cause;
        throw appError("time.invalid", { details: { value: input, timezone }, cause });
      }
      return { input, domain, timezone, value };
    },
  };
}

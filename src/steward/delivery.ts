import {
  AppError,
  appError,
  errorInfoSchema,
  parseValue,
  throwIfAborted,
  toErrorInfo,
  type CallOptions,
} from "@themelios/core";
import { z } from "zod";
import { nousWaveQueryInput, type NousWave } from "../wave-input.js";
import { waveEvidence } from "../wave/index.js";
import { stewardResultSchema, type createSteward } from "./steward.js";

export const retrievalDeliveryInput = nousWaveQueryInput.safeExtend({
  reading: z.strictObject({
    mode: z.enum(["optional", "required"]),
    purpose: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    language: z.string().min(1).optional(),
  }),
});
export const retrievalDeliveryResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("complete"),
    evidence: waveEvidence,
    reading: stewardResultSchema,
  }),
  z.strictObject({ status: z.literal("partial"), evidence: waveEvidence, issue: errorInfoSchema }),
]);
export type RetrievalDeliveryInput = z.input<typeof retrievalDeliveryInput>;
export type RetrievalDeliveryResult = z.output<typeof retrievalDeliveryResult>;
export const retrievalDeliveryOperation = "cognition.retrieve";

export function createReadingDelivery(wave: NousWave, steward: ReturnType<typeof createSteward>) {
  return async (
    raw: RetrievalDeliveryInput,
    call?: CallOptions,
  ): Promise<RetrievalDeliveryResult> => {
    const { reading, ...query } = parseValue(retrievalDeliveryInput, raw, "input.invalid");
    const evidence = await wave.saveEvidence(query, call);
    try {
      const brief = await steward.arrange(
        {
          kind: "evidence",
          ref: evidence.ref,
          purpose: reading.purpose ?? query.text,
          model: reading.model,
          language: reading.language,
        },
        call,
      );
      return { status: "complete", evidence, reading: brief };
    } catch (cause) {
      throwIfAborted(call?.signal);
      if (reading.mode === "optional")
        return { status: "partial", evidence, issue: toErrorInfo(cause) };
      throw appError(cause instanceof AppError ? cause.code : "steward.failed", {
        details: { evidence: evidence.ref },
        cause,
      });
    }
  };
}

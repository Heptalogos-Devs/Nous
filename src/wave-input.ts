import type { CallOptions } from "@themelios/core";
import type { z } from "zod";
import {
  waveEvidenceRefInput,
  waveFollowInput,
  waveQueryInput,
  waveRefreshResult,
  type WaveEvidence,
  type WaveFollowResult,
  type WaveQueryResult,
  type WaveRefreshInput,
} from "./wave/index.js";
import { workTargetSchema } from "./work/contracts.js";

export const nousWaveQueryInput = waveQueryInput.safeExtend({ work: workTargetSchema.optional() });
export type NousWaveQueryInput = z.input<typeof nousWaveQueryInput>;

export interface NousWave {
  query(input: NousWaveQueryInput, call?: CallOptions): Promise<WaveQueryResult>;
  saveEvidence(input: NousWaveQueryInput, call?: CallOptions): Promise<WaveEvidence>;
  readEvidence(
    input: z.input<typeof waveEvidenceRefInput>,
    call?: CallOptions,
  ): Promise<WaveEvidence>;
  followEvidence(
    input: z.input<typeof waveFollowInput>,
    call?: CallOptions,
  ): Promise<WaveFollowResult>;
  refresh(
    input?: WaveRefreshInput,
    call?: CallOptions,
  ): Promise<z.output<typeof waveRefreshResult>>;
}

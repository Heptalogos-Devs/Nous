import { appError } from "@themelios/core";

export async function nativeRetrieval(): Promise<typeof import("@heptalogos/nexus")> {
  try {
    return await import("@heptalogos/nexus");
  } catch (cause) {
    throw appError("nous.wave_native_unavailable", { cause });
  }
}

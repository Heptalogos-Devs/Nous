import { AppError, type Json } from "@themelios/core";

/** Attach completed work to a domain error while retaining cancellation and unrelated error identity. */
export function withOperationDetails(error: unknown, extra: Record<string, Json>): unknown {
  if (!(error instanceof AppError)) return error;
  const current = error.details;
  const details = current && typeof current === "object" && !Array.isArray(current) ? current : {};
  return new AppError({
    code: error.code,
    messageKey: error.messageKey,
    ...(error.params && { params: error.params }),
    retryable: error.retryable,
    ...(error.traceId && { traceId: error.traceId }),
    cause: error,
    details: { ...details, ...extra },
  });
}

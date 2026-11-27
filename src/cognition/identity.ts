import { appError } from "@themelios/core";
import { FIRST_WORDS, REMAINING_WORDS } from "./identifier-words.ts";

const IDENTIFIER = /^([a-z][a-z0-9]*)\((?:[A-Za-z]{4} ){5}[A-Za-z]{4}\)$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MASK_65 = (1n << 65n) - 1n;

/** Encode 65 random bits as a type prefix and six fixed-width words. */
export function newIdentifier(prefix: string): string {
  if (!/^[a-z][a-z0-9]*$/.test(prefix)) {
    throw appError("nous.identifier_invalid", { details: { prefix } });
  }
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  value &= MASK_65;
  const words = [
    FIRST_WORDS[Number(value >> 55n)]!,
    REMAINING_WORDS[Number((value >> 44n) & 2047n)]!,
    REMAINING_WORDS[Number((value >> 33n) & 2047n)]!,
    REMAINING_WORDS[Number((value >> 22n) & 2047n)]!,
    REMAINING_WORDS[Number((value >> 11n) & 2047n)]!,
    REMAINING_WORDS[Number(value & 2047n)]!,
  ];
  return `${prefix}(${words.join(" ")})`;
}

export function identifierType(value: string): string | undefined {
  return IDENTIFIER.exec(value)?.[1];
}

export function splitRevision(value: string): {
  target: string;
  ordinal?: number;
} {
  const at = value.lastIndexOf("@");
  if (at < 0) return { target: value };
  const target = value.slice(0, at);
  const suffix = value.slice(at + 1);
  if (!target || !/^[1-9][0-9]*$/.test(suffix)) {
    throw appError("nous.revision_invalid", { details: { value } });
  }
  const ordinal = Number(suffix);
  if (!Number.isSafeInteger(ordinal)) {
    throw appError("nous.revision_invalid", { details: { value } });
  }
  return { target, ordinal };
}

export interface PublicRef {
  instanceId?: string;
  namespace?: string;
  identifier: string;
  ordinal?: number;
}

/** Parse `instance/namespace/identifier@ordinal`, omitting any leading parts. */
export function parsePublicRef(value: string): PublicRef {
  const { target, ordinal } = splitRevision(value);
  const parts = target.split("/");
  if (parts.length < 1 || parts.length > 3 || parts.some((part) => !part)) {
    throw appError("nous.identifier_invalid", { details: { value } });
  }
  let instanceId: string | undefined;
  let namespace: string | undefined;
  let identifier: string;
  if (parts.length === 3) {
    instanceId = parts[0];
    namespace = parts[1];
    identifier = parts[2]!;
  } else if (parts.length === 2) {
    if (UUID.test(parts[0]!) && identifierType(parts[1]!)) {
      instanceId = parts[0];
      identifier = parts[1]!;
    } else {
      namespace = parts[0];
      identifier = parts[1]!;
    }
  } else {
    identifier = parts[0]!;
  }
  if (!identifierType(identifier)) {
    throw appError("nous.identifier_invalid", { details: { value } });
  }
  if (instanceId && !UUID.test(instanceId)) {
    throw appError("nous.instance_mismatch", { details: { value } });
  }
  return {
    identifier,
    ...(instanceId ? { instanceId } : {}),
    ...(namespace ? { namespace } : {}),
    ...(ordinal === undefined ? {} : { ordinal }),
  };
}

export function assertSameInstance(ref: PublicRef, instanceId: string): void {
  if (ref.instanceId && ref.instanceId !== instanceId) {
    throw appError("nous.instance_mismatch", {
      details: { expected: instanceId, actual: ref.instanceId },
    });
  }
}

export function revisionRef(identifier: string, ordinal: number): string {
  return `${identifier}@${ordinal}`;
}

export function assertNamespaceName(name: string): void {
  if (
    !name ||
    name.length > 80 ||
    name !== name.trim() ||
    /[/@()]/.test(name)
  ) {
    throw appError("nous.namespace_name_invalid", { details: { name } });
  }
}

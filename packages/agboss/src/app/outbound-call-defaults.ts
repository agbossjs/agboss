import { ConfigError } from "../core/error-families/config-errors.js";
import { kilobytes, type Bytes } from "../units/index.js";
import type { OnUnknownOutcome } from "./outbound-call-types.js";

/** What a call takes when its options name nothing, and the refusal of options that are not valid. */

/** A refusal of the call's own options, before anything is recorded or run. */
export function refused(method: string, problem: string): ConfigError.Option {
  return new ConfigError.Option({
    message: `Idempotency.${method}: ${problem} — nothing was recorded, run or sent`,
  });
}

/** The default largest request or result of a call: 64 KB. */
const DEFAULT_PAYLOAD_SIZE: Bytes = kilobytes(64);

/** The `operation` (the call's name), the payload bound (`kilobytes(64)`) and what an unknown outcome does (it holds) of a call that names none. */
export function sendDefaultsOf(options: {
  readonly name: string;
  readonly operation?: string | undefined;
  readonly maxPayloadSize?: Bytes | undefined;
  readonly onUnknown?: OnUnknownOutcome | undefined;
}): {
  readonly operation: string;
  readonly maxPayloadSize: Bytes;
  readonly onUnknown: OnUnknownOutcome;
} {
  const { name, operation = name, maxPayloadSize = DEFAULT_PAYLOAD_SIZE } = options;
  const onUnknown: unknown = options.onUnknown ?? "hold";
  if (onUnknown !== "hold" && onUnknown !== "fail")
    throw refused("sendOnce", 'onUnknown is neither "hold" nor "fail"');
  return { operation, maxPayloadSize, onUnknown };
}

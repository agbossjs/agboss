import { AGBossError } from "../core/errors.js";

/**
 * A queued root whose payload no worker of the application could open within `unknownCodecWait` (#1609): no key opens its seal, it is
 * a plain one although there is a `piiSecret`, or it is damaged. Its root ends `failed` with this code, so it is not claimed for ever.
 */
export class QueuePayloadUnreadableError extends AGBossError {
  static override readonly code = "queue.payload-unreadable" as const;
  declare readonly code: typeof QueuePayloadUnreadableError.code;
  override name = "QueuePayloadUnreadableError";

  /** How long the row waited for a worker that opens it, in milliseconds. */
  readonly waitedMs: number;

  constructor(options: { readonly waitedMs: number }) {
    super(
      `queue.payload-unreadable: no worker of this application could open a queued root's payload in ${String(Math.round(options.waitedMs / 1000))} s — it was sealed under another piiSecret, queued before there was one, or damaged`,
    );
    this.waitedMs = options.waitedMs;
  }
}

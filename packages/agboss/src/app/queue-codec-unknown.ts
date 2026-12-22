import { AGBossError } from "../core/errors.js";

/**
 * A queued root whose payload names a compression codec no worker of the application could read within `unknownCodecWait`
 * (#1689): its root ends `failed` with this code, so a row only an older or a newer build can read does not wait for ever.
 * `@DatabaseStorage({ additionalDecoders })` is where its decoder is listed.
 */
export class QueueCodecUnknownError extends AGBossError {
  static override readonly code = "queue.codec-unknown" as const;
  declare readonly code: typeof QueueCodecUnknownError.code;
  override name = "QueueCodecUnknownError";

  /** The codec id the row names. */
  readonly codec: string;
  /** How long the row waited for a worker that knows it, in milliseconds. */
  readonly waitedMs: number;

  constructor(options: { readonly codec: string; readonly waitedMs: number }) {
    super(
      `queue.codec-unknown: a queued root's payload names the compression codec "${options.codec}", which no worker of this application could read in ${String(Math.round(options.waitedMs / 1000))} s — list it in @DatabaseStorage({ additionalDecoders })`,
    );
    this.codec = options.codec;
    this.waitedMs = options.waitedMs;
  }
}

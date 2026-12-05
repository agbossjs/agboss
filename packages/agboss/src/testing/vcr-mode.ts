// Apart from `vcr.ts` so the eval path can name a mode without loading the test runner (vcr-location reads vitest).

/** How a VCR test answers its model calls: from the cassette, from the models, or both. */
export enum VcrMode {
  /** Call the real models and write every call to the cassette (from scratch). */
  Record = "record",
  /** Answer only from the cassette; a missing cassette or call fails with `CassetteMissingError`. */
  Replay = "replay",
  /** `Replay` when the cassette exists, else `Record`. */
  Auto = "auto",
  /**
   * Replay the cassette, but record anew the calls of every component whose prompt or schema hash
   * changed since it was recorded (#395 PR 4) — the others are kept as they are.
   */
  RecordStale = "record-stale",
}

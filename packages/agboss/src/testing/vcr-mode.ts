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
  /**
   * Replay every recorded call of a component that did not change, keep every recording a run does
   * not visit (safe under `vitest -t`: a shared cassette's other tests keep theirs) and call the
   * real models only for the requests the cassette has none for (#1622). A component that changed
   * since it was recorded is a `StaleCassetteError` — unless it is a `targets` one.
   */
  UpdateMissing = "update-missing",
}

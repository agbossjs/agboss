/** What a look of the recovery sweep at the erasures nobody runs is told, and tells. */
export interface ErasureLook {
  /** Told, per job it could not finish, in words; `about` is the job and the kind of failure, the same at every look. */
  readonly onFailure: (text: string, about: string) => void;
  /** Whether the instance stops: no further job is begun then. */
  readonly isStopped: () => boolean;
}

/** What the recovery sweep calls to finish the erasures nobody runs: the number it took. */
export type ErasureResume = (look: ErasureLook) => Promise<number>;

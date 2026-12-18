import { defineFamily, type ErrorVariant, type FamilyConstructor } from "./family.js";

/** The kinds of `SimulationError`: `switch (error.kind)` is exhaustive. */
export enum SimulationErrorKind {
  UnstubbedWrite = "unstubbed-write",
  InvalidMock = "invalid-mock",
  Refused = "refused",
}

/** A dry run (`app.simulate`, `dryRun: true`, #1620, ADR-0046) could not answer a write or a mock. */
export type SimulationError =
  SimulationError.UnstubbedWrite | SimulationError.InvalidMock | SimulationError.Refused;

/** The variants of `SimulationError`, each with the facts it carries. */
export declare namespace SimulationError {
  /**
   * A write reached the dry run with no mock and no `simulate`, and `onUnstubbedWrite` is `"fail"`.
   * It names the component, the kind of seam and the declared effect — never an argument value.
   */
  export type UnstubbedWrite = ErrorVariant<
    SimulationErrorKind.UnstubbedWrite,
    "simulation.unstubbed-write"
  > & {
    readonly component: string;
    /** The kind of seam (`run-once`, `fenced`, `tool`, …): not `kind`, which tells the variant. */
    readonly seamKind: string;
    readonly seamName: string | undefined;
    readonly declaredEffect: string | undefined;
  };
  /** A caller's mock (or a `simulate()` result) is not a valid output of the component it answers for. */
  export type InvalidMock = ErrorVariant<
    SimulationErrorKind.InvalidMock,
    "simulation.invalid-mock"
  > & {
    /** The mocked target (`tools.refund`, `idempotency.charge`). */
    readonly target: string;
    /** What the output DTO rejected: its issues' paths and messages, never a value. */
    readonly issue: string;
  };
  /**
   * An effect seam a dry run cannot answer yet was reached: the run is refused rather than let it
   * run live. Names the seam only, never a value.
   */
  export type Refused = ErrorVariant<SimulationErrorKind.Refused, "simulation.refused"> & {
    /** The seam (`channel.send`, `rag.index`, …). */
    readonly seam: string;
  };
}

/** `SimulationError`: the family's constructor and its variants'. */
export const SimulationError: FamilyConstructor<
  SimulationError,
  {
    UnstubbedWrite: SimulationError.UnstubbedWrite;
    InvalidMock: SimulationError.InvalidMock;
    Refused: SimulationError.Refused;
  }
> = defineFamily({
  name: "SimulationError",
  code: "simulation",
  kinds: SimulationErrorKind,
  variants: {
    UnstubbedWrite: ["a write reached a dry run with no mock and no simulate()"],
    InvalidMock: ["a mock or a simulate() result is not a valid output of its component"],
    Refused: ["a dry run reached an effect seam it cannot answer: it is refused, never run live"],
  },
});

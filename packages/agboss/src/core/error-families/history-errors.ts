import { defineFamily, type ErrorVariant, type FamilyConstructor } from "./family.js";

/** The kinds of `HistoryError`: `switch (error.kind)` is exhaustive. */
export enum HistoryErrorKind {
  NotConfigured = "not-configured",
}

/** A call on the execution history that the application's configuration does not allow. */
export type HistoryError = HistoryError.NotConfigured;

/** The variants of `HistoryError`, each with the facts it carries. */
export declare namespace HistoryError {
  /** The application keeps no execution history: `retention.executionRecords` is left out, or every workflow sets `historyTtl: Ttl.None`. */
  export type NotConfigured = ErrorVariant<
    HistoryErrorKind.NotConfigured,
    "history.not-configured"
  >;
}

/** `HistoryError`: the family's constructor and its variants'. */
export const HistoryError: FamilyConstructor<
  HistoryError,
  { NotConfigured: HistoryError.NotConfigured }
> = defineFamily({
  name: "HistoryError",
  code: "history",
  kinds: HistoryErrorKind,
  variants: {
    NotConfigured: ["the application keeps no execution history"],
  },
});

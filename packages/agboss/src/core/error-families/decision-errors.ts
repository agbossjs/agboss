import { defineFamily, type ErrorVariant, type FamilyConstructor } from "./family.js";

/** The kinds of `DecisionError`: `switch (error.kind)` is exhaustive. */
export enum DecisionErrorKind {
  InvalidRequest = "invalid-request",
  InvalidResponse = "invalid-response",
}

/** A decision call failed on the Decisions API's terms: a request the framework or the provider (a 400, 413 or 422, with its status in `details.status`) refused, or an answer that is unknown or malformed. */
export type DecisionError = DecisionError.InvalidRequest | DecisionError.InvalidResponse;

/** The variants of `DecisionError`, each with the facts it carries. */
export declare namespace DecisionError {
  /** A decision request refused before the call (no question, too few options, a media part that is no data URL or cannot be masked under PII policies) or by the provider (its status in `details.status` and its own message). */
  export type InvalidRequest = ErrorVariant<
    DecisionErrorKind.InvalidRequest,
    "model.decision.invalid-request"
  >;
  /** A Decisions API answer that is unknown or malformed. */
  export type InvalidResponse = ErrorVariant<
    DecisionErrorKind.InvalidResponse,
    "model.decision.invalid-response"
  >;
}

/** `DecisionError`: the family's constructor and its variants'. */
export const DecisionError: FamilyConstructor<
  DecisionError,
  { InvalidRequest: DecisionError.InvalidRequest; InvalidResponse: DecisionError.InvalidResponse }
> = defineFamily({
  name: "DecisionError",
  code: "model.decision",
  kinds: DecisionErrorKind,
  variants: {
    InvalidRequest: [
      "a decision request refused before the call, or by the provider with its status and message",
    ],
    InvalidResponse: ["a Decisions API answer that is unknown or malformed"],
  },
});

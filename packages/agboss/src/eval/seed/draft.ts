import type { VariantRelationKind } from "../suite/variant-relation.js";

/**
 * The drafts `agboss eval seed` writes (#870): plain JSON beside the suite, never cases — a draft
 * gates nothing. What a cassette or a trace showed is `observed`, history that proposes no
 * expectation; the author (or, once #1467 lands, a signed approval) turns a draft into a case. DTO
 * validation proves a draft's shape, not its meaning; a branch nothing reaches is `unresolved`, and no
 * case is written for it.
 */

/** What every drafts file says it is. */
export const EVAL_DRAFTS_KIND = "agboss.eval-drafts";

/** The version of the drafts file's shape. */
export const EVAL_DRAFTS_SCHEMA_VERSION = 1;

/** What a draft was made from. */
export enum EvalDraftSource {
  /** A recorded model call of the VCR cassette: its answer is what was observed. */
  Cassette = "cassette",
  /** A DTO's constraints: valid inputs at their bounds, nothing observed. */
  Structural = "structural",
  /** A run of a suite saved from its report (`agboss eval ui`): what that run observed, no input (the report keeps none). */
  Run = "run",
  /** A kept production execution `eval mine-traces` found worth a case (#1030): a draft, never an approved case. */
  Trace = "trace",
  /** A metamorphic paraphrase or counterfactual `eval variants` drafted from an existing case (#870, decision 107). */
  Variant = "variant",
}

/** The relation a drafted variant declares to its base case, as plain JSON data (#870, decision 107). */
export interface EvalDraftVariantRelation {
  readonly kind: VariantRelationKind;
  readonly target?: string;
  readonly finish?: string;
}

/** Where a mined draft came from: the execution, and why it was picked. Production text is never here. */
export interface EvalDraftProvenance {
  readonly origin: "production-trace";
  readonly tenantId: string;
  readonly executionId: string;
  readonly workflow: string;
  /** The bucket of `eval mine-traces` that picked it (`negative-feedback`, `incident`, ...). */
  readonly bucket: string;
  /** The signal in the bucket: component names and codes. */
  readonly signal: string;
  /** The components the execution went through, in order. */
  readonly path: readonly string[];
  /** When it started (ISO 8601). */
  readonly recordedAt: string;
  /** The kinds of PII a surrogate was made for in the draft (#885), sorted. */
  readonly synthesizedPiiKinds: readonly string[];
  /** The fingerprint of the surrogate salt the draft was made under (#885): it names the salt, never reveals it. */
  readonly surrogateSaltFingerprint: string;
}

/** One tool call the node made, as a cassette recorded it. */
export interface ObservedToolCall {
  readonly tool: string;
  readonly input: unknown;
}

/** What a source showed of the node: history, never an expectation. */
export interface EvalDraftObserved {
  /** An agent's text reply, or the arguments of its answer tool. */
  readonly answer?: unknown;
  /** The tool calls an agent made before it answered, in order. */
  readonly toolCalls?: readonly ObservedToolCall[];
  /** A router's choice, by component name. */
  readonly route?: string;
}

/** One draft: the node's input when the source has it, what was observed, and nothing it should expect. */
export interface EvalDraft {
  readonly name: string;
  readonly source: EvalDraftSource;
  /**
   * What the node was given. A VCR cassette keeps a hash of the request, not the request: a draft
   * from one has no `input` and says so in `needs`.
   */
  readonly input?: unknown;
  readonly observed?: EvalDraftObserved;
  /** Where a mined draft came from (`source: Trace`); none for a draft of a cassette or a DTO. */
  readonly provenance?: EvalDraftProvenance;
  /** The base case this draft varies (`source: Variant`). */
  readonly baseCase?: string;
  /** The metamorphic relation to `baseCase`, as plain data (`source: Variant`). */
  readonly relation?: EvalDraftVariantRelation;
  /** The base case's `given` fixtures carried onto the draft as plain JSON (`source: Variant`). */
  readonly given?: unknown;
  /** Why this draft was proposed (`source: Variant`). */
  readonly note?: string;
  /** What the draft still needs before it can be a case: `input`. */
  readonly needs: readonly "input"[];
}

/** A branch no source reaches, or a value no DTO accepts: listed, never given a case. */
export interface EvalDraftUnresolved {
  readonly what: string;
  readonly reason: string;
}

/** The drafts file of one suite. */
export interface EvalDraftsFile {
  readonly kind: typeof EVAL_DRAFTS_KIND;
  readonly schemaVersion: typeof EVAL_DRAFTS_SCHEMA_VERSION;
  readonly suite: string;
  readonly target: string;
  readonly drafts: readonly EvalDraft[];
  readonly unresolved: readonly EvalDraftUnresolved[];
}

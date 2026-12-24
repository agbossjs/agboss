import { PiiError } from "../core/error-families/limit-errors.js";
import type { UsageRecord } from "../finops/usage.js";
import type { Clock } from "../infrastructure/clock.js";
import { boundedDetector, policyTimeoutOf, SYSTEM_CLOCK } from "./detector-timeout.js";
import { PiiAction, type AnyPiiAction, type BlockAction } from "./actions.js";
import { findFormatRanges } from "./detectors/find.js";
import { MODEL_ONLY_KINDS, type PiiKind } from "./kinds.js";
import { checkedMatches, plainMatchesOf } from "./match-bound.js";
import type { PiiFinding } from "./masking.js";
import type { WrittenValue } from "./written-text.js";
import { kindActionsOf } from "./policy-rules.js";
import {
  DEFAULT_PII_DETECTOR_TIMEOUT,
  isCustomPolicy,
  type DeclarativePiiPolicyMeta,
  type PiiMatch,
  type PiiPolicyHandler,
  type PiiPolicyMeta,
  type PiiRefusal,
} from "./pii-policy.decorator.js";

/**
 * A `@PiiPolicy` at run time: its instance (from the container), its rules per kind, its HMAC key
 * and, with `model`, its model detection. `find` is what the model boundary uses (the
 * model too); the observability mask never calls a model (`DetectionMode.WithoutModel`).
 */

/** Whether a search may call the policy's model. */
export enum DetectionMode {
  /** Formats, the project's detector and the model (the model boundary). */
  WithModel = "with-model",
  /** Formats and the project's detector only (logs, traces, events). */
  WithoutModel = "without-model",
}

/**
 * A value the model found: its range and kind. No kind — the model named one of no id — is masked
 * all the same (`<pii>`), and so is a kind the policy names no rule for: what the policy cannot
 * place is never let through (#1301).
 */
export interface ModelFoundRange extends PiiMatch {
  /** The value itself, when the text writes it with escapes. */
  readonly written?: WrittenValue;
  readonly kind?: PiiKind | undefined;
}

/** The label of a value the model found under a kind of no id: `<pii>`. */
export const UNKNOWN_KIND_LABEL = "pii";

/** What a model search gave: the ranges and what the call cost. */
export interface ModelDetected {
  readonly ranges: readonly ModelFoundRange[];
  readonly usage: readonly UsageRecord[];
}

/** The model search of a policy (`model`): the kinds to look for in a text. */
export type ModelDetection = (text: string, kinds: readonly PiiKind[]) => Promise<ModelDetected>;

/** What a search found, and what its model calls cost. */
export interface PolicySearch {
  readonly findings: readonly PiiFinding[];
  readonly usage: readonly UsageRecord[];
}

export interface RuntimePiiPolicy {
  readonly name: string;
  /** What `@PiiPolicy` declared (its rules or its action): what the fingerprint hashes (#120). */
  readonly meta: PiiPolicyMeta;
  /** The key it makes tokens with: its own `secret`, else the application's (#1346: its id is in the set's fingerprint). */
  readonly key: string;
  /** The key `key` rotates from; none when not rotating. */
  readonly previousKey: string | undefined;
  /**
   * The model and provider its detection resolved to through the cascade (policy, workflow, application,
   * profile: #1313) — what the set's hashes cover (#1346). None in a unit without a cascade: the policy's own
   * `model` and `modelProvider` are then what is hashed.
   */
  readonly detector?: ResolvedDetector | undefined;
  /** Its action per kind (a declarative policy); empty for a project's detector. */
  readonly actions: ReadonlyMap<PiiKind, AnyPiiAction>;
  find(text: string, mode: DetectionMode): Promise<PolicySearch>;
  /**
   * What the formats (and a project's detector that answers at once) find — for the log. `undefined`: it is not known now (the
   * detector answers later, throws or breaks its bound), so the text must not be shown.
   */
  findNow(text: string): readonly PiiFinding[] | undefined;
  /** The text a block rule sends: its own, or the class's `refusal(kind)`. */
  refusalOf(kind: PiiKind | undefined, action: BlockAction): Promise<string>;
}

/** A policy's detection model as the cascade resolved it. */
export interface ResolvedDetector {
  readonly model: string;
  /** The `name` of the `@ModelProvider` serving it. */
  readonly modelProvider?: string | undefined;
}

/** What a runtime policy is built from. */
export interface RuntimePolicyParts {
  readonly meta: PiiPolicyMeta;
  readonly instance: unknown;
  /** The resolved `secret` (or the application's key for a policy without its own). */
  readonly key: string;
  /** The resolved `previousSecret` (or the application's previous key): none when unset. */
  readonly previousKey?: string | undefined;
  readonly detection?: ModelDetection;
  /** What the cascade resolved the detection model to (`PiiDetectorUse`); none without a cascade. */
  readonly detector?: ResolvedDetector | undefined;
  /** What a project's detector and refusal text are bounded on at the model boundary (#1685); the system's when absent. */
  readonly clock?: Clock | undefined;
  /** Told the name of a policy whose match was longer than its declared `maxMatchLength` (never the text). */
  readonly onViolation?: ((policy: string) => void) | undefined;
}

/** A project detector's label: its name without `-pii-policy`. */
export const labelOfPolicy = (name: string): string => name.replace(/-pii-policy$/, "");

const hasRefusal = (instance: unknown): instance is PiiRefusal =>
  typeof instance === "object" &&
  instance !== null &&
  "refusal" in instance &&
  typeof instance.refusal === "function";

/** What a value the model found and no rule names becomes: masked, one-way. */
const UNKNOWN_KIND_ACTION = PiiAction.mask();

const previousOf = (previousKey: string | undefined): { readonly previousKey?: string } =>
  previousKey === undefined ? {} : { previousKey };

/** The refusal of a model call whose project detector (or refusal text) did not answer in time (#1685). */
const detectorTimedOut = (policy: string): PiiError.DetectionFailed =>
  new PiiError.DetectionFailed({
    message: `${policy}: the PII policy did not answer in time`,
    usage: [],
  });

/**
 * What a project's code answers, its errors replaced: one may quote the text it was given, and the caller of the workflow gets the
 * error. It names the policy, without the detector's message and cause.
 */
async function answerOf<TAnswer>(
  policy: string,
  work: () => TAnswer | Promise<TAnswer>,
): Promise<TAnswer> {
  try {
    return await work();
  } catch {
    throw new PiiError.DetectionFailed({ message: `${policy}: the PII policy failed`, usage: [] });
  }
}

const NO_SEARCH: PolicySearch = { findings: [], usage: [] };

function customPolicy(parts: RuntimePolicyParts, action: AnyPiiAction): RuntimePiiPolicy {
  const { meta, key, previousKey } = parts;
  const handler = parts.instance as PiiPolicyHandler;
  const label = labelOfPolicy(meta.name);
  const clock = parts.clock ?? SYSTEM_CLOCK;
  const findingOf = (match: PiiMatch): PiiFinding => ({
    ...match,
    label,
    action,
    policy: meta.name,
    key,
    ...previousOf(previousKey),
    rank: -1,
  });
  return {
    name: meta.name,
    meta,
    key,
    previousKey,
    detector: parts.detector,
    actions: new Map(),
    find: async (text, mode) => {
      const work = (): Promise<unknown> =>
        answerOf(meta.name, async () => plainMatchesOf(await handler.findMatches(text)));
      // the model boundary fails closed (#1685): a stuck detector refuses the call, no placeholder reaches a prompt
      const found =
        mode === DetectionMode.WithModel
          ? await boundedDetector(clock, policyTimeoutOf(meta), work, () =>
              detectorTimedOut(meta.name),
            )
          : await work();
      return {
        findings: checkedMatches(text, found, meta, parts.onViolation).map(findingOf),
        usage: [],
      };
    },
    findNow: (text) => {
      try {
        const found = handler.findMatches(text);
        if (Array.isArray(found))
          return checkedMatches(text, found, meta, parts.onViolation).map(findingOf);
        // an answer that comes later is not known now (`mask` waits for it): its failure is not the caller's, and no one is left to hear it
        void Promise.resolve(found).catch(() => undefined);
      } catch {
        // the caller writes a line of the log: it is told by the text it gets, never by an error
      }
      return undefined;
    },
    refusalOf: () => Promise.resolve(""),
  };
}

/** What a declarative finding is made of: the policy, its actions and its keys. */
interface DeclarativeFinding {
  readonly meta: DeclarativePiiPolicyMeta;
  readonly actions: ReadonlyMap<PiiKind, AnyPiiAction>;
  readonly key: string;
  readonly previousKey: string | undefined;
}

/** One range as a finding: a kind of no id, or one the policy names no rule for, is masked all the same. */
function declarativeFindingOf(
  range: ModelFoundRange & { readonly rank?: number },
  { meta, actions, key, previousKey }: DeclarativeFinding,
): PiiFinding {
  const { start, end, kind, written } = range;
  const rank = range.rank ?? 99;
  const keys = { policy: meta.name, key, ...previousOf(previousKey), rank, written };
  if (kind === undefined)
    return { start, end, label: UNKNOWN_KIND_LABEL, action: UNKNOWN_KIND_ACTION, ...keys };
  // a kind the policy names none of (the model's answer beyond what it was asked): masked
  return {
    start,
    end,
    kind,
    label: kind.id,
    action: actions.get(kind) ?? UNKNOWN_KIND_ACTION,
    ...keys,
  };
}

function declarativePolicy(
  parts: RuntimePolicyParts,
  meta: DeclarativePiiPolicyMeta,
): RuntimePiiPolicy {
  const { key, previousKey, instance } = parts;
  const { actions } = kindActionsOf(meta.rules);
  const formatKinds = new Set([...actions.keys()].filter((kind) => !MODEL_ONLY_KINDS.has(kind)));
  const modelKinds = [...actions.keys()].filter((kind) => MODEL_ONLY_KINDS.has(kind));
  const findingOf = (range: ModelFoundRange & { readonly rank?: number }): PiiFinding[] => [
    declarativeFindingOf(range, { meta, actions, key, previousKey }),
  ];
  const findNow = (text: string): PiiFinding[] =>
    findFormatRanges(text, formatKinds).flatMap(findingOf);
  return {
    name: meta.name,
    meta,
    key,
    previousKey,
    detector: parts.detector,
    actions,
    findNow,
    find: async (text, mode) => {
      const model = mode === DetectionMode.WithModel ? parts.detection : undefined;
      if (model === undefined || modelKinds.length === 0 || text.trim() === "")
        return { ...NO_SEARCH, findings: findNow(text) };
      const detected = await model(text, modelKinds);
      return {
        findings: [...findNow(text), ...detected.ranges.flatMap(findingOf)],
        usage: detected.usage,
      };
    },
    refusalOf: async (kind, action) => {
      if (action.refusal !== undefined) return action.refusal;
      const refusing = instance;
      if (!hasRefusal(refusing) || kind === undefined) return "";
      return boundedDetector(
        parts.clock ?? SYSTEM_CLOCK,
        DEFAULT_PII_DETECTOR_TIMEOUT,
        () => answerOf(meta.name, () => refusing.refusal(kind)),
        () => detectorTimedOut(meta.name),
      );
    },
  };
}

/** The runtime form of one policy. */
export const runtimePolicyOf = (parts: RuntimePolicyParts): RuntimePiiPolicy =>
  isCustomPolicy(parts.meta)
    ? customPolicy(parts, parts.meta.action)
    : declarativePolicy(parts, parts.meta);

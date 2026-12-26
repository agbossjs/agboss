import type { Clock } from "../infrastructure/clock.js";
import type { Class } from "../components/injection.js";
import type { KnownContexts } from "../flow/context/context-values.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import {
  detectorOf,
  mergedDetectorsOf,
  type AssembledPii,
  type PiiDetectorUse,
} from "./assembly.js";
import { NO_PII } from "./no-pii.js";
import { isCustomPolicy } from "./pii-policy.decorator.js";
import { piiPolicyMetaOf } from "./policy-checks.js";
import { observabilityMasksOf } from "./execution-mask.js";
import { policyKeysOf } from "./policy-keys.js";
import { PiiPolicySet, type PreviousPiiKeys } from "./policy-set.js";
import { runtimePolicyOf, type ModelDetection, type RuntimePiiPolicy } from "./runtime-policy.js";
import type { SensitiveShapes } from "./sensitive-shapes.js";
import type { ContextPii } from "./sensitive-values.js";
import type { ObservabilityMask } from "./observability-mask.js";

/**
 * A workflow's PII policies at run time (#120): the instances from the container with their keys
 * (each `secret` and `previousSecret` read from its process variable when the app starts — a missing one fails the
 * start, naming it), the set at each agent's and router's model, and the observability set. As a
 * child (#1150, `inChain`) it adds the policies of the workflows above it: observability masks with
 * the whole chain, the models with the chain less the workflow's and the element's excludes.
 */
export interface PiiRuntime {
  /** The policies at an agent's or a router's model (application + chain + workflow + own − excluded). */
  readonly policiesOf: (element: string) => PiiPolicySet;
  /** Logs, traces, events and the record: the application's, the chain's and the workflow's lists. */
  readonly observability: ObservabilityMask;
  /** `observability` for one execution: the values its contexts hold under `sensitive` fields are hidden too, in every text. */
  readonly observabilityOf: (contexts: KnownContexts) => ObservabilityMask;
  /**
   * What `observability` masks with — never less for an exclusion — and what a child of this
   * workflow inherits (#1150).
   */
  readonly observed: PiiPolicySet;
  /**
   * The application's, the chain's and the workflow's lists less the workflow's excludes: what a
   * model that belongs to no agent or router reads through — a reply interpreter's (#267 PR 3, a
   * channel role's) and a compaction's (#120 PR 3, shared by its readers).
   */
  readonly workflowPolicies: PiiPolicySet;
  /** The application's own list (#1713): what an embedding with no reading of its work reads through. */
  readonly applicationPolicies?: PiiPolicySet;
  /** Whether a context declares a `sensitive` field (#1713): a call that cannot read the run's refuses. */
  readonly hasSensitiveContexts?: boolean;
  /** The values of an execution's contexts marked `sensitive` (#120 AC13). */
  readonly contextValuesOf: ContextPii["contextValuesOf"];
  /** The key of the tokens of `sensitive` fields. */
  readonly fieldKey: string;
  /** The key a summarised field's digest is made under (#1689); none without an `anonymisationSecret` or a `piiSecret`. */
  readonly summaryKey: Buffer | undefined;
  /** The key `fieldKey` rotates from (`previousPiiSecret`): a token made under it is kept. */
  readonly previousFieldKey?: string | undefined;
  /**
   * Whether `fieldKey` is the instance's own (no `piiSecret`, S94): each root execution then
   * makes its field tokens with a key of its own, kept in its state (#334).
   */
  readonly isInstanceKey: boolean;
  /**
   * This workflow under the policies of the workflows above it (#1150): `inherited` added to every
   * set — its observability whole, its models less what the workflow and each element exclude.
   * Added up: a chained runtime's `inChain` adds to what it already inherits.
   */
  readonly inChain: (inherited: readonly RuntimePiiPolicy[]) => PiiRuntime;
  /** The `sensitive` fields of the workflow's DTOs, by which `observability` masks a value that lost its class. */
  readonly shapes?: SensitiveShapes | undefined;
  /** The policies the workflow declares, none inherited: what its `configHash` covers (#1150). */
  readonly declared: PiiRuntime;
  /** The policies' detection models as resolved by the cascade (#1301): what `modelVersion` hashes. */
  readonly detectors?: readonly PiiDetectorUse[] | undefined;
  /** A policy this workflow's runtime made, by its `@PiiPolicy` name; `undefined` for none. */
  readonly policyNamed: (name: string) => RuntimePiiPolicy | undefined;
}

/** What the runtime is built from: the container, the process, models and the contexts. */
export interface PiiRuntimeParts {
  readonly resolve: (cls: Class) => unknown;
  readonly processEnv: NodeJS.ProcessEnv;
  /** The model detection of a policy on its `model` model. */
  readonly detectionOf: (policy: string, model: string) => ModelDetection;
  readonly contexts: Pick<RuntimeContexts, "tenantContext" | "executionContext">;
  /**
   * The application's key (`@DatabaseStorage({ piiSecret })`, #120): tokens no policy key covers —
   * sensitive fields, a project's detectors, a policy without its own key.
   */
  readonly fieldKey: string;
  /** The key `fieldKey` rotates from (`@DatabaseStorage({ previousPiiSecret })`); none when unset. */
  readonly previousFieldKey?: string | undefined;
  /** The key a summarised field's digest is made under (#1689, `summaryKeyOf`); none without an `anonymisationSecret` or a `piiSecret`. */
  readonly summaryKey?: Buffer | undefined;
  /** The key is the instance's own (S94); absent = the application's (or a test's). */
  readonly isInstanceKey?: boolean;
  /** The `sensitive` fields of the workflow's DTOs: what an observer sees of a value is masked by them; absent = none is known. */
  readonly shapes?: SensitiveShapes | undefined;
  /** The clock the project detectors' bounds run on (#1685); the system's when absent. */
  readonly clock?: Clock;
  /** Told how many strings the observability mask gave up on (`MASK_FAILED`) in one value: never a silent loss (review 0.1.4, I-4). */
  readonly onMaskFailed?: (strings: number) => void;
  /** Told the name of a policy whose match was longer than its declared `maxMatchLength`. */
  readonly onPolicyViolation?: (policy: string) => void;
}

function runtimePoliciesOf(
  pii: AssembledPii,
  parts: PiiRuntimeParts,
): ReadonlyMap<Class, RuntimePiiPolicy> {
  return new Map(
    pii.classes.flatMap((cls) => {
      const meta = piiPolicyMetaOf(cls);
      if (meta === undefined) return [];
      const model = isCustomPolicy(meta) ? undefined : meta.model;
      const policy = runtimePolicyOf({
        meta,
        instance: parts.resolve(cls),
        clock: parts.clock,
        onViolation: parts.onPolicyViolation,
        ...policyKeysOf(meta, parts),
        ...detectorOf(pii, meta.name),
        ...(model === undefined ? {} : { detection: parts.detectionOf(meta.name, model) }),
      });
      return [[cls, policy] as const];
    }),
  );
}

/** The element of a node id: a launch's copy (`critic-agent#2`) is its agent's. */
const elementOfNode = (nodeId: string): string => nodeId.split("#")[0] ?? nodeId;

const namesOf = (classes: readonly Class[]): ReadonlySet<string> =>
  new Set(classes.map((cls) => piiPolicyMetaOf(cls)?.name ?? cls.name));

/** The keys the application's rotates from (`previousPiiSecret`): the same for tokens and every digest. */
const previousOf = (parts: PiiRuntimeParts): PreviousPiiKeys => ({
  fieldKey: parts.previousFieldKey,
  rootKey: parts.previousFieldKey,
});

/** One set of `sets`' policies, each once by name (the first kept), on the application's key. */
const unionOf = (
  parts: PiiRuntimeParts,
  ...lists: (readonly RuntimePiiPolicy[])[]
): PiiPolicySet => {
  const byName = new Map<string, RuntimePiiPolicy>();
  for (const policy of lists.flat()) if (!byName.has(policy.name)) byName.set(policy.name, policy);
  return new PiiPolicySet(
    [...byName.values()],
    parts.fieldKey,
    [],
    parts.fieldKey,
    previousOf(parts),
  );
};

/** What a runtime is made of: its own sets, and what a chain removes at its models. */
interface OwnPii {
  readonly policies: ReadonlyMap<Class, RuntimePiiPolicy>;
  readonly elementSet: (element: string) => PiiPolicySet | undefined;
  readonly observed: PiiPolicySet;
  readonly model: PiiPolicySet;
  readonly application: PiiPolicySet;
  readonly none: PiiPolicySet;
  readonly isDeclared: boolean;
  /** The names an element (or, `undefined`, the workflow) removes at its models. */
  readonly excludedAt: (element: string | undefined) => ReadonlySet<string>;
  readonly parts: PiiRuntimeParts;
  /** The workflow's own detection models as resolved by the cascade (#1301). */
  readonly detectors: readonly PiiDetectorUse[];
}

/** Each element's set under `inherited` (#708: one no list names reads the workflow's, never none). */
function elementSetsOf(
  own: OwnPii,
  inherited: readonly RuntimePiiPolicy[],
  workflowPolicies: PiiPolicySet,
): (element: string) => PiiPolicySet {
  const byElement = new Map<string, PiiPolicySet>();
  const setOf = (element: string): PiiPolicySet => {
    const base = own.elementSet(element) ?? own.elementSet(elementOfNode(element));
    if (base === undefined)
      return own.isDeclared || inherited.length > 0 ? workflowPolicies : own.none;
    if (inherited.length === 0) return base;
    const removed = own.excludedAt(elementOfNode(element));
    return unionOf(
      own.parts,
      base.policies,
      inherited.filter((policy) => !removed.has(policy.name)),
    );
  };
  return (element) => {
    const known = byElement.get(element) ?? setOf(element);
    byElement.set(element, known);
    return known;
  };
}

function runtimeOf(
  own: OwnPii,
  inherited: readonly RuntimePiiPolicy[],
  declared?: PiiRuntime,
): PiiRuntime {
  const { parts } = own;
  const { shapes, fieldKey, summaryKey, previousFieldKey } = parts;
  const removed = own.excludedAt(undefined);
  const atModels = inherited.filter((policy) => !removed.has(policy.name));
  const observed =
    inherited.length === 0 ? own.observed : unionOf(parts, own.observed.policies, inherited);
  const workflowPolicies =
    inherited.length === 0 ? own.model : unionOf(parts, own.model.policies, atModels);
  const byName = new Map([...own.policies.values()].map((policy) => [policy.name, policy]));
  const runtime: PiiRuntime = {
    policiesOf: elementSetsOf(own, inherited, workflowPolicies),
    ...observabilityMasksOf(observed, parts),
    ...{ shapes, fieldKey, summaryKey, previousFieldKey, observed, workflowPolicies },
    applicationPolicies: own.application,
    isInstanceKey: parts.isInstanceKey === true,
    inChain: (more) => runtimeOf(own, [...inherited, ...more], declared ?? runtime),
    get declared() {
      return declared ?? runtime;
    },
    detectors: mergedDetectorsOf(own.detectors, inherited),
    policyNamed: (name) => byName.get(name),
  };
  return runtime;
}

/** What a workflow's own sets are made of, from its assembly. */
function ownPiiOf(pii: AssembledPii, parts: PiiRuntimeParts): OwnPii {
  const policies = runtimePoliciesOf(pii, parts);
  const setOf = (classes: readonly Class[]): PiiPolicySet =>
    new PiiPolicySet(
      classes.flatMap((cls) => policies.get(cls) ?? []),
      parts.fieldKey,
      [],
      parts.fieldKey,
      previousOf(parts),
    );
  const sets = new Map([...pii.byElement].map(([name, classes]) => [name, setOf(classes)]));
  const workflowExcluded = namesOf(pii.excludes.workflow);
  const elementExcluded = new Map(
    [...pii.excludes.byElement].map(([name, classes]) => [
      name,
      new Set([...workflowExcluded, ...namesOf(classes)]),
    ]),
  );
  return {
    policies,
    elementSet: (element) => sets.get(element),
    observed: setOf(pii.observability),
    model: setOf(pii.model),
    application: setOf(pii.application ?? []),
    none: setOf([]),
    isDeclared: true,
    excludedAt: (element) =>
      element === undefined ? workflowExcluded : (elementExcluded.get(element) ?? workflowExcluded),
    parts,
    detectors: pii.detectors,
  };
}

/** The runtime of a workflow's policies; none listed anywhere → every set is empty. */
export function piiRuntimeOf(pii: AssembledPii | undefined, parts: PiiRuntimeParts): PiiRuntime {
  const own = ownPiiOf(pii ?? NO_PII, parts);
  return runtimeOf(pii === undefined ? { ...own, isDeclared: false } : own, []);
}

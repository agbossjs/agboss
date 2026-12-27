import { PiiError } from "../core/error-families/limit-errors.js";
import { keepingSpend } from "../finops/report-to-frame.js";
import type { UsageRecord } from "../finops/usage.js";
import { PiiActionKind, type MaskingPiiAction } from "./actions.js";
import type { PiiKind } from "./kinds.js";
import { PiiFileAction } from "./pii-policy.decorator.js";
import { maskedText, type MaskedText, type PiiFinding } from "./masking.js";
import { MASK_FAILED } from "./detector-timeout.js";
import { withoutOverlaps } from "./overlaps.js";
import { DetectionMode, type RuntimePiiPolicy } from "./runtime-policy.js";
import type { PiiTokenMap } from "./tokens.js";
import { PiiKeyPurpose, purposeDigestOf } from "./key-hierarchy.js";
import { keyRefusalOf } from "./key-refusal.js";
import type { KeySearch } from "./object-keys.js";
import { searchedBy } from "./policy-searches.js";
import { valueFindings } from "./value-findings.js";
import { hashableOf, hashedPoliciesOf, policyKeyIdsOf } from "./policy-hash.js";

/**
 * The policies in effect at one place (an agent's or a router's model, the observability layer),
 * applied together: every policy's findings, overlaps resolved (`withoutOverlaps`), then the actions.
 * Known sensitive values (the identity fields of the execution's contexts, #120 AC13) are found
 * wherever they appear.
 */

/** A value marked `sensitive` that is found by itself, wherever it appears. */
export interface SensitiveValue {
  readonly value: string;
  /** The field's name in kebab case: `<user-id:…>`. */
  readonly label: string;
  readonly action: MaskingPiiAction;
}

/** A masked text and what its model searches cost. */
export interface MaskedSearch {
  readonly masked: MaskedText;
  readonly usage: readonly UsageRecord[];
}

/** The keys a set's own keys rotate from (`previousPiiSecret`): tokens and every digest kept beside them. */
export interface PreviousPiiKeys {
  /** The root of the tokens of sensitive fields and values. */
  readonly fieldKey?: string | undefined;
  /** The root of every other digest (hash, caches). */
  readonly rootKey?: string | undefined;
}

export class PiiPolicySet {
  constructor(
    readonly policies: readonly RuntimePiiPolicy[],
    /** The root of the tokens no policy key covers: sensitive fields and values (an execution's own, #334). */
    readonly fieldKey: string,
    /** The known values found wherever they appear. */
    readonly values: readonly SensitiveValue[] = [],
    /**
     * The root every other digest of this set is keyed under (#1269): the application's key, or the
     * instance's — never an execution's own key, which its checkpoint keeps: a digest kept beside that key
     * would be an oracle for whoever reads the checkpoint.
     */
    private readonly rootKey: string = fieldKey,
    /** The keys `fieldKey` and `rootKey` rotate from (`previousPiiSecret`): none when not rotating. */
    readonly previous: PreviousPiiKeys = {},
  ) {}

  /** Whether nothing is masked here. */
  get isEmpty(): boolean {
    return this.policies.length === 0 && this.values.length === 0;
  }

  /**
   * Whether a policy has a block rule (`block`): an answer that holds such a value is
   * refused, so what streams of it waits for that check (#1006).
   */
  get blocks(): boolean {
    return this.policies.some((policy) =>
      [...policy.actions.values()].some((action) => action.kind === PiiActionKind.Block),
    );
  }

  /** The policies as hashed (`hashedPoliciesOf`). */
  private get hashedPolicies(): readonly unknown[] {
    return hashedPoliciesOf(this.policies);
  }

  /**
   * What this set masks with, as a keyed hash (#1269: an HMAC under the policy-hash key of the root, so it
   * is no oracle for its values): its policies, which token key it makes tokens with and its sensitive
   * values. A masked text kept for reuse (a file's transcription, #899 §7) is keyed by it, so it is never
   * handed to a place that masks differently.
   */
  get fingerprint(): string {
    return this.fingerprintUnder(this.fieldKey, this.rootKey);
  }

  /**
   * What `fingerprint` was under the keys being rotated out (`previousPiiSecret`): a lookup of a cached
   * transcription made before the rotation tries it after `fingerprint`. None when the set is not
   * rotating, so a lookup never repeats itself.
   */
  get previousFingerprint(): string | undefined {
    const { fieldKey, rootKey } = this.previous;
    const isPolicyRotating = this.policies.some((policy) => policy.previousKey !== undefined);
    return fieldKey === undefined && rootKey === undefined && !isPolicyRotating
      ? undefined
      : this.fingerprintUnder(fieldKey ?? this.fieldKey, rootKey ?? this.rootKey, true);
  }

  private fingerprintUnder(fieldKey: string, rootKey: string, isPrevious = false): string {
    const values = this.values.map(({ value, label, action }) => [label, value, action]);
    const tokenKey = purposeDigestOf(fieldKey, PiiKeyPurpose.KeyId, "");
    const policyKeys = policyKeyIdsOf(this.policies, isPrevious);
    const text = JSON.stringify([this.hashedPolicies, tokenKey, policyKeys, values], hashableOf);
    return purposeDigestOf(rootKey, PiiKeyPurpose.PolicyHash, text).slice(0, 32);
  }

  /**
   * What a redacted copy of a file is made for (#899 §7, #1269), as a keyed hash under the file-cache key
   * of the root: the policies (the kinds asked for, the blocked ones) and the values the redactor was told,
   * sorted — never the values it was not told, never a token key (a copy holds no token).
   */
  redactionDigestOf(sent: readonly string[]): string {
    return this.redactionDigestUnder(this.rootKey, sent);
  }

  /** `redactionDigestOf` under the root being rotated out; none when the set is not rotating. */
  previousRedactionDigestOf(sent: readonly string[]): string | undefined {
    const { rootKey } = this.previous;
    return rootKey === undefined ? undefined : this.redactionDigestUnder(rootKey, sent);
  }

  private redactionDigestUnder(rootKey: string, sent: readonly string[]): string {
    const text = JSON.stringify([this.hashedPolicies, [...sent].sort()], hashableOf);
    return purposeDigestOf(rootKey, PiiKeyPurpose.FileCache, text).slice(0, 32);
  }

  /**
   * The key a masked text is kept under in an agent's loop (its `piiMasked` channel, #120): its role
   * (`in` — what came in — or `out`) and its keyed digest under the mask-cache key of the root (#1269:
   * never a plain hash of a text that holds personal data).
   */
  maskCacheKeyOf(text: string, isIncoming: boolean): string {
    return `${isIncoming ? "in" : "out"}:${purposeDigestOf(this.rootKey, PiiKeyPurpose.MaskCache, text)}`;
  }

  /** `maskCacheKeyOf` under the root being rotated out; none when the set is not rotating. */
  previousMaskCacheKeyOf(text: string, isIncoming: boolean): string | undefined {
    const { rootKey } = this.previous;
    return rootKey === undefined
      ? undefined
      : `${isIncoming ? "in" : "out"}:${purposeDigestOf(rootKey, PiiKeyPurpose.MaskCache, text)}`;
  }

  /** The same policies with the sensitive values of one execution. */
  withValues(values: readonly SensitiveValue[]): PiiPolicySet {
    return values.length === 0
      ? this
      : new PiiPolicySet(
          this.policies,
          this.fieldKey,
          [...this.values, ...values],
          this.rootKey,
          this.previous,
        );
  }

  /**
   * The same policies making their field tokens with an execution's own key (#334): the key of a
   * root execution when the application sets none; none (an old checkpoint) keeps this set's. Only the
   * tokens change root: every other digest stays under this set's (#1269).
   */
  withFieldKey(key: string | null | undefined): PiiPolicySet {
    return key === null || key === undefined || key === this.fieldKey
      ? this
      : new PiiPolicySet(this.policies, key, this.values, this.rootKey, {
          rootKey: this.previous.rootKey,
        });
  }

  /**
   * Every policy's findings in `text`, applied; new tokens made against `known` — or, `isPlaceholder`,
   * none: a value to tokenize is its kind's placeholder (#1713, what an embedding reads).
   */
  async mask(
    text: string,
    known: PiiTokenMap,
    mode: DetectionMode,
    isPlaceholder = false,
  ): Promise<MaskedSearch> {
    // an empty text is searched by nobody: no model detector is asked, so nothing is spent
    if (text === "") return { masked: { text, tokens: {}, blocked: [] }, usage: [] };
    const found = await searchedBy(this.policies, text, mode);
    const values = valueFindings(text, this.values, this.fieldKey, this.previous.fieldKey);
    const findings = withoutOverlaps([...found.findings, ...values]);
    return { masked: maskedText(text, findings, known, isPlaceholder), usage: found.usage };
  }

  /**
   * What the formats find, applied at once (the log); a block rule shows as `<kind>`. A text that a project's detector cannot
   * tell at once (it answers with a promise, throws, breaks its own bound) is `MASK_FAILED`, never shown raw.
   */
  maskNow(text: string): string {
    if (this.isEmpty || text === "") return text;
    const found = this.policies.map((policy) => policy.findNow(text));
    if (found.includes(undefined)) return MASK_FAILED;
    const findings = [
      // Stryker disable next-line ArrayDeclaration: equivalent: found.includes(undefined) returned MASK_FAILED above, so no element is undefined
      ...found.flatMap((each) => each ?? []),
      ...valueFindings(text, this.values, this.fieldKey, this.previous.fieldKey),
    ];
    return findings.length === 0 ? text : maskedText(text, withoutOverlaps(findings), {}).text;
  }

  /**
   * What a redactor is asked to black out in a file (#899 §5): every kind the declarative policies' rules
   * name (groups expanded), whatever their action, and the execution's sensitive values. A project's own
   * detector reads text only, so it names no kind: `[pii.redacted-needs-kinds]` refuses it at start.
   */
  get redaction(): {
    readonly kinds: readonly PiiKind[];
    readonly values: readonly string[];
    /** The kinds a block rule names: a file that holds one is refused. */
    readonly blocked: readonly PiiKind[];
    /** Whether every policy with a block rule lets a model decide what an image holds (`RedactWithModel`). */
    readonly isModelChecked: boolean;
  } {
    const kinds = new Set<PiiKind>(this.policies.flatMap((policy) => [...policy.actions.keys()]));
    const blocking = this.policies.filter((policy) =>
      [...policy.actions.values()].some((action) => action.kind === PiiActionKind.Block),
    );
    return {
      kinds: [...kinds],
      values: this.values.map(({ value }) => value),
      blocked: [
        ...new Set(
          blocking.flatMap((policy) =>
            [...policy.actions].flatMap(([kind, action]) =>
              action.kind === PiiActionKind.Block ? [kind] : [],
            ),
          ),
        ),
      ],
      isModelChecked: blocking.every(
        (policy) => policy.meta.files === PiiFileAction.RedactWithModel,
      ),
    };
  }

  /**
   * The refusal for a kind a redactor found in a file, when a block rule names it: the error the boundary
   * throws (the file never goes to the model). Other kinds are blacked out, not refused.
   */
  async refusalForKind(kind: PiiKind): Promise<PiiError.Refused | undefined> {
    for (const policy of this.policies) {
      const action = policy.actions.get(kind);
      if (action?.kind === PiiActionKind.Block)
        return new PiiError.Refused({
          piiKind: kind.id,
          refusal: await policy.refusalOf(kind, action),
        });
    }
    return undefined;
  }

  /** What every policy finds in the name of an object's field: each finding refuses the call (`refusalError`). */
  async findInKey(key: string): Promise<KeySearch> {
    const search = await searchedBy(this.policies, key, DetectionMode.WithModel);
    const findings = [
      ...search.findings,
      ...valueFindings(key, this.values, this.fieldKey, this.previous.fieldKey),
    ];
    return { findings: findings.map((each) => ({ ...each, isInKey: true })), usage: search.usage };
  }

  /**
   * The refusal of the first blocked finding, as the error the boundary throws, with `usage`. When its text cannot be
   * made there is no such error: what of `usage` nobody else keeps (`unkept`, all of it by default) goes to the step.
   */
  async refusalError(
    blocked: readonly PiiFinding[],
    usage: readonly UsageRecord[],
    unkept = usage,
  ): Promise<PiiError.Refused | undefined> {
    const [finding] = blocked;
    const policy = this.policies.find(({ name }) => name === finding?.policy);
    if (finding?.isInKey === true) return keyRefusalOf(finding, usage, policy !== undefined);
    if (finding?.action.kind !== PiiActionKind.Block) return undefined;
    const { kind, action } = finding;
    const textOf = async () => (await policy?.refusalOf(kind, action)) ?? "";
    const refusal = await keepingSpend(() => unkept, textOf);
    return new PiiError.Refused({ piiKind: finding.label, refusal, usage });
  }
}

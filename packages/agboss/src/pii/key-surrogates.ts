import { isDtoOrPlainObject, likeOriginal } from "../dto/plain.js";
import type { UsageRecord } from "../finops/usage.js";
import { workTenantId } from "../flow/context/tenant-scope.js";
import { PiiActionKind } from "./actions.js";
import { FreeKeys } from "./free-keys.js";
import { PiiKeyPurpose, tenantDigestOf } from "./key-hierarchy.js";
import { ALL_KINDS } from "./kinds.js";
import { PARTLY_HIDDEN, PLACEHOLDER_FORM, TOKEN_FORM } from "./mask-forms.js";
import { maskedText, type PiiFinding } from "./masking.js";
import { freeKeysOf } from "./object-keys.js";
import { withoutOverlaps } from "./overlaps.js";
import { isCustomPolicy } from "./pii-policy.decorator.js";
import type { PiiPolicySet } from "./policy-set.js";
import { labelOfPolicy, UNKNOWN_KIND_LABEL } from "./runtime-policy.js";
import { normalisedValue, type PiiTokenMap } from "./tokens.js";

/**
 * The surrogates of object keys (spec answer r3). In the copy of the history a model reads, and in a final answer, a key a policy finds a
 * value in is replaced: by its masked form and a keyed digest of the whole key (`<email>#7f3a91ab`), or by its token when the key is
 * tokenized. One key is one surrogate within a tenant, whatever stands before it, in every request, and after a restart while its key is
 * the same; at another tenant its digest is another one, so nobody tells from two threads that they hold one value. A
 * block rule refuses. A new call with such a key is refused (`searchedKeys`, `hasSurrogateKey`): no tool runs with a surrogate.
 */

/** What a search of keys writes to: a request's own tokens, blocked findings, spend and cache. */
export interface KeySurrogateResults {
  readonly tokens: Record<string, string>;
  readonly blocked: PiiFinding[];
  readonly usage: UsageRecord[];
  readonly cached: Record<string, string>;
}

/** What a search of keys reads: the tokens and the masked texts known so far, and the names a schema declares. */
export interface KeySurrogateContext {
  readonly known?: PiiTokenMap;
  readonly cache?: Readonly<Record<string, string>>;
  readonly declared?: ReadonlySet<string>;
}

/** Where the loop's `piiMasked` keeps what a searched key is shown as: a clean one as itself. */
const PLACE = "key:";

const DIGEST_LENGTH = 8;

/** The root of a key's digest: the policy's own secret when it has one, as for its tokens, else the set's — an execution's own, kept in its checkpoint. */
function rootOf(set: PiiPolicySet, { policy: name, key }: PiiFinding): string {
  const meta = set.policies.find((policy) => policy.name === name)?.meta;
  return meta === undefined || isCustomPolicy(meta) || meta.secret === undefined
    ? set.fieldKey
    : key;
}

/** Whether the masked form alone tells the key from every other: tokens of values written the one way a token stands for. */
const isTokenAlone = (key: string, findings: readonly PiiFinding[]): boolean =>
  findings.every(({ action, label, start, end, written }) => {
    const value = key.slice(start, end);
    const isAsWritten = written === undefined && value === normalisedValue(label, value);
    return action.kind === PiiActionKind.Tokenize && isAsWritten;
  });

/** `value` with its keys as `shown` tells, at any depth; the keys that stay take their names first, so none of them changes. */
function renamed(value: unknown, shown: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => renamed(item, shown));
  if (!isDtoOrPlainObject(value)) return value;
  const names = new FreeKeys();
  const keys = Object.keys(value);
  for (const key of keys) if (!shown.has(key)) names.free(key);
  const entries = keys.map((key): [string, unknown] => {
    const surrogate = shown.get(key);
    return [surrogate === undefined ? key : names.free(surrogate), renamed(value[key], shown)];
  });
  return likeOriginal(value, Object.fromEntries(entries));
}

/** The free keys of the objects one request sends, each searched once. */
export class KeySurrogates {
  constructor(
    private readonly set: PiiPolicySet,
    private readonly results: KeySurrogateResults,
    private readonly context: KeySurrogateContext,
  ) {}

  /** A copy of `value` with a surrogate for every key that holds a value; `value` itself when none does. What a block rule found is in `blocked`. */
  async shown(value: unknown): Promise<unknown> {
    const surrogates = new Map<string, string>();
    for (const key of freeKeysOf(value, this.context.declared ?? new Set())) {
      const own = this.#held(key) ?? (await this.#searched(key));
      if (own !== key) surrogates.set(key, own);
    }
    return surrogates.size === 0 ? value : renamed(value, surrogates);
  }

  /** What an earlier search of the key gave, also under the root rotated out. */
  #held(key: string): string | undefined {
    const { cached } = this.results;
    const cache = this.context.cache ?? {};
    const digests = [
      this.set.maskCacheKeyOf(key, false),
      this.set.previousMaskCacheKeyOf(key, false),
    ];
    for (const digest of digests) {
      if (digest === undefined) continue;
      const place = `${PLACE}${digest}`;
      const held = cached[place] ?? cache[place];
      if (held !== undefined) return held;
    }
    return undefined;
  }

  async #searched(key: string): Promise<string> {
    const { tokens, blocked, usage, cached } = this.results;
    const search = await this.set.findInKey(key);
    usage.push(...search.usage);
    const digest = this.set.maskCacheKeyOf(key, false);
    const findings = withoutOverlaps(search.findings);
    const [first] = findings;
    if (first === undefined) {
      cached[`${PLACE}${digest}`] = key;
      return key;
    }
    const masked = maskedText(key, findings, { ...this.context.known, ...tokens });
    const root = rootOf(this.set, first);
    const own = tenantDigestOf(root, PiiKeyPurpose.KeySurrogate, workTenantId(), key);
    const surrogate = isTokenAlone(key, findings)
      ? masked.text
      : `${masked.text}#${own.slice(0, DIGEST_LENGTH)}`;
    blocked.push(...masked.blocked);
    Object.assign(tokens, masked.tokens);
    // a refused key is searched again: nothing of it is kept
    if (masked.blocked.length === 0) cached[`${PLACE}${digest}`] = surrogate;
    return surrogate;
  }
}

/** A token, or a placeholder with its digest next to it: a surrogate whatever its label is (another agent's policy may have made it). */
const WHOLE = new RegExp(`${TOKEN_FORM}|${PLACEHOLDER_FORM}#[0-9a-f]{8}(?![0-9a-f])`, "u");
/** What a mask leaves in place of a value: a label, or the part of the value it hides. */
const MASK = new RegExp(`${PLACEHOLDER_FORM}|${PARTLY_HIDDEN}`, "gu");
/** A placeholder and nothing else, numbered or not: a surrogate the model repeated without its digest. */
const BARE = new RegExp(`^${PLACEHOLDER_FORM}(?:#\\d+)?$`, "u");
const DIGEST = /#[0-9a-f]{8}(?![0-9a-f])/g;

/** Every label a value may be shown under by `set`: the kinds, a project's detectors, the known values. */
const labelsOf = ({ policies, values }: PiiPolicySet): ReadonlySet<string> =>
  new Set([
    ...ALL_KINDS.map(({ id }) => id),
    UNKNOWN_KIND_LABEL,
    ...policies
      .filter(({ meta }) => isCustomPolicy(meta))
      .map(({ name }) => labelOfPolicy(name).toLowerCase()),
    ...values.map(({ label }) => label.toLowerCase()),
  ]);

/** Whether a mask of `labels` stands in `key` with a digest somewhere after it: the text between them was the key's own. */
function hasMaskAndDigest(key: string, labels: ReadonlySet<string>): boolean {
  const digest = [...key.matchAll(DIGEST)].at(-1);
  if (digest === undefined) return false;
  const [mask] = [...key.slice(0, digest.index).matchAll(MASK)].filter(
    ([, label]) => label === undefined || labels.has(label),
  );
  return mask !== undefined;
}

/** Whether `key` is a placeholder of one of `labels` alone. */
function isBareMask(key: string, labels: ReadonlySet<string>): boolean {
  const known: ReadonlySet<string | undefined> = labels;
  return known.has(BARE.exec(key)?.[1]);
}

/**
 * Whether a key of `value` is, or holds, a surrogate a model read: told by its form alone, since an earlier answer of the thread or another
 * agent's may have shown it, and no cache of this loop knows that one.
 */
export function hasSurrogateKey(
  value: unknown,
  declared: ReadonlySet<string>,
  set: PiiPolicySet,
): boolean {
  const labels = labelsOf(set);
  return [...freeKeysOf(value, declared)]
    .map((key) => key.toLowerCase())
    .some((key) => WHOLE.test(key) || isBareMask(key, labels) || hasMaskAndDigest(key, labels));
}

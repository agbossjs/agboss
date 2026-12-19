import { DecisionError } from "../../core/error-families/decision-errors.js";
import type { DecisionQuestion, DecisionQuestions } from "../decisions.js";
import { featureHashesOf, setHashOf, type FeatureHashes } from "./feature-hash.js";

/** The features of a set by id; a pick by groups or tags leaves some of them out. */
export type FeatureQuestions = Readonly<Record<string, DecisionQuestion | undefined>>;

/** What `defineFeatures` takes: a catalog of features, with the group and tags they share. */
export interface FeatureSetOptions<F extends DecisionQuestions> {
  /** The group of every feature of this set (a catalog of hundreds is read by group). */
  readonly group?: string;
  /** What a step's record calls the set (not part of any version). */
  readonly name?: string;
  /** The tags of every feature of this set. */
  readonly tags?: readonly string[];
  /** The features by id: `Decision.boolean(…)`, `Decision.choice(…)`, `Decision.score(…)` — literal data only. */
  readonly features: F;
}

/** Which features of a set to ask: those of any of the groups, with any of the tags, with these ids. */
export interface FeaturePick<I extends string = string> {
  readonly groups?: readonly string[];
  readonly tags?: readonly string[];
  readonly ids?: readonly I[];
}

/** Where a feature sits in the catalog; it is not part of its version. */
export interface FeaturePlacement {
  readonly group: string | undefined;
  readonly tags: readonly string[];
}

const FEATURE_ID = /^[A-Za-z0-9_-]+$/;

const invalid = (message: string): DecisionError.InvalidRequest =>
  new DecisionError.InvalidRequest({ message: `[feature-set.invalid] ${message}` });

/**
 * A frozen catalog of decision features (#1703): a value, not a component. Ask all of it with
 * `model.decide({ state, features: set })`, or a part with `set.pick(…)`; the answers are typed from it.
 */
export class FeatureSet<F extends FeatureQuestions = DecisionQuestions> {
  /** Every feature as a question, by id. */
  readonly questions: F;
  /** Every feature's version (a content hash), by id. */
  readonly hashes: FeatureHashes;
  /** The set's version: the hash of its members; it is part of the workflow's prompt version. */
  readonly hash: string;
  /** Its name (`defineFeatures({ name })`): how a step's record calls it; a pick keeps its set's. */
  readonly name: string | undefined;
  /** The version of the whole set a pick was made from (its own `hash` for one that is no pick): what a workflow declares. */
  readonly origin: string;
  readonly #placed: ReadonlyMap<string, FeaturePlacement>;

  /** Use `defineFeatures` or `joinFeatures`. */
  constructor(
    questions: F,
    placed: ReadonlyMap<string, FeaturePlacement>,
    from: { readonly name?: string | undefined; readonly origin?: string } = {},
  ) {
    this.questions = Object.freeze({ ...questions });
    this.hashes = Object.freeze(featureHashesOf(questions));
    this.hash = setHashOf(this.hashes);
    this.name = from.name;
    this.origin = from.origin ?? this.hash;
    this.#placed = placed;
    Object.freeze(this);
  }

  /** The ids of its features, sorted. */
  get ids(): readonly string[] {
    return Object.keys(this.questions).sort();
  }

  /** The group and tags of a feature. */
  placementOf(id: string): FeaturePlacement | undefined {
    return this.#placed.get(id);
  }

  /** The features with these ids: the answers are typed by them. */
  pick<const I extends keyof F & string>(
    selection: FeaturePick<I> & { readonly ids: readonly I[] },
  ): FeatureSet<Pick<F, I>>;
  /** The features of any of the groups and with any of the tags (a pick by ids narrows them). */
  pick(selection: FeaturePick): FeatureSet<{ readonly [K in keyof F]?: F[K] }>;
  pick(selection: FeaturePick): FeatureSet<FeatureQuestions> {
    const { groups, tags, ids } = selection;
    const chosen = Object.keys(this.questions).filter((id) => {
      const placement = this.#placed.get(id);
      return (
        (ids === undefined || ids.includes(id)) &&
        (groups === undefined ||
          (placement?.group !== undefined && groups.includes(placement.group))) &&
        (tags === undefined || (placement?.tags.some((tag) => tags.includes(tag)) ?? false))
      );
    });
    return new FeatureSet(
      Object.fromEntries(chosen.map((id) => [id, this.questions[id]])),
      new Map(
        chosen.flatMap((id) => {
          const placement = this.#placed.get(id);
          return placement === undefined ? [] : [[id, placement]];
        }),
      ),
      { name: this.name, origin: this.origin },
    );
  }
}

/** A catalog of features: at least one, each id of `A-Z a-z 0-9 _ -`. Reads no environment: literal data only. */
export function defineFeatures<const F extends DecisionQuestions>(
  options: FeatureSetOptions<F>,
): FeatureSet<F> {
  const ids = Object.keys(options.features);
  if (ids.length === 0) throw invalid("a feature set needs at least one feature");
  const bad = ids.filter((id) => !FEATURE_ID.test(id));
  if (bad.length > 0)
    throw invalid(
      `feature ids are letters, digits, "_" and "-": ${bad.map((id) => JSON.stringify(id)).join(", ")}`,
    );
  const placement: FeaturePlacement = { group: options.group, tags: [...(options.tags ?? [])] };
  return new FeatureSet(options.features, new Map(ids.map((id) => [id, placement])), {
    name: options.name,
  });
}

/** The features of several sets together, by id. */
export type JoinedFeatures<S extends readonly FeatureSet[]> = S extends readonly [
  infer Head extends FeatureSet,
  ...infer Tail extends readonly FeatureSet[],
]
  ? Head["questions"] & JoinedFeatures<Tail>
  : unknown;

/** Several sets as one (a catalog split across files); an id in two of them is an error. */
export function joinFeatures<const S extends readonly FeatureSet[]>(
  ...sets: S
): FeatureSet<Extract<JoinedFeatures<S>, FeatureQuestions>>;
export function joinFeatures(...sets: readonly FeatureSet[]): FeatureSet<FeatureQuestions> {
  const entries = sets.flatMap((set) =>
    Object.entries(set.questions).map(([id, question]) => ({
      id,
      question,
      placement: set.placementOf(id),
    })),
  );
  if (entries.length === 0) throw invalid("a feature set needs at least one feature");
  const seen = new Set<string>();
  for (const { id } of entries) {
    if (seen.has(id)) throw invalid(`feature "${id}" is in two sets`);
    seen.add(id);
  }
  return new FeatureSet(
    Object.fromEntries(entries.map(({ id, question }) => [id, question])),
    new Map(
      entries.flatMap(({ id, placement }) => (placement === undefined ? [] : [[id, placement]])),
    ),
  );
}

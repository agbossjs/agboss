import { VariantRelationKind } from "../suite/variant-relation.js";
import { EvalDraftSource, type EvalDraft, type EvalDraftVariantRelation } from "./draft.js";
export { mergeVariantDrafts, parseDraftsFile, type DraftsFileRead } from "./drafts-file.js";

/**
 * `agboss eval variants` (#870 AC1, decision 107): DTO-validated paraphrases and counterfactual
 * drafts of existing cases, with only the `VariantRelation`s applicable to the suite's kind.
 * Pure: model calls and spend/token metering come from the caller (`variants-world.ts`).
 */

/** Which kind of suite is being varied. */
export type VariantSuiteKind = "workflow" | "agent" | "router";

/** One base case handed to the generator. */
export interface VariantCaseSeed {
  readonly name: string;
  readonly input: unknown;
  readonly given?: unknown;
}

/** What the generator is told of the suite and how each candidate variant is validated. */
export interface VariantWorld {
  readonly suite: string;
  readonly target: string;
  readonly suiteKind: VariantSuiteKind;
  readonly inputSchema: unknown;
  readonly allowedRelations: readonly VariantRelationKind[];
  readonly validRoutes: readonly string[];
  readonly validFinishes: readonly string[];
  readonly isInputValid: (value: unknown) => boolean;
}

/** What `generateVariantDrafts` takes. */
export interface GenerateVariantsOptions {
  readonly world: VariantWorld;
  readonly cases: readonly VariantCaseSeed[];
  readonly count?: number;
  readonly generate: (prompt: string) => Promise<string>;
  readonly spentUsd: () => number;
  readonly spentTokens: () => number;
  readonly maxSpendUsd?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly takenNames?: ReadonlySet<string>;
}

/** One candidate variant not taken, and why (never its content). */
export interface VariantRefusal {
  readonly caseName: string;
  readonly reason: string;
}

/** The variant drafts written, the candidates refused, and which limit stopped generation. */
export interface GenerateVariantsResult {
  readonly drafts: readonly EvalDraft[];
  readonly refused: readonly VariantRefusal[];
  readonly budgetExceeded?: "spend" | "tokens";
}

const DEFAULT_COUNT = 3;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The first JSON array in a model reply; none when absent or malformed. */
function arrayIn(text: string): readonly unknown[] | undefined {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(parsed) ? (parsed as readonly unknown[]) : undefined;
  } catch {
    return undefined;
  }
}

/** The prompt asking a generator model for `count` variants of `seed`. */
export function variantPromptOf(world: VariantWorld, seed: VariantCaseSeed, count: number): string {
  const routesLine =
    world.allowedRelations.includes(VariantRelationKind.ExpectedRoute) &&
    world.validRoutes.length > 0
      ? `Valid "target" values for expected-route: ${JSON.stringify(world.validRoutes)}.`
      : "";
  const finishesLine =
    world.allowedRelations.includes(VariantRelationKind.ExpectedFinish) &&
    world.validFinishes.length > 0
      ? `Valid "finish" values for expected-finish: ${JSON.stringify(world.validFinishes)}.`
      : "";
  const givenLine =
    seed.given === undefined
      ? ""
      : `World fixtures (given) of the base case:\n${JSON.stringify(seed.given)}`;
  return [
    `You write metamorphic test variants (paraphrases and counterfactuals) for eval suite "${world.suite}" (${world.suiteKind}).`,
    `Base case "${seed.name}" input:\n${JSON.stringify(seed.input)}`,
    givenLine,
    `Every variant input MUST conform to this JSON schema:\n${JSON.stringify(world.inputSchema)}`,
    `Allowed relation kinds ONLY: ${world.allowedRelations.join(", ")}. Never use "custom".`,
    routesLine,
    finishesLine,
    `Write exactly ${String(count)} variants mixing paraphrases (same-decision / same-route where allowed) and counterfactuals (where allowed).`,
    'Reply with JSON only: an array of objects {"input": <schema-valid value>, "relation": {"kind": "<allowed>", "target"?: "<route>", "finish"?: "<finish>"}, "note": "<brief reason>"}.',
  ]
    .filter((line) => line !== "")
    .join("\n\n");
}

/** Validates a named target/finish field on an expected-route or expected-finish relation. */
function namedTargetOf(
  raw: unknown,
  field: "target" | "finish",
  valid: readonly string[],
  label: string,
): string | { readonly ok: string } {
  if (typeof raw !== "string" || raw === "") return `${label} needs a ${field} name`;
  if (!valid.includes(raw)) return `${label} names an unknown ${field} "${raw}"`;
  return { ok: raw };
}

/** Validates a candidate relation against the suite's kind, routes, and finishes. */
function relationOf(raw: unknown, world: VariantWorld): EvalDraftVariantRelation | string {
  if (!isRecord(raw)) return "a relation that is not an object";
  const matched =
    typeof raw.kind === "string"
      ? world.allowedRelations.find((one) => (one as string) === raw.kind)
      : undefined;
  if (matched === undefined)
    return `relation "${String(raw.kind)}" is not applicable to a ${world.suiteKind} suite`;
  if (matched === VariantRelationKind.ExpectedRoute) {
    const target = namedTargetOf(raw.target, "target", world.validRoutes, "expected-route");
    return typeof target === "string" ? target : { kind: matched, target: target.ok };
  }
  if (matched === VariantRelationKind.ExpectedFinish) {
    const finish = namedTargetOf(raw.finish, "finish", world.validFinishes, "expected-finish");
    return typeof finish === "string" ? finish : { kind: matched, finish: finish.ok };
  }
  return { kind: matched };
}

/** One candidate item turned into a variant draft, or why it was refused. */
function draftOfItem(
  item: unknown,
  seed: VariantCaseSeed,
  world: VariantWorld,
  name: string,
): EvalDraft | string {
  if (!isRecord(item)) return "an item that is not an object";
  if (!("input" in item) || !world.isInputValid(item.input))
    return "an input the suite's schema does not accept";
  const relation = relationOf(item.relation, world);
  if (typeof relation === "string") return relation;
  const note = typeof item.note === "string" && item.note.trim() !== "" ? item.note : undefined;
  return {
    name,
    source: EvalDraftSource.Variant,
    baseCase: seed.name,
    input: item.input,
    relation,
    ...(seed.given === undefined ? {} : { given: seed.given }),
    ...(note === undefined ? {} : { note }),
    needs: [],
  };
}

/** Which budget limit was reached before calling the generator; none when room remains. */
function limitHitOf(options: GenerateVariantsOptions): "spend" | "tokens" | undefined {
  if (options.maxSpendUsd !== undefined && options.spentUsd() >= options.maxSpendUsd)
    return "spend";
  if (options.maxTokens !== undefined && options.spentTokens() >= options.maxTokens)
    return "tokens";
  return undefined;
}

/** Variant drafts for one case, updating `taken` with every accepted draft name. */
async function variantsOfCase(
  options: GenerateVariantsOptions,
  seed: VariantCaseSeed,
  count: number,
  taken: Set<string>,
): Promise<GenerateVariantsResult> {
  const hit = limitHitOf(options);
  if (hit !== undefined)
    return {
      drafts: [],
      refused: [
        {
          caseName: seed.name,
          reason: `the ${hit === "spend" ? "spend" : "token"} limit was reached before this call`,
        },
      ],
      budgetExceeded: hit,
    };
  const items = arrayIn(await options.generate(variantPromptOf(options.world, seed, count)));
  if (items === undefined)
    return {
      drafts: [],
      refused: [{ caseName: seed.name, reason: "the reply holds no JSON array" }],
    };
  const drafts: EvalDraft[] = [];
  const refused: VariantRefusal[] = [];
  let next = 1;
  for (const item of items.slice(0, count)) {
    while (taken.has(`${seed.name}-variant-${String(next)}`)) next += 1;
    const name = `${seed.name}-variant-${String(next)}`;
    const made = draftOfItem(item, seed, options.world, name);
    if (typeof made === "string") refused.push({ caseName: seed.name, reason: made });
    else {
      taken.add(name);
      next += 1;
      drafts.push(made);
    }
  }
  return { drafts, refused };
}

/** Generates DTO-validated variant drafts for every case in `options.cases`. */
export async function generateVariantDrafts(
  options: GenerateVariantsOptions,
): Promise<GenerateVariantsResult> {
  const count = options.count ?? DEFAULT_COUNT;
  const taken = new Set(options.takenNames);
  const drafts: EvalDraft[] = [];
  const refused: VariantRefusal[] = [];
  let budgetExceeded: "spend" | "tokens" | undefined;
  for (const seed of options.cases) {
    const made = await variantsOfCase(options, seed, count, taken);
    drafts.push(...made.drafts);
    refused.push(...made.refused);
    if (made.budgetExceeded !== undefined) budgetExceeded ??= made.budgetExceeded;
  }
  return { drafts, refused, ...(budgetExceeded === undefined ? {} : { budgetExceeded }) };
}

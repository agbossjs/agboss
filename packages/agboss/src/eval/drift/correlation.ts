import type { CorrelatedProvider } from "./drift-types.js";

/** One suite that regressed, and the models its agents and routers call (not its judges: #871 owns those). */
export interface RegressedSuite {
  readonly suite: string;
  readonly models: readonly { readonly provider: string; readonly model: string }[];
}

/** The fewest distinct regressed suites that make a model's drift a suspicion of its own (decision 126). */
export const MIN_CORRELATED_SUITES = 2;

/**
 * The `(provider, model)` pairs that at least two distinct regressed suites call (#866): one provider's change shows
 * in all of them at once. Sorted by provider then model, each with its suites sorted.
 */
export function correlatedProvidersOf(
  regressed: readonly RegressedSuite[],
): readonly CorrelatedProvider[] {
  const groups = new Map<string, { provider: string; model: string; suites: Set<string> }>();
  for (const one of regressed)
    for (const { provider, model } of one.models) {
      const key = JSON.stringify([provider, model]);
      const group = groups.get(key) ?? { provider, model, suites: new Set<string>() };
      group.suites.add(one.suite);
      groups.set(key, group);
    }
  return [...groups.values()]
    .filter((group) => group.suites.size >= MIN_CORRELATED_SUITES)
    .map((group) => ({
      provider: group.provider,
      model: group.model,
      suites: [...group.suites].sort(),
    }))
    .sort((a, b) =>
      a.provider === b.provider
        ? a.model.localeCompare(b.model, "en")
        : a.provider.localeCompare(b.provider, "en"),
    );
}

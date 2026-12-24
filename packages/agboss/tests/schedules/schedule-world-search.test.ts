/**
 * #1615 AC1, AC2: a seeded random search over the table of crash cases and their combinations, on both core stores: instances that
 * die or stall at every call of a fire, deployments, moves to another tenant, pauses, retention, erasures and a clock set back.
 *
 * The roots of the odd seeds have files, whose store refuses an erased tree. A failure names its seed. `WORLD_SEARCH_SEED=<seed>` runs that one alone; `WORLD_SEARCH_FROM` and `WORLD_SEARCH_TRIALS` search
 * another range (per store and kind).
 */
import { describe, expect, it } from "vitest";
import { drawsOf } from "../app/support/root-queue-search-stores.js";
import { WorldTrial, type TrialKind } from "./support/firing-world-search.js";
import { STORE_KINDS } from "./support/firing-world-stores.js";
import { toldStory } from "./support/search-story.js";

const { WORLD_SEARCH_SEED, WORLD_SEARCH_FROM, WORLD_SEARCH_TRIALS } = process.env;

function seeds(): readonly number[] {
  if (WORLD_SEARCH_SEED !== undefined) return [Number(WORLD_SEARCH_SEED)];
  const from = Number(WORLD_SEARCH_FROM ?? 1);
  return Array.from({ length: Number(WORLD_SEARCH_TRIALS ?? 100) }, (_, trial) => from + trial);
}

const KINDS: readonly TrialKind[] = ["steady", "retimed", "changing"];

for (const store of STORE_KINDS)
  describe.each(KINDS)(`#1615: a schedule that is %s, crashes at random (${store})`, (kind) => {
    it.each(seeds())("seed %i", async (seed) => {
      const trial = new WorldTrial(drawsOf(seed), kind, store, seed % 2 === 1);
      await trial.runs();

      const { problems } = trial;
      const name = `WORLD_SEARCH_SEED=${String(seed)} (${store}, ${kind})`;
      expect(problems, problems.length === 0 ? "" : toldStory(name, problems, trial.story)).toEqual(
        [],
      );
    });
  });

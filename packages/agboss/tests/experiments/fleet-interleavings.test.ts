/**
 * #1665 (review B3–B6, M5, M6): a seeded search over what may happen to the trees of an experiment in any order — queued, claimed,
 * answered at another instance, their instance crashed, their owner erased, the primary redeployed, the canary gone and back. After
 * every search: a tree ran on the build it was sent to and on no other — or on control, when its variant was aborted before it
 * began —, an erased owner left nothing, not in a shadow either, and every other tree reached its end. `FLEET_SEEDS=200` searches further than CI does.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ms, seconds } from "../../src/units/index.js";
import { seededRandom } from "./seeded-random.js";
import { FLEET_SALT, SimulatedFleet, statusOf, type FleetTree } from "./simulated-fleet.js";

const SEEDS = Number(process.env.FLEET_SEEDS ?? 8);
const MOVES = 24;

let fleet: SimulatedFleet | undefined;
afterEach(async () => {
  await fleet?.close();
  fleet = undefined;
});

const pick = <T>(random: () => number, all: readonly T[]): T | undefined =>
  all[Math.floor(random() * all.length)];

/** One move of the search, by its name. */
async function moved(on: SimulatedFleet, random: () => number): Promise<string> {
  const side = random() < 0.5 ? "primary" : "canary";
  const tree = pick(random, on.trees);
  const roll = random();
  if (roll < 0.25 || tree === undefined) {
    const { ownerId, target } = await on.enqueue();
    return `enqueue ${ownerId} for ${target === undefined ? "control" : "the canary"}`;
  }
  if (roll < 0.5)
    return `answer ${tree.ownerId} at ${side}: ${String(await on.answer(tree, side))}`;
  if (roll < 0.6) return `erase ${tree.ownerId}: ${String(await on.erase(tree))}`;
  if (roll < 0.68) {
    on.crash(side);
    return `crash ${side}`;
  }
  if (roll < 0.78) {
    await on.deploy(side);
    return `deploy ${side}`;
  }
  await on.clock.advance(ms(seconds(1) + Math.floor(random() * seconds(40))));
  return "time passes";
}

/** Both sides run, every approval is answered and time passes until no tree is left on its way. */
async function settled(on: SimulatedFleet): Promise<void> {
  await on.deploy("primary");
  await on.deploy("canary");
  for (let round = 0; round < 40; round += 1) {
    let open = 0;
    for (const tree of on.trees) {
      if (on.erasing.has(tree.ownerId)) {
        if (!(await on.erase(tree))) open += 1;
        continue;
      }
      if ((await statusOf(on, tree.executionId)) === "answered") continue;
      open += 1;
      await on.answer(tree, round % 2 === 0 ? "primary" : "canary");
    }
    const counts = await on.stores.rootQueue.countByStatus();
    if (open === 0 && counts.queued + counts.running === 0) return;
    await on.clock.advance(seconds(10));
  }
}

/** Whether a tree that ended ran where it was sent. */
async function placeFindingsOf(
  on: SimulatedFleet,
  { executionId, ownerId, target }: Pick<FleetTree, "executionId" | "ownerId" | "target">,
): Promise<string[]> {
  const { rootQueue, records } = on.stores;
  const build = (await records.builds.executionBuild("default", executionId))?.latest.buildId;
  const row = await rootQueue.findByTenantIdAndExecutionId("default", executionId);
  const isReleased = target !== undefined && row?.targetBuildId === undefined;
  const found: string[] = [];
  if (isReleased && !(await on.isAborted()))
    found.push(`${ownerId} was given back to control while its variant runs`);
  if ((build === on.canaryBuild) !== (target !== undefined && !isReleased))
    found.push(
      `${ownerId} was sent to ${target ?? "control"} and the build that took it last is ${String(build)}`,
    );
  return found;
}

/** What is wrong after a search; nothing, or each finding in words. */
async function findingsOf(on: SimulatedFleet): Promise<string[]> {
  const { rootQueue, records } = on.stores;
  const found: string[] = [];
  const isLeft = async (executionId: string): Promise<boolean> =>
    (await rootQueue.findByTenantIdAndExecutionId("default", executionId)) !== undefined ||
    (await records.findByTenantIdAndRunId("default", executionId)) !== undefined;
  for (const { executionId, ownerId, target } of on.trees) {
    if (on.erasing.has(ownerId)) {
      if (!on.erased.has(ownerId)) found.push(`the erasure of ${ownerId} never ends`);
      if (await isLeft(executionId)) found.push(`${ownerId} was erased and its root is there`);
      for (const shadow of on.shadows)
        if (shadow.sourceExecutionId === executionId && (await isLeft(shadow.executionId)))
          found.push(`${ownerId} was erased and a shadow of it is there`);
      continue;
    }
    const status = await statusOf(on, executionId);
    if (status !== "answered") found.push(`${ownerId} ended as ${String(status)}`);
    found.push(...(await placeFindingsOf(on, { executionId, ownerId, target })));
  }
  return found;
}

/** What a red search is told with: how to run it alone, what it drew its arms from, and each tree's ids. */
function replayOf(on: SimulatedFleet, seed: number, moves: readonly string[]): string {
  const trees = on.trees.map(
    ({ ownerId, threadId, executionId, target }) =>
      `  ${ownerId} ${threadId} ${executionId} -> ${target ?? "control"}`,
  );
  return [
    `alone: FLEET_SEEDS=${String(seed)} npx vitest run tests/experiments/fleet-interleavings.test.ts -t "seed ${String(seed)}$"`,
    `salt ${FLEET_SALT}, the canary's build ${on.canaryBuild}, the trees:`,
    ...trees,
    "the moves:",
    ...moves.map((move, at) => `  ${String(at + 1)}. ${move}`),
    "the findings:",
  ].join("\n");
}

describe("#1665: the trees of an experiment under any order of events", () => {
  it.each(Array.from({ length: SEEDS }, (_, seed) => seed + 1))("seed %i", async (seed) => {
    const random = seededRandom(seed);
    const on = new SimulatedFleet();
    fleet = on;
    await on.deploy("primary");
    await on.deploy("canary");
    await on.experiment();
    const moves: string[] = [];
    try {
      for (let move = 0; move < MOVES; move += 1) moves.push(await moved(on, random));
      await settled(on);
    } catch (error) {
      throw new Error(replayOf(on, seed, moves), { cause: error });
    }

    expect(await findingsOf(on), replayOf(on, seed, moves)).toEqual([]);
  });
});

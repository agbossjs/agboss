import process from "node:process";
import type { StoreSet } from "../../../src/testing/contracts/index.js";

/**
 * #1367: the stores whose contract a mutation shard needs of the conformance files; the shard's other
 * contracts take most of the run and kill none of its mutants. It is the file that leaves them out, never
 * the shard's vitest config (`testNamePattern`): vitest keeps a config's pattern as an override of the
 * one Stryker sets for each mutant's covering tests, so every mutant then ran all of the shard's tests
 * (agbossjs/mongodb#103). Every other run, and every other shard, runs the whole set.
 */
const SUBSET: Readonly<Record<string, readonly (keyof StoreSet)[]>> = {
  "pauses-stores": ["pausedExecution"],
  "pauses-records": ["pausedExecution"],
  "pauses-answers": ["pausedExecution"],
  "pauses-transitions": ["pausedExecution", "childExecutionQueue"],
  "pauses-sqlite": ["pausedExecution"],
  "rate-limits": ["rateLimit"],
  "execution-stream": ["executionStream"],
  experiments: ["experiment"],
  "experiments-runtime": ["experiment"],
  "experiments-stores": ["experiment"],
  schedules: ["schedule"],
  "schedules-stores": [
    "schedule",
    "checkpointSaver",
    "childExecutionQueue",
    "rootExecutionQueue",
    "experiment",
  ],
  "root-queue-memory-ops": ["rootExecutionQueue"],
  "root-queue-memory-variants": ["rootExecutionQueue"],
  "root-queue-workers": ["rootExecutionQueue"],
  // the experiment store: the erasure of its shadows' queued rows is asked only of a set that has one
  "root-queue-sqlite": ["rootExecutionQueue", "pausedExecution", "experiment"],
  "reflection-hotspots": ["reflectionRollup"],
  "reflection-policy": ["reflectionRollup"],
};

/** `stores` with the contracts `MUTATION_SHARD` needs, or all of them when it names no such shard. */
export function storesOfShard(
  stores: StoreSet,
  shard: string | undefined = process.env.MUTATION_SHARD,
): StoreSet {
  const keep = shard === undefined ? undefined : SUBSET[shard];
  if (keep === undefined) return stores;
  return Object.fromEntries(
    Object.entries(stores).filter(([key]) => keep.some((kept) => kept === key)),
  );
}

/** Whether `MUTATION_SHARD` names a shard that runs a subset: the file's other suites are left out too. */
export const runsSubset = (shard: string | undefined = process.env.MUTATION_SHARD): boolean =>
  shard !== undefined && shard in SUBSET;

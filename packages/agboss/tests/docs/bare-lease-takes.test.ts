/**
 * #1882: a lease store names a holder that was lost once, at the first take after it (`takenOverFrom`). Code that takes a lease from the
 * store itself, only to look, hides the loss from everyone after it. So the sources take an execution's lease through `ExecutionLeases`
 * (`hold`, `tryHold`), whose types ask why it is taken and which records the takeover. The files below may ask a store themselves.
 */
import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packages = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Every file that calls an `acquire` or a `reclaim` — or one of the two functions that make those calls (`acquiredUnlessErased`, `reclaimOf`) —, or names one as a method to be given, and why it may. */
const ALLOWED: Readonly<Record<string, string>> = {
  "agboss/src/app/execution-leases.ts":
    "the one take of an execution's lease: it records the takeover",
  "agboss/src/app/lease-retake.ts":
    "the holder's own retake above a pause fence, recorded via lossNoted",
  "agboss/src/app/lease-yield-ops.ts":
    "the holder's own take back after a yield, recorded the same way",
  "agboss/src/app/lease-erased.ts":
    "the store's call of that take, with the tree's erased mark read beside it: its one caller is `execution-leases.ts`",
  "agboss/src/app/lease-fence.ts":
    "the store's call of that take back: its one caller is `held-lease.ts`",
  "agboss/src/app/store-call-kind.ts": "names the holder's store calls, makes none",
  "agboss/src/app/store-outages.ts":
    "names the calls whose failure is an outage of the lease store, makes none",
  "agboss/src/application/experiment-watch.ts": "a rate limit's slot, no execution's lease",
  "agboss/src/application/shadow-dispatcher.ts": "a rate limit's slot, no execution's lease",
  "agboss/src/infrastructure/cluster-lease.ts":
    "a store itself: it hands on what the cluster answers",
  "agboss/src/models/calls/shadow-shed.ts": "a rate limit's slot, no execution's lease",
  "agboss/src/models/calls/shared-room.ts": "a rate limit's slot, no execution's lease",
  "agboss/src/flow/runtime/launch/branch-runner.ts": "a branch's slot, no execution's lease",
  "agboss/src/flow/runtime/launch/shared-tree-slots.ts": "a tree's slot, no execution's lease",
};

const TAKES =
  /\b(?:acquiredUnlessErased|reclaimOf)\(|\.(?:acquire|reclaim)\s*[(;,.)]|["'](?:acquire|reclaim)["']|\{[^{}]*\b(?:acquire|reclaim)\b[^{}]*\}\s*=/u;

/** The code of a source without its comments. */
const codeOf = (text: string): string =>
  text.replaceAll(/\/\*[\s\S]*?\*\//gu, "").replaceAll(/^\s*\/\/.*$/gmu, "");

describe("takes of a lease (#1882)", () => {
  it("only the listed files ask a store for one themselves", () => {
    const found = globSync("*/src/**/*.ts", { cwd: packages })
      // the published contracts and the test kit check the stores: they ask them on purpose
      .filter((file) => !file.startsWith("agboss/src/testing/"))
      .filter((file) => TAKES.test(codeOf(readFileSync(resolve(packages, file), "utf8"))))
      .sort();

    expect(found).toEqual(Object.keys(ALLOWED).sort());
  });

  it("finds a bare take however it is written", () => {
    for (const code of [
      "await leases.acquire(tenantId, id, LEASE)",
      "const take = leases.acquire.bind(leases)",
      'leases: Pick<ExecutionLeaseRepository, "acquire" | "release">',
      "const { acquire, release } = leases",
      "const lease = await acquiredUnlessErased(leases, tree, LEASE)",
    ])
      expect(TAKES.test(code), code).toBe(true);
    expect(TAKES.test("await leases.tryHold(tree, take)")).toBe(false);
  });
});

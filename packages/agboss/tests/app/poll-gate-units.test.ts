/**
 * #1492 with ADR-0043: the guard of a poll over the tree's resting run — a tree that does not rest yet is polled (nothing to
 * compare), a tree resting under versions this build cannot continue is not, and the question asked is the resume gate's.
 */
import { describe, expect, it, vi } from "vitest";
import { OwnBuild } from "../../src/app/own-build.js";
import { pollGateOf } from "../../src/app/poll-gate.js";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";
import { snapshotOf, type OfferOptions } from "../resume/offer-builds.js";
import { ResumeDecision } from "../../src/run/resume-guard.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { asFixture } from "../helpers/as-fixture.js";

const VERSIONS = { workflowVersion: "1.0.0", configHash: "hash-a" };

type Parts = Parameters<typeof pollGateOf>[0];

function gate(
  stored: { runId: string; workflowVersion: string; configHash: string } | undefined,
  current = VERSIONS,
  policy?: Parts["policy"],
) {
  const find = vi.fn(() =>
    Promise.resolve(
      stored === undefined
        ? undefined
        : {
            run: { runId: stored.runId },
            workflowVersion: stored.workflowVersion,
            configHash: stored.configHash,
          },
    ),
  );
  const parts = asFixture<Parts>({
    paused: { find },
    ownBuild: undefined,
    current,
    policy,
    rootWorkflow: "order-workflow",
  });
  return { check: pollGateOf(parts), find };
}

describe("#1492 pollGateOf", () => {
  it("asks for the thread's resting run of the pause's tenant", async () => {
    const { check, find } = gate(undefined);

    await check(pauseOf("p1"));

    expect(find).toHaveBeenCalledWith(
      { tenantId: "default", threadId: "thread-1" },
      { runId: "run-1", isAtRest: true },
    );
  });

  it("a tree that does not rest yet (no run, or another run's) is polled", async () => {
    expect(await gate(undefined).check(pauseOf("p1"))).toBe(true);
    expect(
      await gate({ runId: "another-run", workflowVersion: "9", configHash: "x" }).check(
        pauseOf("p1"),
      ),
    ).toBe(true);
  });

  it("a tree resting under the same versions is polled; under another config hash it is not, unless the project's policy says resume", async () => {
    const rested = { runId: "run-1", ...VERSIONS };
    const other = { ...VERSIONS, configHash: "hash-b" };

    expect(await gate(rested).check(pauseOf("p1"))).toBe(true);
    expect(await gate(rested, other).check(pauseOf("p1"))).toBe(false);
    expect(await gate(rested, other, () => ResumeDecision.Resume).check(pauseOf("p1"))).toBe(true);
    expect(await gate(rested, other, () => ResumeDecision.Reject).check(pauseOf("p1"))).toBe(false);
  });
});

describe("#1492 pollGateOf over a build store: the node the tree rests at is asked about", () => {
  const POINT = { workflow: "offer-workflow", nodeId: "approve-offer-external-task" };

  async function builds(options: OfferOptions) {
    const clock = new VirtualClock();
    const records = new TurnStoreRecordRepository(
      createSqliteTurnStore(":memory:", () => clock.now()),
    );
    const own = async (buildId: string, offer: OfferOptions, instanceId: string) => {
      const { snapshot, snapshotHash } = await snapshotOf(offer);
      const build = new OwnBuild({
        application: "offer-application",
        instanceId,
        buildId,
        snapshot,
        snapshotHash,
        records: records.builds,
        clock,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      });
      await build.register({});
      return build;
    };
    const first = await own("build-1", {}, "pod-1");
    await first.stamp("default", "run-1");
    return { next: await own("build-2", options, "pod-2") };
  }

  const gateOf = (ownBuild: OwnBuild) =>
    pollGateOf(
      asFixture<Parts>({
        paused: {
          find: () =>
            Promise.resolve({
              run: { runId: "run-1" },
              workflowVersion: VERSIONS.workflowVersion,
              configHash: VERSIONS.configHash,
            }),
        },
        ownBuild,
        current: VERSIONS,
        policy: undefined,
        rootWorkflow: POINT.workflow,
      }),
    );

  it("a build that cannot read what the execution rests at does not poll it; one that can, does", async () => {
    const narrower = await builds({ reasonRequired: true });
    const wider = await builds({ extraRoute: true });
    const pause = { ...pauseOf("p1"), ...POINT };

    expect(await gateOf(narrower.next)(pause)).toBe(false);
    expect(await gateOf(wider.next)(pause)).toBe(true);
  });
});

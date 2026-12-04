import { describe, expect, it } from "vitest";
import { buildCallsOf, type BuildSurface } from "../../src/application/build-calls.js";
import { asFixture } from "../helpers/as-fixture.js";
import type { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import type { BuildRef, ListedBuild, RestingRoot, StrandedQuery } from "../../src/turns/index.js";

/**
 * #1465 `app.exportLiveSnapshots` / `app.activateBuild` over a store that answers what a test says: the scan that
 * reads every resting root (its query, its pages), the counting by point, the order of the result, and the corners of
 * an activation that the real store never reaches.
 */

const root = (id: string, snapshotHash: string): RestingRoot => ({
  tenantId: "t1",
  rootExecutionId: id,
  latest: { buildId: "b", snapshotHash, buildSequence: 1 },
});

interface Fake {
  readonly queries: StrandedQuery[];
  readonly surface: BuildSurface;
}

/** Roots by page, the pending pauses each root rests at, and what `activateBuild` answers. */
function fake(options: {
  readonly pages?: readonly { items: readonly RestingRoot[]; next?: string }[];
  readonly pausesOf?: Readonly<Record<string, readonly { workflow: string; nodeId: string }[]>>;
  readonly activated?: BuildRef | undefined;
  readonly builds?: readonly ListedBuild[];
  readonly known?: number | undefined;
}): Fake {
  const queries: StrandedQuery[] = [];
  return {
    queries,
    surface: {
      build: {
        application: "shop",
        aliveSince: () => 0,
        records: {
          listSnapshots: () =>
            Promise.resolve([
              { snapshotHash: "h-b", snapshotFormatVersion: 2, payload: '{"n":"b"}' },
              { snapshotHash: "h-a", snapshotFormatVersion: 2, payload: '{"n":"a"}' },
            ]),
          listBuilds: () => Promise.resolve(options.builds ?? []),
          liveBuilds: () => Promise.resolve([]),
          strandedRoots: (query) => {
            queries.push(query);
            const index = query.after === undefined ? 0 : Number(query.after);
            return Promise.resolve(options.pages?.[index] ?? { items: [] });
          },
          buildSequenceOf: () => Promise.resolve(options.known),
          activateBuild: () => Promise.resolve(options.activated),
        },
      },
      pauses: {
        findAllByTenantIdAndRootExecutionId: (_tenant, rootId) =>
          Promise.resolve(
            asFixture<
              Awaited<ReturnType<PausedExecutionRepository["findAllByTenantIdAndRootExecutionId"]>>
            >(
              (options.pausesOf?.[rootId] ?? []).map((one) => ({
                ...one,
                status: PauseStatus.Pending,
              })),
            ),
          ),
      },
    },
  };
}

describe("exportLiveSnapshots: the scan of the resting roots", () => {
  it("asks for every resting root of the application, 500 at a time, and goes on while a page has a next", async () => {
    const at = fake({
      pages: [
        { items: [root("r1", "h-a")], next: "1" },
        { items: [root("r2", "h-a")], next: "2" },
        { items: [root("r3", "h-b")] },
      ],
      pausesOf: {
        r1: [{ workflow: "w", nodeId: "n" }],
        r2: [{ workflow: "w", nodeId: "n" }],
        r3: [{ workflow: "w", nodeId: "n" }],
      },
    });

    const exported = await buildCallsOf(at.surface).exportLiveSnapshots();

    expect(at.queries).toEqual([
      {
        application: "shop",
        liveSnapshotHashes: [""],
        highestLiveSequence: 0,
        limit: 500,
        after: undefined,
      },
      {
        application: "shop",
        liveSnapshotHashes: [""],
        highestLiveSequence: 0,
        limit: 500,
        after: "1",
      },
      {
        application: "shop",
        liveSnapshotHashes: [""],
        highestLiveSequence: 0,
        limit: 500,
        after: "2",
      },
    ]);
    expect(exported.snapshots.map((one) => [one.snapshotHash, one.resting])).toEqual([
      ["h-b", [{ workflow: "w", node: "n", count: 1 }]],
      ["h-a", [{ workflow: "w", node: "n", count: 2 }]],
    ]);
  });

  it("counts each point apart (the same node of another workflow is another point) and lists them by workflow, then node", async () => {
    const at = fake({
      pages: [{ items: [root("r1", "h-a")] }],
      pausesOf: {
        r1: [
          { workflow: "z", nodeId: "a" },
          { workflow: "a", nodeId: "b" },
          { workflow: "a", nodeId: "a" },
          { workflow: "z", nodeId: "a" },
        ],
      },
    });

    const exported = await buildCallsOf(at.surface).exportLiveSnapshots();

    expect(exported.snapshots.find((one) => one.snapshotHash === "h-a")?.resting).toEqual([
      { workflow: "a", node: "a", count: 1 },
      { workflow: "a", node: "b", count: 1 },
      { workflow: "z", node: "a", count: 2 },
    ]);
  });
});

describe("activateBuild: corners the real store does not reach", () => {
  it("a build that is none by the time it is activated is reported as none", async () => {
    const at = fake({ known: 1, activated: undefined });

    const done = await buildCallsOf(at.surface).activateBuild({ buildId: "b" });

    expect(done).toEqual({ buildId: "b", dryRun: false, isRegistered: false });
  });

  it("an activation reports the previous rank and the new one", async () => {
    const at = fake({ known: 1, activated: { buildId: "b", snapshotHash: "h", buildSequence: 4 } });

    const done = await buildCallsOf(at.surface).activateBuild({ buildId: "b" });

    expect(done).toEqual({
      buildId: "b",
      dryRun: false,
      isRegistered: true,
      previousSequence: 1,
      buildSequence: 4,
    });
  });
});

describe("the calls of an instance whose records have no build store", () => {
  it("say so in words an operator can act on", async () => {
    const calls = buildCallsOf({ build: undefined, pauses: fake({}).surface.pauses });

    await expect(calls.exportLiveSnapshots()).rejects.toThrow(
      "the records of this application are a store of its own with no build store: it has no snapshots to export and no build to activate",
    );
  });
});

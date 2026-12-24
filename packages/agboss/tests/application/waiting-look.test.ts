/**
 * #786: the look at the rows no claim of this worker takes, on a store that another application shares: it refuses nothing for
 * another pool than its own, and leaves another application's notices alone.
 */
import { describe, expect, it, vi } from "vitest";
import type { OwnBuild } from "../../src/app/own-build.js";
import { wakeRefuserOf } from "../../src/application/wake-refuser.js";
import { waitingLookOf, type WaitingSources } from "../../src/application/waiting-look.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { DemandQuery } from "../../src/infrastructure/wake-demand.js";
import {
  WakeRefusalKind,
  WakeRefusalReason,
  type WaitingKind,
  type WaitingRow,
} from "../../src/infrastructure/wake-refusals.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-01-01T12:00:00.000Z");
const TENANT = "acme";
const BUILD = { buildId: "build-own", buildSequence: 3 };

const rootOf = (executionId: string, fields: Partial<QueuedRootExecution> = {}) =>
  asFixture<QueuedRootExecution>({
    ...{ tenantId: TENANT, executionId, threadId: executionId, workflow: "desk", start: "start" },
    ...{ status: ExecutionRecordStatus.Queued, queuedAt: NOW, ...fields },
  });

/** One look over `roots` and `notices`; what was refused, by row: its reason and the build it is for. */
async function looked(roots: readonly QueuedRootExecution[], notices: readonly string[] = []) {
  const refused: Record<string, readonly unknown[]> = {};
  const queries: DemandQuery[] = [];
  const idsOf = (kind: WaitingKind): readonly string[] => {
    if (kind === WakeRefusalKind.Notice) return notices;
    return kind === WakeRefusalKind.QueuedRoot ? roots.map((one) => one.executionId) : [];
  };
  const leases = {
    findWaitingRows: (kind: WaitingKind, { query }: { readonly query: DemandQuery }) => {
      queries.push(query);
      const items = idsOf(kind).map((rowId): WaitingRow => ({
        ...{ kind, tenantId: TENANT, rowId, rootExecutionId: rowId, version: "1" },
      }));
      return Promise.resolve({ items });
    },
    sweepWakeRefusals: () => Promise.resolve(0),
    wakeVersionOf: () => Promise.resolve("1"),
    refuseWake: ({ rowId, reason, build }: { rowId: string; reason: string; build?: unknown }) => {
      refused[rowId] = [reason, build];
      return Promise.resolve(true);
    },
    isCancelRequested: () => Promise.resolve(false),
    stopOf: () => Promise.resolve(undefined),
  };
  // no root or child here names a build, so what this build may claim of others' decides nothing
  const own = asFixture<OwnBuild>({
    ...{ application: "shop", ref: BUILD, snapshot: { workflows: {} }, clock: { now: () => NOW } },
    refreshedRank: () => Promise.resolve(BUILD.buildSequence),
    records: { listBuilds: () => Promise.resolve([]) },
  });
  const unread = roots.filter((one) => one.payloadCodec === "zstd");
  const look = waitingLookOf(
    asFixture<WaitingSources>({
      infrastructure: {
        rootQueue: {
          findByTenantIdAndExecutionId: (_tenant: string, id: string) =>
            Promise.resolve(roots.find((one) => one.executionId === id)),
          codecBlocked: () => Promise.resolve({ count: unread.length, rows: unread }),
        },
        childQueue: {},
        clock: { now: () => NOW },
        payloadCodec: { knownIds: ["gzip"], unknownWait: 600_000 },
      },
      leases,
      own,
      refuser: wakeRefuserOf(leases, own, asFixture<FrameworkLog>({ warn: vi.fn() })),
      workflows: new Set(["desk"]),
      recipients: () => ["listener:mine"],
      signal: new AbortController().signal,
    }),
  );
  await look.run();
  return { refused, queries };
}

describe("#786: the look at the rows no claim of this worker takes", () => {
  it("a notice to a listener it does not know is refused for its own pool, never for another application's", async () => {
    const { refused, queries } = await looked([], ["p-1:listener:mine", "p-2:listener:theirs"]);
    expect(refused).toEqual({ "p-2:listener:theirs": [WakeRefusalReason.Unknown, BUILD] });
    for (const query of queries)
      expect(query).toEqual({ primaryBuildId: BUILD.buildId, workflows: ["desk"] });
    expect(queries).toHaveLength(3);
  });

  it("a queued root of another application's workflow, and one whose codec it lacks, are refused for its own pool", async () => {
    const { refused } = await looked([
      rootOf("theirs", { workflow: "till" }),
      rootOf("unread", { payloadCodec: "zstd" }),
      rootOf("mine", { payloadCodec: "gzip" }),
    ]);
    expect(refused).toEqual({
      theirs: [WakeRefusalReason.Unknown, BUILD],
      unread: [WakeRefusalReason.Blocked, BUILD],
    });
  });

  it("what waits on its thread behind a root it cannot read is refused with it; the one before, or on another thread, is not", async () => {
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    const { refused } = await looked([
      rootOf("before", { threadId: "t", queuedAt: at(0) }),
      rootOf("unread", { threadId: "t", queuedAt: at(1), payloadCodec: "zstd" }),
      rootOf("behind", { threadId: "t", queuedAt: at(2) }),
      rootOf("beside", { threadId: "u", queuedAt: at(2) }),
      rootOf("elsewhere", { threadId: "t", tenantId: "other", queuedAt: at(2) }),
    ]);
    expect(refused).toEqual({
      unread: [WakeRefusalReason.Blocked, BUILD],
      behind: [WakeRefusalReason.Blocked, BUILD],
    });
  });
});

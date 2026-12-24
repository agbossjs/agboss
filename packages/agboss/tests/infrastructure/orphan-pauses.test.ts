import { usd } from "../../src/units/index.js";
/**
 * #939 (#910 I13): the orphan look on its own — one page of open pauses per look, every open pause
 * visited within `ceil(open / 50)` looks, the cursor wrapping after the last page; a root that has
 * not ended, has no record here, or whose workflow is unknown is left alone; a failing end is
 * reported and the look goes on.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ORPHAN_PAGE,
  OrphanLook,
  type OrphanSources,
} from "../../src/infrastructure/orphan-pauses.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { APPROVED_BY_MANAGER, pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import type { Turn } from "../../src/turns/index.js";

const turnOf = (runId: string, status: Turn["status"], bundle = "orders-workflow"): Turn => ({
  id: `turn-${runId}`,
  runId,
  threadId: `thread-${runId}`,
  tenantId: "default",
  workflow: bundle,
  createdAt: "2026-01-05T09:00:00.000Z",
  task: "",
  replyWith: "",
  status,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "",
  modelVersion: "",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

/** `count` open pauses, each of a root of its own (`run-0` …). */
async function openPauses(count: number): Promise<InMemoryPausedExecutionRepository> {
  const pauses = new InMemoryPausedExecutionRepository();
  for (let index = 0; index < count; index += 1)
    await pauses.findOrCreateByStepKey({
      ...pauseOf(`p-${String(index)}`, `run-${String(index)}:clerk-agent:1:call-1`),
      rootExecutionId: `run-${String(index)}`,
    });
  return pauses;
}

function lookOf(
  pauses: InMemoryPausedExecutionRepository,
  status: Turn["status"],
  isClosed = true,
) {
  const visited: string[] = [];
  const report = vi.fn();
  const sources: OrphanSources = {
    pauses,
    records: {
      findByTenantIdAndRunId: (_tenant, runId) => Promise.resolve(turnOf(runId, status)),
    },
    orphans: new Map([
      [
        "orders-workflow",
        (record) => {
          visited.push(record.runId ?? "");
          return Promise.resolve(isClosed);
        },
      ],
    ]),
    report,
  };
  return { look: new OrphanLook(sources), visited, report };
}

describe("#939: the orphan look", () => {
  it("120 open pauses are all visited within 3 looks (50 per page), and the 4th wraps to the first", async () => {
    const { look, visited } = lookOf(await openPauses(120), "failed", false);

    await look.look(() => false);
    expect(visited).toHaveLength(ORPHAN_PAGE);
    await look.look(() => false);
    await look.look(() => false);
    expect(new Set(visited).size).toBe(120);

    const before = visited.length;
    await look.look(() => false);
    expect(visited.slice(before)).toHaveLength(ORPHAN_PAGE);
    expect(visited.slice(before)[0]).toBe(visited[0]);
  });

  it("one root with many open pauses is ended once per look", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    for (let index = 0; index < 30; index += 1)
      await pauses.findOrCreateByStepKey(
        pauseOf(`p-${String(index)}`, `run-1:clerk-agent:1:call-${String(index)}`),
      );
    const { look, visited } = lookOf(pauses, "answered");

    await look.look(() => false);

    expect(visited).toEqual(["run-1"]);
  });

  it.each<Turn["status"]>(["running", "queued"])(
    "a root whose record is %s is skipped",
    async (status) => {
      const { look, visited, report } = lookOf(await openPauses(3), status);

      await look.look(() => false);

      expect(visited).toEqual([]);
      expect(report).not.toHaveBeenCalled();
    },
  );

  it("a root whose record is paused is handed to the workflow's ending, which reads the cancel mark (#1152)", async () => {
    const { look, visited, report } = lookOf(await openPauses(3), "paused");

    await look.look(() => false);

    expect(visited).toHaveLength(3);
    expect(report).not.toHaveBeenCalled();
  });

  it("a root with no record, or of a workflow this instance does not build, is skipped; an ended tree nobody here can close is told", async () => {
    const pauses = await openPauses(2);
    const visited: string[] = [];
    const report = vi.fn();
    const look = new OrphanLook({
      pauses,
      records: {
        findByTenantIdAndRunId: (_tenant, runId) =>
          Promise.resolve(runId === "run-0" ? undefined : turnOf(runId, "failed", "other")),
      },
      orphans: new Map([
        [
          "orders-workflow",
          (record) => {
            visited.push(record.id);
            return Promise.resolve(true);
          },
        ],
      ]),
      report,
    });

    await look.look(() => false);

    expect(visited).toEqual([]);
    expect(report.mock.calls).toEqual([
      [expect.stringMatching(/run-1 .*pause.*workflow other/), true],
    ]);
  });

  it("a tree whose end fails is reported by its id and the others still end", async () => {
    const pauses = await openPauses(2);
    const ended: string[] = [];
    const report = vi.fn();
    const look = new OrphanLook({
      pauses,
      records: {
        findByTenantIdAndRunId: (_tenant, runId) => Promise.resolve(turnOf(runId, "failed")),
      },
      orphans: new Map([
        [
          "orders-workflow",
          (record) => {
            if (record.runId === "run-0") return Promise.reject(new Error("store down"));
            ended.push(record.runId ?? "");
            return Promise.resolve(true);
          },
        ],
      ]),
      report,
    });

    await look.look(() => false);

    expect(ended).toEqual(["run-1"]);
    expect(report).toHaveBeenCalledWith(expect.stringContaining("run-0"));
  });

  it("a stopped instance ends no more trees", async () => {
    const { look, visited } = lookOf(await openPauses(3), "failed");

    await look.look(() => true);

    expect(visited).toEqual([]);
  });
});

describe("#1892: the look at the open children", () => {
  const openOf = (count: number) => {
    const all = Array.from({ length: count }, (_, index) =>
      queuedChild(`c-${String(index)}`, { rootExecutionId: `run-${String(index)}` }),
    );
    return vi.fn((limit: number, after = "0") => {
      const next = Number(after) + limit;
      return Promise.resolve({
        items: all.slice(Number(after), next),
        ...(next < count ? { nextCursor: String(next) } : {}),
      });
    });
  };
  const childLookOf = (
    findOpen: ReturnType<typeof openOf>,
    statusOf: (runId: string) => Turn["status"] | undefined,
    close: (runId: string) => Promise<boolean> = () => Promise.resolve(true),
    bundleOf: (runId: string) => string = () => "orders-workflow",
  ) => {
    const ended: string[] = [];
    const report = vi.fn();
    const look = new OrphanLook({
      pauses: new InMemoryPausedExecutionRepository(),
      children: { findOpen },
      records: {
        findByTenantIdAndRunId: (_tenant, runId) => {
          const status = statusOf(runId);
          return Promise.resolve(
            status === undefined ? undefined : turnOf(runId, status, bundleOf(runId)),
          );
        },
      },
      orphans: new Map([
        [
          "orders-workflow",
          ({ runId }) => {
            ended.push(runId ?? "");
            return close(runId ?? "");
          },
        ],
      ]),
      report,
    });
    return { look, ended, report };
  };

  it("120 open children are visited within 3 looks, and the 4th wraps to the first", async () => {
    const findOpen = openOf(120);
    const { look, ended } = childLookOf(findOpen, () => "failed");

    for (let time = 0; time < 3; time += 1) await look.lookChildren(() => false);
    expect(new Set(ended).size).toBe(120);
    await look.lookChildren(() => false);

    expect(ended).toHaveLength(170);
    expect(ended[120]).toBe("run-0");
  });

  it("only an ended root is ended: one at work, at rest, queued or with no record is left alone", async () => {
    const states = ["running", "paused", "queued", undefined, "stopped"] as const;
    const { look, ended } = childLookOf(openOf(5), (runId) => states[Number(runId.slice(4))]);

    await look.lookChildren(() => false);

    expect(ended).toEqual(["run-4"]);
  });

  it("an ended root whose workflow is not in this application is told as one only another build can end; the look goes on", async () => {
    const { look, ended, report } = childLookOf(
      openOf(2),
      () => "failed",
      undefined,
      (runId) => (runId === "run-0" ? "other-workflow" : "orders-workflow"),
    );

    await look.lookChildren(() => false);

    expect(ended).toEqual(["run-1"]);
    expect(report.mock.calls).toEqual([
      [
        "execution run-0 ended with open children that this instance cannot remove: workflow other-workflow is not in it. Their rows stay until an application with that workflow runs on this store",
        true,
      ],
    ]);
  });

  it("an end that fails is reported and the look goes on; a stopping instance ends no more; a queue that is down is reported", async () => {
    const failing = childLookOf(
      openOf(2),
      () => "failed",
      (runId) => (runId === "run-0" ? Promise.reject(new Error("down")) : Promise.resolve(true)),
    );
    await failing.look.lookChildren(() => false);
    expect(failing.ended).toEqual(["run-0", "run-1"]);
    expect(failing.report.mock.calls).toEqual([
      ["the end of execution run-0 could not be finished: Error: down"],
    ]);

    const stopping = childLookOf(openOf(2), () => "failed");
    await stopping.look.lookChildren(() => true);
    expect(stopping.ended).toEqual([]);

    const down = openOf(0);
    down.mockRejectedValue(new Error("down"));
    const unread = childLookOf(down, () => "failed");
    await unread.look.lookChildrenSafely(() => false);
    expect(unread.report.mock.calls).toEqual([
      ["recovery could not look for orphaned children: Error: down"],
    ]);
  });
});

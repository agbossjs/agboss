/**
 * #1614, #1465 R11: a recovery and an expiry write their build on a tree only under its lease. In a rolling deployment both builds look at
 * one tree; the build that loses the lease leaves no mark, so at the next pause — whose checkpoint the other build wrote — it is asked
 * again whether it may continue, and refused when it may not.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";
import { expireRootOf } from "../../src/app/expire-root.js";
import { OwnBuild } from "../../src/app/own-build.js";
import { treesReadBy } from "../../src/app/recent-ids.js";
import { recoverRootOf } from "../../src/app/recover-root.js";
import type { AdmitRecovery, ExpiryTaking, TreeMoves } from "../../src/app/tree-moves.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import type { RestingPoint } from "../../src/resume/resume-problems.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore, type Turn } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { recordingLog } from "../helpers/log.js";
import { snapshotOf, type OfferOptions } from "./offer-builds.js";

const mocks = vi.hoisted(() => ({ restingPointOfRoot: vi.fn<() => Promise<unknown>>() }));
vi.mock("../../src/app/resting-point.js", () => ({ restingPointOfRoot: mocks.restingPointOfRoot }));
vi.mock("../../src/app/tree-origin.js", () => ({
  withTreeOrigin: (_deps: unknown, state: unknown) => Promise.resolve(state),
}));

const ROOT = "root-1";
/** The new build changed the task: it may continue what rests before it, and nothing that rests at it. */
const FIRST: RestingPoint = { workflow: "offer-workflow", node: "record-offer-action" };
const SECOND: RestingPoint = { workflow: "offer-workflow", node: "approve-offer-external-task" };
const NEW: OfferOptions = { taskName: "sign-offer-external-task" };

const RECORD = asFixture<Turn>({
  id: "turn-1",
  runId: ROOT,
  threadId: "thread-1",
  tenantId: "default",
  configVersion: "1.0.0",
  configHash: "hash-a",
});

/** The tree both builds look at: who holds its lease, and what a take did. */
interface Tree {
  isHeldByOther: boolean;
  readonly moved: string[];
}

let records: TurnStoreRecordRepository;
let clock: VirtualClock;
let tree: Tree;

async function buildOf(buildId: string, options: OfferOptions): Promise<OwnBuild> {
  const own = new OwnBuild({
    application: "offer-application",
    instanceId: `pod-${buildId}`,
    buildId,
    ...(await snapshotOf(options)),
    records: records.builds,
    clock,
    log: recordingLog().log,
  });
  await own.register({});
  return own;
}

/** The moves of one instance: a take fails while another holds the tree, else the build is admitted under the lease. */
function partsOf(ownBuild: OwnBuild, hasReadIt = false) {
  const move = async (admit: ExpiryTaking["admit"] | AdmitRecovery): Promise<void> => {
    if (tree.isHeldByOther) return;
    await admit?.(HELD);
    tree.moved.push(ownBuild.sources.buildId);
  };
  const moves = {
    endIfEnding: () => Promise.resolve(false),
    recovered: (_run: unknown, _call: unknown, admit?: AdmitRecovery) => move(admit),
    expired: (_run: unknown, _call: unknown, taking?: ExpiryTaking) => move(taking?.admit),
  };
  const versions = { workflowVersion: "1.0.0", configHash: "hash-a" };
  const deps = asFixture<AppDeps>({
    config: { name: "offer-workflow", version: "1.0.0" },
    turns: { threadOwner: () => Promise.resolve(undefined) },
  });
  if (hasReadIt) treesReadBy(deps).add(ROOT);
  return {
    deps,
    moves: asFixture<TreeMoves>(moves),
    current: versions,
    policy: undefined,
    ownBuild,
    // the durable queue never held a root of this file: recovery goes by the record
    cancel: asFixture<Parameters<typeof recoverRootOf>[0]["cancel"]>({
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
    }),
  };
}

const latest = async (): Promise<string | undefined> =>
  (await records.builds.executionBuild("default", ROOT))?.latest.buildId;

/** The lease of a take: trusted. */
const HELD = { token: 1, assertHeld: () => undefined };
const signal = new AbortController().signal;

beforeEach(() => {
  clock = new VirtualClock();
  records = new TurnStoreRecordRepository(createSqliteTurnStore(":memory:", () => clock.now()));
  tree = { isHeldByOther: false, moved: [] };
  mocks.restingPointOfRoot.mockReset().mockResolvedValue(FIRST);
});

describe.each([
  [
    "a recovery",
    (own: OwnBuild, hasReadIt?: boolean) => recoverRootOf(partsOf(own, hasReadIt))(RECORD, signal),
  ],
  [
    "an expiry",
    (own: OwnBuild, hasReadIt?: boolean) => expireRootOf(partsOf(own, hasReadIt))(RECORD, signal),
  ],
])("%s of a tree two builds look at", (_name, look) => {
  /** The old build started the tree; the new one looks at it. */
  async function deployed(): Promise<OwnBuild> {
    const old = await buildOf("build-1", {});
    await old.stamp("default", ROOT);
    return buildOf("build-2", NEW);
  }

  it("the build that loses the lease leaves no mark, and is refused at the pause the other build came to", async () => {
    const next = await deployed();
    tree.isHeldByOther = true;

    await look(next);
    const afterLoss = await latest();
    // the old build moved on to a pause the new one cannot continue, and let the tree go
    tree.isHeldByOther = false;
    mocks.restingPointOfRoot.mockResolvedValue(SECOND);
    const again = look(next);

    // the caller keeps the refusal, of a recovery and of an expiry (#786)
    await expect(again).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect(afterLoss).toBe("build-1");
    expect(await latest()).toBe("build-1");
    expect(tree.moved).toEqual([]);
  });

  it("the tree moved on between the decision and the lease: refused under it, nothing moved nor marked", async () => {
    const next = await deployed();
    mocks.restingPointOfRoot.mockResolvedValueOnce(FIRST).mockResolvedValue(SECOND);

    await expect(look(next, true)).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect(mocks.restingPointOfRoot).toHaveBeenCalledTimes(2);
    expect(await latest()).toBe("build-1");
    expect(tree.moved).toEqual([]);
  });

  it("#1878: a process that never read the tree reads where it rests under the lease only, and is refused there", async () => {
    const next = await deployed();
    mocks.restingPointOfRoot.mockResolvedValue(SECOND);
    tree.isHeldByOther = true;

    await look(next);
    expect(mocks.restingPointOfRoot).not.toHaveBeenCalled();
    tree.isHeldByOther = false;

    await expect(look(next)).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect(mocks.restingPointOfRoot).toHaveBeenCalledOnce();
    expect(await latest()).toBe("build-1");
    expect(tree.moved).toEqual([]);
  });

  it("the build that takes the lease is written on the tree", async () => {
    const next = await deployed();

    await look(next);

    expect(await latest()).toBe("build-2");
    expect(tree.moved).toEqual(["build-2"]);
  });
});

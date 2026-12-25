/**
 * #1850: a worker that stalled past its lease must not end a tree that another one moves: its record would say `failed` over
 * a payment nobody refunds. So every write that can end a run's record names the lease of its holder, or lands on a record no
 * worker has begun, or stands below with the reason why no other worker can hold the tree there. A new one with neither is red.
 */
import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { statusWritesOf } from "./status-writes.js";

const packages = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** The stores themselves: they carry out the writes that the others ask for. */
const STORES: ReadonlySet<string> = new Set([
  "agboss/src/app/dry-run-stores.ts",
  "agboss/src/infrastructure/execution-record.repository.ts",
  "agboss/src/infrastructure/sqlite/sqlite-execution-record.repository.ts",
]);

const NO_RECORD = "the run has no record yet: nothing of it can be found, taken over or begun";

/** The writes no rule covers, each with the reason why no other worker can hold the tree there. */
const REASONED: Readonly<Record<string, string>> = {
  "agboss/src/app/cancel-queued-record.ts › deps.turns.appendIfRunAbsent(ended, contextOf(command))":
    "written only when the run has no record; a worker finds it ended, and its move from `queued` is refused",
  "agboss/src/app/ended-tree-record.ts › deps.turns.appendIfRunAbsent(recordEnd)":
    "written only on a brand-new `first` pass when no record exists yet (`appendIfRunAbsent` refuses to overwrite a record begun meanwhile)",
  "agboss/src/app/enqueue-recorded.ts › turns.appendIfRunAbsent(record)":
    "the root's `queued` record, built by `queuedTurnOf` in its caller",
  "agboss/src/app/fork-thread.ts › to.turns.append(turn)":
    "a fork's private in-memory copy of the source's past turns (#1621): never written to the application's store",
  "agboss/src/eval/run/case-history.ts › deps.turns.append(await turnOf(deps, thread, past))":
    "a past turn of an evaluation's own thread: no run",
  "agboss/src/run/append-on-thread.ts › turns.append(turn, site.start, {ownerId})": NO_RECORD,
  "agboss/src/run/append-on-thread.ts › deps.turns.append(turn, undefined, {ownerId: expectedOwnerOf(writer)})":
    NO_RECORD,
  "agboss/src/run/written-turn.ts › ctx.deps.turns.append({...ctx.base, ...outcome})": NO_RECORD,
  "agboss/src/run/written-turn.ts › ctx.deps.turns.completeIfStatus(turnId, status, outcome)":
    "the rest of a run (`paused`), over a record that is not over: it ends nothing",
};

const unfenced = (): readonly string[] =>
  globSync("*/src/**/*.ts", { cwd: packages })
    // the published contracts and the test kit check the stores: they write on purpose
    .filter((file) => !file.startsWith("agboss/src/testing/") && !STORES.has(file))
    .flatMap((file) =>
      statusWritesOf(readFileSync(resolve(packages, file), "utf8"))
        .filter(({ fence }) => fence === undefined)
        .map(({ text }) => `${file} › ${text}`),
    );

describe("writes that end a run's record (#1850)", () => {
  it("each names its holder's lease, lands on a record nobody began, or has its reason here", () => {
    expect([...new Set(unfenced())].sort()).toEqual(Object.keys(REASONED).sort());
  });

  it.each([
    "deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Running, failedOutcome(error, []))",
    "deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Paused, outcome)",
    "{ const outcome = failedOutcome(error, []); deps.turns.completeIfStatus(id, Running, outcome); }",
    "deps.turns.complete(id, failedOutcome(error, []))",
    "deps.turns.completeUnderLease(id, outcome)",
    "deps.turns.completeUnlessInterrupted(id, outcome, context)",
    "deps.turns.append({ ...base, ...failedOutcome(error, []) })",
    "const write = deps.turns.completeIfStatus.bind(deps.turns)",
    'deps.turns["completeIfStatus"](id, Running, failedOutcome(error, []))',
    "const { completeIfStatus } = deps.turns",
    "const { completeIfStatus: write } = deps.turns",
  ])("finds one with neither: %s", (code) => {
    expect(statusWritesOf(code).map(({ fence }) => fence)).toEqual([undefined]);
  });

  it.each([
    ["turns.completeUnderLease(id, outcome, context, own)", "lease"],
    ["turns.completeIfStatus(id, ExecutionRecordStatus.Queued, outcome)", "queued only"],
    ["turns.completeIfStatus(id, Paused, runningOutcome([], usd(0)))", "no end"],
    [
      "{ const outcome = runningOutcome([], usd(0)); turns.completeIfStatus(id, Paused, outcome); }",
      "no end",
    ],
    ["turns.append({ runId: null, status: ExecutionRecordStatus.Written, ...versions })", "no end"],
    ["turns.complete(id, { ...record, status: ExecutionRecordStatus.Paused })", "no end"],
    // #1890: a record put back to `queued` is ended by a cancel as one that never ran: under the lease only
    ["turns.completeIfStatus(id, Running, { ...record, status: Queued })", undefined],
  ])("knows what keeps one safe: %s", (code, fence) => {
    expect(statusWritesOf(code).map((write) => write.fence)).toEqual([fence]);
  });

  it("is not misled by the same name on another thing", () => {
    expect(statusWritesOf("headers.append(a, b); url.searchParams.append(a, b)")).toEqual([]);
  });
});

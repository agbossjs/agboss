/**
 * #1286b: one real application process with `IsolatedWorker` children over a SQLite file, driven by
 * `isolated-worker-processes.test.ts`: `node --import tsx isolated-worker-process.ts <dir> <mode>`.
 * Its forks (real processes of `isolated-fork-main`) log into `<dir>/probe.log`; the process reports
 * one message over IPC (#1128): what ran where, how the execution ended, the ledger's counters, and
 * which pids were alive at the end.
 *   run       — one isolated child runs to its end.
 *   cancel    — a child holds; the execution is cancelled.
 *   pause     — a child pauses at a question in its fork; the answer is resumed.
 *   rest      — the tree is paused `AfterStep` while its child holds: the child's next step waits for the unpause.
 *   misfit    — a child pauses; the answer has a field the application accepts and the build its forks load does not.
 *   crash     — a child holds; its fork is killed (SIGKILL) and the child is taken over and finished.
 *   hang      — a child holds beside a process it started; its fork is stopped (SIGSTOP), ended with that process, and the child finished.
 *   capped    — two executions of one tenant under a cap of 1: the second child waits for the first (#1616).
 *   teardown  — a child holds; the application closes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAppWith } from "../../src/application/create-app.js";
import { ApplicationContext, InterruptMode } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { seconds } from "../../src/units/index.js";
import { report } from "../helpers/child-channel.js";
import { execute } from "../helpers/flow.js";

const [dir = "", mode = ""] = process.argv.slice(2);
const file = join(dir, "app.sqlite");
process.env.AGBOSS_SQLITE_TEST_PATH = file;
process.env.AGBOSS_ISOLATED_TEST_DIR = dir;
if (mode === "misfit") process.env.AGBOSS_ISOLATED_TEST_NOTED = "1";
// the build is read from the environment while its classes load
const { IsolatedAskRootWorkflowStart, IsolatedProcessApplication, IsolatedRunRootWorkflowStart } =
  await import("../infrastructure/sqlite/fixtures/isolated-worker.application.js");

interface Line {
  readonly phase: string;
  readonly pid: number;
  readonly instanceId?: string;
  readonly executionId?: string;
  readonly pauseId?: string;
  readonly helper?: number;
}

const lines = (): readonly Line[] => {
  const path = join(dir, "probe.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((text) => text !== "")
    .map((text) => JSON.parse(text) as Line);
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Polls `condition` until it holds; the test's own timeout bounds it. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(50);
}

/** What each budget scope's counter holds, read on a connection of its own. */
function ledger(): Record<string, number> {
  const database = new DatabaseSync(file);
  try {
    const rows = database
      .prepare("SELECT scope, SUM(spent_usd) AS spent FROM cost_ledger GROUP BY scope")
      .all() as { scope: string; spent: number }[];
    return Object.fromEntries(rows.map((row) => [row.scope, row.spent]));
  } finally {
    database.close();
  }
}

/** Whether a process holds the file's write lock. */
function isWriteLocked(): boolean {
  const database = new DatabaseSync(file, { timeout: 0 });
  try {
    database.exec("BEGIN IMMEDIATE");
    database.exec("ROLLBACK");
    return false;
  } catch {
    return true;
  } finally {
    database.close();
  }
}

/**
 * Stops `pid` (SIGSTOP) while it writes nothing: one stopped inside a transaction keeps the file's write lock, and then no process can
 * take the child from it. On a slow disk a write lasts long enough for that.
 */
async function stoppedOutsideAWrite(pid: number): Promise<void> {
  for (;;) {
    process.kill(pid, "SIGSTOP");
    if (!isWriteLocked()) return;
    process.kill(pid, "SIGCONT");
    await sleep(50);
  }
}

/** The status of each child in the queue. */
function childStatuses(): string[] {
  const database = new DatabaseSync(file);
  try {
    const rows = database.prepare("SELECT status FROM child_execution_queue").all();
    return rows.map((row) => String(row.status)).sort();
  } finally {
    database.close();
  }
}

/** Whether the pause of the one tree stands in its fence row: what the fork reads before a step. */
function isTreePaused(): boolean {
  const database = new DatabaseSync(file);
  try {
    const row = database
      .prepare(
        "SELECT COUNT(*) AS paused FROM agboss_tree_fences WHERE external_pause_mode IS NOT NULL",
      )
      .get() as { paused: number };
    return row.paused > 0;
  } finally {
    database.close();
  }
}

const item = (name: string) => ({ name, delay: 0, outcome: "ok" });
const app = await createAppWith(IsolatedProcessApplication, {
  registersBuild: true,
  processEnv: process.env,
});
const here = app.resolve(ApplicationContext).instanceId;
const startedBy = (phase: string): Line | undefined => lines().find((one) => one.phase === phase);

async function summary(extra: Record<string, unknown>): Promise<void> {
  const pids = [...new Set(lines().map((one) => one.pid))];
  // a fork ends with its child, but a loaded machine reaps it a moment after the child's last line:
  // sample `alive` once every fork is gone, bounded (one still alive after that is reported as alive)
  for (
    let wait = 0;
    wait < 200 && pids.some((pid) => pid !== process.pid && isAlive(pid));
    wait += 1
  )
    await sleep(50);
  await report({
    driver: { pid: process.pid, instanceId: here },
    lines: lines(),
    ledger: ledger(),
    alive: Object.fromEntries(pids.map((pid) => [pid, isAlive(pid)])),
    ...extra,
  });
}

if (mode === "run") {
  const out = await execute(app, IsolatedRunRootWorkflowStart, item("a"));
  await summary({ status: out.status, output: out.output, spend: out.spend.totalUsd });
} else if (mode === "cancel") {
  const call = execute(app, IsolatedRunRootWorkflowStart, item("hold"), { threadId: "t-cancel" });
  call.catch(() => undefined);
  await until(() => startedBy("start") !== undefined);
  const forkPid = startedBy("start")?.pid ?? 0;
  const cancelled = await app.cancel("t-cancel");
  const out = await call.catch((error: unknown) => ({ status: `rejected: ${String(error)}` }));
  await until(() => lines().some((one) => one.phase === "aborted"));
  await until(() => !isAlive(forkPid));
  await summary({ cancelled: cancelled.cancelled, status: out.status });
} else if (mode === "pause") {
  const paused = await execute(app, IsolatedAskRootWorkflowStart, item("a"), {
    threadId: "t-pause",
  });
  const asked = lines().find((one) => one.phase === "asked");
  await until(() => !isAlive(asked?.pid ?? 0));
  const afterPause = { status: paused.status, firstFork: asked?.pid };
  const done = await app.resume(
    {
      pauseId: asked?.pauseId ?? "",
      decision: { approved: true },
    },
    { actor: { id: "reviewer-1" } },
  );
  await summary({ ...afterPause, resumedStatus: done.status, output: done.output });
} else if (mode === "rest") {
  const call = execute(app, IsolatedAskRootWorkflowStart, item("hold"), { threadId: "t-rest" });
  await until(() => startedBy("start") !== undefined);
  const firstFork = startedBy("start")?.pid ?? 0;
  const pausing = app.pause("t-rest", { mode: InterruptMode.AfterStep });
  await until(isTreePaused);
  writeFileSync(join(dir, "release"), "");
  const rested = await call;
  await pausing;
  await until(() => !isAlive(firstFork));
  const askedAtRest = lines().filter((one) => one.phase === "asked").length;
  const gone = await app.unpause("t-rest");
  await summary({ status: rested.status, firstFork, askedAtRest, resumedStatus: gone.status });
} else if (mode === "misfit") {
  const paused = await execute(app, IsolatedAskRootWorkflowStart, item("a"), {
    threadId: "t-misfit",
  });
  const asked = lines().find((one) => one.phase === "asked");
  await until(() => !isAlive(asked?.pid ?? 0));
  // from here on a fork loads the older build
  delete process.env.AGBOSS_ISOLATED_TEST_NOTED;
  const rested = await app.resume(
    { pauseId: asked?.pauseId ?? "", decision: { approved: true, note: "only 5" } },
    { actor: { id: "reviewer-1" } },
  );
  const pause = await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndPauseId("default", asked?.pauseId ?? "");
  const cancelled = await app.cancel("t-misfit");
  await summary({
    status: paused.status,
    resumedStatus: rested.status,
    isHeld: (await app.listHeld({})).items.length > 0,
    answer: pause?.status,
    cancelled: cancelled.cancelled,
  });
} else if (mode === "hang") {
  const call = execute(app, IsolatedRunRootWorkflowStart, item("helper"), { threadId: "t-hang" });
  call.catch(() => undefined);
  await until(() => startedBy("helper") !== undefined);
  const { pid: stopped = 0, helper = 0 } = startedBy("helper") ?? {};
  await stoppedOutsideAWrite(stopped);
  writeFileSync(join(dir, "release"), "");
  await until(() => !isAlive(stopped) && !isAlive(helper));
  const out = await call;
  // the second process ends in order; what its own step left behind is this test's to end
  const left = lines().flatMap((line) => (line.helper === undefined ? [] : [line.helper]));
  for (const pid of left) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  await summary({ status: out.status, output: out.output, stopped });
} else if (mode === "capped") {
  const calls = ["t-1", "t-2"].map((threadId) =>
    execute(app, IsolatedRunRootWorkflowStart, item("hold"), { threadId }),
  );
  // the first child holds in its fork; the second is held in the queue, or is in a fork of its own beside it
  await until(() => startedBy("start") !== undefined && childStatuses().length === 2);
  const statuses = childStatuses();
  writeFileSync(join(dir, "release"), "");
  const outs = await Promise.all(calls);
  await summary({ status: outs.map((out) => out.status).join(), childStatuses: statuses });
} else if (mode === "crash") {
  const call = execute(app, IsolatedRunRootWorkflowStart, item("hold"), { threadId: "t-crash" });
  call.catch(() => undefined);
  await until(() => startedBy("start") !== undefined);
  const killed = startedBy("start")?.pid ?? 0;
  process.kill(killed, "SIGKILL");
  writeFileSync(join(dir, "release"), "");
  const out = await call;
  await summary({ killed, status: out.status, output: out.output });
} else {
  const call = execute(app, IsolatedRunRootWorkflowStart, item("hold"), { threadId: "t-stop" });
  call.catch(() => undefined);
  await until(() => startedBy("start") !== undefined);
  const forkPid = startedBy("start")?.pid ?? 0;
  await app.close({ timeout: seconds(5) });
  // the fork is ended at the stop's deadline (SIGKILL): gone within a moment of close() returning
  for (let wait = 0; wait < 100 && isAlive(forkPid); wait += 1) await sleep(50);
  await summary({ forkPid, forkAliveAfterClose: isAlive(forkPid) });
}
await app.close().catch(() => undefined);
process.exit(0);

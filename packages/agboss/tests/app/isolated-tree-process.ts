/**
 * #1616 L5: one real application process with trees of `IsolatedWorker` children under a cap of 1, driven by
 * `isolated-worker-trees.test.ts`: `node --import tsx isolated-tree-process.ts <dir> <mode>`. It reports one message over IPC.
 *   nested   — a child's child's child runs to its end.
 *   several  — a child waits for three children at once.
 *   slots    — the nested tree on an instance of two step slots, with no cap.
 *   chains   — two trees of three depths at once, each child working before and after its own child, on two step slots.
 *   branches — a child whose one branch works while the other waits for a child, on two step slots.
 *   crash    — the process of a child that waits for its child is killed; the tree goes on in a new one.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { IsolatedSlotsApplication } from "../infrastructure/sqlite/fixtures/isolated-slots.application.js";
import { createAppWith } from "../../src/application/create-app.js";
import type { Class } from "../../src/components/injection.js";
import { report } from "../helpers/child-channel.js";
import { execute } from "../helpers/flow.js";
import {
  IsolatedBranchesRootWorkflowStart,
  IsolatedChainRootWorkflowStart,
  IsolatedWorkApplication,
} from "../infrastructure/sqlite/fixtures/isolated-work.application.js";
import {
  IsolatedNestedRootWorkflowStart,
  IsolatedSeveralRootWorkflowStart,
  IsolatedTreesApplication,
} from "../infrastructure/sqlite/fixtures/isolated-trees.application.js";

const [dir = "", mode = ""] = process.argv.slice(2);
const file = join(dir, "app.sqlite");
process.env.AGBOSS_SQLITE_TEST_PATH = file;
process.env.AGBOSS_ISOLATED_TEST_DIR = dir;
if (mode === "chains") process.env.AGBOSS_ISOLATED_TEST_HOLD = "1";

interface Line {
  readonly phase: string;
  readonly pid: number;
  readonly name: string;
}

const lines = (): readonly Line[] => {
  const path = join(dir, "probe.log");
  if (!existsSync(path)) return [];
  const texts = readFileSync(path, "utf8").split("\n");
  return texts.filter((text) => text !== "").map((text) => JSON.parse(text) as Line);
};

/** The children's rows by depth: `2 running waiting`, the parent first. */
function rows(): string[] {
  const database = new DatabaseSync(file);
  try {
    const found = database
      .prepare("SELECT depth, status, is_waiting FROM child_execution_queue ORDER BY depth")
      .all();
    return found.map(
      (row) =>
        `${String(row.depth)} ${String(row.status)}${row.is_waiting === 1 ? " waiting" : ""}`,
    );
  } finally {
    database.close();
  }
}

/** Polls `condition` until it holds; the test's own timeout bounds it. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(50);
}

const item = (name: string) => ({ name, delay: 0, outcome: "ok" });
const APPLICATIONS: Readonly<Record<string, Class>> = {
  slots: IsolatedSlotsApplication,
  chains: IsolatedWorkApplication,
  branches: IsolatedWorkApplication,
};
const application = APPLICATIONS[mode] ?? IsolatedTreesApplication;
const app = await createAppWith(application, { registersBuild: true, processEnv: process.env });

if (mode === "nested" || mode === "slots") {
  const out = await execute(app, IsolatedNestedRootWorkflowStart, item("a"));
  await report({ status: out.status, lines: lines() });
} else if (mode === "chains") {
  const run = (name: string) => execute(app, IsolatedChainRootWorkflowStart, item(name));
  const call = Promise.all([run("a"), run("b")]);
  const started = () => lines().filter((line) => line.phase === "work-start").length;
  // both are at work before either may end
  await Promise.race([call, until(() => started() >= 2)]);
  writeFileSync(join(dir, "release"), "");
  const [one, other] = await call;
  await report({ status: `${one.status} ${other.status}`, lines: lines() });
} else if (mode === "branches") {
  const call = execute(app, IsolatedBranchesRootWorkflowStart, item("hold"));
  const started = () => lines().filter((line) => line.phase === "start").length;
  // both are at work before either may end
  await Promise.race([call, until(() => started() === 2)]);
  writeFileSync(join(dir, "release"), "");
  const out = await call;
  await report({ status: out.status, lines: lines() });
} else if (mode === "several") {
  const out = await execute(app, IsolatedSeveralRootWorkflowStart, ["a", "b", "c"].map(item));
  await report({ status: out.status, lines: lines() });
} else {
  const call = execute(app, IsolatedNestedRootWorkflowStart, item("hold"), { threadId: "t-crash" });
  call.catch(() => undefined);
  await until(() => lines().some((line) => line.phase === "start"));
  const before = rows();
  // the second `middle` is the child whose child holds now
  const killed = lines().filter((line) => line.phase === "middle")[1]?.pid ?? 0;
  process.kill(killed, "SIGKILL");
  writeFileSync(join(dir, "release"), "");
  const out = await call;
  await report({ status: out.status, lines: lines(), before, killed });
}
await app.close().catch(() => undefined);
process.exit(0);

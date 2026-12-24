/**
 * #1286: one real application process with a tree of `IsolatedWorker` children, driven by `isolated-worker-trees.test.ts`:
 * `node --import tsx isolated-tree-process.ts <dir> <mode>`. It reports one message over IPC.
 *   nested   — a child's child's child runs to its end.
 *   crash    — the process of a child that waits for its child is killed; the tree goes on in a new one.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAppWith } from "../../src/application/create-app.js";
import { report } from "../helpers/child-channel.js";
import { execute } from "../helpers/flow.js";
import {
  IsolatedNestedRootWorkflowStart,
  IsolatedTreesApplication,
} from "../infrastructure/sqlite/fixtures/isolated-trees.application.js";

const [dir = "", mode = ""] = process.argv.slice(2);
process.env.AGBOSS_SQLITE_TEST_PATH = join(dir, "app.sqlite");
process.env.AGBOSS_ISOLATED_TEST_DIR = dir;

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

/** Polls `condition` until it holds; the test's own timeout bounds it. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(50);
}

const item = (name: string) => ({ name, delay: 0, outcome: "ok" });
const app = await createAppWith(IsolatedTreesApplication, {
  registersBuild: true,
  processEnv: process.env,
});

if (mode === "nested") {
  const out = await execute(app, IsolatedNestedRootWorkflowStart, item("a"));
  await report({ status: out.status, lines: lines() });
} else {
  const call = execute(app, IsolatedNestedRootWorkflowStart, item("hold"), { threadId: "t-crash" });
  call.catch(() => undefined);
  await until(() => lines().some((line) => line.phase === "start"));
  // the second `middle` is the child whose child holds now
  const killed = lines().filter((line) => line.phase === "middle")[1]?.pid ?? 0;
  process.kill(killed, "SIGKILL");
  writeFileSync(join(dir, "release"), "");
  const out = await call;
  await report({ status: out.status, lines: lines(), killed });
}
await app.close().catch(() => undefined);
process.exit(0);

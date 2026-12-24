/**
 * #1616: one real application process whose isolated child has a branch that waits for a child, driven by `isolated-worker-siblings.test.ts`:
 * `node --import tsx isolated-sibling-process.ts <dir> <mode>`. It reports one message over IPC.
 *   sibling — four step slots: the other branch's second step is due while the child still holds.
 *   between — one step slot: one step ends, the next stands behind it, and what the process says of its wait's end reaches the supervisor
 *             only once the child has begun in the slot it left.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { report } from "../helpers/child-channel.js";
import { execute } from "../helpers/flow.js";

const [dir = "", mode = ""] = process.argv.slice(2);
process.env.AGBOSS_SQLITE_TEST_PATH = join(dir, "app.sqlite");
process.env.AGBOSS_ISOLATED_TEST_DIR = dir;
process.env.AGBOSS_TEST_STEPS = mode === "between" ? "1" : "4";

// after the environment: the application reads its cap when it is declared
const { builtApplicationOf } = await import("../../src/application/create-app.js");
const { launchFork } = await import("../../src/app/remote/isolated-fork.js");
const {
  IsolatedSiblingsApplication,
  IsolatedSiblingRootWorkflowStart,
  IsolatedBetweenRootWorkflowStart,
} = await import("../infrastructure/sqlite/fixtures/isolated-siblings.application.js");

const phases = (): readonly string[] => {
  const path = join(dir, "probe.log");
  if (!existsSync(path)) return [];
  const texts = readFileSync(path, "utf8").split("\n");
  return texts
    .filter((text) => text !== "")
    .map((text) => (JSON.parse(text) as { phase: string }).phase);
};
/** Polls `condition` until it holds; the test's own timeout bounds it. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(20);
}
const release = (): void => {
  writeFileSync(join(dir, "release"), "");
};
const hasBegun = (): boolean => phases().includes("start");

const { app } = await builtApplicationOf(
  IsolatedSiblingsApplication,
  {},
  {
    registersBuild: true,
    isolatedLauncher: (spec, listener) =>
      launchFork(spec, {
        onClaimed: (id) => {
          listener.onClaimed(id);
        },
        onEnded: () => {
          listener.onEnded();
        },
        onAnswer: () => {
          listener.onAnswer();
        },
        onWaiting: (isWaiting, wait) => {
          if (isWaiting || mode !== "between") listener.onWaiting(isWaiting, wait);
          else
            void until(hasBegun).then(() => {
              listener.onWaiting(false, wait);
            });
        },
      }),
  },
);

const start =
  mode === "between" ? IsolatedBetweenRootWorkflowStart : IsolatedSiblingRootWorkflowStart;
const call = execute(app, start, { name: "hold", delay: 1000, outcome: "ok" });
if (mode === "sibling")
  await Promise.race([call, until(() => phases().includes("second") && hasBegun())]);
else await Promise.race([call, until(hasBegun)]);
release();
const out = await call;
await report({ status: out.status, phases: phases() });
await app.close().catch(() => undefined);
process.exit(0);

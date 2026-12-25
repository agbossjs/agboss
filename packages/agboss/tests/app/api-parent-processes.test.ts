/**
 * #1897: an `Api` instance, a worker that is killed and a healthy worker, each a real process over one SQLite file
 * (`api-parent-process.ts`). The child of the killed worker is finished by the healthy one, and none of it runs in the parent's process.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startNode, type NodeChild } from "../helpers/process.js";

const SCRIPT = fileURLToPath(new URL("./api-parent-process.ts", import.meta.url));
let dir = "";
const started: NodeChild[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "api-parent-"));
});
afterEach(async () => {
  for (const child of started) child.process.kill("SIGKILL");
  await Promise.allSettled(started.map((child) => child.exited));
  started.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

const says =
  (field: string) =>
  (message: unknown): boolean =>
    typeof message === "object" && message !== null && field in message;

async function ready(part: string): Promise<NodeChild> {
  const child = startNode(["--import", "tsx", SCRIPT, join(dir, "app.sqlite"), part]);
  started.push(child);
  await child.waitFor(says("ready"), 60_000);
  return child;
}

it("the worker is killed: a healthy one finishes the child, and the parent's process runs none of it", async () => {
  const lost = await ready("lost");
  const parent = await ready("parent");
  parent.send("go");
  await lost.waitFor(says("atWork"), 60_000);
  lost.process.kill("SIGKILL");
  await lost.exited;

  const healthy = await ready("healthy");
  // the dead worker's lease runs out first (30 s)
  expect(await parent.waitFor(says("status"), 120_000)).toEqual({
    status: "finished",
    finish: "handling-workflow-finish",
    ran: [],
  });
  healthy.send("stop");
  expect(await healthy.waitFor(says("ran"), 60_000)).toEqual({ ran: ["long", "done", "after"] });
}, 300_000);

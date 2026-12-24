/**
 * #1617 AC1: the stop of a real process by a real signal, with no handle open but the adapter's own — a webhook answered `200`
 * has its work finished and `app.close` run before the process is gone, and a drain its deadline cut says so by its exit code.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startNode } from "../helpers/process.js";

const SCRIPT = fileURLToPath(new URL("./fixtures/stop-process.ts", import.meta.url));

interface Ended {
  readonly events: readonly string[];
  readonly code: number;
  readonly logged: readonly string[];
}
const isEnd = (message: unknown): message is Ended =>
  typeof message === "object" && message !== null && "events" in message;
const portOf = (message: unknown): number => (message as { readonly port: number }).port;

/** What the process said as it exited, once a webhook was answered and it got `SIGTERM`. */
async function stopped(mode: string, drainMs: number): Promise<Ended> {
  const child = startNode(["--import", "tsx", SCRIPT, mode, String(drainMs)]);
  const port = portOf(await child.waitFor((message) => !isEnd(message)));
  const answer = await fetch(`http://127.0.0.1:${String(port)}/w`, { method: "POST", body: "x" });
  await answer.text();
  expect(answer.status).toBe(200);
  child.process.kill("SIGTERM");
  const run = await child.exited;
  expect([run.signal, run.stderr]).toEqual([null, ""]);
  const end = child.messages().find(isEnd);
  if (end === undefined) throw new Error("the process said nothing as it exited");
  return end;
}

const WHOLE = ["turn finished", "app.close began", "app.close ended"];

describe("#1617 AC1: a process stopped by SIGTERM", () => {
  it.each(["work", "pre-stop"])(
    "%s: finishes the turn of a webhook it answered 200, then app.close, then exits 0",
    async (mode) => {
      expect(await stopped(mode, 10_000)).toEqual({ events: WHOLE, code: 0, logged: [] });
    },
    30_000,
  );

  it("a settled() that never resolves is left at the deadline: app.close runs whole, and the exit says the drain was cut short", async () => {
    // the turn itself ends within the deadline: only the hook does not
    expect(await stopped("never", 1000)).toEqual({
      events: WHOLE,
      code: 1,
      logged: ["http.drain-cut-short"],
    });
  }, 30_000);

  it("handler.drain() alone keeps the process alive until it is over", async () => {
    const child = startNode(["--import", "tsx", SCRIPT, "handler-drain", "10000"]);
    await child.exited;
    expect(child.messages().find(isEnd)?.events).toEqual(["turn finished", "drained"]);
  }, 30_000);
});

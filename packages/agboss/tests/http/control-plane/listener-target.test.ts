/**
 * #1626 (review r2, F9, F11): a request target that is no plain path is refused before anything else, and no answer is kept
 * by a cache.
 */
import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeApp, get, serve, TOKENS, type FakeApp, type Served } from "./listener-fixture.js";

let fake: FakeApp;
let served: Served;
let told: unknown[];
beforeEach(async () => {
  fake = fakeApp();
  told = [];
  served = await serve(fake, { onError: (error) => told.push(error) });
  fake.lines.length = 0; // the start's warnings
});
afterEach(async () => {
  await served.stop();
});

/** The answer to a request line sent as it is: `fetch` would normalise its target. */
const raw = (target: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(Number(new URL(served.origin).port), "127.0.0.1", () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKENS.viewer}\r\nConnection: close\r\n\r\n`,
      );
    });
    let answer = "";
    socket.on("data", (chunk) => (answer += chunk.toString()));
    socket.on("error", reject);
    socket.on("close", () => {
      resolve(answer);
    });
  });

describe("#1626: the request target", () => {
  it.each([
    "//",
    "//host/x/../control/v1/health",
    "/x/../control/v1/health",
    "/control/v1/%2e%2e/v1/health",
    "/control\\v1/health",
    "http://127.0.0.1/control/v1/health",
    "*",
  ])("%s is 400: nothing runs, and a stranger writes no error line", async (target) => {
    const answer = await raw(target);
    expect(answer).toMatch(/^HTTP\/1\.1 400 /u);
    expect(answer).toContain("control.target-invalid");
    expect([fake.calls, fake.lines, told]).toEqual([[], [], []]);
  });

  it("takes a plain path, with its percent-encoding and its query", async () => {
    expect(await raw("/control/v1/health?probe=liveness")).toMatch(/^HTTP\/1\.1 200 /u);
    expect(await raw("/control/v1/health//")).toMatch(/^HTTP\/1\.1 404 /u);
    expect(await raw("/control/v1/threads/a%2Fb/history")).toMatch(/^HTTP\/1\.1 200 /u);
    expect(fake.calls.at(-1)?.args[0]).toBe("a/b");
    expect(await raw("/elsewhere")).toMatch(/^HTTP\/1\.1 404 /u);
  });
});

describe("#1626: the answers", () => {
  it("are not kept by a cache: they hold what only this caller may read", async () => {
    const statuses: number[] = [];
    for (const [path, token] of [
      ["/control/v1/pauses", TOKENS.viewer],
      ["/control/v1/pauses", undefined],
      ["/control/v1/none", TOKENS.viewer],
    ] as const) {
      const answer = await get(served, path, token);
      statuses.push(answer.status);
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    expect(statuses).toEqual([200, 401, 404]);
  });

  it("refuses an afterSequence that is no whole number", async () => {
    const answer = await get(
      served,
      "/control/v1/executions/e1/stream?afterSequence=x",
      TOKENS.viewer,
    );
    expect([answer.status, answer.body.error?.code]).toEqual([400, "control.query-invalid"]);
  });
});

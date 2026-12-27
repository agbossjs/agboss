/**
 * Unit tests for surviving mutants in `src/operator/remote-client.ts` and `src/operator/remote-outcome.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { CliError } from "../../src/cli/errors.js";
import { RemoteClient } from "../../src/operator/remote-client.js";
import {
  commandOf,
  outcomeUnknown,
  streamBroken,
  unreachable,
  wasNeverSent,
} from "../../src/operator/remote-outcome.js";

const TARGET = { base: "https://agents.example/control/v1", token: "tok", flags: [] as const };

const cliErrorOf = async (fn: () => Promise<unknown>): Promise<CliError> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected CliError");
};

const streamOf = (chunks: readonly Uint8Array[], failWith?: Error): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (failWith !== undefined) controller.error(failWith);
      else controller.close();
    },
  });

describe("RemoteClient", () => {
  it("refuses empty, dot, and dot-dot path segments with remote.request-invalid", async () => {
    const fetchWith = vi.fn<typeof fetch>();
    const client = new RemoteClient(TARGET, fetchWith);
    for (const path of ["/erase/", "/erase/.", "/erase/.."]) {
      const err = await cliErrorOf(() => client.call({ method: "GET", path }));
      expect([err.kind, err.code, err.message]).toEqual([
        "usage",
        "remote.request-invalid",
        'an empty id, "." or ".." has no address on the control plane',
      ]);
    }
    expect(fetchWith).not.toHaveBeenCalled();
  });

  it("sends accept header on GET and content-type on POST, and treats 200 ok:false as failure", async () => {
    const seen: Headers[] = [];
    const fetchWith = vi.fn<typeof fetch>((_url, init) => {
      seen.push(new Headers(init?.headers));
      return Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: { code: "pause.closed" } }), {
          status: 200,
        }),
      );
    });
    const client = new RemoteClient(TARGET, fetchWith);
    await expect(client.call({ method: "GET", path: "/pauses" })).rejects.toMatchObject({
      code: "pause.closed",
    });
    await expect(client.call({ method: "POST", path: "/pauses/p1/answer" })).rejects.toMatchObject({
      code: "pause.closed",
    });
    expect(seen[0]?.get("accept")).toBe("application/json");
    expect(seen[0]?.get("content-type")).toBeNull();
    expect(seen[1]?.get("content-type")).toBe("application/json");

    const okOn201 = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response(JSON.stringify({ ok: true, data: "hi" }), { status: 201 })),
    );
    await expect(okOn201.call({ method: "GET", path: "/pauses" })).rejects.toMatchObject({
      code: "remote.refused",
    });
  });

  it("treats non-JSON 2xx/3xx on a change as outcome-unknown and non-JSON 4xx as refusal", async () => {
    const client302 = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response("redirect", { status: 302 })),
    );
    expect((await cliErrorOf(() => client302.call({ method: "POST", path: "/x" }))).code).toBe(
      "remote.outcome-unknown",
    );

    const client400 = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response("bad", { status: 400 })),
    );
    expect((await cliErrorOf(() => client400.call({ method: "POST", path: "/x" }))).code).toBe(
      "remote.request-invalid",
    );
  });

  it("checks exact openCodes + jobId on a failing change response", async () => {
    const missingJob = new RemoteClient(TARGET, () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ ok: false, error: { code: "erasure.trees-failed", mayHaveRun: true } }),
          { status: 500 },
        ),
      ),
    );
    const err = await cliErrorOf(() =>
      missingJob.call({
        method: "POST",
        path: "/erase",
        openCodes: new Set(["erasure.trees-failed"]),
      }),
    );
    expect(err.code).toBe("remote.outcome-unknown");

    const noCode = new RemoteClient(TARGET, () =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: { mayHaveRun: true, jobId: "j1" } }), {
          status: 500,
        }),
      ),
    );
    expect(
      (
        await cliErrorOf(() =>
          noCode.call({ method: "POST", path: "/erase", openCodes: new Set([""]) }),
        )
      ).code,
    ).toBe("remote.server-error");

    // Without openCodes, even a server error carrying jobId is outcome-unknown
    const withoutOpenCodes = await cliErrorOf(() =>
      noCode.call({ method: "POST", path: "/erase" }),
    );
    expect(withoutOpenCodes.code).toBe("remote.outcome-unknown");

    // Non-JSON or envelope-without-error responses with openCodes must not throw TypeError
    const openOpts = {
      method: "POST" as const,
      path: "/erase",
      openCodes: new Set(["erasure.trees-failed"]),
    };
    const nonJson500 = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response("oops", { status: 500 })),
    );
    expect((await cliErrorOf(() => nonJson500.call(openOpts))).code).toBe("remote.outcome-unknown");

    const noErr500 = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response(JSON.stringify({ ok: false }), { status: 500 })),
    );
    expect((await cliErrorOf(() => noErr500.call(openOpts))).code).toBe("remote.outcome-unknown");
  });

  it("accepts an exact 8 MB body, rejects over 8 MB or a broken read stream, and releases idle timer on lines()", async () => {
    const exact = Buffer.alloc(8 * 1024 * 1024, "a");
    const okClient = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response(streamOf([exact]), { status: 200 })),
    );
    expect((await cliErrorOf(() => okClient.call({ method: "GET", path: "/x" }))).code).not.toBe(
      "remote.answer-too-large",
    );

    let pulledThird = false;
    const boundedChunks = [exact, Buffer.from("b"), Buffer.from("c")];
    let chunkIndex = 0;
    const bigStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = boundedChunks[chunkIndex++];
          if (chunkIndex === 3) pulledThird = true;
          if (next === undefined) controller.close();
          else controller.enqueue(next);
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    const big = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response(bigStream, { status: 200 })),
    );
    const bigErr = await cliErrorOf(() => big.call({ method: "GET", path: "/x" }));
    expect([bigErr.code, bigErr.message]).toEqual([
      "remote.answer-too-large",
      "the control plane's answer is too large or did not arrive",
    ]);
    expect(pulledThird).toBe(false);

    const broken = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response(streamOf([], new Error("reset")), { status: 200 })),
    );
    expect((await cliErrorOf(() => broken.call({ method: "GET", path: "/x" }))).code).toBe(
      "remote.answer-too-large",
    );

    vi.useFakeTimers();
    const lineClient = new RemoteClient(TARGET, () =>
      Promise.resolve(new Response(streamOf([new TextEncoder().encode("hi\n")]), { status: 200 })),
    );
    const gen = lineClient.lines({ method: "GET", path: "/s" });
    expect((await gen.next()).value).toBe("hi");
    expect((await gen.next()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe("remote-outcome helpers", () => {
  it("handles throwing getters, non-object causes, empty errors array, and non-string tenant", () => {
    expect(wasNeverSent(new Error("e", { cause: null }))).toBe(false);
    expect(wasNeverSent(new Error("e", { cause: { errors: [] } }))).toBe(false);
    const throwingErrors = {};
    Object.defineProperty(throwingErrors, "errors", {
      get: () => {
        throw new Error("boom");
      },
    });
    expect(wasNeverSent(new Error("e", { cause: throwingErrors }))).toBe(false);
    const throwingCode = {};
    Object.defineProperty(throwingCode, "code", {
      get: () => {
        throw new Error("boom");
      },
    });
    expect(wasNeverSent(new Error("e", { cause: throwingCode }))).toBe(false);
    expect(wasNeverSent(new Error("e", { cause: { code: "ENOTFOUND" } }))).toBe(true);
    expect(
      wasNeverSent(new Error("e", { cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" } })),
    ).toBe(true);
    expect(commandOf(TARGET, { command: "pauses list" }, asFixture(123))).toBe(
      "agboss pauses list --remote https://agents.example/control/v1",
    );
  });

  it("formats default outcomeUnknown, repeat hint, streamBroken, and unreachable messages", () => {
    const unknown = outcomeUnknown(TARGET, { method: "POST", path: "/x" });
    expect(unknown.message).toBe(
      "the control plane's answer did not arrive: the change may have run",
    );
    expect(unknown.advice.hint).toBe(
      "read the state before you ask again: the change was sent once and is not retried",
    );
    const repeated = outcomeUnknown(TARGET, {
      method: "POST",
      path: "/x",
      repeat: { command: "x" },
    });
    expect(repeated.advice.hint).toContain("under its key");
    expect(streamBroken().message).toBe(
      "the control plane's stream broke before its end: what came is not all of it",
    );
    const brokenAdvice = streamBroken().advice;
    expect(brokenAdvice).toEqual({ hint: "run it again" });
    expect("nextCommand" in brokenAdvice).toBe(false);
    expect(streamBroken("agboss next").advice).toEqual({
      hint: "run it again",
      nextCommand: "agboss next",
    });
    expect(unreachable().message).toBe("the control plane could not be reached");
    expect(unreachable().advice.hint).toBe(
      "check --remote and the network (a port-forward, a VPN)",
    );
  });
});

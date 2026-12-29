/**
 * #1609: the sessions of one MCP server kept per tenant it is signed for: shared by the calls of a tenant, never by two, ended when
 * idle, and never more than the limit — a call that finds no room ends the one idle longest, or waits for a call to end.
 */
import { describe, expect, it } from "vitest";
import { McpError } from "../../../src/core/error-families/remote-errors.js";
import { MAX_POOLED_SESSIONS, SessionPool } from "../../../src/tools/mcp/session-pool.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes } from "../../../src/units/index.js";

const never = new AbortController().signal;

function poolOf() {
  const log: string[] = [];
  const clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  const pool = new SessionPool((key) => {
    log.push(`open ${key}`);
    return {
      key,
      end: () => {
        log.push(`end ${key}`);
        return Promise.resolve();
      },
      close: () => {
        log.push(`close ${key}`);
        return Promise.resolve();
      },
    };
  }, clock);
  /** A call of `key` that works until `finish()`. */
  const working = (key: string, signal = never) => {
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const done = pool.using(key, signal, async (session) => {
      await held;
      return session.key;
    });
    return { done, finish };
  };
  const call = (key: string, signal = never) =>
    pool.using(key, signal, (session) => Promise.resolve(session.key));
  return { pool, clock, log, working, call };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("#1609: the sessions of a server, one per signed tenant", () => {
  it("the calls of a tenant share one, another tenant has its own", async () => {
    const { call, log } = poolOf();

    expect(await Promise.all([call("acme"), call("acme"), call("globex")])).toEqual([
      "acme",
      "acme",
      "globex",
    ]);
    expect(await call("acme")).toBe("acme");
    expect(log).toEqual(["open acme", "open globex"]);
  });

  it("one with no call for five minutes is ended; a call at work, or one since, keeps it", async () => {
    const { call, working, clock, log } = poolOf();
    await call("acme");
    await clock.advance(minutes(4));
    const long = working("acme");
    await clock.advance(minutes(20));
    long.finish();
    expect(await long.done).toBe("acme");
    await clock.advance(minutes(4));
    expect(log).toEqual(["open acme"]);

    await clock.advance(minutes(1));
    expect(log).toEqual(["open acme", "end acme"]);
    await call("acme");
    expect(log).toEqual(["open acme", "end acme", "open acme"]);
  });

  it("a call that failed leaves the session idle too", async () => {
    const { pool, clock, log } = poolOf();
    await expect(pool.using("acme", never, () => Promise.reject(new Error("no")))).rejects.toThrow(
      "no",
    );

    await clock.advance(minutes(5));

    expect(log).toEqual(["open acme", "end acme"]);
  });

  it("at the limit the one idle longest makes room", async () => {
    const { call, log } = poolOf();
    for (let at = 0; at < MAX_POOLED_SESSIONS; at += 1) await call(`t-${String(at)}`);
    await call("t-0");
    log.length = 0;

    await call("next");

    expect(log).toEqual(["end t-1", "open next"]);
  });

  it("with every one at work a call waits for one to end; given up, it ends with its own reason", async () => {
    const { call, working, log } = poolOf();
    const busy = Array.from({ length: MAX_POOLED_SESSIONS }, (_, at) => working(`t-${String(at)}`));
    const abort = new AbortController();
    const reason = new Error("the step ended");
    const left = call("left", abort.signal);
    const waiting = call("next");
    await settle();
    abort.abort(reason);
    await expect(left).rejects.toBe(reason);
    expect(log).toHaveLength(MAX_POOLED_SESSIONS);

    busy[7]?.finish();

    expect(await waiting).toBe("next");
    expect(log.slice(MAX_POOLED_SESSIONS)).toEqual(["end t-7", "open next"]);
  });

  it("closed: an idle one is ended, one at work only closed, and no call gets one any more", async () => {
    const { pool, clock, call, working, log } = poolOf();
    await call("idle");
    const busy = working("busy");
    log.length = 0;

    await pool.close();
    busy.finish();
    await busy.done;
    await clock.advance(minutes(10));

    expect(log.sort()).toEqual(["close busy", "end idle"]);
    await expect(call("late")).rejects.toBeInstanceOf(McpError.Unavailable);
  });

  it("closed while a call waits for room: it is told so, nothing ran", async () => {
    const { pool, call, working } = poolOf();
    Array.from({ length: MAX_POOLED_SESSIONS }, (_, at) => working(`t-${String(at)}`));
    const waiting = call("next");
    await settle();

    await pool.close();

    await expect(waiting).rejects.toMatchObject({ code: "mcp.unavailable", isNotExecuted: true });
  });
});

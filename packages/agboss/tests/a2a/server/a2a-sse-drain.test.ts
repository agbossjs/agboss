/**
 * #1617: a task's stream at the drain of its instance — ended with a retry hint once its first event told the client the task,
 * so that `SubscribeToTask` goes on elsewhere; before that event there is nothing to resume, and the answer is waited for.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { VirtualClock } from "../../../src/testing/clock.js";
import { received, sseClient, sseServer, type SseServer } from "./support/sse-socket.js";

const RETRY = "retry: 1000\n\n";
const servers: SseServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** The events a task's stream gives, the first when `begin` settles, and then only waits until its caller is gone. */
function taskEvents(begin: Promise<void>) {
  const state = { isLeft: false };
  const events = async function* (hungUp: AbortSignal): AsyncGenerator {
    await begin;
    yield { kind: "task", id: "task-1" };
    if (!hungUp.aborted)
      await new Promise<void>((resolve) => {
        hungUp.addEventListener("abort", () => {
          resolve();
        });
      });
    state.isLeft = true;
  };
  return { state, events };
}

describe("#1617: an A2A stream at a drain", () => {
  it("ends with a retry hint, and what it watched is let go", async () => {
    const drain = new AbortController();
    const { state, events } = taskEvents(Promise.resolve());
    const server = await sseServer(events, new VirtualClock(), drain.signal);
    servers.push(server);
    const client = await sseClient(server.port);
    const seen = received(client);
    const ended = new Promise<void>((resolve) => client.once("end", resolve));
    await seen.until("task-1");

    drain.abort();
    await ended;
    await server.answered();

    expect(seen.text().endsWith(RETRY)).toBe(true);
    expect(client.complete).toBe(true);
    expect(state.isLeft).toBe(true);
  });

  it("a store that does not answer the read under way holds neither the end nor the listener", async () => {
    const drain = new AbortController();
    const events = async function* (): AsyncGenerator {
      yield { kind: "task", id: "task-1" };
      await new Promise<never>(() => undefined);
    };
    const server = await sseServer(events, new VirtualClock(), drain.signal);
    servers.push(server);
    const client = await sseClient(server.port);
    const seen = received(client);
    const ended = new Promise<void>((resolve) => client.once("end", resolve));
    await seen.until("task-1");

    drain.abort();
    await ended;
    await server.answered();

    expect(seen.text().endsWith(RETRY)).toBe(true);
  });

  it("one with no event yet is not ended: its first event is waited for, then the hint", async () => {
    const drain = new AbortController();
    let begin: () => void = () => undefined;
    const { events } = taskEvents(
      new Promise<void>((resolve) => {
        begin = resolve;
      }),
    );
    const server = await sseServer(events, new VirtualClock(), drain.signal);
    servers.push(server);
    const asked = sseClient(server.port);
    while (server.response() === undefined) await nextTurn();

    drain.abort();
    for (let at = 0; at < 20; at += 1) await nextTurn();
    expect(server.response()?.headersSent).toBe(false);
    begin();
    const seen = received(await asked);
    await seen.until(RETRY);

    expect(seen.text()).toContain("task-1");
  });
});

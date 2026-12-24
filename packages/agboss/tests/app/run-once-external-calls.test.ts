/**
 * #1317: inside a `runOnce` every service that may leave the process refuses its call with
 * `IdempotencyError.ExternalCallInTransaction` before anything is sent: `McpServerClient`, `A2AClient`,
 * `Files`, a `@Rag`'s `search` and a model call. What stands behind the service does not matter: the
 * file store, the index and the models here are all in memory.
 */
import { describe, expect, it, vi } from "vitest";
import { A2AClient } from "../../src/a2a/index.js";
import { Files } from "../../src/a2a/files/files.service.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import { LiveJudgeModel, runJudgeCall } from "../../src/components/judge-call.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { runModelCall } from "../../src/models/calls/attempt-runner.js";
import { bindRagRuntime, RagSource } from "../../src/rag/rag-source.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";
import { outboundFrame, rejectionOf } from "../helpers/outbound-frame.js";

const TEXT = new TextEncoder().encode("the invoice");
const URL_FILE = { mediaType: "text/plain", url: "https://files.example/a" };

/** Runs `work` in a step: on its own (`outside`) and as the `execute` of a `runOnce` (`inside`). */
async function step() {
  const frame = outboundFrame();
  const { key } = await frame.keyIn("execution-1");
  return {
    outside: <T>(work: () => Promise<T>): Promise<T> => frame.inFrame(key, work),
    inside: (work: () => Promise<unknown>) =>
      frame.inFrame(key, () =>
        frame.idempotency.runOnce({
          name: "charge",
          ttl: hours(24),
          execute: async () => {
            await work();
            return { done: true };
          },
        }),
      ),
  };
}

/** The refusal of `work` inside a `runOnce`. */
async function refusalOf(work: () => Promise<unknown>): Promise<unknown> {
  const { inside } = await step();
  return rejectionOf(inside(work));
}

const files = () => {
  const store = new InMemoryFileRepository(new InMemoryDatabase());
  return new Files(store, new VirtualClock(), ComponentOptions.none);
};

class Handbook extends RagSource {}

class Search extends McpServerClient<never> {
  readonly label = "search";
}

describe("#1317: inside runOnce no service leaves the process", () => {
  it("Files.save and Files.read are refused, a store in memory too; the same calls work before it", async () => {
    const service = files();
    const { outside, inside } = await step();
    const saved = await outside(() => service.save({ bytes: TEXT, mediaType: "text/plain" }));

    const save = await rejectionOf(
      inside(() => service.save({ bytes: TEXT, mediaType: "text/plain" })),
    );
    const read = await rejectionOf(inside(() => service.read(saved)));

    expect(save).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect((save as Error).message).toContain("Files.save");
    expect(read).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect((read as Error).message).toContain("Files.read");
    expect(await outside(() => service.read(saved))).toEqual(TEXT);
  });

  it("Files.fromUrl only names an address: it is allowed", async () => {
    const service = files();
    const { inside } = await step();

    await expect(
      inside(async () => Promise.resolve(service.fromUrl(URL_FILE.url, URL_FILE))),
    ).resolves.toEqual({ done: true });
  });

  it("a @Rag's search is refused before it retrieves", async () => {
    const retrieve = vi.fn();
    const handbook = new Handbook();
    bindRagRuntime(handbook, { name: "handbook-rag", topK: 3, retrieve });

    const error = await refusalOf(() => handbook.search("on-call"));

    expect(error).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect((error as Error).message).toContain("Handbook.search");
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("McpServerClient.call is refused, naming the tool", async () => {
    const error = await refusalOf(() => new Search().call("find" as never, {} as never));

    expect(error).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect((error as Error).message).toContain('Search.call("find")');
  });

  it("A2AClient is refused before the agent's card is fetched, a file's download too", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = new A2AClient({ url: "https://agent.example", fetcher });
    const calls: readonly (() => Promise<unknown>)[] = [
      () => client.agentCard(),
      () => client.send("hello"),
      () => client.getTask("task-1"),
      () => client.cancel("task-1"),
      () => client.downloadFile(URL_FILE),
    ];

    for (const call of calls)
      expect(await refusalOf(call)).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("a judge's chat and decision model are refused, the same call outside answers", async () => {
    const invoke = vi.fn(() => Promise.resolve("PASS"));
    const decide = vi.fn();
    const model = new LiveJudgeModel("TextJudge");
    const judged = <T>(call: () => Promise<T>) =>
      runJudgeCall({ model: "local/judge", invoke, decide }, call);

    const chat = await refusalOf(() => judged(() => model.invoke("ok?")));
    const decision = await refusalOf(() =>
      judged(() => model.decide({ state: "x", questions: {} })),
    );

    expect(chat).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect(decision).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect(invoke).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(await judged(() => model.invoke("ok?"))).toBe("PASS");
  });

  it("a model provider's call is refused whoever makes it, before an attempt", async () => {
    const send = vi.fn();
    const carrier = { send, hold: vi.fn(), drop: vi.fn() };

    const error = await refusalOf(() =>
      runModelCall({ provider: "openai" } as never, carrier, undefined),
    );

    expect(error).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect((error as Error).message).toContain("a model call to openai");
    expect(send).not.toHaveBeenCalled();
  });
});

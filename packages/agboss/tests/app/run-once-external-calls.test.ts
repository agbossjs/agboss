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
import { LiveArbiterModel, runArbiterCall } from "../../src/flow/runtime/launch/arbiter-live.js";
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

class Handbook extends RagSource {
  override retrieve(): Promise<never> {
    return Promise.reject(new Error("the bound runtime retrieves"));
  }
}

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
    // `execute`, `send` and `reply` are refused by name: before a stored file of the message is read
    const calls: readonly (readonly [string, () => Promise<unknown>])[] = [
      ["execute", () => client.execute({} as never)],
      ["send", () => client.send("hello")],
      ["send", () => client.reply("task-1", "hello")],
      ["downloadFile", () => client.downloadFile(URL_FILE)],
      ["call", () => client.agentCard()],
      ["call", () => client.getTask("task-1")],
      ["call", () => client.cancel("task-1")],
    ];

    for (const [member, call] of calls) {
      const error = await refusalOf(call);
      expect(error).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
      expect((error as Error).message).toContain(`.${member}`);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["judge", new LiveJudgeModel("TextJudge"), runJudgeCall],
    ["arbiter", new LiveArbiterModel("TextArbiter"), runArbiterCall],
  ] as const)(
    "the %s's chat and decision model are refused, the same call outside answers",
    async (_role, model, run) => {
      const invoke = vi.fn(() => Promise.resolve("PASS"));
      const decide = vi.fn();
      const within = <T>(call: () => Promise<T>) =>
        run({ model: "local/reviewer", invoke, decide }, call);

      const chat = await refusalOf(() => within(() => model.invoke("ok?")));
      const decision = await refusalOf(() =>
        within(() => model.decide({ state: "x", questions: {} })),
      );

      expect(chat).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
      expect((chat as Error).message).toContain("the invoke of Text");
      expect(decision).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
      expect((decision as Error).message).toContain("the decide of Text");
      expect(invoke).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
      expect(await within(() => model.invoke("ok?"))).toBe("PASS");
    },
  );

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

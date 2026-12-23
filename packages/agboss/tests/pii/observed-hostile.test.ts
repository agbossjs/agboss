/**
 * Review 0.1.4 (A1–A3, E2, E4): what an observer is shown of a value that is hard to read — objects linked to each other, getters that throw
 * or never end, revoked proxies, private state — costs one reading of each object, and never reaches the caller of the execution.
 */
import { describe, expect, it } from "vitest";
import { observeLeg } from "../../src/app/run-events.js";
import type { ExecutionObserver } from "../../src/core/observer-hooks.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import type { ExecutionErrorEvent, ExecutionStartEvent } from "../../src/core/observability.js";
import { MAX_OBJECTS } from "../../src/dto/observer-reading.js";
import { summarisedForObservers } from "../../src/dto/summary.js";
import { redactedFilesIn } from "../../src/a2a/files/a2a-file-scrub.js";
import { PiiAction, PiiKind } from "../../src/index.js";
import { HumanMessage } from "../../src/langchain-adapter/messages.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { asFixture } from "../helpers/as-fixture.js";

const EMAIL = "alice@example.com";
const mail = observabilityMaskOf(
  new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "mail-pii-policy", rules: [PiiKind.Email.mask()], deps: [] },
        instance: {},
        key: "k",
      }),
    ],
    "field-key",
  ),
);
/** A project's detector that finds nothing and counts what it was asked. */
function counted() {
  const asked: string[] = [];
  const findMatches = (text: string): never[] => {
    asked.push(text);
    return [];
  };
  const policy = runtimePolicyOf({
    meta: { name: "count-pii-policy", action: PiiAction.mask(), deps: [] },
    instance: { findMatches },
    key: "k",
  });
  return { asked, mask: observabilityMaskOf(new PiiPolicySet([policy], "field-key")) };
}

class Entity {
  readonly links: Entity[] = [];
  constructor(readonly id: string) {}
}
/** Entities that all link to each other, as an ORM's do. */
function linked(size: number): Entity {
  const first = new Entity("e0");
  const all = [
    first,
    ...Array.from({ length: size - 1 }, (_, at) => new Entity(`e${String(at + 1)}`)),
  ];
  for (const one of all) one.links.push(...all.filter((other) => other !== one));
  return first;
}
const unreadable = (): object => ({
  get lazy(): string {
    throw new Error(`cannot load ${EMAIL}`);
  },
});
const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
/** An object that gives new ones, twice as many at each step, without end. */
const endless = (reads: { count: number }): object => ({
  get left() {
    reads.count += 1;
    return endless(reads);
  },
  get right() {
    reads.count += 1;
    return endless(reads);
  },
});

describe("objects linked to each other", () => {
  it("each is read once, however many ways lead to it", async () => {
    const { asked, mask } = counted();
    const size = 300;

    await mask.value({ error: Object.assign(new Error("save failed"), { entity: linked(size) }) });

    expect(asked.filter((text) => /^e\d+$/.test(text))).toHaveLength(size);
  });

  it("one held twice is shown the same both times, one inside itself as such", async () => {
    const shared = new Entity(EMAIL);
    shared.links.push(shared);

    const shown = (await mail.value({ first: shared, second: [shared] })) as {
      first: Entity;
      second: Entity[];
    };

    expect(shown.first).toBeInstanceOf(Entity);
    expect(Object.entries(shown.first)).toEqual([
      ["id", "<email>"],
      ["links", ["[Circular]"]],
    ]);
    expect(shown.second[0]).toEqual(shown.first);
  });

  it("plain data held many ways is copied once by each step", () => {
    let reads = 0;
    let value: object = {
      get leaf() {
        reads += 1;
        return 1;
      },
    };
    for (let level = 0; level < 40; level += 1) value = { left: value, right: value };

    summarisedForObservers(value, { key: undefined, tenantId: "" });
    redactedFilesIn(value);

    expect(reads).toBe(2);
  });

  it("a plain object that names itself twice ends", async () => {
    const node: Record<string, unknown> = { to: EMAIL };
    node.left = node;
    node.right = node;
    const circular = { to: "<email>", left: "[Circular]", right: "[Circular]" };

    expect(await mail.value(node)).toEqual(circular);
    const error = Object.assign(new Error("a"), { node });
    expect(((await mail.value(error)) as typeof error).node).toEqual(circular);
    expect(await mail.traceData({ node })).toEqual({ node: circular });
  });

  it("past the most objects of one value the rest is not shown, and reading stops", async () => {
    const reads = { count: 0 };

    const shown = await mail.value({ message: EMAIL, tree: endless(reads) });

    expect(shown).toMatchObject({ message: "<email>" });
    expect(JSON.stringify(shown)).toContain(MASK_FAILED);
    expect(reads.count).toBeLessThanOrEqual(2 * MAX_OBJECTS);
  });

  it("a large record of plain data is shown whole", async () => {
    const rows = Array.from({ length: 20_000 }, (_, id) => ({ id }));

    expect(await mail.value({ rows })).toEqual({ rows });
  });
});

describe("a value that throws when it is read", () => {
  const holed = [1];
  Object.defineProperty(holed, 1, {
    enumerable: true,
    get: () => {
      throw new Error(EMAIL);
    },
  });
  class BadSet extends Set<string> {
    override [Symbol.iterator](): never {
      throw new Error(EMAIL);
    }
  }
  class BadMap extends Map<string, string> {
    override [Symbol.iterator](): never {
      throw new Error(EMAIL);
    }
  }

  it.each([
    ["a getter of plain data", unreadable()],
    ["a getter of a list's item", holed],
    ["a revoked proxy", revoked()],
    ["a Set's items", new BadSet()],
    ["a Map's entries", new BadMap()],
  ])("%s is not shown, at any place, and what is beside it is", async (_name, bad) => {
    for (const value of [
      { bad },
      { bad: [bad] },
      new Map([["bad", bad]]),
      new Entity(bad as never),
    ]) {
      const shown = await mail.value({ beside: EMAIL, value });
      expect(shown).toMatchObject({ beside: "<email>" });
      expect(shown).not.toMatchObject({ value: MASK_FAILED });
      expect(mail.valueNow?.({ beside: EMAIL, value })).toEqual(shown);
    }
    const error = Object.assign(new Error("own"), { bad });
    const shown = (await mail.value({ error })) as { error: typeof error };
    expect([shown.error.message, shown.error.bad]).toEqual(["own", MASK_FAILED]);
  });

  it("a getter of an error costs it that field only", async () => {
    class LazyError extends Error {
      get detail(): string {
        throw new Error(EMAIL);
      }
    }
    const shown = (await mail.value(new LazyError(EMAIL))) as LazyError;
    expect([shown.message, shown.detail]).toEqual(["<email>", MASK_FAILED]);
  });

  it("data nested deeper than the stack is not shown past a depth", async () => {
    let deep: unknown = EMAIL;
    for (let level = 0; level < 50_000; level += 1) deep = { next: deep };

    expect(JSON.stringify(await mail.value({ deep }))).toContain("[too deep]");
  });
});

describe("the observers' manager", () => {
  const failing = (): Promise<never> => Promise.reject(new Error(`cannot load ${EMAIL}`));

  it("the caller gets the execution's own error, the observer the event", async () => {
    const seen: string[] = [];
    const observer: ExecutionObserver = {
      onExecutionError: ({ error }) => {
        seen.push(error.message);
      },
    };
    const manager = new ExecutionObserverManager([observer]).masked((event) => mail.value(event));
    const own = Object.assign(new Error("payment declined"), {
      row: unreadable(),
      draft: revoked(),
    });

    const leg = observeLeg(manager, asFixture<ExecutionStartEvent>({ executionId: "x" }), () =>
      Promise.reject(own),
    );

    await expect(leg).rejects.toBe(own);
    expect(seen).toEqual(["payment declined"]);
  });

  it("a mask that fails is told to the log for each observer, without what it threw; the caller hears nothing", async () => {
    const told: unknown[][] = [];
    class Watcher implements ExecutionObserver {
      onExecutionError(): void {
        told.push(["called"]);
      }
    }
    const manager = new ExecutionObserverManager([new Watcher()], (...failure) => {
      told.push(failure);
    }).masked(failing);

    await manager.onExecutionError(asFixture<ExecutionErrorEvent>({ error: new Error("own") }));

    expect(told).toEqual([
      ["Watcher", "onExecutionError", new Error("the event could not be masked")],
    ]);
  });
});

describe("an instance's private state", () => {
  it("the status of a response can still be read, its address masked", async () => {
    const response = new Response("x", { status: 503, statusText: `down for ${EMAIL}` });
    const error = Object.assign(new Error("a"), { response });

    const shown = ((await mail.value(error)) as typeof error).response;

    expect(shown).toBeInstanceOf(Response);
    expect([shown.status, shown.ok, shown.statusText]).toEqual([503, false, "down for <email>"]);
    expect(Object.keys(shown)).toEqual([]);
  });

  it("no other getter of an instance is read", async () => {
    let loaded = 0;
    class Row {
      get status(): object {
        return { loaded };
      }
      get orders(): string {
        loaded += 1;
        return EMAIL;
      }
    }
    const shown = (await mail.value(new Row())) as Row;
    expect(loaded).toBe(0);
    expect(Object.hasOwn(shown, "status")).toBe(false);
  });
});

describe("what holds data no mask read", () => {
  it("a function is shown as one, its own fields not", async () => {
    const run = Object.assign(() => 1, { owner: EMAIL });
    expect(await mail.value({ run, list: [run] })).toEqual({
      run: "[function]",
      list: ["[function]"],
    });
  });

  it("a file block of a message: its address and name are masked, its bytes not shown", async () => {
    const bytes = "c2VjcmV0c2VjcmV0";
    const message = new HumanMessage({
      content: [
        { type: "image_url", image_url: { url: `https://cdn.example.com/x?u=${EMAIL}` } },
        { type: "image_url", image_url: { url: `data:image/png;base64,${bytes}` } },
        { type: "file", file: { filename: `${EMAIL}.pdf`, file_data: bytes } },
        { type: "input_audio", input_audio: { data: bytes, format: "wav" } },
      ],
    });

    const shown = (await mail.value({ message })) as { message: HumanMessage };

    expect(shown.message.content).toEqual([
      { type: "image_url", image_url: { url: "https://cdn.example.com/x?u=<email>" } },
      { type: "image_url", image_url: { url: "[file bytes]" } },
      { type: "file", file: { filename: "<email>.pdf", file_data: "[file bytes]" } },
      { type: "input_audio", input_audio: { data: "[file bytes]", format: "wav" } },
    ]);
  });
});

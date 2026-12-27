/**
 * The execution's sensitive context values are hidden in what its observers are told, in `result.record` and in its history, in
 * a pass and out of one; where nobody knows them the event tells no text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { heldValuesHidden } from "../../src/app/history-flow-part.js";
import { EMPTY_STATE } from "../../src/app/recorded-state.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { NOT_HIDDEN } from "../../src/pii/hidden-on-failure.js";
import { eventContextsOf, executionEventMaskOf } from "../../src/pii/event-mask.js";
import { piiRuntimeOf } from "../../src/pii/runtime.js";
import { HIDDEN_TEXT } from "../../src/pii/text-reading.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { Text } from "../../src/dto/decorators.js";
import { PiiAction } from "../../src/pii/actions.js";
import { TenantContext } from "../../src/flow/context/tenant-context.js";
import { answerOf, execute } from "../helpers/flow.js";
import { testFrame } from "../helpers/frame.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  CUSTOMER,
  DeskExecutionContext,
  LetterTool,
  lever,
  PlainDesk,
  PolicyDesk,
  RefundTool,
  SharedDesk,
  TicketAgent,
  TicketStart,
  TicketTool,
  told,
} from "./tool-answer-known-values.fixture.js";

sqliteFilePerTest();

beforeEach(() => {
  told.length = 0;
});

const REQUEST = { text: `whose is it? ${CUSTOMER} asks` };
const FOR_CUSTOMER = { execution: { userId: CUSTOMER }, includeRecord: true };
const hooks = (): readonly string[] => told.map(({ hook }) => hook);
const text = (value: unknown): string => JSON.stringify(value);

for (const [under, Desk] of [
  ["a policy that looks for something else", PolicyDesk],
  ["no policy", PlainDesk],
] as const)
  describe(`what is kept and told of an execution, under ${under}`, () => {
    const test = testWith(Desk, { storage: "listed" });

    for (const [what, tool] of [
      ["a tool", TicketTool],
      ["a tool's file", LetterTool],
    ] as const)
      test(`${what}: no event, neither the record nor the history holds the value`, async ({
        app,
        mockModel,
      }) => {
        mockModel(TicketAgent).thenReturn(
          callTool(tool, { text: `the ticket of ${CUSTOMER}` }),
          replyWith(`read for ${CUSTOMER}`),
        );

        const result = await execute(app, TicketStart, REQUEST, FOR_CUSTOMER);

        const history = await app
          .resolve(ExecutionHistoryRepository)
          .findAllByExecutionId(result.executionId);
        expect(hooks()).toEqual(
          expect.arrayContaining(["start", "agent-start", "model-start", "tool-start", "tool-end"]),
        );
        expect(hooks()).toEqual(expect.arrayContaining(["model-end", "agent-end", "end"]));
        expect(text(told)).toContain("<user-id>");
        for (const { hook, event } of told) expect.soft(text(event), hook).not.toContain(CUSTOMER);
        expect.soft(text(result.record)).not.toContain(CUSTOMER);
        expect(history).toHaveLength(1);
        expect.soft(text(history)).not.toContain(CUSTOMER);
      });

    test("a pause, its resume and what follows: the same", async ({ app, mockModel }) => {
      mockModel(TicketAgent).thenReturn(
        callTool(RefundTool, { text: `refund ${CUSTOMER}` }),
        replyWith("refunded"),
      );

      const paused = await execute(app, TicketStart, REQUEST, FOR_CUSTOMER);
      await app.resume(answerOf(paused, { approved: true, reason: `${CUSTOMER} is known` }));

      expect(hooks()).toEqual(expect.arrayContaining(["pause", "resume", "end"]));
      for (const { hook, event } of told) expect.soft(text(event), hook).not.toContain(CUSTOMER);
      expect(told.find(({ hook }) => hook === "resume")?.event).toMatchObject({
        reason: "answered",
      });
    });

    test("an operator's cancel of a paused execution: its reason names no value", async ({
      app,
      mockModel,
    }) => {
      mockModel(TicketAgent).thenReturn(callTool(RefundTool, { text: "refund" }));

      const paused = await execute(app, TicketStart, REQUEST, FOR_CUSTOMER);
      await app.cancel(paused.threadId, { reason: `asked by ${CUSTOMER}` });

      const history = await app
        .resolve(ExecutionHistoryRepository)
        .findAllByExecutionId(paused.executionId);
      expect(told.at(-1)).toMatchObject({
        hook: "cancel",
        event: { executionId: paused.executionId, reason: "asked by <user-id>" },
      });
      expect(history).toHaveLength(1);
      expect(text(history)).not.toContain(CUSTOMER);
    });
  });

/** A promise the test resolves. */
function settledByHand() {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("an execution that another instance recovers", () => {
  testWith(SharedDesk, { storage: "listed", instances: 2 })(
    "its events hide the value and keep the rest of their texts",
    async ({ apps, clock, leases, mockModel }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await Promise.all([first.ready(), second.ready()]);
      const stuck = settledByHand();
      const letGo = settledByHand();
      lever.stall = async () => {
        stuck.resolve();
        await letGo.promise;
      };
      mockModel(TicketAgent).respondWith((request) =>
        text(request).includes("opened by")
          ? replyWith(`read for ${CUSTOMER}`)
          : callTool(TicketTool, { text: "the ticket" }),
      );
      const lost = execute(first, TicketStart, REQUEST, FOR_CUSTOMER).catch(() => undefined);
      await stuck.promise;
      leases.freeze(first);

      await clock.advance(seconds(31));
      await clock.advance(seconds(31));
      await vi.waitFor(() => {
        expect(hooks()).toContain("end");
      });

      const eventOf = (hook: string) => told.find((each) => each.hook === hook)?.event;
      expect(eventOf("resume")).toMatchObject({ reason: "recovered" });
      expect(eventOf("end")).toMatchObject({ output: { text: "read for <user-id>" } });
      for (const { hook, event } of told) {
        expect.soft(text(event), hook).not.toContain(CUSTOMER);
        expect.soft(text(event), hook).not.toContain("<hidden");
      }
      leases.thaw(first);
      letGo.resolve();
      await lost;
    },
  );
});

/** The parts of a runtime of an application that has no policy. */
const partsOf = (executionContext: abstract new () => unknown) => ({
  resolve: () => undefined,
  processEnv: {},
  detectionOf: () => () => Promise.resolve({ ranges: [], usage: [] }),
  contexts: { tenantContext: TenantContext, executionContext } as never,
  fieldKey: "k",
});

describe("the mask of an execution's events", () => {
  const maskOf = (executionContext: abstract new () => unknown) =>
    executionEventMaskOf(piiRuntimeOf(undefined, partsOf(executionContext)));
  class PlainContext {
    userId?: string;
  }
  const contexts = { tenant: { tenantId: "acme" }, execution: { userId: CUSTOMER } } as never;
  const event = {
    ...{ executionId: "e-1", rootExecutionId: "e-1", threadId: "t-1", tenantId: "acme" },
    workflow: { name: "desk" },
    output: { note: `for ${CUSTOMER}`, count: 2 },
    error: new TypeError(`no ${CUSTOMER}`),
  };

  it("hides the values of the contexts the event was made with, and never tells the contexts", async () => {
    const shown = await maskOf(DeskExecutionContext)({ ...event, ...eventContextsOf(contexts) });

    expect(shown).toMatchObject({
      ...{ executionId: "e-1", threadId: "t-1", workflow: { name: "desk" } },
      output: { note: "for <user-id>", count: 2 },
    });
    expect((shown as typeof event).error).toBeInstanceOf(Error);
    expect((shown as typeof event).error.message).toBe("no <user-id>");
    expect(Object.getOwnPropertySymbols(shown as object)).toEqual([]);
  });

  it("tells who and what, and no text, the names of an output's fields included, when nobody knows the contexts", async () => {
    const shown = await maskOf(DeskExecutionContext)(event);

    expect(shown).toMatchObject({
      ...{ executionId: "e-1", threadId: "t-1", workflow: { name: "desk" } },
      output: { [HIDDEN_TEXT]: HIDDEN_TEXT, count: 2 },
    });
    expect((shown as typeof event).error).toBeInstanceOf(Error);
    expect((shown as typeof event).error.message).not.toContain(CUSTOMER);
  });

  it("reads the contexts of the step it is told in, never those of a step of another tree", async () => {
    const frame = testFrame();
    const execution = { ...frame.execution, values: { userId: CUSTOMER } } as never;
    const own = { ...event, rootExecutionId: frame.execution.executionId };
    const mask = maskOf(DeskExecutionContext);

    const [inside, other] = await runInFrame({ ...frame, execution }, () =>
      Promise.all([mask(own), mask({ ...event, rootExecutionId: "another" })]),
    );

    expect(inside).toMatchObject({ output: { note: "for <user-id>" } });
    expect(other).toMatchObject({ output: { [HIDDEN_TEXT]: HIDDEN_TEXT } });
  });

  it("changes nothing where no context declares a sensitive field, or the event is of no execution", async () => {
    const rejected = { operation: "execute", tenantId: "acme", message: "refused" };

    expect(await maskOf(PlainContext)(event)).toMatchObject({ output: event.output });
    expect(await maskOf(DeskExecutionContext)(rejected)).toEqual(rejected);
  });

  it("keeps all framework metadata keys in a sealed event, omits symbol when contexts undefined, masks non-walkable values, uses tenant fields in stepContextsOf, and reuses observability when no sensitive values", async () => {
    expect(eventContextsOf(undefined)).toStrictEqual({});
    const keptKeys = [
      "executionId",
      "parentExecutionId",
      "rootExecutionId",
      "threadId",
      "tenantId",
      "workflow",
      "step",
      "origin",
      "name",
      "finish",
      "spend",
      "start",
      "dimension",
      "basis",
      "holdReason",
      "steerId",
      "outcome",
      "targetAgent",
      "consumedBy",
      "consumedByExecutionId",
      "target",
      "previousTarget",
      "channel",
      "previousChannel",
      "expiresAt",
      "previousExpiresAt",
    ] as const;
    const sealedInput: Record<string, unknown> = { extra: "secret" };
    for (const key of keptKeys) sealedInput[key] = `v-${key}`;
    const sealedShown = (await maskOf(DeskExecutionContext)(sealedInput)) as Record<
      string,
      unknown
    >;
    for (const key of keptKeys) expect(sealedShown[key]).toBe(`v-${key}`);
    expect(sealedShown.extra).toBe(HIDDEN_TEXT);

    // non-walkable events pass straight through
    const mask = maskOf(DeskExecutionContext);
    expect(await mask("plain")).toBe("plain");
    expect(await mask(null)).toBeNull();
    expect(await mask(42)).toBe(42);

    // stepContextsOf includes sensitive fields from execution.tenant
    class SecretTenantContext extends TenantContext {
      @Text({ optional: true, sensitive: PiiAction.mask() })
      orgSecret?: string;
    }
    const tenantMask = executionEventMaskOf(
      piiRuntimeOf(undefined, {
        ...partsOf(PlainContext),
        contexts: { tenantContext: SecretTenantContext, executionContext: PlainContext } as never,
      }),
    );
    const frame = testFrame();
    const execution = {
      ...frame.execution,
      tenant: { tenantId: "acme", weight: 1, orgSecret: "TOP-SECRET-ORG" },
      values: {},
    } as never;
    const tenantShown = await runInFrame({ ...frame, execution }, () =>
      tenantMask({
        ...event,
        rootExecutionId: frame.execution.executionId,
        output: { note: "leak TOP-SECRET-ORG" },
      }),
    );
    expect(tenantShown).toMatchObject({ output: { note: "leak <org-secret>" } });

    // observabilityOf returns the base observability mask when no sensitive values are present
    const runtime = piiRuntimeOf(undefined, partsOf(DeskExecutionContext));
    expect(runtime.observabilityOf({ tenant: { tenantId: "acme" }, execution: {} } as never)).toBe(
      runtime.observability,
    );
  });
});

describe("the texts of a record whose execution's state cannot be read", () => {
  const parts = partsOf(DeskExecutionContext);
  // a workflow whose only sensitive names are its contexts'
  const deps = {
    pii: piiRuntimeOf(undefined, parts),
    contexts: parts.contexts,
    graph: { nodes: new Map(), dtos: new Map() },
  } as never;
  const contexts = { tenant: { tenantId: "acme" }, execution: { userId: CUSTOMER } } as never;

  it("are kept without the values of its contexts when its start is written, or they are known otherwise", () => {
    const started = heldValuesHidden(
      deps,
      { ...EMPTY_STATE, start: "ticket-workflow-start", contexts },
      undefined,
      undefined,
    );
    const known = heldValuesHidden(deps, EMPTY_STATE, undefined, contexts);

    expect(started(`stopped for ${CUSTOMER}`)).toBe("stopped for <user-id>");
    expect(known(`stopped for ${CUSTOMER}`)).toBe("stopped for <user-id>");
  });

  it("are not kept when a context declares a sensitive field", () => {
    const hide = heldValuesHidden(deps, EMPTY_STATE, undefined, undefined);

    expect(hide("stopped")).toBe(NOT_HIDDEN);
    expect(hide(undefined)).toBeUndefined();
  });

  it("nor when its first checkpoint holds the channels' defaults, a copy of them", () => {
    const read = { ...EMPTY_STATE, contexts: structuredClone(EMPTY_STATE.contexts) };

    expect(heldValuesHidden(deps, read, undefined, undefined)("stopped")).toBe(NOT_HIDDEN);
  });
});

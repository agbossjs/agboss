/**
 * #1621 — what a live fork is refused for, and what it does when it is not: it goes on from steps it does not run again, so
 * what the record does not prove of them stops it, with nothing done outside, nothing written and the source as it was.
 */
import { beforeEach, describe, expect } from "vitest";
import type { ForkExecutionRequest } from "../../../src/app/fork-types.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { ExecutionHistoryRepository, ExecutionRecordRepository } from "../../../src/index.js";
import { ExecutionAuditEventKind } from "../../../src/infrastructure/execution-audit-log.repository.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { replyWith, testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { execute } from "../../helpers/flow.js";
import {
  AccessStart,
  AccountStart,
  CardsStart,
  ClerkAgent,
  GuardedStart,
  LiveApplication,
  RoutedStart,
  ShopStart,
} from "./fork-live.fixture.js";
import { expireHistory } from "./fork-loop-run.js";
import {
  flags,
  MaskedApplication,
  outside,
  PaidDto,
  PayWorkflowStart,
  PlainApplication,
} from "./fork-pay.fixture.js";

const plain = testWith(PlainApplication);
const masked = testWith(MaskedApplication);
const live = testWith(LiveApplication);
type App = WorkflowFixtures["app"];

const PAY = { orderId: "o7", payer: "jane.doe@example.com" };

beforeEach(() => {
  outside.length = 0;
  flags.shipFails = false;
});

const historyOf = (app: App): ExecutionHistoryRepository => app.resolve(ExecutionHistoryRepository);

async function keptOf(app: App, executionId: string): Promise<ExecutionHistoryRecord> {
  const kept = await historyOf(app).findByTenantIdAndExecutionId("default", executionId);
  if (kept === undefined) throw new Error("nothing kept");
  return kept;
}

const allKept = async (app: App): Promise<readonly ExecutionHistoryRecord[]> =>
  (await historyOf(app).query({ from: new Date(0), to: new Date("9999-01-01"), limit: 100 })).items;

/** Every record the history keeps, and what was done outside. */
const worldOf = async (app: App) => ({
  outside: [...outside],
  kept: await allKept(app),
});

/** The refusal of a live fork, once it is known to have moved nothing. */
async function refused(app: App, request: ForkExecutionRequest): Promise<unknown> {
  const before = await worldOf(app);
  const error = await app.fork({ ...request, dryRun: false }).then(
    () => "forked",
    (one: unknown) => one,
  );
  expect(await worldOf(app)).toEqual(before);
  return error;
}

const paid = async (app: App): Promise<string> => {
  const { executionId } = await execute(app, PayWorkflowStart, PAY);
  outside.length = 0;
  return executionId;
};

describe("#1621: a live fork over real writes", () => {
  plain(
    "does the step and what follows once, as a new kept execution that names its source; the source is as it was",
    async ({ app }) => {
      const executionId = await paid(app);
      const before = await keptOf(app, executionId);

      const forked = await app.fork({
        executionId,
        fromStep: "ship-action",
        dryRun: false,
        acknowledgeNonIdempotentEffects: ["ship-action"],
      });

      expect(outside).toEqual(["ship c-o7"]);
      expect(forked.output).toEqual({ chargeId: "c-o7" });
      expect(forked.simulation).toBeUndefined();
      expect(forked.executionId).not.toBe(executionId);
      expect((await keptOf(app, forked.executionId)).replayOf).toBe(executionId);
      expect(await keptOf(app, executionId)).toEqual(before);
      expect(before).not.toHaveProperty("replayOf");
    },
  );

  plain(
    "does not charge again under the business key the source charged under",
    async ({ app }) => {
      const executionId = await paid(app);

      await app.fork({
        executionId,
        fromStep: "hold-action",
        dryRun: false,
        acknowledgeNonIdempotentEffects: ["hold-action", "charge-action", "ship-action"],
      });

      expect(outside).toEqual(["hold h-o7", "ship c-o7"]);
    },
  );
});

describe("#1621: the effects a live fork can do again", () => {
  plain("are listed by its dry run, in order, and none is left past the last", async ({ app }) => {
    const executionId = await paid(app);

    const all = await app.fork({ executionId, fromStep: "hold-action" });
    const past = await app.fork({ executionId, fromStep: "pay-workflow-finish" });

    expect(all.fork.effects).toEqual([
      { id: "hold-action", kind: "action", effect: "at-least-once" },
      { id: "charge-action", kind: "action", effect: "idempotent" },
      { id: "ship-action", kind: "action", effect: "at-least-once" },
    ]);
    expect(past.fork.effects).toEqual([]);
  });

  plain.for([
    ["none named", undefined, ["charge-action", "ship-action"], []],
    ["one left out", ["ship-action"], ["charge-action"], []],
    ["one it cannot reach", ["hold-action", "charge-action", "ship-action"], [], ["hold-action"]],
  ] as const)(
    "%s: refused, naming what is missing and what is unknown",
    async ([, named, effects, unknown], { app }) => {
      const executionId = await paid(app);

      const error = await refused(app, {
        executionId,
        fromStep: "charge-action",
        ...(named === undefined ? {} : { acknowledgeNonIdempotentEffects: named }),
      });

      expect(error).toBeInstanceOf(ForkError.UnacknowledgedEffects);
      expect(error).toMatchObject({ code: "fork.unacknowledged-effects", effects, unknown });
    },
  );

  live(
    "inside a child workflow and of an agent's tools are named by their place",
    async ({ app, mockModel }) => {
      const shop = await execute(app, ShopStart, PAY);
      const clerk = mockModel(ClerkAgent).thenReturn(replyWith(PaidDto, { chargeId: "c" }));
      const guarded = await execute(app, GuardedStart, PAY);
      clerk.thenReturn(replyWith(PaidDto, { chargeId: "c" }));

      const [inShop, inGuarded] = [
        await app.fork({ executionId: shop.executionId, fromStep: "till-workflow" }),
        await app.fork({ executionId: guarded.executionId, fromStep: "clerk-agent" }),
      ];

      expect(inShop.fork.effects.map((one) => one.id)).toEqual([
        "till-workflow/hold-action",
        "till-workflow/charge-action",
        "till-workflow/ship-action",
        "note-action",
      ]);
      expect(inGuarded.fork.effects).toEqual([
        { id: "clerk-agent.file-tool", kind: "tool", effect: "at-least-once" },
        { id: "ship-action", kind: "action", effect: "at-least-once" },
      ]);
    },
  );
});

describe("#1621: a live fork over masked values", () => {
  masked(
    "is refused with every field without allowSurrogateLiveEffects, and runs when confirmed",
    async ({ app }) => {
      const executionId = await paid(app);

      const error = await refused(app, {
        executionId,
        fromStep: "charge-action",
        acknowledgeNonIdempotentEffects: ["charge-action", "ship-action"],
      });

      expect(error).toBeInstanceOf(ForkError.SurrogateLiveRefused);
      expect(error).toMatchObject({
        code: "fork.surrogate-live-refused",
        fields: expect.arrayContaining(["input.payer", "scope.PayDto.payer"]) as unknown,
      });
      expect(String(error)).not.toContain(PAY.payer);

      const confirmed = await app.fork({
        executionId,
        fromStep: "charge-action",
        dryRun: false,
        allowSurrogateLiveEffects: true,
        acknowledgeNonIdempotentEffects: ["charge-action", "ship-action"],
      });
      expect(confirmed.fork).toMatchObject({
        sourceExecutionId: executionId,
        isSurrogated: true,
      });
      expect(outside.slice(-2)[0]).toContain("charge o7 ");
      expect(outside.slice(-2)[0]).not.toContain(PAY.payer);
      expect(outside.at(-1)).toBe("ship c-o7");
    },
  );
});

describe("#1621: a masked field of a list", () => {
  live("is masked too, under a label with an underscore", async ({ app }) => {
    const { executionId } = await execute(app, CardsStart, PAY);
    const request = {
      executionId,
      fromStep: "pay-cards-action",
      acknowledgeNonIdempotentEffects: ["pay-cards-action"],
    };

    const dry = await app.fork({ executionId, fromStep: "pay-cards-action" });

    expect(dry.fork).toMatchObject({
      maskedFields: ["scope.list:CardDto[0].card_token"],
      hasRedactedFields: false,
    });
    expect(await refused(app, request)).toMatchObject({
      code: "fork.surrogate-live-refused",
      fields: expect.arrayContaining(["scope.list:CardDto[0].card_token"]) as unknown,
    });
  });
});

describe("#1621: a live fork past work that was undone", () => {
  plain("is refused, naming the step; from that step it runs", async ({ app }) => {
    flags.shipFails = true;
    const failed = await execute(app, PayWorkflowStart, PAY).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeDefined();
    expect(outside).toEqual(["hold h-o7", "charge o7 jane.doe@example.com", "release h-o7"]);
    const [source] = await allKept(app);
    if (source === undefined) throw new Error("nothing kept");
    const { executionId } = source;
    flags.shipFails = false;
    const effects = ["charge-action", "ship-action"];

    const error = await refused(app, {
      executionId,
      fromStep: "ship-action",
      acknowledgeNonIdempotentEffects: ["ship-action"],
    });

    expect(error).toBeInstanceOf(ForkError.CompensatedSource);
    expect(error).toMatchObject({ code: "fork.compensated-source", steps: ["hold-action:1"] });
    outside.length = 0;
    await app.fork({
      executionId,
      fromStep: "hold-action",
      dryRun: false,
      acknowledgeNonIdempotentEffects: ["hold-action", ...effects],
    });
    expect(outside).toEqual(["hold h-o7", "ship c-o7"]);
  });

  live("inside a child is refused at the step that launched it", async ({ app }) => {
    flags.shipFails = true;
    const { executionId } = await execute(app, ShopStart, PAY);
    expect(outside).toContain("release h-o7");

    const error = await refused(app, {
      executionId,
      fromStep: "note-action",
      acknowledgeNonIdempotentEffects: ["note-action"],
    });

    expect(error).toMatchObject({ code: "fork.compensated-source", steps: ["till-workflow:1"] });
  });

  plain(
    "by the execution its own source was forked from is refused too, as is one that is gone",
    async ({ app }) => {
      const first = await paid(app);
      const ship = {
        fromStep: "ship-action",
        dryRun: false,
        acknowledgeNonIdempotentEffects: ["ship-action"],
      } as const;
      const second = (await app.fork({ ...ship, executionId: first })).executionId;
      const third = await app.fork({ ...ship, executionId: second });
      expect(third.fork.sourceExecutionId).toBe(second);

      // what an undo of the first leaves in its record
      const kept = await keptOf(app, first);
      const [, hold] = kept.steps;
      if (hold === undefined) throw new Error("no hold");
      await historyOf(app).save({
        ...kept,
        compensations: [
          asFixture<ExecutionHistoryRecord["compensations"][number]>({
            compensated: hold.step,
            compensator: { name: "release-action" },
            outcome: "completed",
          }),
        ],
      });
      expect(await refused(app, { ...ship, executionId: second })).toMatchObject({
        code: "fork.compensated-source",
        steps: ["hold-action:1"],
      });

      const record = await keptOf(app, second);
      await expireHistory(app);
      await historyOf(app).save(record);
      expect(await refused(app, { ...ship, executionId: second })).toMatchObject({
        code: "fork.untrusted-source",
        executionId: first,
      });
    },
  );
});

describe("#1621: a live fork past a check", () => {
  live(
    "that only lets the run go on is refused; from the check it is made again",
    async ({ app }) => {
      const { executionId } = await execute(app, AccessStart, PAY);
      const note = { executionId, acknowledgeNonIdempotentEffects: ["note-action"] };

      const error = await refused(app, { ...note, fromStep: "note-action" });

      expect(error).toBeInstanceOf(ForkError.LiveAfterGuard);
      expect(error).toMatchObject({ code: "fork.live-after-guard", guards: ["access-action:1"] });
      outside.length = 0;
      await app.fork({ ...note, fromStep: "access-action", dryRun: false });
      expect(outside).toEqual(["note o7"]);
    },
  );

  live("by a guardrail of an agent is refused", async ({ app, mockModel }) => {
    mockModel(ClerkAgent).thenReturn(replyWith(PaidDto, { chargeId: "c" }));
    const { executionId } = await execute(app, GuardedStart, PAY);

    expect(
      await refused(app, {
        executionId,
        fromStep: "ship-action",
        acknowledgeNonIdempotentEffects: ["ship-action"],
      }),
    ).toMatchObject({ code: "fork.live-after-guard", guards: ["clerk-agent:1"] });
  });
});

describe("#1621: the caller a live fork runs for", () => {
  live("is the source's, whatever its steps chose or loaded for them", async ({ app }) => {
    const gold = { execution: { plan: "gold" } };
    const loaded = await execute(app, AccountStart, PAY, gold);
    const routed = await execute(app, RoutedStart, PAY, gold);

    for (const [{ executionId }, step, done] of [
      [loaded, "pay-account-action", "pay from account of gold"],
      [routed, "note-action", "note o7"],
    ] as const) {
      const request = {
        executionId,
        fromStep: step,
        acknowledgeNonIdempotentEffects: [step],
      };
      for (const [execution, fields] of [
        [undefined, ["execution.plan"]],
        [{ plan: "free" }, ["execution.plan"]],
        [{ plan: "gold", userId: "ann" }, ["execution.userId"]],
      ] as const)
        expect(
          await refused(app, { ...request, ...(execution === undefined ? {} : { execution }) }),
        ).toMatchObject({ code: "fork.caller-changed", fields });
      outside.length = 0;
      await app.fork({ ...request, dryRun: false, ...gold });
      expect(outside).toEqual([done]);
    }
  });

  live(
    "is the source's for an operator too, who is named in the audit log and lends the fork nothing",
    async ({ app }) => {
      const { executionId } = await execute(app, AccountStart, PAY, {
        ownerId: "ann",
        execution: { plan: "gold" },
      });
      const request = {
        executionId,
        fromStep: "pay-account-action",
        acknowledgeNonIdempotentEffects: ["pay-account-action"],
        anyOwner: true,
        actor: { id: "operator-1" },
      };

      expect(await refused(app, { ...request, execution: { plan: "operator's" } })).toMatchObject({
        code: "fork.caller-changed",
        fields: ["execution.plan"],
      });
      outside.length = 0;
      const forked = await app.fork({ ...request, dryRun: false, execution: { plan: "gold" } });

      expect(outside).toEqual(["pay from account of gold"]);
      const kept = await keptOf(app, forked.executionId);
      expect(kept.contexts.execution).toEqual({ plan: "gold" });
      const rows = await app.auditLogOf({ tenantId: "default", rootExecutionId: executionId });
      expect(rows.filter((row) => row.kind === ExecutionAuditEventKind.Forked)).toMatchObject([
        { actor: { id: expect.stringMatching(/^anon:/) as unknown } },
      ]);
      expect(JSON.stringify(rows)).not.toContain("operator-1");
      // the new thread is the source's owner's, not the operator's
      const again = { threadId: forked.threadId, execution: { plan: "gold" } };
      await expect(execute(app, AccountStart, PAY, again)).rejects.toThrow();
      await execute(app, AccountStart, PAY, { ...again, ownerId: "ann" });
    },
  );

  live.for(["userId", "user_id"])(
    "is not proven by a value the record holds masked: %s",
    async (field, { app }) => {
      const { executionId } = await execute(app, AccountStart, PAY, {
        execution: { [field]: "ann" },
      });

      for (const user of ["bob", "ann"])
        expect(
          await refused(app, {
            executionId,
            fromStep: "pay-account-action",
            acknowledgeNonIdempotentEffects: ["pay-account-action"],
            execution: { [field]: user },
          }),
        ).toMatchObject({ code: "fork.caller-changed", fields: [`execution.${field}`] });
    },
  );
});

describe("#1621: the workflow a live fork runs on", () => {
  plain(
    "is what the source ran: a source of another configuration is refused, naming the nodes",
    async ({ app }) => {
      const executionId = await paid(app);
      const kept = await keptOf(app, executionId);
      await historyOf(app).save({ ...kept, workflow: { ...kept.workflow, configHash: "older" } });

      const error = await refused(app, {
        executionId,
        fromStep: "ship-action",
        acknowledgeNonIdempotentEffects: ["ship-action"],
      });

      expect(error).toBeInstanceOf(ForkError.GraphChanged);
      expect(error).toMatchObject({
        code: "fork.graph-changed",
        nodes: ["pay-workflow-start", "hold-action", "charge-action", "ship-action"],
      });
    },
  );
});

describe("#1621: a fork's own turn", () => {
  plain("is another execution's: the source's is not touched", async ({ app }) => {
    const executionId = await paid(app);
    const turns = app.resolve(ExecutionRecordRepository);
    const before = await turns.findByTenantIdAndRunId("default", executionId);

    const forked = await app.fork({ executionId, fromStep: "pay-workflow-finish", dryRun: false });

    expect(await turns.findByTenantIdAndRunId("default", executionId)).toEqual(before);
    expect(await turns.findByTenantIdAndRunId("default", forked.executionId)).toMatchObject({
      replayOf: executionId,
    });
  });
});

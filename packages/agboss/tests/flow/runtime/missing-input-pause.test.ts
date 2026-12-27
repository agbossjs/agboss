/**
 * #1571 AC1 and AC2, the ask on its own: a node's missing required fields are asked in one pause that names them all,
 * under the visit's ask key — a re-entry (a takeover, a resume, a build with another producer edge) finds the same pause
 * and the channel is asked once; the answer `{ [field]: value }` is validated against the live fields before it is
 * recorded and becomes scope records; an expired pause holds the tree as without an ask, and a lift starts a new ask
 * epoch; a holder past its lease asks nobody; no ask configured is the 0.1.3 hold. Outside a graph the pause step stops
 * at LangGraph's `interrupt()`, which throws `INTERRUPTED` — the end-to-end cycle is `tests/app/missing-input-ask.test.ts`.
 */
import { asFixture } from "../../helpers/as-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import type { ChannelSenderAsk } from "../../../src/channels/channel-sender.js";
import {
  HOLD_MISSING_INPUT_PRODUCER,
  HOLD_MISSING_INPUT_TARGET,
  HoldMissingInputTask as AskTask,
} from "../../../src/channels/hold-targets.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { EdgeKind, valueWrite } from "../../../src/flow/analyse/flow-graph.js";
import { metadataOf } from "../../../src/flow/runtime/scope-metadata.js";
import { HOLD_POLICY_ACTOR } from "../../../src/application/hold-policy.js";
import { ValidationError } from "../../../src/core/error-families/effect-errors.js";
import { Integer } from "../../../src/dto/decorators.js";
import type { ResolvedField } from "../../../src/flow/analyse/fields.js";
import { HeldStepError, RequiredInputMissingError } from "../../../src/flow/runtime/hold-errors.js";
import type { RuntimeGraph, RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import {
  ASK_PRODUCER,
  suppliedInputsOf,
  type MissingInputAsk,
  type MissingInputSite,
} from "../../../src/flow/runtime/missing-input-pause.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../../src/infrastructure/pause-notices.js";
import { PauseStatus } from "../../../src/infrastructure/pause-record.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { days, hours } from "../../../src/units/index.js";
import { Channel, HoldMissingInputTask } from "../../../src/index.js";
import { testFrame } from "../../helpers/frame.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { PauseExpiryBound } from "../../../src/infrastructure/pause-record.js";
import { heldAndLifted } from "../fixtures/operator-lift.js";
import { targetOfChannel, type FlatChannel } from "../../helpers/pause-target.js";
import { listOf } from "../../../src/flow/dto-wrappers.js";
import { slotOfField } from "../../../src/flow/analyse/scope.js";

@Channel({ name: "missing-input-ops-channel", target: HoldMissingInputTask, ttl: days(1) })
class OpsChannel {
  send(): Promise<ChannelOutcome<typeof HoldMissingInputTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

class AmountDto {
  @Integer({ prompt: "an amount", min: 0 })
  amount!: number;
}

class OtherDto {
  @Integer({ prompt: "another amount", min: 0 })
  other!: number;
}

const field = (name: string, shape: ResolvedField["shape"], isRequired = true): ResolvedField => ({
  name,
  label: name,
  shape,
  ...slotOfField(shape),
  isRequired,
  isPassThrough: false,
});

const limit = field("limit", AmountDto);
const fields = [limit, field("items", listOf(AmountDto)), field("note", AmountDto, false)];
const node = {
  id: "pay-action",
  fields,
  exits: { cases: new Map(), routes: new Map(), errors: [], launches: new Map() },
};
const graph = asFixture<RuntimeGraph>({ nodes: new Map([[node.id, node]]) });
/** The next build: a node whose edge writes `limit`'s slot, the obvious fix of a missing input. */
const producer = {
  id: "limit-action",
  fields: [],
  exits: {
    next: {
      from: "limit-action",
      to: "pay-action",
      kind: EdgeKind.Next,
      writes: [valueWrite(AmountDto, false)],
    },
    cases: new Map(),
    routes: new Map(),
    errors: [],
    launches: new Map(),
  },
};
const nextBuild = asFixture<RuntimeGraph>({
  nodes: new Map<string, unknown>([
    [node.id, node],
    [producer.id, producer],
  ]),
});
/** What LangGraph's `interrupt()` throws outside a graph: the pause step reached it, the pause waits. */
const INTERRUPTED = "Called interrupt() outside the context of a graph.";
const clock = new VirtualClock();
const answers = {
  savePauseAnswer: (): Promise<void> => Promise.resolve(),
  markPauseAnswerNotTaken: (): Promise<void> => Promise.resolve(),
  findPauseAnswersByTenantIdAndRootExecutionId: (): Promise<[]> => Promise.resolve([]),
};

/** Every closing of the tests, in order: each a minute after the one before, past every ask's deadline. */
const timeline = { at: clock.now().getTime() + hours(3) };
const tick = (): Date => {
  timeline.at += 60_000;
  return new Date(timeline.at);
};

/** A channel that keeps what it was asked and answers with `outcome` (or waits for a reply). */
function setup(
  outcome: () => Promise<unknown> = () => Promise.resolve(ChannelOutcome.awaitReply()),
) {
  const pauses = new InMemoryPausedExecutionRepository();
  const sent: ChannelSenderAsk[] = [];
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  /** Holds the tree and lifts it: an operator's lift, or the one of the actor named. */
  const lifted = (ownerId?: string): Promise<void> => {
    const { execution } = testFrame();
    return heldAndLifted(
      { pauses, trees, clock },
      { tenantId: execution.tenant.tenantId, rootExecutionId: execution.executionId },
      ownerId === undefined ? {} : { ownerId },
    );
  };
  const channel: FlatChannel = {
    name: "ops-ask-channel",
    target: HOLD_MISSING_INPUT_TARGET,
    respondent: PauseRespondent.Delegate,
    sender: {
      send: (ask) => {
        sent.push(ask);
        return outcome();
      },
    },
  };
  const ask: MissingInputAsk = {
    policy: { enabled: true, channel: OpsChannel, assignees: ["ops"], timeout: hours(2) },
    pause: { pauses, answers, checkpointer: undefined as never, trees },
    targetOf: () => targetOfChannel(channel),
    clock,
  };
  const site = (overrides: Partial<MissingInputSite> = {}): MissingInputSite => ({
    graph,
    node: asFixture<RuntimeNode>(node),
    state: { scope: {}, usage: [], path: [] } as never,
    frame: testFrame(),
    ask,
    budgets: { refresh: () => Promise.resolve(), check: () => undefined } as never,
    signal: undefined,
    ...overrides,
  });
  return { pauses, sent, site, lifted };
}

const allOf = async (pauses: InMemoryPausedExecutionRepository) => {
  const frame = testFrame();
  return pauses.findAllByTenantIdAndRootExecutionId(
    frame.execution.tenant.tenantId,
    frame.execution.executionId,
  );
};

const ASK_KEY = `${testFrame().step.idempotencyKey}:missing-input`;

/** Answers every pending pause of the store with `decision`, as `app.resume` records it. */
async function answered(pauses: InMemoryPausedExecutionRepository, decision: unknown) {
  for (const pause of await allOf(pauses))
    if (pause.status === PauseStatus.Pending)
      await pauses.resolveByTenantIdAndPauseId(
        pause.tenantId,
        pause.pauseId,
        { decision, actor: { id: "alice" } },
        clock.now(),
        NO_RECIPIENTS,
      );
}

/** Expires every pending pause of the store, as its expiry's worker does. */
async function expired(pauses: InMemoryPausedExecutionRepository) {
  for (const pause of await allOf(pauses))
    if (pause.status === PauseStatus.Pending)
      await pauses.expireByTenantIdAndPauseId(
        pause.tenantId,
        pause.pauseId,
        {},
        tick(),
        NO_RECIPIENTS,
      );
}

const BOTH = { limit: { amount: 5 }, items: [{ amount: 1 }] };

describe("#1571 AC1: the ask opens one pause for every missing required field", () => {
  it("without an ask, the first missing field holds the tree as in 0.1.3, naming the node and the field", async () => {
    const { site } = setup();

    const held: unknown = await suppliedInputsOf(site({ ask: undefined })).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(RequiredInputMissingError);
    expect(held).toMatchObject({ node: "pay-action", field: "limit", isStoredOtherwise: false });
  });

  it("#1757: nobody is asked for a list the checkpoint holds under a name another locale sorted: the tree is held", async () => {
    const { site, sent } = setup();
    const notes = field("notes", listOf(AmountDto, OtherDto));
    const otherwise = "list:oneOf(OtherDto,AmountDto)";
    const state = { scope: { [otherwise]: { value: [] } }, usage: [], path: [] } as never;
    const reads = asFixture<RuntimeNode>({ ...node, fields: [limit, notes] });

    const held: unknown = await suppliedInputsOf(site({ node: reads, state })).catch(
      (error: unknown) => error,
    );

    expect(notes.slot).toBe("list:oneOf(AmountDto,OtherDto)");
    expect(held).toBeInstanceOf(RequiredInputMissingError);
    expect(held).toMatchObject({ field: "notes", isStoredOtherwise: true });
    expect(sent).toHaveLength(0);
  });

  it("#1757: a list held under both its own name and another locale's sorted name is present and not held", async () => {
    const { site, sent } = setup();
    const notes = field("notes", listOf(AmountDto, OtherDto));
    const otherwise = "list:oneOf(OtherDto,AmountDto)";
    const state = {
      scope: { [notes.slot]: { value: [] }, [otherwise]: { value: [] } },
      usage: [],
      path: [],
    } as never;
    const reads = asFixture<RuntimeNode>({ ...node, fields: [limit, notes] });

    await expect(suppliedInputsOf(site({ node: reads, state }))).rejects.toThrow(INTERRUPTED);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toMatchObject({ fields: ["limit"] });
  });

  it("nothing missing asks nobody", async () => {
    const { site, sent } = setup();
    const state = {
      scope: Object.fromEntries(fields.slice(0, 2).map((one) => [one.slot, { value: {} }])),
      usage: [],
      path: [],
    } as never;

    const supplied = await suppliedInputsOf(site({ state }));

    expect(supplied).toEqual({ scope: {}, usage: [] });
    expect(sent).toHaveLength(0);
  });

  it("one PII-free pause names both missing fields under the visit's ask key, for the policy's assignees and wait", async () => {
    const { site, pauses, sent } = setup();

    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);

    const [pause, ...rest] = await allOf(pauses);
    expect(rest).toEqual([]);
    expect(pause).toMatchObject({
      target: HOLD_MISSING_INPUT_TARGET,
      nodeId: testFrame().step.nodeId,
      step: "pay-action",
      status: PauseStatus.Pending,
      isSent: true,
      assignees: ["ops"],
      input: {
        workflow: testFrame().execution.workflow.name,
        node: "pay-action",
        fields: ["limit", "items"],
        expected: [
          { field: "limit", slot: "AmountDto", dtoName: "AmountDto", producers: [] },
          {
            field: "items",
            slot: "list:AmountDto",
            dtoName: "listOf(AmountDto)",
            producers: [],
          },
        ],
      },
    });
    expect(pause?.stepKey).toBe(ASK_KEY);
    expect(pause?.expiresAt?.getTime()).toBe(clock.now().getTime() + hours(2));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toEqual(pause?.input);
  });
});

describe("#1571 AC2: the answer gives every field's value, and a re-entry never asks twice", () => {
  it("a takeover re-enters, finds the pause and asks nobody again", async () => {
    const { site, pauses, sent } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);

    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);

    expect(await allOf(pauses)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("the answer gives a scope record per field, produced by the ask, its value id naming the node", async () => {
    const { site, pauses, sent } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await answered(pauses, BOTH);

    const supplied = await suppliedInputsOf(site());

    expect(Object.keys(supplied.scope).sort()).toEqual(["AmountDto", "list:AmountDto"]);
    const visit = testFrame().step.visitNumber;
    expect(supplied.scope.AmountDto).toEqual({
      valueId: `${HOLD_MISSING_INPUT_PRODUCER}@pay-action:${String(visit)}/AmountDto`,
      slot: "AmountDto",
      producer: ASK_PRODUCER,
      value: { amount: 5 },
      builtFrom: [],
    });
    expect(supplied.scope["list:AmountDto"]).toMatchObject({ value: [{ amount: 1 }] });
    expect(supplied.usage).toEqual([]);
    expect(sent).toHaveLength(1);
    expect((await allOf(pauses))[0]).toMatchObject({ status: PauseStatus.Taken });
  });

  it("HIGH 2: an answered ask is taken on a build that adds a producer edge — only its identity is compared", async () => {
    const { site, pauses } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await answered(pauses, BOTH);

    const supplied = await suppliedInputsOf(site({ graph: nextBuild }));

    expect(supplied.scope.AmountDto).toMatchObject({ value: { amount: 5 } });
    // what the pause told stays as it was asked: the producers are told, never compared
    expect((await allOf(pauses))[0]?.input.expected).toMatchObject([{ producers: [] }, {}]);
  });

  it("LOW 2: a build that asks other fields opens a fresh ask under the next key — never a refused re-entry", async () => {
    const { site, pauses, sent } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await answered(pauses, BOTH);
    const fewer = { ...node, fields: [limit] };

    await expect(suppliedInputsOf(site({ node: fewer as never }))).rejects.toThrow(INTERRUPTED);
    await answered(pauses, { limit: { amount: 9 } });
    const supplied = await suppliedInputsOf(site({ node: fewer as never }));

    const all = await allOf(pauses);
    expect(all.map((one) => [one.stepKey, one.input.fields])).toEqual([
      [ASK_KEY, ["limit", "items"]],
      [`${ASK_KEY}@1`, ["limit"]],
    ]);
    expect(sent).toHaveLength(2);
    expect(supplied.scope.AmountDto).toMatchObject({ value: { amount: 9 } });
    // the first build's question again: its own answered ask, never the other one
    expect((await suppliedInputsOf(site())).scope.AmountDto).toMatchObject({
      value: { amount: 5 },
    });
  });

  it("a channel's decided(…) answer that does not fit holds the tree and leaves the pause pending", async () => {
    const { site, pauses } = setup(() =>
      Promise.resolve(ChannelOutcome.decided({ limit: { amount: "x" } })),
    );

    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(RequiredInputMissingError);
    expect(held).not.toBeInstanceOf(ValidationError.DtoInvalid);
    expect((await allOf(pauses))[0]?.status).toBe(PauseStatus.Pending);
  });

  it("a channel's decided(…) answer that fits goes on at once", async () => {
    const { site } = setup(() => Promise.resolve(ChannelOutcome.decided({ limit: { amount: 2 } })));

    const supplied = await suppliedInputsOf(site({ node: { ...node, fields: [limit] } as never }));

    expect(supplied.scope.AmountDto).toMatchObject({ value: { amount: 2 } });
  });

  it("a channel that cannot be asked holds the tree", async () => {
    const { site } = setup(() => Promise.reject(new Error("the desk is down")));

    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(RequiredInputMissingError);
  });
});

describe("#1571 MEDIUM 3: an expired ask holds the tree; a lift starts a new ask epoch", () => {
  it("expired, no lift since: the visit finds the same pause and holds the tree for its first field", async () => {
    const { site, pauses, sent } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await expired(pauses);

    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(HeldStepError);
    expect(held).toMatchObject({ node: "pay-action", field: "limit" });
    expect(sent).toHaveLength(1);
  });

  it("expired, then lifted: a new pause under the lift's epoch, asked again; the old one stays expired", async () => {
    const { site, pauses, sent, lifted } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await expired(pauses);
    await lifted();

    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);

    const all = await allOf(pauses);
    expect(all.map((one) => [one.stepKey, one.status])).toEqual([
      [ASK_KEY, PauseStatus.Cancelled],
      [`${ASK_KEY}@1`, PauseStatus.Pending],
    ]);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.pauseId).toBe(all[1]?.pauseId);
  });

  it("only an explicit lift starts an epoch: the hold policy's own lifts do not, each operator's does, uncapped", async () => {
    const { site, pauses, sent, lifted } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await expired(pauses);
    for (let lift = 0; lift < 3; lift += 1) await lifted(HOLD_POLICY_ACTOR);

    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);
    expect(held).toBeInstanceOf(HeldStepError);
    for (let lift = 1; lift <= 3; lift += 1) {
      await lifted();
      await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
      await expired(pauses);
    }

    expect((await allOf(pauses)).map((one) => one.stepKey)).toEqual([
      ASK_KEY,
      `${ASK_KEY}@1`,
      `${ASK_KEY}@2`,
      `${ASK_KEY}@3`,
    ]);
    // each new pause has an id of its own: its channel is told again, never deduplicated
    expect(new Set(sent.map((one) => one.pauseId)).size).toBe(4);
  });

  it("a lift while an ask waits (or was answered) keeps that ask: never a second one", async () => {
    const { site, pauses, sent, lifted } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await lifted();
    await lifted();

    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await answered(pauses, BOTH);
    const supplied = await suppliedInputsOf(site());

    expect(await allOf(pauses)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(supplied.scope.AmountDto).toMatchObject({ value: { amount: 5 } });
  });

  it("MEDIUM 1: held again after the second ask expired, a second lift asks again (the epoch never goes down)", async () => {
    const { site, pauses, sent, lifted } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await expired(pauses);
    await lifted();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await expired(pauses);
    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);
    expect(held).toBeInstanceOf(HeldStepError);
    await lifted();

    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);

    expect((await allOf(pauses)).map((one) => one.stepKey)).toEqual([
      ASK_KEY,
      `${ASK_KEY}@1`,
      `${ASK_KEY}@2`,
    ]);
    expect(sent).toHaveLength(3);
  });

  it("a lift before the ask closed is no lift of it: the tree is held again", async () => {
    const { site, pauses, sent, lifted } = setup();
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    await lifted();
    await expired(pauses);

    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(HeldStepError);
    expect(sent).toHaveLength(1);
  });

  it("without tree keys (a unit runner) no lift is seen: the first key", async () => {
    const { site, pauses } = setup();
    const { ask } = site();
    if (ask === undefined) throw new Error("the setup asks");
    const { trees: _none, ...pause } = ask.pause;

    await expect(suppliedInputsOf(site({ ask: { ...ask, pause } }))).rejects.toThrow(INTERRUPTED);

    expect((await allOf(pauses))[0]?.stepKey).toBe(ASK_KEY);
  });
});

describe("#1571 MEDIUM/LOW 4: a holder past its lease asks nobody", () => {
  const lost = new ExecutionLeaseLostError({
    message: "the lease is lost",
    scopeKey: "s",
  } as never);
  const frameWith = (assertHeld: () => void) => {
    const frame = testFrame();
    return {
      ...frame,
      execution: { ...frame.execution, lease: { assertHeld } as never },
    };
  };

  it("lost before the ask: refused, no pause opened, nothing sent", async () => {
    const { site, pauses, sent } = setup();

    await expect(
      suppliedInputsOf(
        site({
          frame: frameWith(() => {
            throw lost;
          }),
        }),
      ),
    ).rejects.toBe(lost);

    expect(await allOf(pauses)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("lost after the pause is opened, right before the send: refused, the pause unsent for the next holder", async () => {
    const { site, pauses, sent } = setup();
    let checks = 0;
    const frame = frameWith(() => {
      checks += 1;
      if (checks > 1) throw lost;
    });

    await expect(suppliedInputsOf(site({ frame }))).rejects.toBe(lost);

    const [pause] = await allOf(pauses);
    expect(pause).toMatchObject({ status: PauseStatus.Pending, isSent: false });
    expect(sent).toEqual([]);
    await expect(suppliedInputsOf(site())).rejects.toThrow(INTERRUPTED);
    expect(sent).toHaveLength(1);
  });
});

describe("#1571 LOW 5: a supplied value's metadata", () => {
  it("made by HoldMissingInputTask at its visit; a value built from it keeps it as a parent", () => {
    const visit = 3;
    const asked = {
      valueId: `${HOLD_MISSING_INPUT_PRODUCER}@pay-action:${String(visit)}/AmountDto`,
      slot: "AmountDto",
      producer: HOLD_MISSING_INPUT_PRODUCER,
      value: { amount: 5 },
      builtFrom: [],
    };
    const built = {
      valueId: "pay-action:3/NoteDto",
      slot: "NoteDto",
      producer: "pay-action",
      value: {},
      builtFrom: [asked.valueId],
    };
    const payGraph = asFixture<RuntimeGraph>({
      nodes: new Map([["pay-action", { component: OpsChannel }]]),
    });
    const view = { scope: { AmountDto: asked, NoteDto: built }, outdatedValues: [] };

    const own = metadataOf(payGraph, view, asked, asked.producer);
    const child = metadataOf(payGraph, view, built, built.producer);

    expect(own).toMatchObject({ createdBy: AskTask, visitNumber: 3, valueId: asked.valueId });
    expect(child?.parents.map((parent) => parent.valueId)).toEqual([asked.valueId]);
  });
});

class PagerChannel {
  readonly kind = "pager";
}

describe("#1571: the target the ask is sent to", () => {
  /** A target of two channels, the pager's first, with the target's own wait and assignees. */
  function twoChannels() {
    const sentBy: string[] = [];
    const sender = (name: string) => ({
      send: () => {
        sentBy.push(name);
        return Promise.resolve(ChannelOutcome.awaitReply());
      },
    });
    const flat: FlatChannel = {
      name: "ops-ask-channel",
      target: HOLD_MISSING_INPUT_TARGET,
      respondent: PauseRespondent.Delegate,
      sender: sender("ops"),
      expiresIn: hours(5),
    };
    const one = targetOfChannel(flat);
    const target = {
      ...one,
      assign: () => Promise.resolve(["owner"]),
      channels: new Map([
        ["pager-channel", { name: "pager-channel", sender: sender("pager"), cls: PagerChannel }],
        ["ops-ask-channel", { name: "ops-ask-channel", sender: sender("ops"), cls: OpsChannel }],
      ]),
    };
    return { target, sentBy };
  }

  /** The ask as `setup()` has it, the target and the policy given. */
  function askWith(
    target: ReturnType<typeof twoChannels>["target"],
    policy: Partial<MissingInputAsk["policy"]>,
  ) {
    const made = setup();
    const { ask } = made.site();
    if (ask === undefined) throw new Error("the setup asks");
    const own = { ...ask, policy: { ...ask.policy, ...policy }, targetOf: () => target as never };
    return { ...made, own };
  }

  it("of several channels the policy's own is the one asked; one the policy does not name leaves them as they are", async () => {
    const { target, sentBy } = twoChannels();
    const named = askWith(target, {});
    await expect(suppliedInputsOf(named.site({ ask: named.own }))).rejects.toThrow(INTERRUPTED);

    expect(sentBy).toEqual(["ops"]);
    expect((await allOf(named.pauses))[0]?.channel).toBe("ops-ask-channel");

    // a channel the target does not list narrows nothing: two channels and no selector is the target's own refusal
    const other = askWith(target, {
      channel: class Elsewhere {
        readonly kind = "elsewhere";
      },
    });
    await expect(suppliedInputsOf(other.site({ ask: other.own }))).rejects.toThrow(
      /2 channels and no @ChannelSelector/,
    );
    expect(sentBy).toEqual(["ops"]);
  });

  it("a policy with no wait and no assignees leaves the target's own wait and assignees", async () => {
    const { target } = twoChannels();
    const { site, pauses, own } = askWith(target, { timeout: undefined, assignees: undefined });

    await expect(suppliedInputsOf(site({ ask: own }))).rejects.toThrow(INTERRUPTED);

    const [pause] = await allOf(pauses);
    expect(pause?.expiresAt?.getTime()).toBe(clock.now().getTime() + hours(5));
    expect(pause?.assignees).toEqual(["owner"]);
  });

  it("the policy's wait and assignees win over the target's", async () => {
    const { target } = twoChannels();
    const { site, pauses, own } = askWith(target, {
      timeout: hours(1),
      assignees: ["desk", "ops"],
    });

    await expect(suppliedInputsOf(site({ ask: own }))).rejects.toThrow(INTERRUPTED);

    const [pause] = await allOf(pauses);
    expect(pause?.expiresAt?.getTime()).toBe(clock.now().getTime() + hours(1));
    expect(pause?.assignees).toEqual(["desk", "ops"]);
  });

  it("the pause tells which nodes produce each missing field", async () => {
    const { site, pauses } = setup();

    await expect(suppliedInputsOf(site({ graph: nextBuild }))).rejects.toThrow(INTERRUPTED);

    const [pause] = await allOf(pauses);
    expect(pause?.input.expected).toMatchObject([
      { field: "limit", producers: ["limit-action"] },
      { field: "items", producers: [] },
    ]);
  });

  it("a re-entry that finds the key's pause asking another question is refused, whichever part differs", async () => {
    const first = setup();
    await expect(suppliedInputsOf(first.site())).rejects.toThrow(INTERRUPTED);
    const frame = testFrame();
    const elsewhere = {
      ...frame,
      execution: {
        ...frame.execution,
        workflow: { ...frame.execution.workflow, name: "other-workflow" },
      },
    };
    const state = {
      scope: { [limit.slot]: { value: {} } },
      usage: [],
      path: [],
    } as never;
    const boundOf = (target: object, name: string | symbol): unknown => {
      const value: unknown = Reflect.get(target, name);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    };
    // the stale read of a store that does not show the pause yet: the key is the visit's own
    const stale = (): MissingInputAsk => {
      const { ask } = first.site();
      if (ask === undefined) throw new Error("the setup asks");
      return {
        ...ask,
        pause: {
          ...ask.pause,
          pauses: new Proxy(first.pauses, {
            get: (target, name) =>
              name === "findAllByTenantIdAndRootExecutionId"
                ? () => Promise.resolve([])
                : boundOf(target, name),
          }),
        },
      };
    };

    for (const over of [
      { frame: elsewhere },
      { node: { ...node, id: "other-action" } as never },
      { state },
    ])
      await expect(suppliedInputsOf(first.site({ ask: stale(), ...over }))).rejects.toThrow(
        /asks another question/,
      );
  });
});

describe("#1571: the ask inside a step tells the observers", () => {
  it("the channel's start names the target and the missing fields, its end the answer", async () => {
    const { site, pauses } = setup();
    const onChannelStart = vi.fn();
    const onChannelEnd = vi.fn();
    const { ask } = site();
    if (ask === undefined) throw new Error("the setup asks");
    const observed = { ...ask, observer: { onChannelStart, onChannelEnd } as never };
    const frame = testFrame();
    const run = () => runInFrame(frame, () => suppliedInputsOf(site({ ask: observed, frame })));

    await expect(run()).rejects.toThrow(INTERRUPTED);
    const [pause] = await allOf(pauses);
    await answered(pauses, BOTH);
    await run();

    expect(onChannelStart).toHaveBeenCalledTimes(1);
    expect(onChannelStart).toHaveBeenCalledWith(
      expect.objectContaining({
        name: HOLD_MISSING_INPUT_TARGET,
        input: pause?.input,
        executionId: frame.execution.executionId,
        step: expect.objectContaining({ nodeId: frame.step.nodeId }),
      }),
    );
    expect(onChannelEnd).toHaveBeenCalledTimes(1);
    expect(onChannelEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        name: HOLD_MISSING_INPUT_TARGET,
        output: BOTH,
        executionId: frame.execution.executionId,
      }),
    );
  });

  it("with no observer the ask goes on all the same", async () => {
    const { site, pauses } = setup();
    const frame = testFrame();
    const run = () => runInFrame(frame, () => suppliedInputsOf(site({ frame })));

    await expect(run()).rejects.toThrow(INTERRUPTED);
    await answered(pauses, BOTH);

    expect((await run()).scope.AmountDto).toMatchObject({ value: { amount: 5 } });
  });
});

describe("#1571: an ask the run's deadline bound", () => {
  it("expired, it fails the step with the run's deadline — after the budgets are refreshed, never held", async () => {
    const { site, pauses } = setup();
    const base = testFrame();
    const at = new Date(clock.now().getTime() + hours(1));
    const frame = {
      ...base,
      execution: { ...base.execution, deadline: { at: at.toISOString(), deadline: hours(1) } },
    };
    const refresh = vi.fn(() => Promise.resolve());
    const check = vi.fn();
    const budgets = { refresh, check } as never;
    const state = { scope: {}, usage: [], path: ["pay-flow"] } as never;
    const run = () =>
      runInFrame(frame, () => suppliedInputsOf(site({ frame, budgets, state }))).catch(
        (e: unknown) => e,
      );
    await expect(run()).resolves.toMatchObject({ message: expect.stringContaining("interrupt") });
    expect((await allOf(pauses))[0]?.expiryBound).toBe(PauseExpiryBound.RunDeadline);
    await expired(pauses);

    const failed = await run();

    expect(failed).toBeInstanceOf(LimitError.Deadline);
    expect(failed).toMatchObject({ path: ["pay-flow", "pay-action"] });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith([], ["pay-flow", "pay-action"], []);
  });
});

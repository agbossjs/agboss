/**
 * #1571 AC1 and AC2, the ask on its own: a node's missing required fields are asked one pause each, in declaration
 * order, under step keys that name the field — a re-entry (a takeover, a resume) finds the same pause and the channel is
 * asked once; an answer is validated as the field's shape before it is recorded and becomes a scope record; an expired
 * pause holds the tree as without an ask; no ask configured is the 0.1.3 hold.
 */
import { describe, expect, it } from "vitest";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import type { ChannelSenderAsk } from "../../../src/channels/channel-sender.js";
import { HOLD_MISSING_INPUT_TARGET } from "../../../src/channels/hold-targets.js";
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
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../../src/infrastructure/pause-notices.js";
import { PauseStatus } from "../../../src/infrastructure/pause-record.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { days, hours } from "../../../src/units/index.js";
import { Channel, HoldMissingInputTask } from "../../../src/index.js";
import { testFrame } from "../../helpers/frame.js";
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
  exits: { cases: new Map(), routes: new Map(), errors: [] },
};
const graph = { nodes: new Map([[node.id, node]]) } as unknown as RuntimeGraph;
const clock = new VirtualClock();
const answers = {
  savePauseAnswer: (): Promise<void> => Promise.resolve(),
  markPauseAnswerNotTaken: (): Promise<void> => Promise.resolve(),
  findPauseAnswersByTenantIdAndRootExecutionId: (): Promise<[]> => Promise.resolve([]),
};

/** A channel that keeps what it was asked and answers with `outcome` (or waits for a reply). */
function setup(
  outcome: () => Promise<unknown> = () => Promise.resolve(ChannelOutcome.awaitReply()),
) {
  const pauses = new InMemoryPausedExecutionRepository();
  const sent: ChannelSenderAsk[] = [];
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
    pause: { pauses, answers, checkpointer: undefined as never },
    targetOf: () => targetOfChannel(channel),
    clock,
  };
  const site = (overrides: Partial<MissingInputSite> = {}): MissingInputSite => ({
    graph,
    node: node as unknown as RuntimeNode,
    state: { scope: {}, usage: [], path: [] } as never,
    frame: testFrame(),
    ask,
    budgets: { refresh: () => Promise.resolve(), check: () => undefined } as never,
    signal: undefined,
    ...overrides,
  });
  return { pauses, sent, site };
}

const allOf = async (pauses: InMemoryPausedExecutionRepository) => {
  const frame = testFrame();
  return pauses.findAllByTenantIdAndRootExecutionId(
    frame.execution.tenant.tenantId,
    frame.execution.executionId,
  );
};

describe("#1571 AC1: the ask opens a pause per missing required field", () => {
  it("without an ask, the first missing field holds the tree as in 0.1.3, naming the node and the field", async () => {
    const { site } = setup();

    const held: unknown = await suppliedInputsOf(site({ ask: undefined })).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(RequiredInputMissingError);
    expect(held).toMatchObject({ node: "pay-action", field: "limit" });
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

  it("the pause is a PII-free ask under a field's step key, for the policy's assignees and wait, never a value", async () => {
    const { site, pauses, sent } = setup();

    // the channel waits for a reply: the step stops at LangGraph's interrupt()
    await suppliedInputsOf(site()).catch(() => undefined);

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
        field: "limit",
        slot: "AmountDto",
        dtoName: "AmountDto",
        producers: [],
      },
    });
    expect(pause?.stepKey).toBe(`${testFrame().step.idempotencyKey}:missing-input:limit`);
    expect(pause?.expiresAt?.getTime()).toBe(clock.now().getTime() + hours(2));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toEqual(pause?.input);
  });
});

describe("#1571 AC2: an answer is the field's value, and a re-entry never asks twice", () => {
  it("fields are asked in declaration order; a takeover re-enters, finds the pause and asks nobody again", async () => {
    const { site, pauses, sent } = setup();
    await suppliedInputsOf(site()).catch(() => undefined);
    const [first] = await allOf(pauses);
    await pauses.resolveByTenantIdAndPauseId(
      first?.tenantId ?? "",
      first?.pauseId ?? "",
      { decision: { amount: 5 }, actor: { id: "alice" } },
      clock.now(),
      NO_RECIPIENTS,
    );

    // a second instance enters the visit again: `limit` is answered, `items` is asked next — once
    await suppliedInputsOf(site()).catch(() => undefined);
    await suppliedInputsOf(site()).catch(() => undefined);

    const all = await allOf(pauses);
    expect(all.map((one) => one.input.field).sort()).toEqual(["items", "limit"]);
    expect(sent.map((one) => (one.input as { field: string }).field)).toEqual(["limit", "items"]);
    expect(all.find((one) => one.input.field === "limit")).toMatchObject({
      status: PauseStatus.Taken,
      answer: { decision: { amount: 5 } },
    });
  });

  it("every answer given gives scope records of the field's slot, produced by the ask, and who answered is kept", async () => {
    const decisions: Record<string, unknown> = { limit: { amount: 5 }, items: [{ amount: 1 }] };
    const { site, pauses } = setup(() => Promise.resolve(ChannelOutcome.awaitReply()));
    // each field is answered at once by its own pause: the resume's record, then the visit again
    for (let round = 0; round < 2; round += 1) {
      await suppliedInputsOf(site()).catch(() => undefined);
      for (const pause of await allOf(pauses))
        if (pause.status === PauseStatus.Pending)
          await pauses.resolveByTenantIdAndPauseId(
            pause.tenantId,
            pause.pauseId,
            { decision: decisions[String(pause.input.field)], actor: { id: "alice" } },
            clock.now(),
            NO_RECIPIENTS,
          );
    }

    const supplied = await suppliedInputsOf(site());

    expect(Object.keys(supplied.scope).sort()).toEqual(["AmountDto", "list:AmountDto"]);
    expect(supplied.scope.AmountDto).toMatchObject({
      slot: "AmountDto",
      producer: ASK_PRODUCER,
      value: { amount: 5 },
      builtFrom: [],
    });
    expect(supplied.scope["list:AmountDto"]).toMatchObject({ value: [{ amount: 1 }] });
  });

  it("a channel's decided(…) answer that does not fit the field holds the tree and leaves the pause pending", async () => {
    const { site, pauses } = setup(() => Promise.resolve(ChannelOutcome.decided({ amount: "x" })));

    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(RequiredInputMissingError);
    expect(held).not.toBeInstanceOf(ValidationError.DtoInvalid);
    expect((await allOf(pauses))[0]?.status).toBe(PauseStatus.Pending);
  });

  it("a channel's decided(…) answer that fits goes on at once", async () => {
    const { site } = setup(() => Promise.resolve(ChannelOutcome.decided({ amount: 2 })));

    const supplied = await suppliedInputsOf(site({ node: { ...node, fields: [limit] } as never }));

    expect(supplied.scope.AmountDto).toMatchObject({ value: { amount: 2 } });
  });

  it("a pause that expired unanswered holds the tree for its field, never fails it", async () => {
    const { site, pauses } = setup();
    await suppliedInputsOf(site()).catch(() => undefined);
    const [pause] = await allOf(pauses);
    await pauses.expireByTenantIdAndPauseId(
      pause?.tenantId ?? "",
      pause?.pauseId ?? "",
      {},
      new Date(clock.now().getTime() + hours(3)),
      NO_RECIPIENTS,
    );

    const held: unknown = await suppliedInputsOf(site()).catch((e: unknown) => e);

    expect(held).toBeInstanceOf(HeldStepError);
    expect(held).toMatchObject({ node: "pay-action", field: "limit" });
  });
});

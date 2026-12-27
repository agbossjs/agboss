/**
 * #1307c, #1356 (shard `pauses`) — the permission hooks of a pause's target on their own (`answer-permit.ts`): which
 * target a pause asks, what each hook is told (exactly, each optional part only when there), how an unresolvable
 * target, a throw, a rejection and any value but `true` refuse — with the message that names the pause and never the hook's
 * text — and when an operator act is refused because the target guards answers but not that act.
 */
import { OtherBuildError } from "../../src/app/answer-verdict.js";
import { describe, expect, it, vi } from "vitest";
import {
  assertAnswerPermitted,
  assertDeadlineNotGuarded,
  assertNotAnswerGuarded,
  assertReassignPermitted,
  assertTimeoutChangePermitted,
  reassignPermitsOf,
} from "../../src/app/answer-permit.js";
import {
  channelOfPause,
  permitsOf,
  goneChannelIn,
  targetOfPause,
  verifiesOf,
} from "../../src/app/answer-target.js";
import { anyAssigneeOf, assertAssigned } from "../../src/app/answer-assignee.js";
import { unanswerableWhy, unverifiedWhy } from "../../src/flow/runtime/pause-answerable.js";
import type { ChannelVerifies } from "../../src/channels/channel-handler.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { pauseKeyOf, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { seconds } from "../../src/units/index.js";

const PAUSE: PauseRecord = {
  ...pauseOf("p-1"),
  assignees: ["ann"],
  externalRef: "TICKET-1",
  expiresAt: new Date("2026-01-05T12:00:00.000Z"),
};
const BARE: PauseRecord = {
  ...pauseOf("p-2"),
  toolCall: undefined,
  channel: undefined,
  expiresAt: undefined,
};
const KEY = pauseKeyOf(PAUSE.tenantId, PAUSE.pauseId);
const ACTOR = { id: "manager-17", orgId: "hq" };

const warned = vi.fn();

/** The pause's channel, which verifies nothing: what a target has unless a test gives its own `channels`. */
const CHANNELS = new Map([[PAUSE.channel, { name: PAUSE.channel, sender: {} }]]);

/** The deps of the pause's workflow, whose target of the pause's name is `target`. */
const depsOf = (target: object | undefined, workflow = PAUSE.workflow) =>
  ({
    config: { name: workflow },
    graph: { nodes: new Map() },
    log: { warn: warned },
    targetOf: (name: string) => {
      if (name !== PAUSE.target) throw new Error(`Unknown pause target: ${name}`);
      return target === undefined || "channels" in target
        ? target
        : Object.assign(target, { channels: CHANNELS });
    },
  }) as never;

const thrownBy = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
};

const denied = (message: string, cause?: unknown) => ({
  isDenied: true,
  message,
  cause,
});
const deniedOf = (error: unknown) => ({
  isDenied: error instanceof PauseError.PermissionDenied,
  message: (error as Error).message,
  cause: (error as Error).cause,
});

describe("#1307c: the target a pause asks", () => {
  it("is its workflow's target of the pause's name; none of a workflow without targets is another build's, and named", () => {
    const target = { permitAnswer: () => Promise.resolve(true) };

    expect(targetOfPause(depsOf(target), PAUSE)).toBe(target);
    expect(permitsOf(depsOf(target))(PAUSE)).toBe(target.permitAnswer);
    expect(() =>
      targetOfPause(
        { config: { name: PAUSE.workflow }, graph: { nodes: new Map() } } as never,
        PAUSE,
      ),
    ).toThrow(new OtherBuildError("no pause target refund-tool-approval"));
    expect(() => targetOfPause(depsOf(undefined), PAUSE)).toThrow(
      new OtherBuildError("no pause target refund-tool-approval"),
    );
    expect(() => targetOfPause(depsOf(target), { ...PAUSE, target: "gone" })).toThrow(
      new OtherBuildError("no pause target gone"),
    );
  });
});

describe("#1307c: an answer's permission", () => {
  const permits = (hook: unknown) => ({ permits: () => hook }) as never;

  it("is told the pause and the answer — the actor, assignees, tool call and external reference only when there, the trail as copies", async () => {
    const hook = vi.fn((_call: unknown) => Promise.resolve(true));

    await assertAnswerPermitted(permits(hook), PAUSE, ACTOR, { approved: true });
    await assertAnswerPermitted(permits(hook), BARE, undefined, "no");

    expect(hook.mock.calls[0]?.[0]).toStrictEqual({
      actor: ACTOR,
      assignees: ["ann"],
      input: PAUSE.input,
      output: { approved: true },
      toolCall: PAUSE.toolCall,
      externalRef: "TICKET-1",
      trail: PAUSE.trail,
    });
    expect((hook.mock.calls[0]?.[0] as { trail: unknown[] }).trail[0]).not.toBe(PAUSE.trail[0]);
    expect(hook.mock.calls[1]?.[0]).toStrictEqual({
      input: BARE.input,
      output: "no",
      trail: BARE.trail,
    });
  });

  it("is given by a target with no hook, and by a hook that says exactly `true`", async () => {
    await expect(
      assertAnswerPermitted(permits(undefined), PAUSE, ACTOR, 1),
    ).resolves.toBeUndefined();
    await expect(
      assertAnswerPermitted(
        permits(() => Promise.resolve(true)),
        PAUSE,
        ACTOR,
        1,
      ),
    ).resolves.toBeUndefined();
  });

  it.each([false, "true", 1, undefined, null, {}])(
    "is refused by a hook that says %j, naming the pause and the hook",
    async (verdict) => {
      const error = await thrownBy(() =>
        assertAnswerPermitted(
          permits(() => Promise.resolve(verdict)),
          PAUSE,
          ACTOR,
          1,
        ),
      );

      expect(deniedOf(error)).toEqual(
        denied(`pause ${KEY}: its target's permitAnswer refused the answer`),
      );
    },
  );

  it("is refused by a hook that throws or rejects, the failure its cause and its text never the message's", async () => {
    const failure = new Error("secret text");

    const rejected = await thrownBy(() =>
      assertAnswerPermitted(
        permits(() => Promise.reject(failure)),
        PAUSE,
        ACTOR,
        1,
      ),
    );
    const thrown = await thrownBy(() =>
      assertAnswerPermitted(
        permits(() => {
          throw failure;
        }),
        PAUSE,
        ACTOR,
        1,
      ),
    );

    for (const error of [rejected, thrown])
      expect(deniedOf(error)).toEqual(
        denied(`pause ${KEY}: its target's permitAnswer failed, the answer is refused`, failure),
      );
  });

  it("is refused when the target cannot be resolved: whether it has the hook is unknown", async () => {
    const failure = new Error("container");
    const error = await thrownBy(() =>
      assertAnswerPermitted(
        {
          permits: () => {
            throw failure;
          },
        },
        PAUSE,
        ACTOR,
        1,
      ),
    );

    expect(deniedOf(error)).toEqual(
      denied(`pause ${KEY}: its target cannot be resolved, the answer is refused`, failure),
    );
  });
});

describe("#1307d: a reassignment's permission", () => {
  const ask = {
    actor: ACTOR,
    assignees: ["bob"],
    reason: "on leave",
    toTarget: class ToTarget {
      readonly mark = "t";
    },
    toChannel: class ToChannel {
      readonly mark = "c";
    },
    timeout: seconds(60),
  };

  it("is told where to, why and how long, besides what the pause has — each part only when there", async () => {
    const hook = vi.fn((_call: unknown) => Promise.resolve(true));
    const target = { permitReassign: hook };

    await assertReassignPermitted(depsOf(target), PAUSE, ask);
    await assertReassignPermitted(depsOf({ ...target, channels: new Map() }), BARE, {});

    expect(hook.mock.calls[0]?.[0]).toStrictEqual({
      actor: ACTOR,
      assignees: ["ann"],
      channel: PAUSE.channel,
      toAssignees: ["bob"],
      toTarget: ask.toTarget,
      toChannel: ask.toChannel,
      timeout: seconds(60),
      reason: "on leave",
      toolCall: PAUSE.toolCall,
      externalRef: "TICKET-1",
      input: PAUSE.input,
      target: PAUSE.target,
      trail: PAUSE.trail,
    });
    expect(hook.mock.calls[1]?.[0]).toStrictEqual({
      input: BARE.input,
      target: BARE.target,
      trail: BARE.trail,
    });
  });

  it("asks the target the caller names, never the workflow's, and is not refused for guarding answers then", async () => {
    const hook = vi.fn((_call: unknown) => Promise.resolve(true));
    const guarded = { permitAnswer: () => Promise.resolve(true) };

    await assertReassignPermitted(depsOf(guarded), PAUSE, ask, { permitReassign: hook } as never);

    expect(hook).toHaveBeenCalledOnce();
    expect(reassignPermitsOf(depsOf(guarded))(PAUSE)).toBeUndefined();
  });

  it("is refused for a target that guards answers but has no permitReassign, naming the pause and the act", async () => {
    const target = { permitAnswer: () => Promise.resolve(true) };

    const error = await thrownBy(() => assertReassignPermitted(depsOf(target), PAUSE, ask));

    expect(deniedOf(error)).toEqual(
      denied(
        `pause ${KEY}: its target guards answers with permitAnswer but has no permitReassign, so a reassignment is refused`,
      ),
    );
  });

  it.each([false, undefined])("is refused by a permitReassign that says %j", async (verdict) => {
    const error = await thrownBy(() =>
      assertReassignPermitted(
        depsOf({ permitReassign: () => Promise.resolve(verdict) }),
        PAUSE,
        ask,
      ),
    );

    expect(deniedOf(error)).toEqual(
      denied(`pause ${KEY}: its target's permitReassign refused the reassignment`),
    );
  });

  it("is refused when the target cannot be resolved, naming the act", async () => {
    const error = await thrownBy(() =>
      assertReassignPermitted(depsOf({}), { ...PAUSE, target: "gone" }, ask),
    );

    expect(deniedOf(error).isDenied).toBe(true);
    expect(deniedOf(error).message).toMatch(/: its target gone .* is not in this build/);
    expect((error as Error).cause).toHaveProperty("message", "no pause target gone");
    // the override asks nothing of the channel, and the target itself still has to be there
    const overridden = await thrownBy(() =>
      assertReassignPermitted(
        depsOf({}),
        { ...PAUSE, target: "gone" },
        { ...ask, anyAssignee: true },
      ),
    );
    expect(deniedOf(overridden)).toEqual(
      denied(
        `pause ${KEY}: its target cannot be resolved, the reassignment is refused`,
        (overridden as Error).cause,
      ),
    );
  });
});

describe("#1307, H2: an act of an operator on a pause whose target guards its answers", () => {
  const guarded = { permitAnswer: () => Promise.resolve(true) };

  it.each(["permitTimeoutChange", "permitReassign"] as const)(
    "is let through when the target declares %s, or guards no answer, or cannot be resolved",
    (hook) => {
      expect(() => {
        assertNotAnswerGuarded(
          depsOf({ ...guarded, [hook]: () => Promise.resolve(true) }),
          PAUSE,
          hook,
          "x",
        );
      }).not.toThrow();
      expect(() => {
        assertNotAnswerGuarded(depsOf({}), PAUSE, hook, "x");
      }).not.toThrow();
      expect(() => {
        assertNotAnswerGuarded(depsOf(guarded), { ...PAUSE, target: "gone" }, hook, "x");
      }).not.toThrow();
    },
  );

  it.each(["permitTimeoutChange", "permitReassign"] as const)(
    "is refused without %s, the message naming the pause, the hook and the act",
    (hook) => {
      let error: unknown;
      try {
        assertNotAnswerGuarded(depsOf(guarded), PAUSE, hook, "the act");
      } catch (caught) {
        error = caught;
      }

      expect(deniedOf(error)).toEqual(
        denied(
          `pause ${KEY}: its target guards answers with permitAnswer but has no ${hook}, so the act is refused`,
        ),
      );
    },
  );

  const guardedBy = (current: Date | undefined, next: Date | undefined): boolean => {
    try {
      assertDeadlineNotGuarded(depsOf(guarded), { ...PAUSE, expiresAt: current }, next);
      return false;
    } catch (error) {
      expect(deniedOf(error).message).toBe(
        `pause ${KEY}: its target guards answers with permitAnswer but has no permitTimeoutChange, so a change that is not a longer deadline is refused`,
      );
      return true;
    }
  };

  it("is guarded for a deadline that shortens: an earlier one, none where there was one, one where there was none; the same or a longer one, or none for none, passes", () => {
    const at = new Date("2026-01-05T12:00:00.000Z");
    const earlier = new Date("2026-01-05T11:00:00.000Z");
    const later = new Date("2026-01-05T13:00:00.000Z");

    expect(guardedBy(at, earlier)).toBe(true);
    expect(guardedBy(at, undefined)).toBe(true);
    expect(guardedBy(undefined, at)).toBe(true);
    expect(guardedBy(at, new Date(at))).toBe(false);
    expect(guardedBy(at, later)).toBe(false);
    expect(guardedBy(undefined, undefined)).toBe(false);
  });
});

describe("#1307: a timeout change's permission", () => {
  it("is told how long, why and the pause's deadline now as a copy, each part only when there", async () => {
    const hook = vi.fn((_call: unknown) => Promise.resolve(true));
    const target = { permitTimeoutChange: hook };

    await assertTimeoutChangePermitted(depsOf(target), PAUSE, {
      actor: ACTOR,
      timeout: seconds(90),
      reason: "needs more time",
    });
    await assertTimeoutChangePermitted(depsOf({ ...target, channels: new Map() }), BARE, {
      timeout: seconds(5),
    });

    expect(hook.mock.calls[0]?.[0]).toStrictEqual({
      actor: ACTOR,
      assignees: ["ann"],
      currentExpiresAt: PAUSE.expiresAt,
      reason: "needs more time",
      toolCall: PAUSE.toolCall,
      externalRef: "TICKET-1",
      input: PAUSE.input,
      timeout: seconds(90),
      trail: PAUSE.trail,
    });
    expect((hook.mock.calls[0]?.[0] as { currentExpiresAt: Date }).currentExpiresAt).not.toBe(
      PAUSE.expiresAt,
    );
    expect(hook.mock.calls[1]?.[0]).toStrictEqual({
      input: BARE.input,
      timeout: seconds(5),
      trail: BARE.trail,
    });
  });

  it("is given by a target with no hook, refused by one that says no, or whose target is gone — naming the act", async () => {
    await expect(
      assertTimeoutChangePermitted(depsOf({}), PAUSE, {
        actor: { id: "ann" },
        timeout: seconds(5),
      }),
    ).resolves.toBeUndefined();
    const stranger = await thrownBy(() =>
      assertTimeoutChangePermitted(depsOf({}), PAUSE, { timeout: seconds(5) }),
    );
    expect(deniedOf(stranger).message).toBe(
      `pause ${KEY} is assigned to someone else: only an assignee may change its deadline`,
    );
    const no = await thrownBy(() =>
      assertTimeoutChangePermitted(
        depsOf({ permitTimeoutChange: () => Promise.resolve(false) }),
        PAUSE,
        {
          timeout: seconds(5),
        },
      ),
    );
    const gone = await thrownBy(() =>
      assertTimeoutChangePermitted(
        depsOf({}),
        { ...PAUSE, target: "gone" },
        { timeout: seconds(5), anyAssignee: true },
      ),
    );

    expect(deniedOf(no).message).toBe(
      `pause ${KEY}: its target's permitTimeoutChange refused the timeout change`,
    );
    expect(deniedOf(gone).message).toBe(
      `pause ${KEY}: its target cannot be resolved, the timeout change is refused`,
    );
  });
});

describe("a pause that names assignees: who may answer it", () => {
  const refusalOf = (
    pause: PauseRecord,
    actor?: { readonly id: string },
    permits: () => (() => Promise<boolean>) | undefined = () => undefined,
    verifies: () => ChannelVerifies = () => ({}),
  ) =>
    thrownBy(() => {
      assertAssigned({ permits, verifies }, pause, { actor });
    });

  it("one of them, by the exact id; anyone else and nobody is refused, no assignee named", async () => {
    const two = { ...PAUSE, assignees: ["ann", "eve"] };

    expect(await refusalOf(two, { id: "ann" })).toBeUndefined();
    expect(await refusalOf(two, { id: "eve" })).toBeUndefined();
    for (const actor of [{ id: "Ann" }, { id: "ann " }, { id: "bob" }])
      expect(deniedOf(await refusalOf(two, actor))).toEqual(
        denied(`pause ${KEY} is assigned to someone else: only an assignee may answer it`),
      );
  });

  it("no assignee, an empty list and an owner's pause leave it to the other checks", async () => {
    const bob = { id: "bob" };

    expect(await refusalOf({ ...PAUSE, assignees: undefined }, bob)).toBeUndefined();
    expect(await refusalOf({ ...PAUSE, assignees: [] }, bob)).toBeUndefined();
    expect(
      await refusalOf({ ...PAUSE, respondent: PauseRespondent.Owner }, { id: "owner-1" }),
    ).toBeUndefined();
  });

  it("a target's permitAnswer alone decides; one that cannot be resolved refuses", async () => {
    const cause = new Error("container closed");

    expect(
      await refusalOf(PAUSE, { id: "bob" }, () => () => Promise.resolve(true)),
    ).toBeUndefined();
    expect(deniedOf(await refusalOf(PAUSE, { id: "bob" }, () => undefined)).isDenied).toBe(true);
    expect(
      deniedOf(
        await refusalOf(PAUSE, { id: "ann" }, () => {
          throw cause;
        }),
      ),
    ).toEqual(denied(`pause ${KEY}: its target cannot be resolved, the answer is refused`, cause));
  });

  it("a channel that is not found refuses whoever acts, on a pause for nobody too; one that verifies nothing does not", async () => {
    const cause = new TypeError("channel gone is not in this build");
    const unknown = () => {
      throw cause;
    };
    for (const pause of [PAUSE, { ...PAUSE, assignees: undefined }]) {
      const refused = deniedOf(await refusalOf(pause, { id: "ann" }, undefined, unknown));
      expect(refused.isDenied).toBe(true);
      expect(refused.message).toMatch(/is not in this build.*the pause stays open/);
      expect(await refusalOf(pause, { id: "ann" })).toBeUndefined();
    }
    // an override that says so, and the thread's owner, ask nothing of the channel
    const by = { actor: { id: "op" }, anyAssignee: true };
    const parts = { permits: () => undefined, verifies: unknown };
    expect(() => {
      assertAssigned(parts, PAUSE, by);
      assertAssigned(parts, { ...PAUSE, respondent: PauseRespondent.Owner }, { actor: ACTOR });
    }).not.toThrow();
  });

  it("nobody's name is refused on an assigned pause whatever the hook or the override says", async () => {
    const allows = () => () => Promise.resolve(true);
    expect(deniedOf(await refusalOf(PAUSE, undefined, allows))).toEqual(
      denied(`pause ${KEY} is assigned: an answer that names nobody is refused`),
    );
    const parts = { permits: allows, verifies: () => ({}) };
    expect(() => {
      assertAssigned(parts, PAUSE, { anyAssignee: true });
    }).toThrow(PauseError.PermissionDenied);
  });

  it("anyAssigneeOf checks boolean values strictly and includes issues on rejection", () => {
    expect(anyAssigneeOf("PauseCallerOptions", { anyAssignee: true })).toStrictEqual({
      anyAssignee: true,
    });
    const off = anyAssigneeOf("PauseCallerOptions", { anyAssignee: false });
    expect(off).toStrictEqual({});
    expect(Object.hasOwn(off, "anyAssignee")).toBe(false);
    expect(anyAssigneeOf("PauseCallerOptions", {})).toStrictEqual({});

    let caught: unknown;
    try {
      anyAssigneeOf("PauseCallerOptions", { anyAssignee: "yes" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      dto: "PauseCallerOptions",
      issues: [{ path: "anyAssignee", reason: "anyAssignee is true or false" }],
    });
  });

  it("unassigned delegate pause allows nobody, and denied without cause has no cause property", () => {
    const unassigned: PauseRecord = {
      ...PAUSE,
      assignees: undefined,
      assigneeGroups: undefined,
      assigneeOrgId: undefined,
    };
    const parts = { permits: () => undefined, verifies: () => ({ orgId: "hq" }) };
    expect(() => {
      assertAssigned(parts, unassigned, { actor: undefined });
    }).not.toThrow();

    let caught: unknown;
    try {
      assertAssigned(parts, PAUSE, { actor: { id: "ann", orgId: "other" } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PauseError.PermissionDenied);
    expect(Object.hasOwn(caught as object, "cause")).toBe(false);
    expect((caught as Error).message).toContain(
      ": its channel serves another organisation than the actor's",
    );
  });

  it("refuses unverified or missing channel with explicit reason text", () => {
    const noChannel: PauseRecord = { ...PAUSE, channel: undefined };
    const cause = new Error("missing");
    let caught: unknown;
    try {
      assertAssigned(
        {
          permits: () => undefined,
          verifies: () => {
            throw cause;
          },
        },
        noChannel,
        { actor: { id: "ann" } },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PauseError.PermissionDenied);
    expect((caught as Error).message).toContain("(none recorded)");

    const groupPause: PauseRecord = {
      ...PAUSE,
      channel: undefined,
      assignees: undefined,
      assigneeGroups: ["G1"],
    };
    let groupCaught: unknown;
    try {
      assertAssigned({ permits: () => undefined, verifies: () => ({}) }, groupPause, {
        actor: { id: "ann" },
      });
    } catch (error) {
      groupCaught = error;
    }
    expect(groupCaught).toBeInstanceOf(PauseError.PermissionDenied);
    expect((groupCaught as Error).message).toContain("channel  does not verify");
  });
});

describe("#1520: the target and the channel of a pause in this build", () => {
  const channel = { name: PAUSE.channel, sender: { verifies: { orgs: true } } };
  const channels = new Map([[PAUSE.channel, channel]]);

  it("are found by their names; what the channel says it verifies is read, nothing for one that says none", () => {
    expect(channelOfPause(depsOf({ channels }), PAUSE)).toBe(channel);
    expect(verifiesOf(depsOf({ channels }))(PAUSE)).toEqual({ orgs: true });
    const silent = new Map([[PAUSE.channel, { ...channel, sender: {} }]]);
    expect(verifiesOf(depsOf({ channels: silent }))(PAUSE)).toEqual({});
  });

  it("a pause of a target with no channel asks nothing; one that recorded none where there are some is unknown", () => {
    expect(channelOfPause(depsOf({ channels: new Map() }), BARE)).toBeUndefined();
    expect(verifiesOf(depsOf({ channels: new Map() }))(BARE)).toEqual({});
    expect(() => channelOfPause(depsOf({ channels }), BARE)).toThrow(/none recorded/);
    let missingCause: unknown;
    try {
      targetOfPause(depsOf({ channels }, "other-workflow"), PAUSE);
    } catch (error) {
      missingCause = error;
    }
    expect(missingCause).toBeInstanceOf(OtherBuildError);
    expect((missingCause as Error).cause).toBeUndefined();
  });

  it.each([
    ["channel", { ...PAUSE, channel: "gone-channel" }],
    ["target", { ...PAUSE, target: "gone-target" }],
    [
      "workflow, though another one has a target of that name",
      { ...PAUSE, workflow: "gone-workflow" },
    ],
  ])("a %s that is not found throws and is logged, with no pause id", (_what, pause) => {
    const deps = depsOf({ channels });
    warned.mockClear();
    expect(() => verifiesOf(deps)(pause)).toThrow(OtherBuildError);
    expect(warned).toHaveBeenCalledExactlyOnceWith(
      "pause.channel-not-found",
      expect.stringContaining(pause.channel ?? "(none recorded)"),
      { tenantId: pause.tenantId, executionId: pause.rootExecutionId },
    );
    expect(JSON.stringify(warned.mock.calls)).not.toContain(PAUSE.pauseId);
  });

  it("logs (none recorded) when a pause without a channel hits a target that has channels", () => {
    const deps = depsOf({ channels });
    warned.mockClear();
    expect(() => verifiesOf(deps)(BARE)).toThrow(OtherBuildError);
    expect(warned).toHaveBeenCalledExactlyOnceWith(
      "pause.channel-not-found",
      expect.stringContaining("(none recorded)"),
      { tenantId: BARE.tenantId, executionId: BARE.rootExecutionId },
    );
  });

  it("of an application's workflows only the pause's own can say its channel is gone", () => {
    const own = depsOf({ channels: new Map() });
    const other = { config: { name: "other-workflow" }, graph: { nodes: new Map() } } as never;
    const said = (...workflows: never[]) => goneChannelIn(workflows, PAUSE, "new-channel");
    warned.mockClear();

    // no workflow of that name: another application's pause
    expect(said()).toBeUndefined();
    expect(said(other)).toBeUndefined();
    // pause without a channel does not report a gone channel even when own workflow has channels
    expect(goneChannelIn([depsOf({ channels })], BARE, "new-channel")).toBeUndefined();
    // one of them has the channel
    expect(said(own, depsOf({ channels }))).toBeUndefined();
    expect(warned).not.toHaveBeenCalled();
    // its channel, or its whole target, is gone
    for (const gone of [own, depsOf(undefined)]) {
      const refused = said(other, gone);
      expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
      expect(refused?.message).toContain(`pause ${KEY} was asked through another channel`);
    }
    expect(warned).toHaveBeenCalledTimes(2);
    expect(warned).toHaveBeenNthCalledWith(1, "pause.channel-not-found", expect.any(String), {
      tenantId: PAUSE.tenantId,
      executionId: PAUSE.rootExecutionId,
    });
    expect(warned).toHaveBeenNthCalledWith(2, "pause.channel-not-found", expect.any(String), {
      tenantId: PAUSE.tenantId,
      executionId: PAUSE.rootExecutionId,
    });
  });

  it("pause-answerable checks undefined verifies, matching orgId, owner respondent, and permitAnswer", () => {
    expect(unverifiedWhy("c", { orgId: "T1" }, { assigneeOrgId: "T1" })).toBeUndefined();
    expect(unverifiedWhy("c", undefined, { assigneeOrgId: "T1" })).toContain("does not verify");
    expect(unverifiedWhy("c", undefined, { assigneeGroups: ["G1"] })).toContain("does not verify");
    const bareChannel = { name: "c", sender: { send: () => Promise.resolve(undefined) } };
    const groups = { assigneeGroups: ["G1"] };
    expect(
      unanswerableWhy({ respondent: PauseRespondent.Owner }, bareChannel, groups),
    ).toBeUndefined();
    expect(
      unanswerableWhy(
        { respondent: PauseRespondent.Delegate, permitAnswer: () => Promise.resolve(true) },
        bareChannel,
        groups,
      ),
    ).toBeUndefined();
    expect(
      unanswerableWhy({ respondent: PauseRespondent.Delegate }, bareChannel, groups),
    ).toContain("does not verify");
  });
});

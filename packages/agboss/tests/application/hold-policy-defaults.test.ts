/**
 * #1552 AC1: the per-reason hold policy and its safe defaults. With nothing declared, every reason is escalated and
 * none is ever cancelled; a lift is tried for the reasons a build can be proven to fix; `@Workflow({ holdPolicy })`
 * wins over `@Application({ holdPolicy })` field by field, and the application's over the defaults.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ESCALATE_AFTER,
  DEFAULT_MAX_AUTO_LIFT_ATTEMPTS,
  resolvedHoldPolicy,
  type HoldPolicy,
} from "../../src/application/hold-policy.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { days, hours, minutes } from "../../src/units/index.js";

class PagerChannel {
  readonly name = "PagerChannel";
}
class SlackChannel {
  readonly name = "SlackChannel";
}
class OnCallChannel {
  readonly name = "OnCallChannel";
}

describe("#1552 AC1: the defaults", () => {
  it.each([
    [HoldReason.RestoredValueInvalid, true],
    [HoldReason.NoCompatibleBuild, true],
    [HoldReason.ModelSnapshotMismatch, true],
    [HoldReason.VariantUnavailable, true],
    [HoldReason.CheckpointUnreadable, false],
    [HoldReason.RequiredInputMissing, false],
    [HoldReason.EffectOutcomeUnknown, false],
    [HoldReason.AnswerNotTaken, false],
    [HoldReason.TakeoverLimit, false],
    [HoldReason.Unrecognised, false],
  ])("%s: auto-lift %s, escalated after 4 hours, never cancelled", (reason, lifts) => {
    const policy = resolvedHoldPolicy(reason, undefined, undefined);

    expect(policy).toEqual({
      autoLift: { enabled: lifts, minHoldAge: 0, maxAttempts: 3 },
      escalation: {
        enabled: true,
        channel: undefined,
        assignees: [],
        escalateAfter: hours(4),
        escalateTo: { channel: undefined, assignees: [] },
      },
    });
    expect("ttl" in policy).toBe(false);
  });

  it("the defaults are 4 hours and 3 attempts", () => {
    expect(DEFAULT_ESCALATE_AFTER).toBe(hours(4));
    expect(DEFAULT_MAX_AUTO_LIFT_ATTEMPTS).toBe(3);
  });
});

describe("#1850: an effect of unknown outcome is a person's to look at", () => {
  it("neither lifted nor cancelled, whatever a JavaScript caller wrote; told where it says", () => {
    const written: object = { autoLift: true, ttl: days(1), escalation: { channel: PagerChannel } };
    const application: HoldPolicy = { [HoldReason.EffectOutcomeUnknown]: written };
    const policy = resolvedHoldPolicy(HoldReason.EffectOutcomeUnknown, application, undefined);

    expect(policy.autoLift.enabled).toBe(false);
    expect("ttl" in policy).toBe(false);
    expect(policy.escalation.channel).toBe(PagerChannel);
  });
});

describe("#1851: a reason this build does not know", () => {
  it("is never lifted or cancelled on its own, whatever a JavaScript caller wrote; it is escalated as told", () => {
    const written = {
      escalation: { assignees: ["ops"] },
      [HoldReason.Unrecognised]: { autoLift: true, ttl: days(1) },
    } as unknown;

    const policy = resolvedHoldPolicy(HoldReason.Unrecognised, written as HoldPolicy, undefined);

    expect(policy.autoLift.enabled).toBe(false);
    expect("ttl" in policy).toBe(false);
    expect(policy.escalation).toMatchObject({ enabled: true, assignees: ["ops"] });
  });
});

describe("#1552 AC1: the workflow over the application over the defaults", () => {
  const application: HoldPolicy = {
    escalation: { channel: PagerChannel, assignees: ["ops"], escalateAfter: hours(2) },
    [HoldReason.NoCompatibleBuild]: {
      autoLift: { enabled: true, minHoldAge: minutes(5), maxAttempts: 2 },
      ttl: days(7),
    },
    [HoldReason.RestoredValueInvalid]: { autoLift: false },
  };

  it("the application's inherited escalation and a reason's own lift and ttl", () => {
    expect(resolvedHoldPolicy(HoldReason.NoCompatibleBuild, application, undefined)).toEqual({
      autoLift: { enabled: true, minHoldAge: minutes(5), maxAttempts: 2 },
      escalation: {
        enabled: true,
        channel: PagerChannel,
        assignees: ["ops"],
        escalateAfter: hours(2),
        escalateTo: { channel: PagerChannel, assignees: ["ops"] },
      },
      ttl: days(7),
    });
    expect(
      resolvedHoldPolicy(HoldReason.RestoredValueInvalid, application, undefined).autoLift.enabled,
    ).toBe(false);
  });

  it("a workflow's field wins, the fields it leaves out are the application's", () => {
    const workflow: HoldPolicy = {
      escalation: { assignees: ["desk-team"] },
      [HoldReason.NoCompatibleBuild]: {
        autoLift: { enabled: true, maxAttempts: 5 },
        escalation: { escalateTo: { channel: OnCallChannel } },
      },
      [HoldReason.RestoredValueInvalid]: { autoLift: true },
    };

    expect(resolvedHoldPolicy(HoldReason.NoCompatibleBuild, application, workflow)).toEqual({
      autoLift: { enabled: true, minHoldAge: minutes(5), maxAttempts: 5 },
      escalation: {
        enabled: true,
        channel: PagerChannel,
        assignees: ["desk-team"],
        escalateAfter: hours(2),
        escalateTo: { channel: OnCallChannel, assignees: ["desk-team"] },
      },
      ttl: days(7),
    });
    expect(
      resolvedHoldPolicy(HoldReason.RestoredValueInvalid, application, workflow).autoLift.enabled,
    ).toBe(true);
  });

  it("escalation: false silences a reason; true keeps the inherited escalation; an escalateTo's assignees are its own", () => {
    const workflow: HoldPolicy = {
      [HoldReason.RequiredInputMissing]: { escalation: false },
      [HoldReason.ModelSnapshotMismatch]: { escalation: true },
      [HoldReason.NoCompatibleBuild]: {
        escalation: { channel: SlackChannel, escalateTo: { assignees: ["cto"] } },
      },
    };

    expect(
      resolvedHoldPolicy(HoldReason.RequiredInputMissing, application, workflow).escalation.enabled,
    ).toBe(false);
    expect(
      resolvedHoldPolicy(HoldReason.ModelSnapshotMismatch, application, workflow).escalation,
    ).toMatchObject({
      enabled: true,
      channel: PagerChannel,
    });
    expect(
      resolvedHoldPolicy(HoldReason.NoCompatibleBuild, application, workflow).escalation,
    ).toEqual({
      enabled: true,
      channel: SlackChannel,
      assignees: ["ops"],
      escalateAfter: hours(2),
      escalateTo: { channel: SlackChannel, assignees: ["cto"] },
    });
  });

  it("a field set to undefined is not set: the level under it shows through", () => {
    const workflow = {
      [HoldReason.NoCompatibleBuild]: { ttl: undefined, autoLift: undefined },
      escalation: { channel: undefined },
    } as HoldPolicy;

    const policy = resolvedHoldPolicy(HoldReason.NoCompatibleBuild, application, workflow);

    expect(policy.ttl).toBe(days(7));
    expect(policy.autoLift.maxAttempts).toBe(2);
    expect(policy.escalation.channel).toBe(PagerChannel);
  });

  it("a workflow alone, with no application policy, sits on the defaults", () => {
    const policy = resolvedHoldPolicy(HoldReason.CheckpointUnreadable, undefined, {
      [HoldReason.CheckpointUnreadable]: { autoLift: { enabled: true } },
    });

    expect(policy.autoLift).toEqual({ enabled: true, minHoldAge: 0, maxAttempts: 3 });
    expect(policy.escalation.escalateAfter).toBe(hours(4));
  });
});

describe("#1552 AC1: an unreadable checkpoint is never cancelled on a timer", () => {
  it("a ttl a JavaScript caller wrote under checkpoint-unreadable is dropped at run time (the assembly refuses it too)", () => {
    const written: HoldPolicy = Object.fromEntries([
      [HoldReason.CheckpointUnreadable, { ttl: hours(1) }],
    ]);

    expect(
      resolvedHoldPolicy(HoldReason.CheckpointUnreadable, written, written).ttl,
    ).toBeUndefined();
    expect("ttl" in resolvedHoldPolicy(HoldReason.CheckpointUnreadable, written, undefined)).toBe(
      false,
    );
  });

  it("a TypeScript caller does not compile it", () => {
    const policy: HoldPolicy = {
      // @ts-expect-error — `ttl` is `never` under checkpoint-unreadable
      [HoldReason.CheckpointUnreadable]: { ttl: hours(1) },
    };

    expect(policy).toBeDefined();
  });
});

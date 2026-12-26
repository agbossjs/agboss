/**
 * #1571 AC1: the ask for a missing required input is opt-in and merged field by field (`@Workflow` over `@Application`
 * over the defaults, `ask: false` turning an inherited ask off), and `agboss check` refuses one that names no channel,
 * a channel that is no listed `@Channel` of `HoldMissingInputTask`, or a wait shorter than a second.
 */
import { describe, expect, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import type { HoldPolicy } from "../../src/application/hold-policy.js";
import { AskLevel, resolvedAskMissingInput } from "../../src/application/hold-policy-ask.js";
import { askChannelIgnoredWarnings } from "../../src/application/start-log.js";
import { describedHoldAskOf, holdAskLine } from "../../src/describe/hold-ask.js";
import {
  askChannelProblems,
  askDurationProblems,
} from "../../src/flow/analyse/rules/hold-policy-ask-rules.js";
import { holdPolicyViolations } from "../../src/flow/analyse/rules/hold-policy-rules.js";
import {
  Channel,
  ChannelInterpreter,
  ChannelOutcome,
  HoldEscalationNotice,
  HoldMissingInputTask,
  HoldReason,
} from "../../src/index.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";

@Channel({ name: "ops-ask-channel", target: HoldMissingInputTask, ttl: days(1) })
class OpsChannel {
  send(): Promise<ChannelOutcome<typeof HoldMissingInputTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Channel({ name: "pager-ask-channel", target: HoldEscalationNotice, ttl: days(1) })
class PagerChannel {
  send(): Promise<ChannelOutcome<typeof HoldEscalationNotice>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

const key = HoldReason.RequiredInputMissing;
const policy = (ask: unknown): HoldPolicy => ({ [key]: { ask } }) as HoldPolicy;

describe("#1571: the ask of a workflow, merged field by field", () => {
  it("is off by default", () => {
    expect(resolvedAskMissingInput(undefined, undefined)).toEqual({
      enabled: false,
      channel: undefined,
      assignees: undefined,
      timeout: undefined,
    });
  });

  it("a channel turns it on; assignees and timeout come with it", () => {
    const ask = resolvedAskMissingInput(
      policy({ channel: OpsChannel, assignees: ["ops"], timeout: minutes(30) }),
      undefined,
    );

    expect(ask).toEqual({
      enabled: true,
      channel: OpsChannel,
      assignees: ["ops"],
      timeout: minutes(30),
    });
  });

  it("a workflow's fields win over the application's, the rest is inherited", () => {
    const ask = resolvedAskMissingInput(
      policy({ channel: OpsChannel, assignees: ["ops"] }),
      policy({ timeout: hours(1) }),
    );

    expect(ask).toMatchObject({
      enabled: true,
      channel: OpsChannel,
      assignees: ["ops"],
      timeout: hours(1),
    });
  });

  it("ask: false of a workflow turns an inherited ask off, ask: true with no channel asks nobody", () => {
    expect(resolvedAskMissingInput(policy({ channel: OpsChannel }), policy(false)).enabled).toBe(
      false,
    );
    expect(resolvedAskMissingInput(policy(true), undefined).enabled).toBe(false);
    expect(
      resolvedAskMissingInput(policy({ channel: OpsChannel, enabled: false }), undefined).enabled,
    ).toBe(false);
  });
});

describe("#1571 Q2: a level that names a channel turns the ask on there; the more specific level wins", () => {
  it("the application says ask: false, the workflow names a channel: on", () => {
    const ask = resolvedAskMissingInput(policy(false), policy({ channel: OpsChannel }));

    expect(ask).toMatchObject({ enabled: true, channel: OpsChannel });
    expect(ask.channelIgnoredAt).toBeUndefined();
  });

  it("the application names a channel, the workflow says ask: false: off — ask: false is { enabled: false }", () => {
    const flag = resolvedAskMissingInput(policy({ channel: OpsChannel }), policy(false));
    const object = resolvedAskMissingInput(
      policy({ channel: OpsChannel }),
      policy({ enabled: false }),
    );

    expect(flag).toEqual(object);
    expect(flag.enabled).toBe(false);
  });

  it("a level that says enabled: false beside a channel: off wins there, and the level is named", () => {
    const own = resolvedAskMissingInput(undefined, policy({ channel: OpsChannel, enabled: false }));
    const inherited = resolvedAskMissingInput(
      policy({ channel: OpsChannel, enabled: false }),
      undefined,
    );
    // a workflow that turns it on again wins over the application's contradiction
    const over = resolvedAskMissingInput(
      policy({ channel: OpsChannel, enabled: false }),
      policy({ enabled: true }),
    );

    expect(own).toMatchObject({ enabled: false, channelIgnoredAt: [AskLevel.Workflow] });
    expect(inherited).toMatchObject({ enabled: false, channelIgnoredAt: [AskLevel.Application] });
    expect(over).toMatchObject({ enabled: true, channelIgnoredAt: [AskLevel.Application] });
  });

  it("[ask.channel-ignored] warns once per level: the application's once, a workflow's by its name", () => {
    const workflowOf = (name: string, holdPolicy: HoldPolicy | undefined) =>
      ({
        config: { name },
        askMissingInput: resolvedAskMissingInput(
          policy({ channel: OpsChannel, enabled: false }),
          holdPolicy,
        ),
      }) as never;

    const warnings = askChannelIgnoredWarnings([
      workflowOf("a-workflow", undefined),
      workflowOf("b-workflow", policy({ channel: OpsChannel, enabled: false })),
    ]);

    expect(warnings.map((one) => one.code)).toEqual(["ask.channel-ignored", "ask.channel-ignored"]);
    expect(warnings[0]?.message).toContain("the application's holdPolicy");
    expect(warnings[1]?.message).toContain("b-workflow: holdPolicy");
    expect(askChannelIgnoredWarnings([{ askMissingInput: undefined } as never])).toEqual([]);
  });

  it("agboss describe tells the resolved ask: on with its channel, assignees and wait, off, or ignored", () => {
    const on = resolvedAskMissingInput(
      policy({ channel: OpsChannel, assignees: ["ops"], timeout: minutes(30) }),
      undefined,
    );
    const ignored = resolvedAskMissingInput(
      policy({ channel: OpsChannel, enabled: false }),
      undefined,
    );

    expect(describedHoldAskOf(on)).toEqual({
      enabled: true,
      channel: "ops-ask-channel",
      assignees: ["ops"],
      timeout: minutes(30),
    });
    expect(holdAskLine(on)).toBe(
      "hold ask: on via ops-ask-channel · assignees ops · timeout 30 min",
    );
    expect(describedHoldAskOf(undefined)).toEqual({ enabled: false, assignees: [] });
    expect(holdAskLine(undefined)).toBe("hold ask: off");
    expect(holdAskLine(ignored)).toBe(
      "hold ask: off (channel ignored at application: enabled: false)",
    );
  });
});

const problemsOf = (options: Partial<ApplicationOptions>): string[] =>
  holdPolicyViolations({
    name: "ask-rule-application",
    workflows: [],
    providers: [OpsChannel, PagerChannel],
    ...options,
  } as ApplicationOptions).map((found) => `[${found.code}] ${found.message}`);

describe("#1571 AC1: [hold-policy.invalid-channel] and [hold-policy.invalid-duration] of the ask", () => {
  it("a listed channel of HoldMissingInputTask and a positive wait are fine", () => {
    expect(
      problemsOf({ holdPolicy: policy({ channel: OpsChannel, timeout: minutes(30) }) }),
    ).toEqual([]);
  });

  it("an ask that is on with no channel is refused", () => {
    const found = problemsOf({ holdPolicy: policy(true) });

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("[hold-policy.invalid-channel]");
    expect(found[0]).toContain("ask is on but names no channel");
  });

  it("a channel of another target, or one that is not listed, is refused", () => {
    const wrong = problemsOf({ holdPolicy: policy({ channel: PagerChannel }) });
    const unlisted = problemsOf({ holdPolicy: policy({ channel: OpsChannel }), providers: [] });

    expect(wrong[0]).toContain("is no @Channel({ target: HoldMissingInputTask })");
    expect(unlisted[0]).toContain("is not listed in @Application({ channels })");
  });

  it("a wait shorter than a second is refused, once", () => {
    const found = problemsOf({ holdPolicy: policy({ channel: OpsChannel, timeout: 10 }) });

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("[hold-policy.invalid-duration]");
    expect(found[0]).toContain("required-input-missing.ask.timeout");
    expect(
      problemsOf({ holdPolicy: policy({ channel: OpsChannel, timeout: seconds(1) }) }),
    ).toEqual([]);
  });
});

describe("#1520: [hold-policy.invalid-assignees]", () => {
  it.each([
    ["an empty list", [], "one to 100"],
    ["a blank text", ["ops", ""], "a key's text"],
    ["a misspelt group", [{ grup: "C-1" }], "{ group }"],
    ["one person twice", ["ops", "ops"], "named once"],
    ["what is no list", "ops", "a list"],
  ])("%s is refused: it would let nobody answer, never everybody", (_what, assignees, why) => {
    const found = problemsOf({ holdPolicy: policy({ channel: OpsChannel, assignees }) });

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("[hold-policy.invalid-assignees]");
    expect(found[0]).toContain("required-input-missing.ask.assignees");
    expect(found[0]).toContain(why);
  });

  it("persons, groups and none are fine", () => {
    for (const assignees of [["ops"], [{ group: "C-1" }, { id: "ann", orgId: "T-1" }], undefined])
      expect(problemsOf({ holdPolicy: policy({ channel: OpsChannel, assignees }) })).toEqual([]);
  });
});

describe("#1571: the ask on the edges of its levels", () => {
  it("a level with other reasons but none for the ask says nothing of it", () => {
    expect(
      resolvedAskMissingInput({ [HoldReason.NoCompatibleBuild]: { autoLift: false } }, {}),
    ).toStrictEqual({
      enabled: false,
      channel: undefined,
      assignees: undefined,
      timeout: undefined,
    });
  });

  it("an ask that is off tells no channel, no wait and no ignored level — keys and all", () => {
    const off = describedHoldAskOf(resolvedAskMissingInput(policy(false), undefined));
    const bare = describedHoldAskOf(
      resolvedAskMissingInput(policy({ channel: OpsChannel }), undefined),
    );

    expect(off).toStrictEqual({ enabled: false, assignees: [] });
    expect(bare).toStrictEqual({ enabled: true, channel: "ops-ask-channel", assignees: [] });
    expect(holdAskLine(resolvedAskMissingInput(policy(false), undefined))).toBe("hold ask: off");
  });

  it("agboss describe: no assignees and no wait are not told; several are joined with a comma and a space", () => {
    const bare = resolvedAskMissingInput(policy({ channel: OpsChannel }), undefined);
    const many = resolvedAskMissingInput(
      policy({ channel: OpsChannel, enabled: false }),
      policy({ channel: OpsChannel, enabled: false, assignees: ["ops", "desk"] }),
    );

    expect(holdAskLine(bare)).toBe("hold ask: on via ops-ask-channel");
    expect(holdAskLine(many)).toBe(
      "hold ask: off (channel ignored at application, workflow: enabled: false)",
    );
    expect(
      holdAskLine(
        resolvedAskMissingInput(
          policy({ channel: OpsChannel, assignees: ["ops", "desk"] }),
          undefined,
        ),
      ),
    ).toBe("hold ask: on via ops-ask-channel · assignees ops, desk");
    expect(describedHoldAskOf(many)).toStrictEqual({
      enabled: false,
      channel: "ops-ask-channel",
      assignees: ["ops", "desk"],
      channelIgnoredAt: [AskLevel.Application, AskLevel.Workflow],
    });
  });

  it("preserves permitAnswer and channelInterpreter (decorated name or class name) in resolved and described ask", () => {
    @ChannelInterpreter({ name: "ops-interpreter", model: "test-model" } as never)
    class NamedInterpreter {
      readonly mark = "named";
    }
    class PlainInterpreter {
      readonly mark = "plain";
    }
    const permitAnswer = () => true;

    const withNamed = resolvedAskMissingInput(
      policy({ channel: OpsChannel, permitAnswer, channelInterpreter: NamedInterpreter }),
      undefined,
    );
    expect(withNamed.permitAnswer).toBe(permitAnswer);
    expect(withNamed.channelInterpreter).toBe(NamedInterpreter);
    expect(describedHoldAskOf(withNamed)).toMatchObject({
      channelInterpreter: "ops-interpreter",
    });
    expect(holdAskLine(withNamed)).toBe(
      "hold ask: on via ops-ask-channel · interpreter ops-interpreter",
    );

    const withPlain = resolvedAskMissingInput(
      policy({ channel: OpsChannel, channelInterpreter: PlainInterpreter }),
      undefined,
    );
    expect(describedHoldAskOf(withPlain)).toMatchObject({
      channelInterpreter: "PlainInterpreter",
    });
    expect(holdAskLine(withPlain)).toBe(
      "hold ask: on via ops-ask-channel · interpreter PlainInterpreter",
    );

    const withoutOptional = resolvedAskMissingInput(policy({ channel: OpsChannel }), undefined);
    expect("permitAnswer" in withoutOptional).toBe(false);
    expect("channelInterpreter" in withoutOptional).toBe(false);
    expect("channelInterpreter" in describedHoldAskOf(withoutOptional)).toBe(false);
  });
});

describe("#1571: the rules of the ask on their edges", () => {
  const level = (holdPolicy?: HoldPolicy) => ({ options: { holdPolicy } });
  const anonymous = (() =>
    class {
      readonly mark = "anonymous";
    })();

  it("a wait is a finite number of at least a second: a string, infinity, NaN and 999 are refused", () => {
    for (const timeout of ["5000", Infinity, NaN, 999, -5000, null])
      expect(askDurationProblems(policy({ timeout }))).toHaveLength(1);
    for (const timeout of [1000, 86_400_000, undefined])
      expect(askDurationProblems(policy({ timeout }))).toEqual([]);
    expect(askDurationProblems(policy(true))).toEqual([]);
    expect(askDurationProblems(policy({ timeout: "x" }))[0]).toBe(
      "required-input-missing.ask.timeout is no duration of at least seconds(1)",
    );
  });

  it("only the level that turns the ask on is told it has no channel — once", () => {
    const listed = new Set([OpsChannel]);
    const quiet = [
      policy({ assignees: ["a"] }),
      policy({ timeout: seconds(5) }),
      policy({ enabled: false }),
    ];

    for (const on of [policy(true), policy({ enabled: true })]) {
      expect(askChannelProblems(on, listed, [], on)).toHaveLength(1);
      // the workflow's own level says nothing of turning it on: only the application's is told
      for (const own of quiet)
        expect(askChannelProblems(own, listed, [level(own)], on)).toEqual([]);
    }
    expect(askChannelProblems(policy(false), listed, [], policy(false))).toEqual([]);
  });

  it("it is told when any workflow it reaches has no channel, and not when each one has", () => {
    const listed = new Set([OpsChannel]);
    const on = policy({ enabled: true });
    const named = level(policy({ channel: OpsChannel }));

    expect(askChannelProblems(on, listed, [named, level(undefined)], on)).toHaveLength(1);
    expect(askChannelProblems(on, listed, [level(undefined), named], on)).toHaveLength(1);
    // the channel is the workflow's own: the application's level is satisfied there
    expect(askChannelProblems(on, listed, [named], on)).toEqual([]);
    expect(askChannelProblems(on, listed, [named, named], on)).toEqual([]);
    // a workflow that turns the ask off needs none
    expect(askChannelProblems(on, listed, [level(policy({ enabled: false }))], on)).toEqual([]);
    // an application with no workflow listed is read on its own
    expect(askChannelProblems(on, listed, [], on)).toHaveLength(1);
    expect(askChannelProblems(on, listed, [], policy({ channel: OpsChannel }))).toEqual([]);
  });

  it("a channel is named in the problem, an anonymous class by a label", () => {
    const listed = new Set([OpsChannel]);

    expect(askChannelProblems(policy({ channel: PagerChannel }), listed, [], undefined)).toEqual([
      "required-input-missing.ask.channel PagerChannel is no @Channel({ target: HoldMissingInputTask })",
    ]);
    expect(askChannelProblems(policy({ channel: anonymous }), listed, [], undefined)).toEqual([
      "required-input-missing.ask.channel (anonymous class) is no @Channel({ target: HoldMissingInputTask })",
    ]);
    expect(askChannelProblems(policy({ channel: OpsChannel }), new Set(), [], undefined)).toEqual([
      "required-input-missing.ask.channel OpsChannel is not listed in @Application({ channels })",
    ]);
  });
});

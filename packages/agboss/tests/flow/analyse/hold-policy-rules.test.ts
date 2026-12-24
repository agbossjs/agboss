/**
 * #1552 AC1: `agboss check` refuses a hold policy that could lose money or never tell anybody — a `ttl` on an
 * unreadable checkpoint, a `ttl` on a workflow whose effects a cancel does not undo (a child's too), an escalation
 * channel that is no listed channel of `HoldEscalationNotice`, a duration that is none — every problem at once, on the
 * application and on each workflow. The rules load only for an application that declares a `holdPolicy`.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../../src/application/assemble.js";
import type { ApplicationOptions } from "../../../src/application/application.js";
import type { HoldPolicy } from "../../../src/application/hold-policy.js";
import { holdPolicyViolations } from "../../../src/flow/analyse/rules/hold-policy-rules.js";
import type { Class } from "../../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import {
  Application,
  Channel,
  ChannelOutcome,
  HoldEscalationNotice,
  HoldReason,
  Tool,
} from "../../../src/index.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { Ttl, days, hours, seconds } from "../../../src/units/index.js";
import { onStart } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "../fixtures/budgets.js";

@WorkflowFinish({
  name: "hold-rule-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class HoldRuleFinish {}

let made = 0;

/** A workflow that runs `nodes` in order (an agent's tools, an action, a child workflow). */
function workflowOf(
  nodes: readonly { readonly node: Class; readonly kind: "action" | "agent" | "workflow" }[],
  holdPolicy?: HoldPolicy,
): Class {
  const id = `hold-rule-${String((made += 1))}`;
  @WorkflowStart({ name: `${id}-workflow-start`, description: id, input: WorkflowStartTextDto })
  class Start {}
  let path = onStart(Start);
  for (const { node, kind } of nodes)
    path =
      kind === "agent"
        ? path.toAgent(node)
        : kind === "action"
          ? path.toAction(node)
          : path.toWorkflow(node);
  @Workflow({
    name: `${id}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [path.toFinish(HoldRuleFinish)],
    ...(holdPolicy === undefined ? {} : { holdPolicy }),
  })
  class Made {}
  return Made;
}

@Action({ timeout: seconds(5), name: "hold-read-action", description: "x", effect: "read-only" })
class ReadAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({ timeout: seconds(5), name: "hold-refund-action", description: "x", effect: "idempotent" })
class RefundAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(5),
  name: "hold-charge-action",
  description: "x",
  effect: "idempotent",
  compensateWith: RefundAction,
})
class ChargeAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({ timeout: seconds(5), name: "hold-ship-action", description: "x", effect: "idempotent" })
class ShipAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Tool({
  name: "hold-lookup-tool",
  description: "x",
  effect: "read-only",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
})
class LookupTool {
  execute(): WorkflowFinishTextDto {
    return { text: "" };
  }
}

@Tool({
  name: "hold-email-tool",
  description: "x",
  effect: "at-least-once",
  reason: "an email twice is acceptable",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
})
class EmailTool {
  execute(): WorkflowFinishTextDto {
    return { text: "" };
  }
}

@Agent({
  name: "hold-reader-agent",
  description: "x",
  prompt: "./x.prompt.md",
  tools: [LookupTool],
})
class ReaderAgent {}

@Agent({
  name: "hold-mailer-agent",
  description: "x",
  prompt: "./x.prompt.md",
  tools: [LookupTool, EmailTool],
})
class MailerAgent {}

@Channel({ name: "hold-pager-channel", target: HoldEscalationNotice, ttl: days(1) })
class PagerChannel {
  send(): Promise<ChannelOutcome<typeof HoldEscalationNotice>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

class NotAChannel {
  readonly name = "NotAChannel";
}

const codesOf = (options: Partial<ApplicationOptions>): string[] =>
  holdPolicyViolations({
    name: "hold-rule-application",
    workflows: [],
    ...options,
  } as ApplicationOptions).map((found) => `[${found.code}] ${found.message}`);

describe("#1552 AC1: [hold-policy.ttl-on-unreadable]", () => {
  it("a ttl under checkpoint-unreadable, on the application or a workflow", () => {
    const unreadable = Object.fromEntries([
      [HoldReason.CheckpointUnreadable, { ttl: hours(1) }],
    ]) as HoldPolicy;
    const found = codesOf({
      holdPolicy: unreadable,
      workflows: [workflowOf([{ node: ReadAction, kind: "action" }], unreadable)],
    });

    expect(found.filter((one) => one.startsWith("[hold-policy.ttl-on-unreadable]"))).toHaveLength(
      2,
    );
    expect(found[0]).toContain("hold-rule-application: holdPolicy.checkpoint-unreadable.ttl");
  });
});

describe("#1851: [hold-policy.action-on-unrecognised]", () => {
  /** A policy of the reason as a JavaScript caller may write it. */
  const unrecognised = (own: object): HoldPolicy =>
    Object.fromEntries([[HoldReason.Unrecognised, own]]) as HoldPolicy;

  it("a ttl and an autoLift under unrecognised, on the application or a workflow: each named", () => {
    const workflow = workflowOf(
      [{ node: ReadAction, kind: "action" }],
      unrecognised({ autoLift: { enabled: true } }),
    );

    expect(
      codesOf({
        holdPolicy: unrecognised({ autoLift: true, ttl: hours(1) }),
        workflows: [workflow],
      }),
    ).toEqual([
      expect.stringMatching(
        /^\[hold-policy\.action-on-unrecognised\] hold-rule-application: holdPolicy\.unrecognised\.autoLift: /u,
      ),
      expect.stringMatching(
        /^\[hold-policy\.action-on-unrecognised\] hold-rule-application: holdPolicy\.unrecognised\.ttl: /u,
      ),
      expect.stringMatching(
        /^\[hold-policy\.action-on-unrecognised\] hold-rule-\d+-workflow: holdPolicy\.unrecognised\.autoLift: /u,
      ),
    ]);
  });

  it("an escalation under unrecognised is allowed", () => {
    expect(
      codesOf({
        holdPolicy: unrecognised({ escalation: { escalateAfter: hours(1) } }),
        workflows: [workflowOf([{ node: ReadAction, kind: "action" }])],
      }),
    ).toEqual([]);
  });
});

describe("#1552 AC1: [hold-policy.ttl-without-undo]", () => {
  const ttl: HoldPolicy = { [HoldReason.NoCompatibleBuild]: { ttl: days(7) } };

  it("read-only steps and undone actions: a ttl is allowed", () => {
    const workflow = workflowOf([
      { node: ReadAction, kind: "action" },
      { node: ChargeAction, kind: "action" },
      { node: ReaderAgent, kind: "agent" },
    ]);

    expect(codesOf({ holdPolicy: ttl, workflows: [workflow] })).toEqual([]);
  });

  it("an action without compensateWith and a tool that is not read-only: each named", () => {
    const workflow = workflowOf([
      { node: ShipAction, kind: "action" },
      { node: MailerAgent, kind: "agent" },
    ]);

    expect(codesOf({ workflows: [workflowOf([], ttl), workflow], holdPolicy: ttl })).toEqual([
      expect.stringMatching(
        /^\[hold-policy\.ttl-without-undo\] hold-rule-application: holdPolicy sets a ttl, but a cancel of hold-rule-\d+-workflow does not undo hold-ship-action, hold-email-tool/u,
      ),
    ]);
  });

  it("a child workflow that does not undo its effects counts for its parent", () => {
    const child = workflowOf([{ node: ShipAction, kind: "action" }]);
    const parent = workflowOf([{ node: child, kind: "workflow" }], ttl);

    expect(codesOf({ workflows: [parent] })).toEqual([
      expect.stringContaining("does not undo hold-ship-action"),
    ]);
  });

  it("no ttl: nothing to undo", () => {
    const workflow = workflowOf([{ node: ShipAction, kind: "action" }], {
      [HoldReason.NoCompatibleBuild]: { autoLift: true },
    });

    expect(codesOf({ workflows: [workflow] })).toEqual([]);
  });
});

describe("#1552 AC1: [hold-policy.invalid-channel]", () => {
  it("a listed channel of HoldEscalationNotice is accepted; an unlisted one and a class that is no such channel are not", () => {
    expect(
      codesOf({ providers: [PagerChannel], holdPolicy: { escalation: { channel: PagerChannel } } }),
    ).toEqual([]);
    expect(
      codesOf({
        holdPolicy: {
          escalation: { channel: PagerChannel, escalateTo: { channel: NotAChannel } },
          [HoldReason.RestoredValueInvalid]: { escalation: { channel: NotAChannel } },
        },
      }),
    ).toEqual([
      "[hold-policy.invalid-channel] hold-rule-application: holdPolicy.escalation.channel PagerChannel is not listed in @Application({ channels })",
      "[hold-policy.invalid-channel] hold-rule-application: holdPolicy.escalation.escalateTo.channel NotAChannel is no @Channel({ target: HoldEscalationNotice })",
      "[hold-policy.invalid-channel] hold-rule-application: holdPolicy.restored-value-invalid.escalation.channel NotAChannel is no @Channel({ target: HoldEscalationNotice })",
    ]);
  });
});

describe("#1552 AC1: [hold-policy.invalid-duration] and [limits.count-invalid]", () => {
  it("non-positive ttl and escalateAfter, a negative minHoldAge, a maxAttempts below 1 or not whole", () => {
    const policy = Object.fromEntries([
      ["escalation", { escalateAfter: 0 }],
      [
        HoldReason.NoCompatibleBuild,
        { ttl: -1, autoLift: { enabled: true, minHoldAge: -5, maxAttempts: 0 } },
      ],
      [
        HoldReason.RestoredValueInvalid,
        {
          ttl: Number.NaN,
          escalation: { escalateAfter: -1 },
          autoLift: { enabled: true, maxAttempts: 1.5 },
        },
      ],
      [
        HoldReason.RequiredInputMissing,
        { autoLift: { enabled: true, minHoldAge: 0, maxAttempts: 1 } },
      ],
    ]) as HoldPolicy;

    expect(codesOf({ holdPolicy: policy })).toEqual([
      "[hold-policy.invalid-duration] hold-rule-application: holdPolicy.escalation.escalateAfter is no positive duration",
      "[hold-policy.invalid-duration] hold-rule-application: holdPolicy.restored-value-invalid.escalation.escalateAfter is no positive duration",
      "[hold-policy.invalid-duration] hold-rule-application: holdPolicy.restored-value-invalid.ttl is no positive duration",
      "[hold-policy.invalid-duration] hold-rule-application: holdPolicy.no-compatible-build.ttl is no positive duration",
      "[hold-policy.invalid-duration] hold-rule-application: holdPolicy.no-compatible-build.autoLift.minHoldAge is no duration of 0 or more",
      "[limits.count-invalid] hold-rule-application: holdPolicy.restored-value-invalid.autoLift.maxAttempts is no whole number from 1",
      "[limits.count-invalid] hold-rule-application: holdPolicy.no-compatible-build.autoLift.maxAttempts is no whole number from 1",
    ]);
  });

  it("boolean policies and plain values have nothing to check", () => {
    expect(
      codesOf({
        holdPolicy: {
          escalation: { escalateAfter: hours(1) },
          [HoldReason.NoCompatibleBuild]: { autoLift: false, escalation: true },
        },
      }),
    ).toEqual([]);
  });
});

describe("#1552 AC1: at assembly", () => {
  it("createApp / agboss check refuse a policy that breaks a rule, with the code, before anything starts", async () => {
    const workflow = workflowOf([{ node: ShipAction, kind: "action" }]);
    @Application({
      name: "hold-rule-assembly-application",
      version: "1.0.0",
      workflows: [workflow],
      budgets: TEST_BUDGETS,
      holdPolicy: { [HoldReason.NoCompatibleBuild]: { ttl: days(1) } },
    })
    class HoldRuleApplication {}

    const failed = await applicationOf(HoldRuleApplication).catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(ConfigError.GraphRules);
    expect(String(failed)).toContain("[hold-policy.ttl-without-undo]");
  });

  it("an unknown key of holdPolicy is [decorator.unknown-option]", async () => {
    @Application({
      name: "hold-rule-key-application",
      version: "1.0.0",
      workflows: [workflowOf([{ node: ReadAction, kind: "action" }])],
      budgets: TEST_BUDGETS,
      holdPolicy: Object.fromEntries([["ask", { enabled: true }]]),
    })
    class HoldKeyApplication {}

    const failed = await applicationOf(HoldKeyApplication).catch((error: unknown) => error);

    expect(String(failed)).toContain("[decorator.unknown-option]");
    expect(String(failed)).toContain("ask is not an option of @Application (in holdPolicy)");
  });
});

describe("#1552 AC1: the rules' edges", () => {
  const found = (options: Partial<ApplicationOptions>) =>
    holdPolicyViolations({
      name: "hold-rule-application",
      workflows: [],
      ...options,
    } as ApplicationOptions);

  it("an infinite ttl or minHoldAge is no duration; 0 is a minHoldAge; an autoLift without maxAttempts is fine", () => {
    const policy = Object.fromEntries([
      [
        HoldReason.NoCompatibleBuild,
        { ttl: Number.POSITIVE_INFINITY, autoLift: { enabled: true } },
      ],
      [
        HoldReason.RestoredValueInvalid,
        { autoLift: { enabled: true, minHoldAge: Number.POSITIVE_INFINITY } },
      ],
      [HoldReason.RequiredInputMissing, { autoLift: { enabled: true, minHoldAge: 0 } }],
    ]);

    expect(found({ holdPolicy: policy }).map((one) => one.message)).toEqual([
      "hold-rule-application: holdPolicy.restored-value-invalid.autoLift.minHoldAge is no duration of 0 or more",
      "hold-rule-application: holdPolicy.no-compatible-build.ttl is no positive duration",
    ]);
  });

  it("each violation names its owner; a ttl without undo names the steps too", () => {
    const workflow = workflowOf([{ node: ShipAction, kind: "action" }]);
    const violations = found({
      holdPolicy: {
        escalation: { escalateAfter: 0 as never },
        [HoldReason.NoCompatibleBuild]: { ttl: days(1) },
      },
      workflows: [workflow],
    });

    expect(violations.map((one) => [one.code, one.nodes])).toEqual([
      ["hold-policy.invalid-duration", ["hold-rule-application"]],
      ["hold-policy.ttl-without-undo", ["hold-rule-application", "hold-ship-action"]],
    ]);
  });

  it("a workflow's own ttl is reported under the workflow's name", () => {
    const workflow = workflowOf([{ node: ShipAction, kind: "action" }], {
      [HoldReason.NoCompatibleBuild]: { ttl: days(1) },
    });
    const [only] = found({ workflows: [workflow] });

    expect(only?.message).toMatch(
      /^hold-rule-\d+-workflow: holdPolicy sets a ttl, but a cancel of hold-rule-\d+-workflow does not undo hold-ship-action/u,
    );
    expect(only?.nodes).toEqual([
      expect.stringMatching(/^hold-rule-\d+-workflow$/u),
      "hold-ship-action",
    ]);
  });

  it("a class listed as a workflow that is none (a JavaScript caller) is skipped, an application ttl included", () => {
    class NotAWorkflow {
      readonly name = "not";
    }

    expect(
      found({
        workflows: [NotAWorkflow, ReadAction],
        holdPolicy: { [HoldReason.NoCompatibleBuild]: { ttl: days(1) } },
      }),
    ).toEqual([]);
  });

  it("an anonymous channel class is named so; an escalation of null is no escalation", () => {
    const anonymous = [
      class {
        readonly kind = "anonymous";
      },
    ][0];
    if (anonymous === undefined) throw new Error("a class");
    const policy = Object.fromEntries([
      ["escalation", { channel: anonymous }],
      [HoldReason.NoCompatibleBuild, { escalation: null }],
    ]);

    expect(found({ holdPolicy: policy }).map((one) => one.message)).toEqual([
      "hold-rule-application: holdPolicy.escalation.channel (anonymous class) is no @Channel({ target: HoldEscalationNotice })",
    ]);
  });

  it("a tool that is no @Tool in an agent's list is not one a cancel leaves standing", () => {
    class LooseTool {
      readonly name = "loose";
    }
    @Agent({
      name: "hold-loose-agent",
      description: "x",
      prompt: "./x.prompt.md",
      tools: [LooseTool],
    })
    class LooseAgent {}

    expect(
      found({
        workflows: [workflowOf([{ node: LooseAgent, kind: "agent" }])],
        holdPolicy: { [HoldReason.NoCompatibleBuild]: { ttl: days(1) } },
      }),
    ).toEqual([]);
  });
});

describe("#1552 AC1: a node class that is no component (a JavaScript caller)", () => {
  it("is no step a cancel leaves standing, and an agent without tools has none", () => {
    class LooseNode {
      readonly kind = "loose";
    }
    @Agent({ name: "hold-toolless-agent", description: "x", prompt: "./x.prompt.md" })
    class ToolessAgent {}

    expect(
      holdPolicyViolations({
        name: "hold-rule-application",
        workflows: [
          workflowOf([
            { node: LooseNode, kind: "action" },
            { node: ToolessAgent, kind: "agent" },
          ]),
        ],
        holdPolicy: { [HoldReason.NoCompatibleBuild]: { ttl: days(1) } },
      } as Partial<ApplicationOptions> as ApplicationOptions),
    ).toEqual([]);
  });
});

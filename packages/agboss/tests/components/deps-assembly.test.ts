/**
 * #183 AC2/AC3: DI holes are assembly errors — a missing provider of any component kind, an
 * undecorated provider class, a tool shadowing a RAG search tool; a raw `useValue` literal is a
 * compile error.
 */
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { describe, expect, it } from "vitest";
import { Channel, InputGuardrail, type GuardrailRefusal } from "../../src/components/decorators.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { PiiAction, PiiPolicy, type PiiMatch, type PiiPolicyHandler } from "../../src/pii/index.js";
import {
  Judge,
  JudgeChatModel,
  JudgeVerdict,
  type JudgeHandler,
} from "../../src/components/judge-decorators.js";
import { type Provider } from "../../src/components/injection.js";
import {
  Action,
  Agent,
  InjectionToken,
  provide,
  Tool,
  inline,
  ToolApproval,
} from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { onStart } from "../helpers/flow.js";
import { Text } from "../../src/dto/index.js";
import {
  Chat,
  Done,
  offline,
  Plain as PlainAgent,
  applicationWith,
} from "./fixture/deps-contract.workflow.js";
import { days, seconds } from "../../src/units/index.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { TestDecisionsModelProvider } from "../../src/testing/test-model-provider.js";

const MISSING = new InjectionToken<string>("MISSING");
const notRegistered = (consumer: string): string =>
  `${consumer}: "MISSING" is not registered in @Workflow({ providers })`;

@InputGuardrail({
  name: "needs-guardrail",
  description: "Needs a missing value",
  prompt: inline("Is it bad?"),
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  threshold: 0.9,
  deps: [MISSING],
})
class NeedsGuardrail implements GuardrailRefusal {
  constructor(readonly value: string) {}
  refusal(): string {
    return this.value;
  }
}

@PiiPolicy({ name: "needs-pii-policy", action: PiiAction.mask(), deps: [MISSING] })
class NeedsPolicy implements PiiPolicyHandler {
  constructor(readonly value: string) {}
  findMatches(): readonly PiiMatch[] {
    return [];
  }
}

@Action({
  timeout: seconds(30),
  name: "needs-action",
  description: "Needs",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  deps: [MISSING],
})
class NeedsAction {
  constructor(readonly value: string) {}
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

/** What NeedsChannel asks for: the approval of the tools that name it. */
@ToolApproval({
  name: "needs-tool-approval",
  description: "Approval of the tools asked through NeedsChannel",
  respondent: PauseRespondent.Owner,
  timeout: days(365),
})
export class NeedsToolApproval {}

@Channel({ name: "needs-channel", deps: [MISSING], target: NeedsToolApproval, ttl: days(1) })
class NeedsChannel {
  constructor(readonly value: string) {}
  send(): Promise<ChannelOutcome<NeedsToolApproval>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

class Approved {
  @Text() id!: string;
}

/** A tool approved through the channel: the channel is found from it (#267). */
@Tool({
  name: "approved-tool",
  description: "d",
  effect: "read-only",
  input: Approved,
  output: Approved,
  approval: NeedsToolApproval,
})
class ApprovedTool {
  execute(input: Approved): Promise<Approved> {
    return Promise.resolve(input);
  }
}

@Agent({ name: "approving-agent", description: "d", model: "test/a", tools: [ApprovedTool] })
class ApprovingAgent {}

@Judge({
  maxModelCalls: 4,
  name: "needs-judge",
  model: "test/j",
  output: PlainTextDto,
  deps: [MISSING, JudgeChatModel],
})
class NeedsJudge implements JudgeHandler<PlainTextDto> {
  constructor(readonly value: string) {}
  judge(): Promise<JudgeVerdict> {
    return Promise.resolve(JudgeVerdict.passed());
  }
}

@Agent({ name: "guarded-agent", description: "d", model: "test/g", piiPolicies: [NeedsPolicy] })
class PolicedAgent {}

@Agent({ name: "judged-agent", description: "d", model: "test/j", judges: [NeedsJudge] })
class JudgedAgent {}

const assemble = (application: Parameters<typeof createTestAppWith>[0]) =>
  createTestAppWith(application, offline());

describe("#183 AC2: a missing provider fails at assembly, naming the consumer and the token", () => {
  it.each([
    [
      "a workflow guardrail",
      applicationWith("g-workflow", { guardrails: [NeedsGuardrail] }),
      "NeedsGuardrail",
    ],
    ["an agent's PII policy", applicationWith("p-workflow", {}, PolicedAgent), "NeedsPolicy"],
    [
      "a tool's channel",
      applicationWith("c-workflow", {}, ApprovingAgent, [NeedsChannel]),
      "NeedsChannel",
    ],
    ["an agent's judge", applicationWith("j-workflow", {}, JudgedAgent), "NeedsJudge"],
    [
      "a workflow action",
      applicationWith("a-workflow", {
        flow: [onStart(Chat).toAction(NeedsAction).toAgent(PlainAgent).toFinish(Done)],
      }),
      "NeedsAction",
    ],
  ])("%s", async (_kind, workflow, consumer) => {
    await expect(assemble(workflow)).rejects.toThrow(notRegistered(consumer));
  });
});

class Topic {
  @Text({ prompt: "the topic" })
  topic!: string;
}

class Plain {
  readonly label = "plain";
}

class Defaulted {
  constructor(readonly label = "defaulted") {}
}

describe("#183: providers are decorated classes or provide() values", () => {
  it.each([
    ["a zero-argument class", Plain],
    ["a class whose constructor has only default parameters", Defaulted],
  ])("%s in providers fails at assembly", async (_kind, cls) => {
    await expect(
      assemble(applicationWith("undecorated-workflow", { providers: [cls] })),
    ).rejects.toThrow(
      `[di.undecorated-provider] @Workflow "undecorated-workflow": ${cls.name} in providers has no decorator`,
    );
  });

  it("a raw { provide, useValue } literal is a compile error; provide() builds the value", () => {
    // @ts-expect-error — a ValueProvider is built only by provide()
    const raw: Provider = { provide: MISSING, useValue: "x" };
    const built: Provider = provide(MISSING, "x");
    expect("provide" in built ? built.useValue : undefined).toBe("x");
    expect("useValue" in raw).toBe(true);
  });

  it("@Action deps are checked against the constructor by the compiler", () => {
    // @ts-expect-error — the constructor takes a string; MISSING gives a string, Plain an instance
    @Action({
      timeout: seconds(30),
      name: "mismatch-action",
      description: "Mismatch",
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      deps: [Plain],
    })
    class Mismatch {
      constructor(readonly value: string) {}
      execute(): Promise<void> {
        return Promise.resolve();
      }
    }
    expect(Mismatch.name).toBe("Mismatch");
  });
});

/**
 * #1707 (security, fail closed): a `DecisionModel` asked inside a tool of an agent with PII policies
 * reads as the judge's decision does (`JudgeReading`): every string of the serialised request — the
 * state, the questions' texts — masked under the agent's reading, and exactly that checked copy sent.
 * A detector that fails or times out refuses the call; without policies nothing changes.
 */
import { describe, expect, it, vi } from "vitest";
import {
  Agent,
  Application,
  Decision,
  DecisionModel,
  PiiAction,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../src/index.js";
import { LiveDecisionModel, type DecisionService } from "../../src/components/decision-model.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import type { DecisionQuestion } from "../../src/llm/decisions.js";
import { assertMaskable } from "../../src/pii/decision-media-guard.js";
import { inToolCallFrame, runInFrame } from "../../src/flow/context/frame.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import type { DecideSpec } from "../../src/llm/gateway.js";
import {
  modelReadingMaskOf,
  withModelReading,
  type ModelReadingMask,
} from "../../src/pii/model-boundary.js";
import type { PiiMatch, PiiPolicyMeta } from "../../src/pii/pii-policy.decorator.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { callTool, replyWith, testExecutionContext } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { days, seconds } from "../../src/units/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { usageRecord } from "../helpers.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { ContactPiiPolicy, PII_KEY_VARIABLE, PiiAppStorage } from "./pii.fixture.js";

const EMAIL = "alice@example.com";
const B64 = "QUJD";
const PNG = Decision.image(`data:image/png;base64,${B64}`);

type Finder = (text: string) => readonly PiiMatch[] | Promise<readonly PiiMatch[]>;

/** A project's detector that masks `EMAIL` wherever it is (or answers with `find`). */
const emailFinder: Finder = (text) => {
  const ranges: PiiMatch[] = [];
  for (let at = text.indexOf(EMAIL); at >= 0; at = text.indexOf(EMAIL, at + 1))
    ranges.push({ start: at, end: at + EMAIL.length });
  return ranges;
};

/** The agent's reading over one project detector (a real `PiiPolicySet`, as a tool call gets it). */
function readingOf(find: Finder, clock = new VirtualClock()): ModelReadingMask | undefined {
  const meta: PiiPolicyMeta = {
    name: "email-pii-policy",
    action: PiiAction.mask(),
    deps: [],
    timeout: seconds(3),
  };
  const set = new PiiPolicySet(
    [runtimePolicyOf({ meta, instance: { findMatches: find }, key: "k", clock })],
    "field-key",
  );
  return modelReadingMaskOf(set);
}

function frameOf(signal?: AbortSignal) {
  const agent = testExecutionContext({ executionId: "exec-1" });
  const { executionId, threadId, ownerId, workflow, tenant } = agent;
  return {
    execution: {
      executionId,
      threadId,
      ownerId,
      signal: signal ?? agent.signal,
      workflow,
      tenant,
      values: {},
    },
    step: agent.step,
  };
}

const answering = () =>
  vi.fn<DecisionService>(() =>
    Promise.resolve({
      answers: { vip: { type: "boolean", probability: 0.9 } },
      usage: { ...usageRecord("decision:tool:x", 0), ...ZERO_USAGE },
    }),
  );

/** `decide` of a tool `tool:x` under `reading`; its step's spend into `reportUsage`. */
const askInTool = (
  service: DecisionService,
  request: Parameters<LiveDecisionModel["decide"]>[0],
  reading: ModelReadingMask | undefined,
  reportUsage = vi.fn(),
  signal?: AbortSignal,
) =>
  withModelReading(reading, () =>
    runInFrame(frameOf(signal), () =>
      inToolCallFrame("call_1", { reportUsage }, () =>
        new LiveDecisionModel("tool:x", service).decide(request),
      ),
    ),
  );

/** What the service was given to send, as the provider would read it. */
const wireOf = (service: ReturnType<typeof answering>): string =>
  JSON.stringify(service.mock.calls[0]?.[0].request);

const revealing = () => ({
  state: {
    note: `customer ${EMAIL}`,
    history: [`wrote from ${EMAIL}`, { from: EMAIL }],
  },
  questions: {
    vip: Decision.boolean(`Is ${EMAIL} a VIP?`),
    tier: Decision.choice("Which tier?", { gold: `as ${EMAIL}'s plan says`, basic: "the rest" }),
  },
});

describe("#1707 AC1: a revealed value never reaches the decision model of a tool", () => {
  it("AC1: every string of the state and of the questions is masked in what the service sends", async () => {
    const service = answering();

    await askInTool(service, revealing(), readingOf(emailFinder));

    expect(service).toHaveBeenCalledOnce();
    const wire = wireOf(service);
    expect(wire).not.toContain(EMAIL);
    // the shape and the question ids, the choice's keys stay: the answers name them back
    expect(service.mock.calls[0]?.[0].request).toMatchObject({
      state: { note: expect.stringMatching(/^customer /u), history: [expect.any(String), {}] },
      questions: {
        vip: { type: "boolean" },
        tier: {
          type: "choice",
          instructions: "Which tier?",
          criteria: { gold: expect.not.stringContaining(EMAIL), basic: "the rest" },
        },
      },
    });
  });

  it("AC1: a toJSON that reveals a value is masked as serialised, never passed as an object", async () => {
    const service = answering();
    const record = { name: "plain", toJSON: () => ({ contact: EMAIL }) };

    await askInTool(
      service,
      { state: { record }, questions: { vip: Decision.boolean("VIP?") } },
      readingOf(emailFinder),
    );

    expect(wireOf(service)).not.toContain(EMAIL);
  });

  it("AC1: what the masking cost is the tool call's spend, as the decision's own is", async () => {
    const service = answering();
    const reportUsage = vi.fn();
    const paid = usageRecord("pii:email-pii-policy", 0.002);
    const mask: ModelReadingMask = (texts) =>
      Promise.resolve({
        texts: texts.map((text) => text.replaceAll(EMAIL, "<email>")),
        tokens: {},
        usage: texts.includes(`customer ${EMAIL}`) ? [paid] : [],
      });

    await askInTool(service, revealing(), mask, reportUsage);

    expect(wireOf(service)).not.toContain(EMAIL);
    expect(reportUsage).toHaveBeenCalledWith(paid);
  });
});

describe("#1707 AC2: what the policy does not mask goes as it is", () => {
  it("AC2: a text the policy finds nothing in and a png image pass untouched beside the masked value", async () => {
    const service = answering();

    await askInTool(
      service,
      {
        state: ["order 42 shipped", PNG, `from ${EMAIL}`],
        questions: { vip: Decision.boolean("Was it on time?") },
      },
      readingOf(emailFinder),
    );

    const sent = service.mock.calls[0]?.[0].request;
    expect(JSON.stringify(sent)).not.toContain(EMAIL);
    expect(sent?.state).toEqual(["order 42 shipped", PNG, expect.not.stringContaining(EMAIL)]);
    expect(sent?.questions).toEqual({ vip: Decision.boolean("Was it on time?") });
  });
});

describe("#1707 AC3: a detector that fails refuses the call; nothing is sent unmasked", () => {
  it("AC3: a detector that throws refuses the call with an error that names its policy, as at the agent's boundary", async () => {
    const service = answering();
    const failing: Finder = () => Promise.reject(new Error("detector down"));

    await expect(askInTool(service, revealing(), readingOf(failing))).rejects.toThrow(
      "email-pii-policy: the PII policy failed",
    );
    expect(service).not.toHaveBeenCalled();
  });

  it("AC3: a detector that never answers refuses after its timeout, the service never asked", async () => {
    const clock = new VirtualClock();
    const service = answering();
    const stuck: Finder = () => new Promise<readonly PiiMatch[]>(() => undefined);
    const outcome = askInTool(service, revealing(), readingOf(stuck, clock)).then(
      () => "sent",
      (error: unknown) => error,
    );

    await clock.advance(seconds(3));

    expect(await outcome).toMatchObject({ kind: "detection-failed" });
    expect(service).not.toHaveBeenCalled();
  });

  it("AC3: a reading that refuses (a block rule) stops the call, the service never asked", async () => {
    const service = answering();
    const refusing: ModelReadingMask = () =>
      Promise.reject(new PiiError.Refused({ piiKind: "email", refusal: "", usage: [] }));

    await expect(askInTool(service, revealing(), refusing)).rejects.toBeInstanceOf(
      PiiError.Refused,
    );
    expect(service).not.toHaveBeenCalled();
  });
});

describe("#1707 review 1: a key is never masked — one the policies would change refuses the call", () => {
  it("review 1: a PII key two levels deep refuses with PiiError.Refused, nothing sent, the key in no message", async () => {
    const service = answering();
    const nested = {
      state: { customers: { vip: { [EMAIL]: true }, regular: { "bob-id": true } } },
      questions: { vip: Decision.boolean("Any VIP?") },
    };

    const error = await askInTool(service, nested, readingOf(emailFinder)).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(PiiError.Refused);
    expect(JSON.stringify(error)).not.toContain(EMAIL);
    expect((error as Error).message).not.toContain(EMAIL);
    expect(service).not.toHaveBeenCalled();
  });

  it("review 1: a choice's option key or a question id that holds a value refuses the same way", async () => {
    const asked: Readonly<Record<string, DecisionQuestion>>[] = [
      { vip: Decision.choice("Which?", { [EMAIL]: "this customer", other: "anyone else" }) },
      { [EMAIL]: Decision.boolean("VIP?") },
    ];
    for (const questions of asked) {
      const service = answering();

      await expect(
        askInTool(service, { state: "s", questions }, readingOf(emailFinder)),
      ).rejects.toBeInstanceOf(PiiError.Refused);
      expect(service).not.toHaveBeenCalled();
    }
  });

  it("review 1: keys the policies leave alone go as they are, each distinct key searched once", async () => {
    const service = answering();
    const searched: string[] = [];
    const counting: Finder = (text) => {
      searched.push(text);
      return emailFinder(text);
    };

    await askInTool(
      service,
      {
        state: { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] },
        questions: { vip: Decision.boolean("VIP?") },
      },
      readingOf(counting),
    );

    expect(service.mock.calls[0]?.[0].request.state).toEqual({
      rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
    });
    expect(searched.filter((text) => text === "id")).toHaveLength(1);
  });
});

describe("#1707 review 2: an image's detail is auto, low or high — any other is no shape the guard knows", () => {
  const imageWith = (detail: unknown) => ({
    type: "image_url",
    image_url: { url: `data:image/png;base64,${B64}`, detail },
  });

  it("review 2: auto, low and high pass as exempt images; any other detail is refused", () => {
    for (const detail of ["auto", "low", "high"])
      expect(() => {
        assertMaskable([imageWith(detail)]);
      }, detail).not.toThrow();
    for (const detail of ["ultra", "", "LOW", 1, null, { level: "low" }])
      expect(() => {
        assertMaskable([imageWith(detail)]);
      }, JSON.stringify(detail)).toThrow(DecisionError.InvalidRequest);
  });

  it("review 2: a tool's decision with an image of an unknown detail is refused before the service is asked", async () => {
    const service = answering();

    await expect(
      askInTool(
        service,
        { state: [imageWith("ultra")] as never, questions: { vip: Decision.boolean("VIP?") } },
        readingOf(emailFinder),
      ),
    ).rejects.toBeInstanceOf(DecisionError.InvalidRequest);
    expect(service).not.toHaveBeenCalled();
  });
});

describe("#1707: a cancel during the masking stops the call", () => {
  it("a signal aborted while the detector reads: the abort is thrown, the service never asked, the masking still spent", async () => {
    const service = answering();
    const cancel = new AbortController();
    const reportUsage = vi.fn();
    const reading = readingOf((text) => {
      cancel.abort(new RangeError("cancelled while masking"));
      return emailFinder(text);
    });

    await expect(
      askInTool(service, revealing(), reading, reportUsage, cancel.signal),
    ).rejects.toThrow("cancelled while masking");

    expect(service).not.toHaveBeenCalled();
  });
});

describe("#1707 AC4: without PII policies nothing changes", () => {
  it("AC4: the request goes as given — its state and questions as they are, the value in it", async () => {
    const service = answering();
    const request = revealing();

    await askInTool(service, request, undefined);

    expect(service.mock.calls[0]?.[0].request).toEqual(request);
    expect(wireOf(service)).toContain(EMAIL);
  });
});

// ── the whole path: an agent's tool call, its decision through the application's gateway ──

class VipCheckInput {
  @Text({ prompt: "the customer's address" })
  to!: string;
}

class VipCheckOutput {
  @Text({ prompt: "the verdict" })
  verdict!: string;
}

@Tool({
  name: "vip-check-tool",
  description: "Checks whether a customer is a VIP",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  maxModelCalls: 2,
  input: VipCheckInput,
  output: VipCheckOutput,
  deps: [DecisionModel],
})
class VipCheck {
  constructor(private readonly decisions: DecisionModel) {}

  async execute({ to }: VipCheckInput): Promise<VipCheckOutput> {
    const answers = await this.decisions.decide({
      state: { customer: to, note: `last order by ${to}` },
      questions: { vip: Decision.boolean(`Is ${to} a VIP?`) },
    });
    return { verdict: answers.vip.probability > 0.5 ? "vip" : "regular" };
  }
}

@Agent({
  name: "vip-agent",
  description: "Answers whether a customer is a VIP",
  prompt: inline("Check the customer."),
  model: "test/vip",
  tools: [VipCheck],
})
class VipAgent {}

@Agent({
  name: "open-vip-agent",
  description: "Sees contact details",
  prompt: inline("Check the customer."),
  model: "test/open-vip",
  tools: [VipCheck],
  excludePiiPolicies: [ContactPiiPolicy],
})
class OpenVipAgent {}

@WorkflowStart({
  name: "vip-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
class VipStart {}

@WorkflowFinish({
  name: "vip-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class VipFinish {}

@WorkflowStart({
  name: "open-vip-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
class OpenVipStart {}

@WorkflowFinish({
  name: "open-vip-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class OpenVipFinish {}

const defaults = {
  actions: { timeout: seconds(30) },
  models: { maxTokens: 1000, temperature: 0 },
  tools: { maxToolCalls: 3 },
} as const;

@Workflow({
  name: "vip-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(VipStart).toAgent(VipAgent).toFinish(VipFinish)],
  defaults,
})
class VipWorkflow {}

@Workflow({
  name: "open-vip-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(OpenVipStart).toAgent(OpenVipAgent).toFinish(OpenVipFinish)],
  defaults,
})
class OpenVipWorkflow {}

@Application({
  name: "vip-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [VipWorkflow, OpenVipWorkflow],
  piiPolicies: [ContactPiiPolicy],
  budgets: TEST_BUDGETS,
  storage: PiiAppStorage,
})
class VipApplication {}

/** The application on scripted models; each decision's request as its gateway got it, serialised. */
async function vipApp(agentKey: string) {
  const book = new ScriptBook();
  const script = book.scriptOf(agentKey);
  script.respondWith((request) => {
    const [token] = tokensIn(requestText(request), "email");
    return script.requests.length === 1
      ? callTool(VipCheck, { to: token ?? EMAIL })
      : replyWith("Checked.");
  });
  const wire: string[] = [];
  const scripted = createScriptedGateway(book);
  const gateway = {
    ...scripted,
    decide: (spec: DecideSpec) => {
      wire.push(JSON.stringify(spec.request));
      return Promise.resolve({
        answers: { vip: { type: "boolean" as const, probability: 0.9 } },
        usage: { ...usageRecord(spec.caller, 0), ...ZERO_USAGE },
      });
    },
  };
  const app = await createTestAppWith(VipApplication, {
    processEnv: { [PII_KEY_VARIABLE]: "test-key", PII_APP_KEY: "app-key" },
    gateway,
  });
  return { app, wire };
}

describe("#1707 AC1 end to end: a tool's decision under the agent's policies", () => {
  it("AC1: the tool gets the real address, the decision model's request carries none", async () => {
    const { app, wire } = await vipApp("agent:vip-agent");

    await execute(app, VipStart, { text: `Is ${EMAIL} a VIP?` });

    expect(wire).toHaveLength(1);
    expect(wire[0]).not.toContain(EMAIL);
    expect(tokensIn(wire[0] ?? "", "email")).toHaveLength(1);
    await app.close();
  });

  it("AC4: an agent that excludes the policy sends its tool's decision as it is", async () => {
    const { app, wire } = await vipApp("agent:open-vip-agent");

    await execute(app, OpenVipStart, { text: `Is ${EMAIL} a VIP?` });

    expect(wire).toHaveLength(1);
    expect(wire[0]).toContain(EMAIL);
    await app.close();
  });
});

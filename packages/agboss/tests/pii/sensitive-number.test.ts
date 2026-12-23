/**
 * Spec answer r2 (2026-12-24): no detector reads a number — a timestamp or an id would be taken for a phone — so a number that is
 * personal data is a field marked `sensitive`, and such a field is shown nowhere: in no event, span, record, history, log line or
 * request to a model.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import {
  Agent,
  Observer,
  PiiAction,
  StepLogger,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import { Float, Integer, List, Nested, Text } from "../../src/dto/index.js";
import { Application } from "../../src/application/application.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAgent } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";

const ACCOUNT = 734_512_389;
const LIMIT = 8_154.375;
const HOLDER = "quartz-heron-58";
/** The digits of either number and the text no format finds, wherever they are written. */
const SHOWN = /734512389|8154\.375|quartz-heron/;

class LimitDto {
  @Float({ prompt: "the limit", sensitive: PiiAction.mask() })
  amount!: number;
}

class AccountDto {
  @Text({ prompt: "what is asked" })
  text!: string;

  @Integer({ prompt: "the account", sensitive: PiiAction.mask() })
  account!: number;

  @Text({ prompt: "whose it is", sensitive: PiiAction.mask({ keepLast: 2 }) })
  holder!: string;

  @Nested(LimitDto, { prompt: "the limit" })
  limit!: LimitDto;

  @List(LimitDto, { prompt: "the limits before" })
  before!: LimitDto[];
}

const asked = (): AccountDto => ({
  text: "how much",
  account: ACCOUNT,
  holder: HOLDER,
  limit: { amount: LIMIT },
  before: [{ amount: LIMIT }],
});

@Tool({
  name: "account-tool",
  description: "Reads an account",
  effect: "read-only",
  input: AccountDto,
  output: AccountDto,
  deps: [StepLogger],
})
class AccountTool {
  constructor(private readonly log: StepLogger) {}

  execute(input: AccountDto): Promise<AccountDto> {
    this.log.info("account.read", "an account is read", { input });
    return Promise.resolve(input);
  }
}

@WorkflowStart({ name: "account-workflow-start", description: "An account", input: AccountDto })
class AccountStart {}

@WorkflowFinish({ name: "account-workflow-finish", description: "Done", output: AccountDto })
class AccountFinish {}

@Agent({
  name: "account-agent",
  description: "Answers",
  prompt: inline("Answer."),
  input: { message: AccountDto },
  output: AccountDto,
  model: "test/account",
  tools: [AccountTool],
})
class AccountAgent {}

@Workflow({
  name: "account-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(AccountStart).toAgent(AccountAgent).toFinish(AccountFinish)],
  defaults: { models: { maxTokens: 1000, temperature: 0 } },
})
class AccountWorkflow {}

/** Every event an observer was handed, by its hook. */
const seen: (readonly [string, unknown])[] = [];

@Observer()
class SeeingObserver {
  onExecutionStart(event: unknown): void {
    seen.push(["ExecutionStart", event]);
  }
  onExecutionEnd(event: unknown): void {
    seen.push(["ExecutionEnd", event]);
  }
  onAgentStart(event: unknown): void {
    seen.push(["AgentStart", event]);
  }
  onAgentEnd(event: unknown): void {
    seen.push(["AgentEnd", event]);
  }
  onToolStart(event: unknown): void {
    seen.push(["ToolStart", event]);
  }
  onToolEnd(event: unknown): void {
    seen.push(["ToolEnd", event]);
  }
  onModelStart(event: unknown): void {
    seen.push(["ModelStart", event]);
  }
  onModelEnd(event: unknown): void {
    seen.push(["ModelEnd", event]);
  }
}

@Application({
  name: "account-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [AccountWorkflow],
  observers: [SeeingObserver],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class AccountApplication {}

/** One run through the tool, with everything that was said of it. */
async function observedRun() {
  seen.length = 0;
  resetLogged();
  const exporter = new InMemorySpanExporter();
  const book = new ScriptBook();
  const agent = book.scriptOf("agent:account-agent");
  agent.thenReturn(callTool(AccountTool, asked()), replyWith(AccountDto, asked()));
  const app = await createTestAppWith(AccountApplication, {
    tracerProvider: new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }),
    gateway: createScriptedGateway(book),
  });
  const result = await execute(app, AccountStart, asked(), { includeRecord: true });
  const history = await app
    .resolve(ExecutionHistoryRepository)
    .findByTenantIdAndExecutionId("default", result.executionId);
  await app.close();
  return { result, history, requests: agent.requests, spans: exporter.getFinishedSpans() };
}

describe("a field marked `sensitive` that no detector can find", () => {
  it("is in no event, span, record, history, log line or request to a model, and the caller gets it whole", async () => {
    const { result, history, requests, spans } = await observedRun();

    expect(result.output).toEqual(asked());
    const shown: Record<string, unknown> = {
      events: seen,
      record: result.record,
      history,
      logged,
      requests: requests.map(({ messages }) => messages),
      spans: spans.map(({ name, attributes, events }) => ({ name, attributes, events })),
    };
    for (const [where, value] of Object.entries(shown)) {
      const text = JSON.stringify(value);
      // the field is there: a test that saw nothing of the run would pass for the wrong reason
      expect(text, where).toContain("account");
      expect(text, where).not.toMatch(SHOWN);
    }
    expect(new Set(seen.map(([hook]) => hook)).size).toBe(8);
  });

  it("is shown as its placeholder in the place of the value, by the field's own action", async () => {
    await observedRun();

    const masked = {
      text: "how much",
      account: "<account>",
      holder: "•••• 58",
      limit: { amount: "<amount>" },
      before: [{ amount: "<amount>" }],
    };
    expect(seen).toContainEqual(["ToolStart", expect.objectContaining({ input: masked })]);
    expect(logged).toContainEqual(
      expect.objectContaining({ code: "account.read", attributes: { input: masked } }),
    );
  });
});

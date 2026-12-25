import type { MeterProvider } from "@opentelemetry/sdk-metrics";
import {
  Agent,
  Application,
  inline,
  Judge,
  JudgeVerdict,
  PiiKind,
  PiiPolicy,
  Reflection,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type JudgeInput,
} from "../../../src/index.js";
import {
  PlainTextDto,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../../src/dto/index.js";
import type { Class } from "../../../src/components/injection.js";
import { builtApplicationOf, type BuiltApplication } from "../../../src/application/create-app.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { ReflectionRollupRepository } from "../../../src/stores/index.js";
import { judgeFactsOf } from "../../../src/reflection/judge-certificate.js";
import type { JudgeCertificate, ReflectionLiveJudge } from "../../../src/reflection/live-judges.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { replyWith } from "../../../src/testing/index.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, minutes, Ttl, usd, type Milliseconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { execute, onStart } from "../../helpers/flow.js";
import { requestText } from "../../pii/boundary.helpers.js";

/** #1664, `scoreSample`: a desk whose history is kept a month, a model judge, a judge of code whose work a test may interrupt. */

@Agent({
  name: "desk-agent",
  description: "Answers a customer",
  prompt: inline("Answer the customer."),
  model: "test/chat",
})
class DeskAgent {}

@WorkflowStart({
  name: "desk-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class DeskStart {}

@WorkflowFinish({
  name: "desk-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class DeskFinish {}

const workflowOf = (historyTtl: Ttl) => ({
  defaults: { models: { maxTokens: 1000 } },
  name: "desk-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl,
  flow: [onStart(DeskStart).toAgent(DeskAgent).toFinish(DeskFinish)] as const,
});

@Workflow(workflowOf(Ttl.Forever))
export class DeskWorkflow {}

@Workflow(workflowOf(Ttl.None))
export class ForgetfulWorkflow {}

@Judge({
  name: "tone-judge",
  model: "test/judge",
  output: PlainTextDto,
  prompt: inline("The answer is polite."),
})
export class ToneJudge {}

@Judge({
  name: "calm-judge",
  model: "test/judge",
  output: PlainTextDto,
  prompt: inline("The answer is calm."),
})
export class CalmJudge {}

/** Passes an answer; `during` runs while it judges. */
@Judge({ name: "code-judge", output: PlainTextDto })
export class CodeJudge {
  static during: () => Promise<void> = () => Promise.resolve();

  async judge(_input: JudgeInput<PlainTextDto>): Promise<JudgeVerdict> {
    await CodeJudge.during();
    return JudgeVerdict.passed();
  }
}

@PiiPolicy({
  name: "no-cards-pii-policy",
  description: "Refuses card numbers",
  rules: [PiiKind.CardNumber.block("Please send no card number.")],
})
export class NoCardsPolicy {}

/** Asks a model for names, which costs, and refuses a text that has one. */
@PiiPolicy({
  name: "no-names-pii-policy",
  description: "Refuses names",
  rules: [PiiKind.PersonName.block("Please send no name.")],
  model: "test/pii-detector",
})
export class NoNamesPolicy {}

/** What an application of these tests differs in. */
export interface DeskOptions {
  readonly judges?: readonly ReflectionLiveJudge[];
  readonly workflow?: Class;
  readonly piiPolicies?: readonly Class[];
  readonly isHistoryKept?: boolean;
  readonly maxCertificateAge?: Milliseconds;
}

export function deskApplication(options: DeskOptions = {}): Class {
  const { judges, workflow = DeskWorkflow, piiPolicies, isHistoryKept = true } = options;
  const { maxCertificateAge } = options;
  @Application({
    name: "desk-application",
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [workflow],
    budgets: TEST_BUDGETS,
    ...(isHistoryKept ? { retention: { executionRecords: days(30) } } : {}),
    ...(piiPolicies === undefined ? {} : { piiPolicies }),
    reflection: Reflection.periodic({ judges, scoreLease: minutes(10), maxCertificateAge }),
  })
  class DeskApplication {}
  return DeskApplication;
}

/** Instances of one application on one database and one clock; the judge's model passes every answer for $0.01. */
export class Desk {
  readonly book = new ScriptBook();
  readonly clock = new VirtualClock();
  readonly #database = new InMemoryDatabase();
  readonly #open: BuiltApplication[] = [];

  async instance(application: Class, meterProvider?: MeterProvider): Promise<BuiltApplication> {
    this.book.scriptOf("agent:desk-agent").thenReturnAlways(replyWith("Gladly."));
    const built = await builtApplicationOf(
      application,
      {
        ...{ processEnv: {}, gateway: createScriptedGateway(this.book), handleSignals: false },
        ...(meterProvider === undefined ? {} : { meterProvider }),
      },
      {
        ...{ database: this.#database, clock: this.clock, quiet: true, registersBuild: true },
        instanceId: `i-${String(this.#open.length + 1)}`,
        piiTestKey: "k".repeat(64),
      },
    );
    this.#open.push(built);
    return built;
  }

  /** The judge's answer to every call. */
  judgeSays(passed: boolean, cost = 0.01): void {
    const reply = replyWith(JSON.stringify({ passed, reason: "" }), { cost: usd(cost) });
    this.book.scriptOf("judge:tone-judge").reset().thenReturnAlways(reply);
  }

  /** The detector of `NoNamesPolicy` finds Dana Cohen, for `cost` a call. */
  detectorFinds(cost: number): void {
    const found = '{"found":[{"kind":"person-name","text":"Dana Cohen"}]}';
    this.book.scriptOf("pii:no-names-pii-policy").respondWith((request) =>
      replyWith(requestText(request).includes("Dana Cohen") ? found : '{"found":[]}', {
        cost: usd(cost),
      }),
    );
  }

  /** How often the judge's model was called. */
  get judgeCalls(): number {
    return this.book.scriptOf("judge:tone-judge").requests.length;
  }

  async close(): Promise<void> {
    CodeJudge.during = () => Promise.resolve();
    for (const { app } of this.#open) await app.close();
  }
}

/** Runs the workflow `count` times and waits until the rollups of the runs are written. */
export async function ran(
  { app, workflows }: BuiltApplication,
  count: number,
): Promise<readonly Awaited<ReturnType<typeof execute>>[]> {
  const runs: Awaited<ReturnType<typeof execute>>[] = [];
  for (let left = count; left > 0; left -= 1)
    runs.push(await execute(app, DeskStart, { text: "hello" }));
  await workflows[0]?.deps.reflection?.flush();
  return runs;
}

/** The certificate CI would have written of `judge`, the tone judge by default, as the application runs it. */
export async function toneCertificate(judge: Class = ToneJudge): Promise<JudgeCertificate> {
  const desk = new Desk();
  const { assembled } = await desk.instance(deskApplication());
  const facts = await judgeFactsOf({ assembled, workflow: "desk-workflow", env: {} }, judge);
  await desk.close();
  if (facts === undefined) throw new Error("the judge has no facts");
  return { ...facts, agreementScore: 0.9, calibratedAt: "2020-01-01T00:00:00.000Z" };
}

export const storeOf = ({ app }: BuiltApplication): ReflectionRollupRepository =>
  app.resolve(ReflectionRollupRepository);

/** The judged runs of the rollups: passed and failed. */
export async function judgedRuns({ app }: BuiltApplication): Promise<readonly [number, number]> {
  const { totals } = await app.reflection.summarize({ tenantId: "default" });
  return [totals.judgePassedRuns, totals.judgeFailedRuns];
}

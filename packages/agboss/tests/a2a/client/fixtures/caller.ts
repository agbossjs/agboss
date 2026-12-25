import { createTestAppWith } from "../../../../src/testing/create-app-with.js";
import { A2AAgent, A2AClient, type A2AMesh, type A2ATarget } from "../../../../src/a2a/index.js";
import {
  Agent,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import type { App } from "../../../../src/app/types.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import type { ToolClass } from "../../../../src/testing/index.js";
import type { Class } from "../../../../src/components/injection.js";
import { callTool, replyWith } from "../../../../src/testing/index.js";
import { ScriptBook } from "../../../../src/testing/script-book.js";
import { bearer, defineEnv } from "../../../../src/environments/define-env.js";
import { secret } from "../../../../src/environments/secret.js";
import { configureSecrets } from "../../../../src/index.js";
import type { TestStore } from "../../../environments/support/rotating.js";
import { usd, type Milliseconds, type Usd, days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { execute, onStart } from "../../../helpers/flow.js";
import { meshEnvOf, meshOf, type MeshKeyPair } from "../../fixtures/mesh-keys.js";
import { AGENT_URL, type SdkAgent } from "../support/sdk-agent.js";
import { offline } from "../../fixtures/remote.workflow.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";

const callerEnv = defineEnv({ key: secret("A2A_CALLER_KEY") });

/**
 * An application whose agent calls an A2A agent through one tool (#809): the client is the new
 * `A2AClient` under `@A2AAgent`, its `fetcher` the test's in-process SDK agent. Built per test.
 */

export class AskDto {
  @Text({ prompt: "the question" })
  question!: string;
}

export class ReplyDto {
  @Text()
  text!: string;
}

export interface CallerSpec {
  readonly agent: SdkAgent;
  /** `caller` → `caller-application`, `caller-workflow-start`. */
  readonly name?: string;
  readonly target?: A2ATarget;
  readonly price?: Usd;
  /** What the agent declares it does; none: it writes. */
  readonly effect?: "reads";
  readonly mesh?: A2AMesh;
  readonly timeout?: Milliseconds;
  /** How many times the tool calls the agent in one run, each with its own question. */
  readonly callsPerRun?: number;
  /** The application signs its envelopes (`mesh.signingKey`) and knows `peer-application`'s key. */
  readonly signing?: { readonly own: MeshKeyPair; readonly peer: MeshKeyPair };
  /** The store of the client's bearer token: absent, it sends none. */
  readonly credential?: TestStore;
  /** The agent answers with text, as a text finish does; absent: with data. */
  readonly isTextReply?: boolean;
  /** Makes the tool's call, in its step: once, as it is, without it. */
  readonly calling?: (call: () => Promise<ReplyDto>) => Promise<ReplyDto>;
}

export interface CallerParts {
  readonly app: App;
  readonly Start: new () => object;
  readonly Ask: ToolClass<AskDto>;
  /** Runs one question through the agent's tool; the run's result. */
  readonly ask: (question: string) => ReturnType<typeof execute>;
  /** What the tool's calls threw, in order (the tool throws them on). */
  readonly errors: unknown[];
  /** What each call gave. */
  readonly replies: ReplyDto[];
  /** The last request the model got: what it read of the calls. */
  readonly modelRead: () => string;
}

/** A foreign peer says what it costs (#1455); an AGBoss peer's spend reaches the budgets in its run report. */
function costOf({ price, target }: CallerSpec): { readonly costPerCall?: Usd } {
  if (price !== undefined) return { costPerCall: price };
  return target?.application === undefined ? { costPerCall: usd(0) } : {};
}

const declaredOf = ({ mesh, effect }: CallerSpec) => ({
  ...(mesh === undefined ? {} : { mesh }),
  ...(effect === undefined ? {} : { effect }),
});

export async function callerOf(spec: CallerSpec): Promise<CallerParts> {
  const name = spec.name ?? "caller";
  const { agent } = spec;
  const errors: unknown[] = [];
  const replies: ReplyDto[] = [];

  @A2AAgent({
    name: `${name}-peer-a2a-agent`,
    url: AGENT_URL,
    ...(spec.target === undefined ? {} : { target: spec.target }),
    input: WorkflowStartTextDto,
    output: spec.isTextReply === true ? WorkflowFinishTextDto : ReplyDto,
    ...costOf(spec),
    ...declaredOf(spec),
    ...(spec.credential === undefined ? {} : { headers: { authorization: bearer(callerEnv.key) } }),
  })
  class PeerA2AAgent extends A2AClient<WorkflowStartTextDto, ReplyDto> {
    constructor() {
      super({ fetcher: agent.fetcher });
    }
  }

  @Tool({
    name: `${name}-ask-tool`,
    description: "Asks the agent",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: AskDto,
    output: ReplyDto,
    deps: [PeerA2AAgent],
  })
  class Ask {
    constructor(private readonly peer: PeerA2AAgent) {}

    async execute({ question }: AskDto): Promise<ReplyDto> {
      const calls = spec.callsPerRun ?? 1;
      let reply: ReplyDto = { text: "" };
      for (let index = 0; index < calls; index += 1) {
        const call = spec.timeout === undefined ? {} : { timeout: spec.timeout };
        try {
          const made = () => this.peer.execute({ text: `${question}#${String(index)}` }, call);
          reply = await (spec.calling ?? ((once) => once()))(made);
          replies.push(reply);
        } catch (error) {
          errors.push(error);
          throw error;
        }
      }
      return reply;
    }
  }

  @Agent({
    name: `${name}-desk-agent`,
    description: "Answers with the agent's help",
    model: `test/${name}`,
    tools: [Ask],
  })
  class Desk {}

  @WorkflowStart({
    name: `${name}-workflow-start`,
    description: "A question",
    input: WorkflowStartTextDto,
  })
  class Start {}

  @WorkflowFinish({
    name: `${name}-answer-workflow-finish`,
    description: "The answer",
    output: WorkflowFinishTextDto,
  })
  class Answer {}

  @Workflow({
    name: `${name}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(Start).toAgent(Desk).toFinish(Answer)],
    defaults: { models: { maxTokens: 1000, temperature: 0 }, tools: { maxToolCalls: 2 } },
    providers: [PeerA2AAgent],
  })
  class CallerWorkflow {}

  @Application({
    name: `${name}-application`,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [CallerWorkflow],
    budgets: TEST_BUDGETS,
    ...(spec.signing === undefined ? {} : { mesh: meshOf("peer-application") }),
    ...(spec.credential === undefined
      ? {}
      : {
          secrets: [
            configureSecrets(callerEnv, spec.credential.provider, { key: "prod/caller-key" }),
          ],
        }),
  })
  class CallerApplication {}

  const book = new ScriptBook();
  const signing =
    spec.signing === undefined
      ? {}
      : { processEnv: meshEnvOf(spec.signing.own, spec.signing.peer) };
  const app = await createTestAppWith(CallerApplication, {
    ...{ ...offline(book), ...signing },
    ...(spec.credential === undefined ? {} : { cloudSecrets: true }),
  });
  const ask = (question: string) => {
    book
      .scriptOf(`agent:${name}-desk-agent`)
      .thenReturn(callTool(Ask, { question }), replyWith("done"));
    return execute(app, Start, { text: question });
  };
  const modelRead = () => JSON.stringify(book.scriptOf(`agent:${name}-desk-agent`).requests.at(-1));
  return { app, Start, Ask, ask, errors, replies, modelRead };
}

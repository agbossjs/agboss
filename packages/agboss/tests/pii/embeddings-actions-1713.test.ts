/**
 * #1713 end to end, on the application's own gateway:
 * - AC1: an agent's tool indexes a text that holds an address (`Embeddings`, under the agent's policies:
 *   placeholders, never the address nor a run's token), and a later run's tool searches for the same text —
 *   the hit comes back, because both runs embedded the same masked text;
 * - AC2: an `@Action` asks a `DecisionModel` and embeds: both read through the workflow's policies with the
 *   application's — what the models are sent holds no address; a block rule refuses before any request.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  Action,
  Agent,
  DecidedBy,
  Router,
  Application,
  Decision,
  DecisionModel,
  Embeddings,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
  type Tracked,
} from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import type { DecideSpec, EmbedSpec } from "../../src/llm/gateway.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toFinish } from "../helpers/flow.js";
import { usageRecord } from "../helpers.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { CardPiiPolicy, ContactPiiPolicy, PII_KEY_VARIABLE, PiiAppStorage } from "./pii.fixture.js";
import { ENV, OpenAiEmbeddingsProvider } from "../models/embeddings/embeddings.fixture.js";

const EMAIL = "alice@example.com";
const CARD = "4111 1111 1111 1111";
const MODEL = "text-embedding-3-small";

/** The notes the index tool kept: each text's vector (as JSON) and the text as the tool had it. */
const index = new Map<string, string>();
/** What the search tool found, run by run. */
const found: (string | undefined)[] = [];

afterEach(() => {
  index.clear();
  found.length = 0;
});

class NoteInput {
  @Text({ prompt: "the note" })
  note!: string;
}

class NoteOutput {
  @Text({ prompt: "what happened" })
  result!: string;
}

@Tool({
  name: "index-note-tool",
  description: "Keeps a note, by its vector",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: NoteInput,
  output: NoteOutput,
  deps: [Embeddings],
})
class IndexNote {
  constructor(private readonly embeddings: Embeddings) {}

  async execute({ note }: NoteInput): Promise<NoteOutput> {
    const { vectors } = await this.embeddings.embedDocuments(MODEL, [note]);
    index.set(JSON.stringify([...(vectors[0] ?? [])]), note);
    return { result: "kept" };
  }
}

@Tool({
  name: "search-note-tool",
  description: "Finds a note by its vector",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: NoteInput,
  output: NoteOutput,
  deps: [Embeddings],
})
class SearchNote {
  constructor(private readonly embeddings: Embeddings) {}

  async execute({ note }: NoteInput): Promise<NoteOutput> {
    const { vector } = await this.embeddings.embedQuery(MODEL, note);
    const hit = index.get(JSON.stringify([...vector]));
    found.push(hit);
    return { result: hit === undefined ? "none" : "found" };
  }
}

@Agent({
  name: "note-agent",
  description: "Keeps and finds notes",
  prompt: inline("Keep or find the note."),
  model: "test/note",
  tools: [IndexNote, SearchNote],
})
class NoteAgent {}

class ClassifiedDto {
  @Text({ prompt: "the verdict" })
  verdict!: string;
}

@Action({
  timeout: hours(1),
  name: "classify-note-action",
  description: "Classifies the note with a decision model, and embeds it",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: ClassifiedDto,
  deps: [DecisionModel, Embeddings],
})
class ClassifyNote {
  constructor(
    private readonly decisions: DecisionModel,
    private readonly embeddings: Embeddings,
  ) {}

  async execute(input: {
    readonly message: Tracked<WorkflowStartTextDto>;
  }): Promise<ClassifiedDto> {
    const { text } = input.message;
    const answers = await this.decisions.decide({
      state: { note: text },
      questions: { vip: Decision.boolean(`Is the writer of "${text}" a VIP?`) },
    });
    await this.embeddings.embedDocuments(MODEL, [text]);
    return { verdict: answers.vip.probability > 0.5 ? "vip" : "regular" };
  }
}

@WorkflowFinish({
  name: "routed-workflow-finish",
  description: "Routed",
  output: WorkflowStartTextDto,
})
class RoutedFinish {}

/** Code inside an execution that embeds with no reading set (#1713 review): the application's policies apply. */
@Router({
  name: "note-code-router",
  description: "Embeds the note, then routes to the end",
  decidedBy: DecidedBy.Code,
  input: { message: WorkflowStartTextDto },
  routes: [RoutedFinish],
  deps: [Embeddings],
})
class NoteCodeRouter {
  constructor(private readonly embeddings: Embeddings) {}

  async route(input: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<unknown> {
    await this.embeddings.embedDocuments(MODEL, [`router saw ${input.message.text}`]);
    return RoutedFinish;
  }
}

@WorkflowStart({ name: "route-workflow-start", description: "A note", input: WorkflowStartTextDto })
class RouteStart {}

@WorkflowStart({
  name: "note-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
class NoteStart {}
@WorkflowFinish({
  name: "note-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class NoteFinish {}
@WorkflowStart({
  name: "classify-workflow-start",
  description: "A note",
  input: WorkflowStartTextDto,
})
class ClassifyStart {}
@WorkflowFinish({
  name: "classify-workflow-finish",
  description: "Classified",
  output: ClassifiedDto,
})
class ClassifyFinish {}

const defaults = {
  actions: { timeout: seconds(30) },
  models: { maxTokens: 1000, temperature: 0 },
  tools: { maxToolCalls: 3 },
} as const;

@Workflow({
  name: "note-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(NoteStart).toAgent(NoteAgent).toFinish(NoteFinish)],
  defaults,
})
class NoteWorkflow {}

@Workflow({
  name: "classify-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ClassifyStart).toAction(ClassifyNote).toFinish(ClassifyFinish)],
  // the workflow's own policy beside the application's: the action reads through both
  piiPolicies: [CardPiiPolicy],
  defaults,
})
class ClassifyWorkflow {}

@Workflow({
  name: "route-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(RouteStart).toRouter(NoteCodeRouter).onRoute(toFinish(RoutedFinish))],
  defaults,
})
class RouteWorkflow {}

@Application({
  name: "embed-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [NoteWorkflow, ClassifyWorkflow, RouteWorkflow],
  providers: [TestModelProvider, OpenAiEmbeddingsProvider],
  piiPolicies: [ContactPiiPolicy],
  budgets: TEST_BUDGETS,
  storage: PiiAppStorage,
})
class EmbedApplication {}

/** The `PiiError.Refused` behind `error` (the step's failure wraps it). */
function refusalIn(error: unknown): unknown {
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    if (current instanceof PiiError.Refused) return current;
  return undefined;
}

/** A vector of a text: equal texts, equal vectors. */
function vectorOf(text: string): Float32Array {
  let sum = 0;
  for (let at = 0; at < text.length; at += 1) sum += text.charCodeAt(at);
  return Float32Array.from([text.length, sum]);
}

/** The application on scripted models; what its embeddings and decisions were sent. */
async function embedApp(book: ScriptBook) {
  const embedded: string[] = [];
  const decided: string[] = [];
  const gateway = {
    ...createScriptedGateway(book),
    decide: (spec: DecideSpec) => {
      decided.push(JSON.stringify(spec.request));
      return Promise.resolve({
        answers: { vip: { type: "boolean" as const, probability: 0.9 } },
        usage: { ...usageRecord(spec.caller, 0), ...ZERO_USAGE },
      });
    },
    embed: (spec: EmbedSpec) => {
      embedded.push(...spec.texts);
      return Promise.resolve({
        vectors: spec.texts.map(vectorOf),
        usage: { ...usageRecord(spec.caller, 0), ...ZERO_USAGE },
      });
    },
    embeddingBatchSize: () => 100,
  };
  const app = await createTestAppWith(EmbedApplication, {
    processEnv: { [PII_KEY_VARIABLE]: "test-key", PII_APP_KEY: "app-key", ...ENV },
    gateway,
  });
  return { app, embedded, decided };
}

/** The note agent calls `tool` once with the note as it reads it (its address a token), then answers. */
function scriptNote(book: ScriptBook, tool: typeof IndexNote | typeof SearchNote): void {
  const script = book.scriptOf("agent:note-agent");
  const start = script.requests.length;
  script.respondWith((request) => {
    const [token] = tokensIn(requestText(request), "email");
    return script.requests.length === start + 1
      ? callTool(tool, { note: `contact ${token ?? EMAIL}` })
      : replyWith("Done.");
  });
}

describe("#1713 AC1: index a text with PII through a tool, find it in another run", () => {
  it("#1713 both runs embed `contact <email>` — never the address, never a token — and the search hits", async () => {
    const book = new ScriptBook();
    const { app, embedded } = await embedApp(book);

    scriptNote(book, IndexNote);
    await execute(app, NoteStart, { text: `Keep: contact ${EMAIL}` });
    scriptNote(book, SearchNote);
    await execute(app, NoteStart, { text: `Find: contact ${EMAIL}` });

    expect(embedded).toStrictEqual(["contact <email>", "contact <email>"]);
    // the tools themselves worked with the real value: the agent's token was revealed to them
    expect(found).toStrictEqual([`contact ${EMAIL}`]);
    await app.close();
  });
});

describe("#1713 AC2: an action's DecisionModel and Embeddings read through the workflow's and the application's policies", () => {
  it("#1713 neither the decision nor the embedding carries the address", async () => {
    const { app, embedded, decided } = await embedApp(new ScriptBook());

    const result = await execute(app, ClassifyStart, { text: `note from ${EMAIL}` });

    expect(result.output).toEqual({ verdict: "vip" });
    expect(decided).toHaveLength(1);
    expect(decided[0]).not.toContain(EMAIL);
    // one token for the one address, wherever it is in the request
    expect(tokensIn(decided[0] ?? "", "email")).toHaveLength(1);
    expect(embedded).toStrictEqual(["note from <email>"]);
    await app.close();
  });

  it("#1713 a block rule of the workflow's policy refuses the action's decision: nothing is sent", async () => {
    const { app, embedded, decided } = await embedApp(new ScriptBook());

    const error = await execute(app, ClassifyStart, { text: `pay with ${CARD}` }).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(refusalIn(error)).toBeInstanceOf(PiiError.Refused);
    expect(JSON.stringify(error)).not.toContain(CARD);
    expect(decided).toStrictEqual([]);
    expect(embedded).toStrictEqual([]);
    await app.close();
  });
});

describe("#1713 review: an embedding with no reading inside an execution reads through the application's policies", () => {
  it("#1713 a code router's embedding masks the address with the application's policies, never sends it", async () => {
    const { app, embedded } = await embedApp(new ScriptBook());

    await execute(app, RouteStart, { text: `note from ${EMAIL}` });

    expect(embedded).toStrictEqual(["router saw note from <email>"]);
    await app.close();
  });
});

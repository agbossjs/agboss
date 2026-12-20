/**
 * #1713 — the application's own policies of an embedding with no reading: the holder `servicesFor` makes and
 * `piiFor` fills, and `agboss rag index`'s services, which build the application's policies at their first
 * embedding and mask what they send with them — the same placeholders an agent's search embeds later.
 */
import { describe, expect, it } from "vitest";
import {
  LiveEmbeddings,
  embeddingServiceOf,
  heldOutsidePolicies,
  knowOutsidePolicies,
} from "../../src/components/embeddings.js";
import { indexEmbeddingServicesOf } from "../../src/components/index-embeddings.js";
import { withEmbeddingSpend } from "../../src/components/rag-retrieval.js";
import { Application, Workflow, WorkflowFinish, WorkflowStart, Ttl } from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { workflowInApplication } from "../../src/application/workflow-application.js";
import { describeServices } from "../../src/describe/describe-workflow.js";
import { contextsOutsideExecution } from "../../src/flow/context/runtime-contexts.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { PII_KEY_VARIABLE, PiiApplication, PiiWorkflow } from "./pii.fixture.js";
import {
  ENV,
  OpenAiEmbeddingsProvider,
  openAiAnswer,
  present,
  serviceOver,
} from "../models/embeddings/embeddings.fixture.js";

const EMAIL = "alice@example.com";
const MODEL = "text-embedding-3-small";
const PII_ENV = { ...ENV, [PII_KEY_VARIABLE]: "test-key", PII_APP_KEY: "app-key" };

@WorkflowStart({
  name: "plain-index-workflow-start",
  description: "A text",
  input: WorkflowStartTextDto,
})
class PlainStart {}
@WorkflowFinish({
  name: "plain-index-workflow-finish",
  description: "The text",
  output: WorkflowStartTextDto,
})
class PlainFinish {}
@Workflow({
  name: "plain-index-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(PlainStart).toFinish(PlainFinish)],
})
class PlainWorkflow {}
@Application({
  name: "plain-index-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [PlainWorkflow],
  providers: [TestModelProvider],
  budgets: TEST_BUDGETS,
})
export class PlainApplication {}

/** A provider's fetch that answers a vector per text and keeps every request's texts. */
function server() {
  const sent: (readonly string[])[] = [];
  const fetch = (_url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      readonly input?: readonly string[];
    };
    const input = body.input ?? [];
    sent.push(input);
    return Promise.resolve(
      openAiAnswer(
        input.map((text) => [text.length]),
        input.length,
      ),
    );
  };
  return { fetch, sent };
}

/** `agboss rag index`'s services of `workflow`'s application. */
async function indexServicesOf(workflowClass: typeof PiiWorkflow) {
  const workflow = await workflowInApplication(workflowClass);
  const base = {
    router: describeServices.router,
    contexts: contextsOutsideExecution(workflow.config),
  };
  return indexEmbeddingServicesOf([OpenAiEmbeddingsProvider], PII_ENV, { workflow, base });
}

describe("#1713: the holder of the application's own policies", () => {
  it("says the application declares policies only when it lists some", () => {
    expect(heldOutsidePolicies({ application: [PiiApplication] }).isDeclared).toBe(true);
    expect(heldOutsidePolicies({ application: [] }).isDeclared).toBe(false);
    expect(heldOutsidePolicies({}).isDeclared).toBe(false);
    expect(heldOutsidePolicies(undefined).isDeclared).toBe(false);
  });

  it("holds no policies until told them, then the ones told", () => {
    const { fetch } = server();
    const held = heldOutsidePolicies({ application: [PiiApplication] });
    const { gateway, pricing } = serviceParts(fetch);
    const service = present(embeddingServiceOf([OpenAiEmbeddingsProvider], gateway, pricing, held));
    const policies = new PiiPolicySet([], "k");

    expect(service.outsidePolicies?.()).toBeUndefined();
    expect(service.declaresPolicies).toBe(true);
    knowOutsidePolicies(service, policies);
    expect(service.outsidePolicies?.()).toBe(policies);
  });

  it("telling a service built with no holder, or none, does nothing", () => {
    const { fetch } = server();
    const { gateway, pricing } = serviceParts(fetch);
    const service = present(embeddingServiceOf([OpenAiEmbeddingsProvider], gateway, pricing));

    expect(() => {
      knowOutsidePolicies(service, new PiiPolicySet([], "k"));
    }).not.toThrow();
    expect(() => {
      knowOutsidePolicies(undefined, new PiiPolicySet([], "k"));
    }).not.toThrow();
    expect(service.outsidePolicies).toBeUndefined();
  });
});

describe("#1713: `agboss rag index` embeds through the application's own policies", () => {
  it("an application with policies: declared, and what is sent holds the placeholder, every time", async () => {
    const services = await indexServicesOf(PiiWorkflow);
    const { fetch, sent } = server();
    const embed = present(services.embed);
    const embeddings = new LiveEmbeddings("docs-rag", {
      ...embed,
      call: serviceOver([OpenAiEmbeddingsProvider], fetch).call,
    });
    const index = withEmbeddingSpend(async () => {
      await embeddings.embedDocuments(MODEL, [`owner ${EMAIL}`]);
      await embeddings.embedDocuments(MODEL, [`owner ${EMAIL}`]);
      return { results: [] };
    });

    await index("q", { topK: 1, signal: new AbortController().signal });

    expect(embed.declaresPolicies).toBe(true);
    expect(sent).toStrictEqual([["owner <email>"], ["owner <email>"]]);
  });

  it("an application with none: not declared, and nothing to mask with", async () => {
    const services = await indexServicesOf(PlainWorkflow);
    const embed = present(services.embed);

    expect(embed.declaresPolicies).toBe(false);
    expect(embed.outsidePolicies?.()?.isEmpty).toBe(true);
  });
});

/** The gateway and pricing of a service over `fetch`. */
function serviceParts(fetch: Parameters<typeof serviceOver>[1]) {
  const over = serviceOver([OpenAiEmbeddingsProvider], fetch);
  return {
    gateway: { embed: over.call, embeddingBatchSize: () => 100 } as never,
    pricing: (() => ({ price: undefined })) as never,
  };
}

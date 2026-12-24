/**
 * #1401: a durable database with any PII surface (a `@PiiPolicy`, a `@Rag`, a `{ sensitive: PiiAction.* }`
 * field) needs `@DatabaseStorage({ piiSecret })` at assembly (`[pii.secret-required]`); an ephemeral database
 * and a durable one with none of the three do not. A test's assembly keeps its own key.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { piiSurfacesOf } from "../../src/application/pii-secret-rule.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Agent,
  DatabaseStorage,
  InMemoryDatabaseStorage,
  PiiKind,
  PiiPolicy,
  SqliteDriver,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  secret,
} from "../../src/index.js";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Text } from "../../src/dto/index.js";
import { Action, PiiAction } from "../../src/index.js";
import { days, seconds, usd } from "../../src/units/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { onStart } from "../helpers/flow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { PageWorkflow } from "../graph/agent-loop/fixtures/result-size.workflow.js";
import { SensitiveWorkflow, ShopExecutionContext } from "../pii/sensitive.fixture.js";

@Agent({
  name: "plain-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/plain",
})
class PlainAgent {}

@WorkflowStart({
  name: "plain-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
class PlainStart {}

@WorkflowFinish({
  name: "plain-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class PlainFinish {}

/** No policy, no knowledge base, no field of its own marked sensitive: only the framework's start text. */
@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "plain-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(PlainStart).toAgent(PlainAgent).toFinish(PlainFinish)],
})
class OpenWorkflow {}

class PlainAskDto {
  @Text({ prompt: "what to charge" })
  text!: string;
}

class CardAskDto extends PlainAskDto {
  @Text({ prompt: "the card number", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

class CardReplyDto {
  @Text({ prompt: "the card's pin", sensitive: PiiAction.mask() })
  pin!: string;
}

/** A workflow whose only possible PII surface is the contract of the A2A peer its action calls (#1763). */
const peerWorkflowOf = (
  input: typeof PlainAskDto,
  output: typeof CardReplyDto | typeof PlainAskDto,
) => {
  @A2AAgent({
    name: "durable-desk-agent",
    url: "http://agent.test",
    input,
    output,
    costPerCall: usd(0),
  })
  class DurableDeskAgent extends A2AClient<PlainAskDto, CardReplyDto | PlainAskDto> {}

  @Action({
    timeout: seconds(30),
    name: "durable-peer-action",
    description: "Calls the peer",
    effect: "at-least-once",
    reason: "a test double: it is never run",
    input: { message: WorkflowStartTextDto },
    deps: [DurableDeskAgent],
  })
  class DurablePeerAction {
    constructor(readonly peer: DurableDeskAgent) {}

    execute(): Promise<void> {
      return Promise.resolve();
    }
  }

  @WorkflowFinish({
    name: "durable-peer-workflow-finish",
    description: "Done",
    output: WorkflowStartTextDto,
  })
  class DurablePeerFinish {}

  @Workflow({
    name: "durable-peer-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    providers: [DurableDeskAgent],
    flow: [onStart(PlainStart).toAction(DurablePeerAction).toFinish(DurablePeerFinish)],
  })
  class DurablePeerWorkflow {}
  return DurablePeerWorkflow;
};

@PiiPolicy({ name: "mask-only-pii-policy", description: "Masks", rules: [PiiKind.Email.mask()] })
class MaskOnlyPiiPolicy {}

const storage = (options: { path: string; keyed: boolean }) => {
  @DatabaseStorage({
    driver: SqliteDriver({ path: options.path }),
    auditLogTtl: days(1),
    ledgerEntriesTtl: days(1),
    // an action that reaches an A2A peer records its calls under the application's idempotency key
    idempotencySecret: secret("DURABLE_IDEMPOTENCY_SECRET"),
    ...(options.keyed ? { piiSecret: secret("DURABLE_PII_SECRET") } : {}),
  })
  class Storage {}
  return Storage;
};

const FILE = "agboss-durable.db";

const assemble = (
  parts: {
    storage?: unknown;
    workflow: new () => object;
    policies?: readonly (new () => object)[];
    executionContext?: new () => object;
  },
  assembly: { withoutIdempotencyKeys?: true } = {},
) => {
  @Application({
    name: "durable-pii-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [parts.workflow],
    budgets: TEST_BUDGETS,
    ...(parts.policies === undefined ? {} : { piiPolicies: parts.policies }),
    ...(parts.executionContext === undefined
      ? {}
      : { executionContext: parts.executionContext as never }),
    ...(parts.storage === undefined ? {} : { storage: parts.storage as never }),
  })
  class DurablePiiApplication {}
  return applicationOf(DurablePiiApplication, assembly);
};

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ConfigError.GraphRules);
  const text = (error as Error).message;
  expect(text).toContain("pii.secret-required");
  return text;
};

describe("#1401: [pii.secret-required] for a durable database", () => {
  it("a policy of any action (here mask, nothing tokenizes) on a durable file without piiSecret is refused, by name", async () => {
    const text = await refusal(
      assemble({
        storage: storage({ path: FILE, keyed: false }),
        workflow: OpenWorkflow,
        policies: [MaskOnlyPiiPolicy],
      }),
    );
    expect(text).toContain("policy MaskOnlyPiiPolicy");
  });

  it("a @Rag without piiSecret is refused", async () => {
    const text = await refusal(
      assemble({ storage: storage({ path: FILE, keyed: false }), workflow: PageWorkflow }),
    );
    expect(text).toContain("@Rag in workflow page-workflow");
  });

  it("a DTO field marked sensitive (mask) without piiSecret is refused, naming Dto.field", async () => {
    const text = await refusal(
      assemble({
        storage: storage({ path: FILE, keyed: false }),
        workflow: SensitiveWorkflow,
        executionContext: ShopExecutionContext,
      }),
    );
    expect(text).toContain("DeskMessageDto.author");
    expect(text).toContain("ShopExecutionContext.userId");
  });

  it("#1763: a sensitive field of an A2A peer's contract, its input or its output, is refused, naming Dto.field", async () => {
    const unkeyed = storage({ path: FILE, keyed: false });
    const asked = await refusal(
      assemble({ storage: unkeyed, workflow: peerWorkflowOf(CardAskDto, PlainAskDto) }),
    );
    const answered = await refusal(
      assemble({ storage: unkeyed, workflow: peerWorkflowOf(PlainAskDto, CardReplyDto) }),
    );

    expect(asked).toContain("field CardAskDto.cardNumber");
    expect(answered).toContain("field CardReplyDto.pin");
    await expect(
      assemble({
        storage: storage({ path: FILE, keyed: true }),
        workflow: peerWorkflowOf(CardAskDto, CardReplyDto),
      }),
    ).resolves.toBeDefined();
  });

  it("#1763: an A2A peer whose contract has no sensitive field needs no piiSecret", async () => {
    await expect(
      assemble({
        storage: storage({ path: FILE, keyed: false }),
        workflow: peerWorkflowOf(PlainAskDto, PlainAskDto),
      }),
    ).resolves.toBeDefined();
  });

  it("the same applications with a piiSecret assemble", async () => {
    const keyed = storage({ path: FILE, keyed: true });
    await expect(
      assemble({ storage: keyed, workflow: OpenWorkflow, policies: [MaskOnlyPiiPolicy] }),
    ).resolves.toBeDefined();
    await expect(assemble({ storage: keyed, workflow: PageWorkflow })).resolves.toBeDefined();
    await expect(
      assemble({
        storage: keyed,
        workflow: SensitiveWorkflow,
        executionContext: ShopExecutionContext,
      }),
    ).resolves.toBeDefined();
  });

  it("an ephemeral database needs none: no storage, InMemoryDatabaseStorage, SQLite :memory:, SqliteDriver.inMemory()", async () => {
    const temporary = (() => {
      @DatabaseStorage({
        driver: SqliteDriver.inMemory(),
        auditLogTtl: days(1),
        ledgerEntriesTtl: days(1),
      })
      class Temporary {}
      return Temporary;
    })();
    for (const chosen of [
      undefined,
      InMemoryDatabaseStorage,
      storage({ path: ":memory:", keyed: false }),
      temporary,
    ])
      await expect(
        assemble({ storage: chosen, workflow: PageWorkflow, policies: [MaskOnlyPiiPolicy] }),
      ).resolves.toBeDefined();
  });

  it("a durable database with none of the three surfaces needs none (the framework's own sensitive fields are no surface)", async () => {
    const assembled = await assemble({
      storage: storage({ path: FILE, keyed: false }),
      workflow: OpenWorkflow,
    });
    expect(piiSurfacesOf(assembled)).toEqual([]);
  });

  it("a test's assembly (withoutIdempotencyKeys) keeps its own key: no refusal", async () => {
    await expect(
      assemble(
        {
          storage: storage({ path: FILE, keyed: false }),
          workflow: OpenWorkflow,
          policies: [MaskOnlyPiiPolicy],
        },
        { withoutIdempotencyKeys: true },
      ),
    ).resolves.toBeDefined();
  });

  it("the message carries names only, no secret value", async () => {
    const text = await refusal(
      assemble({
        storage: storage({ path: FILE, keyed: false }),
        workflow: OpenWorkflow,
        policies: [MaskOnlyPiiPolicy],
      }),
    );
    expect(text).toContain('piiSecret: secret("AGBOSS_PII_SECRET")');
  });
});

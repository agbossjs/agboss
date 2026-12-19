/** #1613 AC1: the chain fixture's application (a root that launches a child queued for any instance) recording its streams. */
import { Application } from "../../src/application/application.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { hours } from "../../src/units/index.js";
import { ChainObserver, ChainRootWorkflow } from "../pii/chain.fixture.js";
import { ContactPiiPolicy } from "../pii/pii.fixture.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

@Application({
  name: "streamed-chain-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [ChainRootWorkflow],
  piiPolicies: [ContactPiiPolicy],
  observers: [ChainObserver],
  retention: { executionRecords: hours(24), executionStream: hours(1), runTtl: hours(1) },
  budgets: TEST_BUDGETS,
})
export class StreamedChainApplication {}

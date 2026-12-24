import { Application } from "../../../src/application/application.js";
import { QueueBalancingStrategy } from "../../../src/models/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { RemoteCountdownWorkflow } from "../../flow/runtime/fixtures/remote-recursion.workflow.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  RecordingChannel,
  YieldLog,
  YieldOneWorkflow,
  YieldReviewsWorkflow,
} from "./remote-child-yield.workflow.js";

const OPTIONS = {
  name: "capped-trees-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [YieldOneWorkflow, YieldReviewsWorkflow, RemoteCountdownWorkflow],
  observers: [YieldLog],
  channels: [RecordingChannel],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
};

/** #1616: trees whose children run on any instance, one run of a tenant at work at a time, in the cluster and on an instance. */
@Application({
  ...OPTIONS,
  queueFairness: {
    balancing: QueueBalancingStrategy.TenantRoundRobin,
    maxConcurrentPerTenant: 1,
    maxConcurrentPerTenantOnInstance: 1,
  },
})
export class CappedTreesApplication {}

/** The same trees with no `queueFairness` and no tenants. */
@Application(OPTIONS)
export class PlainTreesApplication {}

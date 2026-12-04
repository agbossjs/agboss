import { ModelProvider, OpenAiCompatibleDriver } from "../../src/models/index.js";
import { minutes, seconds } from "../../src/units/index.js";

/** Two model providers: what a model-backed `@PiiPolicy` names (#1346). */
@ModelProvider({
  name: "detector-one",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://one.test/v1" }),
  model: "m/detector",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
})
export class ProviderOne {}

@ModelProvider({
  name: "detector-two",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://two.test/v1" }),
  model: "m/detector",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
})
export class ProviderTwo {}

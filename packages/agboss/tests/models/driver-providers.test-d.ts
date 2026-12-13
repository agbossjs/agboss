import { describe, expectTypeOf, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import type { AgentOptions } from "../../src/flow/decorators/agent.js";
import type { WorkflowOptions } from "../../src/flow/decorators/workflow.js";
import type { RuleCode } from "../../src/graph/rule-codes.js";
import {
  DecisionsDriver,
  ModelKind,
  ModelProvider,
  OpenAiCompatibleDriver,
  OpenRouterDriver,
  type ChatDriverModelProviderOptions,
  type ChatModelDriver,
  type DecisionsDriverModelProviderOptions,
  type DecisionsModelDriver,
  type DriverModelProviderOptions,
  type ModelProblemCode,
} from "../../src/models/index.js";
import { minutes, seconds, type Milliseconds } from "../../src/units/index.js";

/** #1313a: driver providers, the model cascade, and the one ModelKind. */
describe("#1313a: drivers and the cascade", () => {
  it("each driver is of the kind it speaks", () => {
    expectTypeOf(OpenAiCompatibleDriver).returns.toEqualTypeOf<ChatModelDriver>();
    expectTypeOf(OpenRouterDriver).returns.toEqualTypeOf<ChatModelDriver>();
    expectTypeOf(DecisionsDriver).returns.toEqualTypeOf<DecisionsModelDriver>();
    expectTypeOf<keyof typeof ModelKind>().toEqualTypeOf<"Chat" | "Decisions" | "Embeddings">();
  });

  it("a provider has no serves, baseUrl or apiKey of its own (F2: the HTTP form is gone)", () => {
    const driver = OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" });
    // @ts-expect-error — serves is gone: a component reaches a provider through modelProvider
    ModelProvider({ driver, timeout: seconds(5), serves: [/^x\//] });
    // @ts-expect-error — baseUrl and apiKey belong to the driver
    ModelProvider({ driver, timeout: seconds(5), baseUrl: "http://x.test/v1", apiKey: "k" });
    expectTypeOf<keyof DriverModelProviderOptions>().not.toEqualTypeOf<"serves">();
    // @ts-expect-error — a literal is no driver: only a driver function makes one
    ModelProvider({ driver: { kind: ModelKind.Chat } });
  });

  it("#1462: maxStreamDuration, the whole streamed answer's ceiling, is required beside timeout", () => {
    const driver = OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" });
    // @ts-expect-error — a provider without maxStreamDuration has no bound in time for a trickling stream
    ModelProvider({ driver, timeout: seconds(5) });
    expectTypeOf<
      ChatDriverModelProviderOptions["maxStreamDuration"]
    >().toEqualTypeOf<Milliseconds>();
  });

  it("#1462: a DecisionsDriver provider takes no maxStreamDuration: it does not stream", () => {
    const driver = DecisionsDriver({ baseUrl: "http://x.test/v1" });
    ModelProvider({ driver, timeout: seconds(5) });
    // @ts-expect-error — nothing streams on a decisions driver: no ceiling to set
    ModelProvider({ driver, timeout: seconds(5), maxStreamDuration: minutes(5) });
    expectTypeOf<
      DecisionsDriverModelProviderOptions["maxStreamDuration"]
    >().toEqualTypeOf<undefined>();
    expectTypeOf<DriverModelProviderOptions["maxStreamDuration"]>().toEqualTypeOf<
      Milliseconds | undefined
    >();
  });

  it("every level of the cascade takes a provider class; an agent's model is optional", () => {
    expectTypeOf<ApplicationOptions["modelProvider"]>().toEqualTypeOf<Class | undefined>();
    expectTypeOf<WorkflowOptions["modelProvider"]>().toEqualTypeOf<Class | undefined>();
    expectTypeOf<AgentOptions["modelProvider"]>().toEqualTypeOf<Class | undefined>();
    expectTypeOf<AgentOptions["model"]>().toEqualTypeOf<string | undefined>();
  });

  it("the new problems are rule codes and model problem codes", () => {
    expectTypeOf<
      "model.missing-provider" | "model.incompatible-provider" | "model.missing"
    >().toExtend<RuleCode>();
    expectTypeOf<
      "model.missing-provider" | "model.incompatible-provider" | "model.missing"
    >().toExtend<ModelProblemCode>();
  });
});

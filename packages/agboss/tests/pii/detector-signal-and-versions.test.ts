/**
 * #1301: active step `AbortSignal` is forwarded into `PiiDetector.model` `model.invoke(...)` calls
 * (while keeping run callbacks out), `pii` detector models are recorded in `executionVersions().modelVersion`,
 * and `modelProvider` is included in `piiPolicyFingerprint` (`configHash`).
 */
import { afterEach, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication, type BuiltApplication } from "../../src/application/create-app.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import {
  Agent,
  inline,
  PiiKind,
  PiiPolicy,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { modelDetectionOf } from "../../src/pii/detectors/model.js";
import { configSnapshot, executionVersions } from "../../src/run/versions.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { unitChatSettings } from "../../src/testing/units/unit-models.js";
import { days, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { testFrame } from "../helpers/frame.js";
import { ProviderOne, ProviderTwo } from "./fingerprint-1346.fixture.js";

const built: BuiltApplication[] = [];

afterEach(async () => {
  await Promise.all(built.splice(0).map((application) => application.app.close()));
});

async function depsFor(policy: (new () => object) | undefined) {
  @WorkflowStart({ name: "ask-workflow-start", description: "Start", input: WorkflowStartTextDto })
  class AskStart {}

  @WorkflowFinish({
    name: "answered-workflow-finish",
    description: "Finish",
    output: WorkflowFinishTextDto,
  })
  class AskFinish {}

  @Agent({
    name: "answer-agent",
    description: "Answers",
    prompt: inline("Answer simply."),
    model: "m/detector",
    modelProvider: ProviderOne,
    output: WorkflowFinishTextDto,
    ...(policy === undefined ? {} : { piiPolicies: [policy] }),
  })
  class AnswerAgent {}

  @Workflow({
    name: "ask-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(AskStart).toAgent(AnswerAgent).toFinish(AskFinish)],
  })
  class AskWorkflow {}

  @Application({
    name: "ask-application",
    version: "1.0.0",
    workflows: [AskWorkflow],
    providers: [ProviderOne, ProviderTwo],
    defaults: { models: { maxTokens: 4096 } },
    budgets: TEST_BUDGETS,
  })
  class AskApplication {}

  const instance = await buildApplication(
    await applicationOf(AskApplication),
    { processEnv: {}, gateway: createScriptedGateway(new ScriptBook()) },
    { quiet: true, piiTestKey: TEST_PSEUDONYM_KEY },
  );
  built.push(instance);
  const [workflow] = instance.workflows;
  if (workflow === undefined) throw new Error("workflow missing");
  return workflow.deps;
}

describe("#1301: modelDetectionOf forwards active step AbortSignal", () => {
  const settings = {
    ...unitChatSettings("acme/detector"),
    price: { inputPerMillion: usd(1), outputPerMillion: usd(2) },
  };

  function scriptedDetector(...answers: readonly string[]) {
    const seen: { signal?: AbortSignal | undefined; callbackCount: number }[] = [];
    class RecordingModel extends FakeListChatModel {
      override async invoke(...args: Parameters<FakeListChatModel["invoke"]>) {
        const [, options] = args;
        seen.push({
          signal: options?.signal,
          callbackCount: Array.isArray(options?.callbacks) ? options.callbacks.length : 0,
        });
        const next = answers[seen.length - 1];
        if (next === undefined) throw new Error("asked too many times");
        this.responses = [next];
        return super.invoke(...args);
      }
    }
    const model = new RecordingModel({ responses: [...answers] });
    return { detect: modelDetectionOf("names-pii-policy", { model, settings }), seen };
  }

  it("passes the frame's AbortSignal on both the first and second ask, without run callbacks", async () => {
    const controller = new AbortController();
    const { detect, seen } = scriptedDetector(
      JSON.stringify({ found: [{ kind: "person-name", text: "Absent Name" }] }),
      JSON.stringify({ found: [] }),
    );
    const base = testFrame();
    const frame = { ...base, execution: { ...base.execution, signal: controller.signal } };

    await runInFrame(frame, () => detect("Dana Cohen called", [PiiKind.PersonName]));

    expect(seen).toHaveLength(2);
    expect(seen[0]?.signal).toBe(controller.signal);
    expect(seen[1]?.signal).toBe(controller.signal);
    // only the chunk counter callback from chargedCall, never run callbacks
    expect(seen[0]?.callbackCount).toBe(1);
    expect(seen[1]?.callbackCount).toBe(1);
  });

  it("omits signal when called outside a frame", async () => {
    const { detect, seen } = scriptedDetector(JSON.stringify({ found: [] }));

    await detect("Dana Cohen called", [PiiKind.PersonName]);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.signal).toBeUndefined();
  });
});

describe("#1301: modelVersion and piiPolicyFingerprint cover detector model and modelProvider", () => {
  @PiiPolicy({
    name: "names-pii-policy",
    rules: [PiiKind.PersonName.mask()],
    model: "m/detector",
    modelProvider: ProviderOne,
  })
  class NamesOne {}

  @PiiPolicy({
    name: "names-pii-policy",
    rules: [PiiKind.PersonName.mask()],
    model: "m/detector",
    modelProvider: ProviderTwo,
  })
  class NamesTwo {}

  @PiiPolicy({
    name: "names-pii-policy",
    rules: [PiiKind.PersonName.mask()],
    model: "m/other-detector",
    modelProvider: ProviderOne,
  })
  class NamesOtherModel {}

  @PiiPolicy({
    name: "email-pii-policy",
    rules: [PiiKind.Email.mask()],
  })
  class EmailOnly {}

  it("records modelProvider in piiPolicyFingerprint and changes configHash when it changes", async () => {
    const oneDeps = await depsFor(NamesOne);
    const twoDeps = await depsFor(NamesTwo);

    const oneSnapshot = configSnapshot(oneDeps) as {
      readonly elements: { readonly "answer-agent": { readonly piiPolicies: readonly unknown[] } };
    };
    const twoSnapshot = configSnapshot(twoDeps) as {
      readonly elements: { readonly "answer-agent": { readonly piiPolicies: readonly unknown[] } };
    };

    expect(oneSnapshot.elements["answer-agent"].piiPolicies).toEqual([
      {
        name: "names-pii-policy",
        rules: [{ target: "person-name", action: { kind: "mask" } }],
        model: "m/detector",
        modelProvider: "detector-one",
      },
    ]);
    expect(twoSnapshot.elements["answer-agent"].piiPolicies).toEqual([
      {
        name: "names-pii-policy",
        rules: [{ target: "person-name", action: { kind: "mask" } }],
        model: "m/detector",
        modelProvider: "detector-two",
      },
    ]);
    expect(executionVersions(oneDeps).configHash).not.toBe(executionVersions(twoDeps).configHash);
  });

  it("changes modelVersion when a PII detector's model or modelProvider changes, and omits it when none exist", async () => {
    const noneDeps = await depsFor(undefined);
    const emailDeps = await depsFor(EmailOnly);
    const oneDeps = await depsFor(NamesOne);
    const twoDeps = await depsFor(NamesTwo);
    const otherDeps = await depsFor(NamesOtherModel);

    const noneModel = executionVersions(noneDeps).modelVersion;
    expect(executionVersions(emailDeps).modelVersion).toBe(noneModel);
    expect(executionVersions(oneDeps).modelVersion).not.toBe(noneModel);
    expect(executionVersions(oneDeps).modelVersion).not.toBe(
      executionVersions(twoDeps).modelVersion,
    );
    expect(executionVersions(oneDeps).modelVersion).not.toBe(
      executionVersions(otherDeps).modelVersion,
    );
  });

  it("includes inherited detector models in modelVersion when chained via inChain", async () => {
    const baseDeps = await depsFor(undefined);
    const parentDeps = await depsFor(NamesOne);
    const inheritedPolicy = parentDeps.pii?.policyNamed("names-pii-policy");
    if (inheritedPolicy === undefined) throw new Error("parent policy missing");

    if (baseDeps.pii === undefined) throw new Error("base pii missing");
    const chainedPii = baseDeps.pii.inChain([inheritedPolicy]);

    expect(chainedPii.detectors).toEqual([
      { name: "names-pii-policy", model: "m/detector", modelProvider: "detector-one" },
    ]);
    expect(executionVersions({ ...baseDeps, pii: chainedPii }).modelVersion).not.toBe(
      executionVersions(baseDeps).modelVersion,
    );
  });
});

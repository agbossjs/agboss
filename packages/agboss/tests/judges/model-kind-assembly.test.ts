/**
 * #1463: the kind of model a judge's or an arbiter's code calls is named by the token it injects, and
 * a provider of the other kind is `[model.incompatible-provider]` at assembly — not on the first answer.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import type { Class } from "../../src/components/injection.js";
import { MismatchedPanelApplication } from "../flow/fixtures/quorum-runtime.fixture.js";
import {
  BothKindsApplication,
  MismatchedChatterApplication,
  MismatchedDeciderApplication,
} from "./fixtures/wrong-kind.workflow.js";

async function failureOf(application: Class): Promise<unknown> {
  return applicationOf(application).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
}

const violationsOf = (error: unknown): readonly { code: string; message: string }[] => {
  if (!(error instanceof ConfigError.GraphRules))
    throw new Error(`expected a ConfigError.GraphRules: ${String(error)}`);
  return error.violations;
};

describe("#1463: a judge's and an arbiter's model kind is checked at assembly", () => {
  it("a judge that decides, on a chat provider, names the judge, the model and the provider's kind", async () => {
    const [found] = violationsOf(await failureOf(MismatchedDeciderApplication));

    expect(found?.code).toBe("model.incompatible-provider");
    expect(found?.message).toContain("judges.mismatched-decider = local/judge");
    expect(found?.message).toContain("does not serve decisions models (it is a chat provider)");
  });

  it("a judge that chats, on a decisions provider, is the same rule", async () => {
    const [found] = violationsOf(await failureOf(MismatchedChatterApplication));

    expect(found?.code).toBe("model.incompatible-provider");
    expect(found?.message).toContain("judges.mismatched-chatter");
    expect(found?.message).toContain("does not serve chat models (it is a decisions provider)");
  });

  it("a hybrid arbiter that decides, on a chat provider, is the same rule", async () => {
    const [found] = violationsOf(await failureOf(MismatchedPanelApplication));

    expect(found?.code).toBe("model.incompatible-provider");
    expect(found?.message).toContain("arbiters.mismatched-hybrid-arbiter");
    expect(found?.message).toContain("does not serve decisions models");
  });

  it("a judge that injects both tokens is [judge.both-model-kinds]", async () => {
    const error = await failureOf(BothKindsApplication);

    expect(error).toBeInstanceOf(ConfigError.Component);
    expect((error as Error).message).toContain("[judge.both-model-kinds]");
  });
});

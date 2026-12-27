/**
 * #1621 AC2 — the overrides of a fork: a prompt and a model for this run only, checked as the assembly checks them, and
 * mocks that name something the workflow has. The application's own configuration is never changed: the next execution,
 * and a fork beside this one, run on what was declared.
 */
import { describe, expect } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { SimulationError } from "../../../src/core/error-families/simulation-errors.js";
import { ExecutionRecordRepository } from "../../../src/index.js";
import { testWith } from "../../../src/testing/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { execute } from "../../helpers/flow.js";
import {
  approvedReply,
  draftReply,
  ForkLoopApplication,
  KitWorkflowStart,
  SHORTLIST,
} from "./fork-fixture.js";
import { ranLoop } from "./fork-loop-run.js";

const test = testWith(ForkLoopApplication);
const FROM = { fromStep: "review-kit-agent:3" } as const;

describe("#1621 AC2: a prompt override", () => {
  test("is what the agent is sent in the fork, and in the fork only", async ({
    app,
    mockModel,
  }) => {
    const { source, review, draft } = await ranLoop({ app, mockModel });
    const { executionId } = source;
    review.thenReturn(approvedReply(), approvedReply(), approvedReply());

    const forked = await app.fork({
      ...FROM,
      executionId,
      overrides: { prompts: { "review-kit-agent": { inline: "Approve it if it is short." } } },
    });

    const asked = review.lastRequest;
    expect(asked.kind === "chat" && asked.system).toContain("Approve it if it is short.");
    expect(asked.kind === "chat" && asked.system).not.toContain("Review it.");
    expect(forked.fork.appliedOverrides).toEqual({
      prompts: ["review-kit-agent"],
      models: [],
      mocks: [],
    });

    // a fork beside it and the next execution run on what was declared
    await app.fork({ ...FROM, executionId });
    expect(review.lastRequest.kind === "chat" && review.lastRequest.system).toContain("Review it.");
    draft.thenReturn(draftReply("e1"));
    await execute(app, KitWorkflowStart, SHORTLIST);
    expect(review.lastRequest.kind === "chat" && review.lastRequest.system).toContain("Review it.");
  });

  test.for([
    ["profile", { profile: "strict" }],
    ["prompts", { prompts: { "review-kit-agent": "Approve it." } }],
    ["models", { models: { "review-kit-agent": "test/other" } }],
  ] as const)(
    "of %s on a live fork is refused before anything is read: it would not last past a pause",
    async ([option, overrides], { app }) => {
      const refused: unknown = await app
        .fork({ ...FROM, dryRun: false, executionId: "nobody", overrides })
        .catch((error: unknown) => error);

      expect(refused).toMatchObject({
        code: "fork.unkept-override",
        option: `overrides.${option}`,
      });
      expect(String(refused)).toContain("deploy the change");
    },
  );

  test.for([
    [
      "reads the input in its instructions",
      "Review {{input.draft.text}}",
      "prompt.input-in-instructions",
    ],
    ["names a variable nobody gives", "Review as {{company}}", "prompt.unknown-variable"],
    ["is the path of a file", "prompts/review.md", "prompt.path-as-text"],
  ] as const)(
    "that %s is refused before any model call",
    async ([, text, code], { app, mockModel }) => {
      const { source, review } = await ranLoop({ app, mockModel });
      const calls = review.requests.length;

      const refused: unknown = await app
        .fork({
          ...FROM,
          executionId: source.executionId,
          overrides: { prompts: { "review-kit-agent": text } },
        })
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ConfigError.Prompt);
      expect(String(refused)).toContain(`[${code}]`);
      expect(String(refused)).toContain("overrides.prompts.review-kit-agent");
      if (code === "prompt.unknown-variable") expect(String(refused)).toContain("known: (none)");
      expect(review.requests.length).toBe(calls);
    },
  );
});

describe("#1621 AC2: a model override", () => {
  test("answers for the agent in the fork; the others keep theirs", async ({ app, mockModel }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    review.thenReturn(approvedReply());

    const forked = await app.fork({
      ...FROM,
      executionId: source.executionId,
      overrides: { models: { "review-kit-agent": "anthropic/claude-haiku" } },
    });

    expect(forked.spend.trace.map(({ caller, model }) => [caller, model])).toEqual([
      ["review-kit-agent", "anthropic/claude-haiku"],
    ]);
    expect(forked.fork.appliedOverrides.models).toEqual(["review-kit-agent"]);
  });

  test("takes the provider before the first colon only when the application has it", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    review.thenReturn(approvedReply(), approvedReply(), approvedReply());
    const modelOf = async (
      model: string | { model: string; modelProvider?: typeof TestModelProvider },
    ) => {
      const { spend } = await app.fork({
        ...FROM,
        executionId: source.executionId,
        overrides: { models: { "review-kit-agent": model } },
      });
      return spend.trace[0]?.model;
    };

    expect(await modelOf("test-model-provider:vendor/small")).toBe("vendor/small");
    expect(await modelOf("vendor/small:free")).toBe("vendor/small:free");
    expect(await modelOf({ model: "vendor/big", modelProvider: TestModelProvider })).toBe(
      "vendor/big",
    );
  });

  test("whose provider the application does not have is refused by name", async ({
    app,
    mockModel,
  }) => {
    const { source } = await ranLoop({ app, mockModel });

    await expect(
      app.fork({
        ...FROM,
        executionId: source.executionId,
        overrides: { models: { "review-kit-agent": { model: "m", modelProvider: "nobody" } } },
      }),
    ).rejects.toMatchObject({
      code: "fork.unknown-override-target",
      overrideKind: "modelProvider",
      target: "nobody",
    });
  });
});

describe("#1621 AC3: an override of something the workflow does not have", () => {
  test.for([
    ["prompts", { prompts: { "nobody-agent": "x" } }, "nobody-agent"],
    ["models", { models: { "nobody-agent": "m" } }, "nobody-agent"],
    ["mocks.tools", { mocks: { tools: { "nobody-tool": 1 } } }, "nobody-tool"],
    ["mocks.actions", { mocks: { actions: { "nobody-action": 1 } } }, "nobody-action"],
  ] as const)(
    "%s: is refused before any model call",
    async ([kind, overrides, target], { app, mockModel }) => {
      const { source, review } = await ranLoop({ app, mockModel });
      const calls = review.requests.length;

      const refused: unknown = await app
        .fork({ ...FROM, executionId: source.executionId, overrides })
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ForkError.UnknownOverrideTarget);
      expect(refused).toMatchObject({ overrideKind: kind, target });
      expect(review.requests.length).toBe(calls);
    },
  );
});

describe("#1621 AC2: mocks", () => {
  test("of a request lie over the dry run's own, name by name", async ({ app, mockModel }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    review.thenReturn(approvedReply());

    const forked = await app.fork({
      ...FROM,
      executionId: source.executionId,
      dryRun: { mocks: { actions: { "take-approval-kit-action": undefined } } },
      overrides: { mocks: { actions: { "send-kit-action": { delivered: false } } } },
    });

    const effects = forked.simulation?.effects ?? [];
    expect(effects.map(({ component, resolution }) => [component, resolution])).toEqual([
      ["take-approval-kit-action", "mock"],
      ["send-kit-action", "mock"],
    ]);
    expect(forked.output).toEqual({ delivered: false });
    expect(forked.fork.appliedOverrides.mocks).toEqual([
      "actions.take-approval-kit-action",
      "actions.send-kit-action",
    ]);
  });

  test("whose value is no output of the action are refused", async ({ app, mockModel }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    review.thenReturn(approvedReply());

    await expect(
      app.fork({
        ...FROM,
        executionId: source.executionId,
        overrides: { mocks: { actions: { "send-kit-action": { delivered: "yes" } } } },
      }),
    ).rejects.toBeInstanceOf(SimulationError.InvalidMock);
  });

  test("on a live fork are refused: a write the caller believes mocked would be made", async ({
    app,
    mockModel,
  }) => {
    const { source, review } = await ranLoop({ app, mockModel });
    const calls = review.requests.length;

    await expect(
      app.fork({
        ...FROM,
        dryRun: false,
        executionId: source.executionId,
        overrides: { mocks: { actions: { "send-kit-action": { delivered: true } } } },
      }),
    ).rejects.toMatchObject({ code: "fork.needs-dry-run", option: "overrides.mocks" });
    await expect(
      app.fork({
        ...FROM,
        dryRun: false,
        boundaryMode: "frozen",
        executionId: source.executionId,
      }),
    ).rejects.toMatchObject({ code: "fork.needs-dry-run", option: "boundaryMode" });
    expect(review.requests.length).toBe(calls);
  });
});

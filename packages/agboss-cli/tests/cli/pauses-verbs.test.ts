/**
 * #1624 AC1: what `agboss pauses answer | reassign | timeout` check before the application is opened, what they hand
 * to the operator surface — exactly the options given — and what they say, on a surface that records its calls; and
 * the `--limit` of the listing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OutboundCallError, PauseRespondent, Timeout } from "@agboss/core";
import { hours, workHours } from "@agboss/core/units";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { limitOf } from "../../src/operator/plan.js";
import type { OperatorSurface } from "../../src/operator/operator-surface.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const calls: [string, ...unknown[]][] = [];
const opened: { registersBuild: boolean }[] = [];
const answers: Record<string, unknown> = {};

vi.mock("../../src/operator/local-surface.js", () => ({
  openLocalOperatorSurface: (_context: unknown, options: { registersBuild: boolean }) => {
    opened.push(options);
    const call =
      (name: string) =>
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        return Promise.resolve(answers[name]);
      };
    return Promise.resolve({
      mode: "local",
      listPauses: call("listPauses"),
      answerPause: call("answerPause"),
      reassignPause: call("reassignPause"),
      setPauseTimeout: call("setPauseTimeout"),
      close: () => Promise.resolve(),
    });
  },
}));

const { handle: pauses } = await import("../../src/pauses.js");
const { answered } = await import("../../src/pauses-answer.js");

const said: string[] = [];
const contextOf = (positionals: readonly string[], values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: positionals[0] ?? "",
    values,
    positionals,
    json: false,
    io: { stdinIsTTY: false, env: {} },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });

const SPEND = { totalUsd: 0.5, calls: 2, unknownCalls: 0, trace: [] };
const FINISHED = {
  status: "finished",
  executionId: "e-1",
  threadId: "t-1",
  tenantId: "default",
  output: { text: "done" },
  spend: SPEND,
};
const PAUSED = {
  status: "paused",
  executionId: "e-1",
  threadId: "t-1",
  tenantId: "default",
  isExternallyPaused: false,
  pending: [],
  spend: SPEND,
};
const LISTED = {
  pauseId: "p-2",
  pauseKey: "k-2",
  kind: "task",
  respondent: PauseRespondent.Owner,
  step: "ask",
  target: "ask-task",
  input: {},
  tenantId: "default",
  rootExecutionId: "e-1",
};

beforeEach(() => {
  calls.length = 0;
  opened.length = 0;
  said.length = 0;
  for (const key of Object.keys(answers)) Reflect.deleteProperty(answers, key);
});

const refused = async (context: CommandContext) => {
  const error: unknown = await pauses(context).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  return error as { code: string; message: string };
};

describe("AC1: agboss pauses answer", () => {
  it("a step that fails on its outbound call after the answer was recorded is no refusal of the answer (#1843)", async () => {
    const facts = { call: "charge", target: "bank", operation: "transfer" };
    const failed = new OutboundCallError.InFlight({ message: "in flight", ...facts });
    const rejected = Promise.reject(failed);
    rejected.catch(() => undefined);
    answers.answerPause = rejected;

    expect(await refused(contextOf(["answer", "p-1"], { reply: "ok" }))).toBe(failed);
  });

  it("both --decision and --reply is refused before the application opens", async () => {
    const error = await refused(contextOf(["answer", "p-1"], { decision: "{}", reply: "ok" }));

    expect(error.code).toBe("usage.option-value");
    expect(error.message).toBe(
      "pass --decision <json> or --reply <text>, not both — see agboss help pauses answer",
    );
    expect(opened).toEqual([]);
  });

  it("a --decision that is not JSON is input.not-json", async () => {
    const error = await refused(contextOf(["answer", "p-1"], { decision: "{nope" }));

    expect(error.code).toBe("input.not-json");
    expect(error.message).toBe(
      "option --decision is not valid JSON — see agboss help pauses answer",
    );
  });

  it("neither, an empty reply and a blank reply are usage.missing-option", async () => {
    for (const values of [{}, { reply: "" }, { reply: "   " }]) {
      const error = await refused(contextOf(["answer", "p-1"], values));

      expect(error.code).toBe("usage.missing-option");
      expect(error.message).toBe(
        "agboss pauses answer needs --decision <json> or --reply <non-empty text> — see agboss help pauses answer",
      );
    }
    expect(opened).toEqual([]);
  });

  it("no pause id, or two, is usage.missing-argument naming the command and the argument", async () => {
    for (const positionals of [["answer"], ["answer", "p-1", "p-2"]]) {
      const error = await refused(contextOf(positionals, { reply: "ok" }));

      expect(error.code).toBe("usage.missing-argument");
      expect(error.message).toBe(
        "expected agboss pauses answer <pauseId> — see agboss help pauses answer",
      );
    }
  });

  it("a finished run says its status, execution and thread, and returns its facts", async () => {
    answers.answerPause = FINISHED;

    const outcome = await pauses(contextOf(["answer", "p-1"], { decision: '{"ok":true}' }));

    expect(calls).toStrictEqual([["answerPause", { pauseId: "p-1", decision: { ok: true } }, {}]]);
    expect(opened).toEqual([{ registersBuild: true }]);
    expect(said).toEqual(["finished: execution e-1 (thread t-1)"]);
    expect(outcome.result).toMatchObject({
      thread: "t-1",
      executionId: "e-1",
      status: "finished",
      text: "done",
      cost: "total $0.500000 (2 calls)",
    });
  });

  it("a reply is handed over as the reply, with the owner who answers", async () => {
    answers.answerPause = FINISHED;

    await pauses(contextOf(["answer", "p-1"], { reply: "go", owner: "u-1" }));

    expect(calls).toStrictEqual([
      ["answerPause", { pauseId: "p-1", reply: "go" }, { ownerId: "u-1" }],
    ]);
  });

  it("a run that pauses again lists its pending pauses, each with the command that answers it", async () => {
    answers.answerPause = PAUSED;
    answers.listPauses = { items: [LISTED, { ...LISTED, pauseId: "p-3", rootExecutionId: "e-9" }] };

    const outcome = await pauses(contextOf(["answer", "p-1"], { reply: "go", owner: "u-1" }));

    expect(calls[1]).toStrictEqual([
      "listPauses",
      { tenantId: "default", status: "pending", includePauseIds: true, limit: 1000 },
    ]);
    expect(said).toEqual([
      "paused again: 1 pending pause(s) on thread t-1",
      "  p-2  ask-task  resume: agboss run --pause p-2 --decision '<json>' --owner u-1 --json",
    ]);
    expect(outcome.result).toMatchObject({
      thread: "t-1",
      status: "paused",
      pending: [{ pauseId: "p-2", target: "ask-task" }],
    });
  });

  it("without an owner the resume command names none", async () => {
    answers.answerPause = PAUSED;
    answers.listPauses = { items: [LISTED] };

    await pauses(contextOf(["answer", "p-1"], { reply: "go" }));

    expect(said[1]).toBe(
      "  p-2  ask-task  resume: agboss run --pause p-2 --decision '<json>' --json",
    );
  });

  it.each([
    [
      "the application of the call",
      { owner: "u-1", profile: "eu west", application: "src/eu.application.ts" },
      "agboss run --pause p-2 --decision '<json>' --owner u-1 --profile 'eu west' --application src/eu.application.ts --json",
    ],
    [
      "the remote of the call, where agboss run does not go",
      { remote: "https://eu.example.com", "token-env": "EU_TOKEN" },
      "agboss pauses answer p-2 --decision '<json>' --remote https://eu.example.com --token-env EU_TOKEN --json",
    ],
  ])("the resume command names %s", async (_what, place, resume) => {
    const surface = asFixture<OperatorSurface>({
      answerPause: () => Promise.resolve(PAUSED),
      listPauses: () => Promise.resolve({ items: [LISTED] }),
    });

    await answered(contextOf(["answer", "p-1"], { reply: "go", ...place })).run(surface);

    expect(said[1]).toBe(`  p-2  ask-task  resume: ${resume}`);
  });
});

const REASSIGNED = { pauseId: "p-1", at: new Date("2026-12-17T10:00:00.000Z") };

describe("AC1: agboss pauses reassign", () => {
  it("--release with --assignee is refused", async () => {
    const error = await refused(
      contextOf(["reassign", "p-1"], { release: true, assignee: ["a"], yes: true }),
    );

    expect(error.code).toBe("usage.option-value");
    expect(error.message).toBe(
      "pass --assignee <id> or --assignee-group <id>, or --release, not both — see agboss help pauses reassign",
    );
  });

  it("nothing to change is usage.missing-option", async () => {
    const error = await refused(contextOf(["reassign", "p-1"], { yes: true, reason: "r" }));

    expect(error.code).toBe("usage.missing-option");
    expect(error.message).toBe(
      "agboss pauses reassign needs something to change: --assignee, --assignee-group, --release, --any-org, --target, --channel or --timeout — see agboss help pauses reassign",
    );
  });

  it("a bad id, a bad duration and no confirmation are refused before the application opens", async () => {
    const noId = await refused(contextOf(["reassign"], { target: "t", yes: true }));
    const badTimeout = await refused(
      contextOf(["reassign", "p-1"], { timeout: "soon", yes: true }),
    );
    const unconfirmed = await refused(contextOf(["reassign", "p-1"], { target: "t" }));

    expect(noId.message).toBe(
      "expected agboss pauses reassign <pauseId> — see agboss help pauses reassign",
    );
    expect(badTimeout.code).toBe("usage.option-value");
    expect(badTimeout.message).toContain("option --timeout needs a duration like");
    expect(badTimeout.message).toContain("see agboss help pauses reassign");
    expect(unconfirmed.code).toBe("usage.confirmation-required");
    expect(unconfirmed.message).toContain("agboss pauses reassign moves a pause: add --dry-run");
    expect(opened).toEqual([]);
  });

  it("hands over exactly what it was given, and says what it did", async () => {
    answers.reassignPause = REASSIGNED;

    await pauses(
      contextOf(["reassign", "p-1"], {
        yes: true,
        target: "tier-two",
        channel: "sap",
        reason: "shift",
        assignee: ["a", "b"],
        timeout: "4h",
        owner: "u-1",
      }),
    );
    await pauses(contextOf(["reassign", "p-1"], { yes: true, release: true }));
    await pauses(contextOf(["reassign", "p-1"], { "dry-run": true, timeout: "8wh" }));

    expect(calls).toStrictEqual([
      [
        "reassignPause",
        {
          pauseId: "p-1",
          target: "tier-two",
          channel: "sap",
          reason: "shift",
          assignees: ["a", "b"],
          timeout: hours(4),
        },
        { ownerId: "u-1" },
      ],
      ["reassignPause", { pauseId: "p-1", assignees: [] }, {}],
      ["reassignPause", { pauseId: "p-1", timeout: workHours(8), dryRun: true }, {}],
    ]);
    // a dry run only reads: it registers no build
    expect(opened).toEqual([
      { registersBuild: true },
      { registersBuild: true },
      { registersBuild: false },
    ]);
    expect(said).toEqual([
      'reassigned: {"pauseId":"p-1","at":"2026-12-17T10:00:00.000Z"}',
      'reassigned: {"pauseId":"p-1","at":"2026-12-17T10:00:00.000Z"}',
      'would reassign: {"pauseId":"p-1","at":"2026-12-17T10:00:00.000Z"}',
    ]);
  });
});

describe("AC1: agboss pauses timeout", () => {
  it.each([
    [{ yes: true }, true],
    [{ "dry-run": true }, false],
  ])("#1609: with %o it registers a build: %s", async (flags, registersBuild) => {
    await pauses(contextOf(["timeout", "p-1"], { clear: true, ...flags }));

    expect(opened).toEqual([{ registersBuild }]);
  });

  it("both --timeout and --clear, and neither, are refused with the right codes", async () => {
    const both = await refused(
      contextOf(["timeout", "p-1"], { timeout: "4h", clear: true, yes: true }),
    );
    const neither = await refused(contextOf(["timeout", "p-1"], { yes: true }));

    expect(both.code).toBe("usage.option-value");
    expect(neither.code).toBe("usage.missing-option");
    for (const error of [both, neither])
      expect(error.message).toBe(
        "pass --timeout <duration> or --clear, one of them — see agboss help pauses timeout",
      );
  });

  it("a bad id, a bad duration and no confirmation are refused before the application opens", async () => {
    const noId = await refused(contextOf(["timeout"], { clear: true, yes: true }));
    const badTimeout = await refused(contextOf(["timeout", "p-1"], { timeout: "0h", yes: true }));
    const unconfirmed = await refused(contextOf(["timeout", "p-1"], { clear: true }));

    expect(noId.message).toBe(
      "expected agboss pauses timeout <pauseId> — see agboss help pauses timeout",
    );
    expect(badTimeout.code).toBe("usage.option-value");
    expect(badTimeout.message).toContain("option --timeout needs a duration like");
    expect(badTimeout.message).toContain("see agboss help pauses timeout");
    expect(unconfirmed.message).toContain(
      "agboss pauses timeout changes a pause's deadline: add --dry-run",
    );
    expect(opened).toEqual([]);
  });

  it("hands over the duration, the clearing or the dry run, with the reason only when given", async () => {
    answers.setPauseTimeout = REASSIGNED;

    await pauses(contextOf(["timeout", "p-1"], { yes: true, timeout: "4h", reason: "why" }));
    await pauses(contextOf(["timeout", "p-1"], { yes: true, clear: true }));
    await pauses(contextOf(["timeout", "p-1"], { "dry-run": true, timeout: "8wh", owner: "u-1" }));

    expect(calls).toStrictEqual([
      ["setPauseTimeout", { pauseId: "p-1", timeout: hours(4), reason: "why" }, {}],
      ["setPauseTimeout", { pauseId: "p-1", timeout: Timeout.None }, {}],
      [
        "setPauseTimeout",
        { pauseId: "p-1", timeout: workHours(8), dryRun: true },
        { ownerId: "u-1" },
      ],
    ]);
    expect(said).toEqual([
      'changed: {"pauseId":"p-1","at":"2026-12-17T10:00:00.000Z"}',
      'changed: {"pauseId":"p-1","at":"2026-12-17T10:00:00.000Z"}',
      'would change: {"pauseId":"p-1","at":"2026-12-17T10:00:00.000Z"}',
    ]);
  });
});

describe("AC1: --limit of a listing", () => {
  it("is 1 to 1000, and 100 when not given", () => {
    expect(limitOf(contextOf([]), "pauses list")).toBe(100);
    expect(limitOf(contextOf([], { limit: "1" }), "pauses list")).toBe(1);
    expect(limitOf(contextOf([], { limit: "1000" }), "pauses list")).toBe(1000);
  });

  it("anything else is usage.option-value naming the value and the command", () => {
    for (const limit of ["0", "1001", "1.5", "abc", "-3"]) {
      expect(() => limitOf(contextOf([]), "pauses list")).not.toThrow();
      expect(() => limitOf(contextOf([], { limit }), "pauses list")).toThrow(
        `option --limit needs a whole number from 1 to 1000, got "${limit}" — see agboss help pauses list`,
      );
    }
  });
});

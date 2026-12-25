/**
 * #1624 AC1, AC2: what `agboss pauses` and `agboss threads` hand to the operator surface — exactly the options given,
 * nothing it was not given — and what they say and return of what it answers, on a surface that records its calls.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { ExecutionError } from "@agboss/core";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const calls: [string, ...unknown[]][] = [];
const opened: { registersBuild: boolean }[] = [];
let closed = 0;
const answers: Record<string, unknown> = {};

vi.mock("../../src/operator/local-surface.js", () => ({
  openLocalOperatorSurface: (_context: unknown, options: { registersBuild: boolean }) => {
    opened.push(options);
    const call =
      (name: string) =>
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        const answer = answers[name];
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve(answer);
      };
    return Promise.resolve({
      mode: "local",
      listPauses: call("listPauses"),
      cancelThread: call("cancelThread"),
      stopThread: call("stopThread"),
      pauseThread: call("pauseThread"),
      unpauseThread: call("unpauseThread"),
      getThreadHistory: call("getThreadHistory"),
      close: () => {
        closed += 1;
        return Promise.resolve();
      },
    });
  },
}));

const { handle: threads } = await import("../../src/threads.js");
const { handle: pauses } = await import("../../src/pauses.js");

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

const AT = new Date("2026-12-17T10:00:00.000Z");

beforeEach(() => {
  calls.length = 0;
  opened.length = 0;
  said.length = 0;
  closed = 0;
  for (const key of Object.keys(answers)) Reflect.deleteProperty(answers, key);
});

describe("agboss threads: what the surface is given", () => {
  it("cancel hands over the tenant, the owner, the operator, anyOwner and the reason it was given, and nothing else", async () => {
    answers.cancelThread = { cancelled: true, isUndoPending: false };

    const outcome = await threads(
      contextOf(["cancel", "t-1"], {
        yes: true,
        tenant: "acme",
        actor: "sre",
        org: "ops",
        "any-owner": true,
        reason: "runaway",
      }),
    );

    expect(calls).toStrictEqual([
      [
        "cancelThread",
        "t-1",
        {
          tenantId: "acme",
          actor: { id: "sre", orgId: "ops" },
          anyOwner: true,
          reason: "runaway",
        },
      ],
    ]);
    expect(opened).toEqual([{ registersBuild: true }]);
    expect(said).toEqual(['cancel: {"cancelled":true,"isUndoPending":false}']);
    expect(outcome.result).toEqual({ cancelled: true, isUndoPending: false });
    expect(closed).toBe(1);
  });

  it("a cancel whose undo is still owed says so, and gives the field (#1850)", async () => {
    answers.cancelThread = { cancelled: true, isUndoPending: true };

    const outcome = await threads(contextOf(["cancel", "t-1"], { yes: true }));

    expect(said).toEqual([
      'cancel: {"cancelled":true,"isUndoPending":true}',
      expect.stringMatching(/^not settled yet: .*agboss executions list.*agboss holds list/),
    ]);
    expect(outcome.result).toEqual({ cancelled: true, isUndoPending: true });
  });

  it("cancel with only an owner hands over only the owner; a dry run says so and registers no build", async () => {
    answers.cancelThread = { dryRun: true, wouldAffect: "none" };

    await threads(contextOf(["cancel", "t-1"], { "dry-run": true, owner: "u-1" }));

    expect(calls).toStrictEqual([["cancelThread", "t-1", { ownerId: "u-1", dryRun: true }]]);
    expect(opened).toEqual([{ registersBuild: false }]);
    expect(said).toEqual(['would cancel: {"dryRun":true,"wouldAffect":"none"}']);
  });

  it("stop hands over its mode; without one, none", async () => {
    answers.stopThread = { state: "stopped" };

    await threads(contextOf(["stop", "t-1"], { yes: true, mode: "immediate" }));
    await threads(contextOf(["stop", "t-1"], { yes: true }));
    await threads(contextOf(["stop", "t-1"], { "dry-run": true }));

    expect(calls).toStrictEqual([
      ["stopThread", "t-1", { mode: "immediate" }],
      ["stopThread", "t-1", {}],
      ["stopThread", "t-1", { dryRun: true }],
    ]);
    expect(opened).toEqual([
      { registersBuild: true },
      { registersBuild: true },
      { registersBuild: false },
    ]);
    expect(said).toEqual([
      'stop: {"state":"stopped"}',
      'stop: {"state":"stopped"}',
      'would stop: {"state":"stopped"}',
    ]);
  });

  it("pause hands over its mode and registers a build; unpause says what it continued and returns its facts", async () => {
    answers.pauseThread = { state: "paused" };
    answers.unpauseThread = {
      status: "finished",
      executionId: "e-1",
      threadId: "t-1",
      tenantId: "default",
      output: { secret: "x" },
    };

    const paused = await threads(contextOf(["pause", "t-1"], { mode: "after-step", owner: "u-1" }));
    const unpaused = await threads(contextOf(["unpause", "t-1"], { owner: "u-1" }));

    expect(calls).toStrictEqual([
      ["pauseThread", "t-1", { ownerId: "u-1", mode: "after-step" }],
      ["unpauseThread", "t-1", { ownerId: "u-1" }],
    ]);
    expect(opened).toEqual([{ registersBuild: true }, { registersBuild: true }]);
    expect(said).toEqual(["pause: paused", "unpaused: finished (execution e-1)"]);
    expect(paused.result).toEqual({ state: "paused" });
    expect(unpaused.result).toStrictEqual({
      thread: "t-1",
      executionId: "e-1",
      tenantId: "default",
      status: "finished",
    });
  });

  it("history reads the tenant it was given, lists a row a line, and registers no build", async () => {
    answers.getThreadHistory = [
      { seq: 1, fromStatus: undefined, toStatus: "running", trigger: "start", at: AT },
      {
        seq: 2,
        fromStatus: "running",
        toStatus: "paused",
        trigger: "pause",
        actor: "sre",
        reason: "why",
        at: AT,
      },
    ];

    const outcome = await threads(contextOf(["history", "t-1"], { tenant: "acme" }));
    await threads(contextOf(["history", "t-1"]));

    expect(calls).toStrictEqual([
      ["getThreadHistory", "t-1", { tenantId: "acme" }],
      ["getThreadHistory", "t-1", {}],
    ]);
    expect(opened).toEqual([{ registersBuild: false }, { registersBuild: false }]);
    expect(said.slice(0, 2)).toEqual([
      "1  - -> running  start  2026-12-17T10:00:00.000Z",
      "2  running -> paused  pause  actor sre  why  2026-12-17T10:00:00.000Z",
    ]);
    expect(outcome.result).toBe(answers.getThreadHistory);
  });

  it("the surface is closed when its call fails, and the failure is the CLI's own for a refusal of the application", async () => {
    answers.stopThread = new CliError("conflict", "x.y", "no");

    await expect(threads(contextOf(["stop", "t-1"], { yes: true }))).rejects.toMatchObject({
      code: "x.y",
    });

    expect(closed).toBe(1);
  });

  it("an unknown verb or none is usage.missing-argument naming the verbs, and no application is opened", async () => {
    for (const positionals of [["nope", "t-1"], []]) {
      await expect(threads(contextOf(positionals))).rejects.toMatchObject({
        code: "usage.missing-argument",
        message:
          'expected "agboss threads <cancel|stop|pause|unpause|history> <threadId>" — see agboss help threads',
      });
    }
    expect(opened).toEqual([]);
  });

  it("--any-owner needs an actor and excludes an owner, said before the application opens", async () => {
    await expect(
      threads(contextOf(["stop", "t-1"], { yes: true, "any-owner": true })),
    ).rejects.toMatchObject({
      code: "usage.option-value",
      message:
        "option --any-owner needs --actor <id>: name the operator — see agboss help threads stop",
    });
    await expect(
      threads(
        contextOf(["stop", "t-1"], { yes: true, "any-owner": true, actor: "sre", owner: "u-1" }),
      ),
    ).rejects.toMatchObject({
      message: "pass --owner <ownerId> or --any-owner, not both — see agboss help threads stop",
    });
    await expect(
      threads(contextOf(["stop", "t-1"], { yes: true, owner: "bad\nowner" })),
    ).rejects.toMatchObject({
      code: "usage.option-value",
    });
    expect(opened).toEqual([]);
  });
});

describe("agboss threads: the words of what is refused, and how a refusal of the application is told", () => {
  it("a change nobody confirmed says its verb and its help page; an id is expected after the verb", async () => {
    await expect(threads(contextOf(["cancel", "t-1"]))).rejects.toMatchObject({
      code: "usage.confirmation-required",
      message:
        "agboss threads cancel cancels a thread and runs its undo: add --dry-run to see what would change, or --yes to do it (stdin is not a terminal: nothing is asked) — see agboss help threads cancel",
    });
    await expect(threads(contextOf(["stop", "t-1"]))).rejects.toMatchObject({
      message:
        "agboss threads stop stops a thread for good: add --dry-run to see what would change, or --yes to do it (stdin is not a terminal: nothing is asked) — see agboss help threads stop",
    });
    await expect(threads(contextOf(["pause"]))).rejects.toMatchObject({
      message: "expected agboss threads pause <threadId> — see agboss help threads pause",
    });
    await expect(
      threads(contextOf(["unpause", "t-1"], { "any-owner": true })),
    ).rejects.toMatchObject({
      message:
        "option --any-owner needs --actor <id>: name the operator — see agboss help threads unpause",
    });
    await expect(
      threads(contextOf(["history", "t-1"], { tenant: "bad\ntenant" })),
    ).rejects.toMatchObject({
      code: "usage.option-value",
      message: expect.stringContaining("see agboss help threads history") as string,
    });
    expect(opened).toEqual([]);
  });

  it("an application's refusal of a stop is thread.refused; of a cancel it is the thread's own code", async () => {
    const held = new ExecutionError.Held({
      message: "held",
    });
    answers.stopThread = held;
    answers.cancelThread = held;

    await expect(threads(contextOf(["stop", "t-1"], { yes: true }))).rejects.toMatchObject({
      code: "thread.refused",
    });
    await expect(threads(contextOf(["cancel", "t-1"], { yes: true }))).rejects.toMatchObject({
      code: "execution.held",
    });
  });

  it("a thread with a tenant, an owner and a reason keeps all three through pause and unpause", async () => {
    answers.pauseThread = { state: "paused" };
    answers.unpauseThread = {
      status: "paused",
      executionId: "e",
      threadId: "t-1",
      tenantId: "acme",
    };

    await threads(contextOf(["pause", "t-1"], { tenant: "acme", owner: "u", reason: "why" }));
    await threads(
      contextOf(["unpause", "t-1"], {
        tenant: "acme",
        actor: "sre",
        "any-owner": true,
        reason: "back",
      }),
    );

    expect(calls).toStrictEqual([
      ["pauseThread", "t-1", { tenantId: "acme", ownerId: "u", reason: "why" }],
      [
        "unpauseThread",
        "t-1",
        { tenantId: "acme", actor: { id: "sre" }, anyOwner: true, reason: "back" },
      ],
    ]);
  });
});

describe("agboss threads and pauses: more words of what is refused", () => {
  it("an any-owner pause without an operator names the pause page; a bad owner names --owner", async () => {
    await expect(threads(contextOf(["pause", "t-1"], { "any-owner": true }))).rejects.toMatchObject(
      {
        message:
          "option --any-owner needs --actor <id>: name the operator — see agboss help threads pause",
      },
    );
    await expect(
      threads(contextOf(["stop", "t-1"], { yes: true, owner: "bad\nowner" })),
    ).rejects.toMatchObject({
      message: expect.stringContaining("option --owner must be a key's text") as string,
    });
  });

  it("both a tenant and every tenant is refused naming the list page", async () => {
    await expect(
      pauses(contextOf(["list"], { tenant: "acme", "all-tenants": true })),
    ).rejects.toMatchObject({
      message: "name --tenant <id> or --all-tenants, not both — see agboss help pauses list",
    });
  });
});

describe("agboss pauses list: what the surface is given and what is shown", () => {
  const pause = {
    pauseId: "p-secret",
    pauseKey: "k-1",
    status: "pending",
    kind: "external-task",
    respondent: "delegate",
    step: "s",
    target: "tgt",
    channel: "chan",
    assignees: ["a"],
    externalRef: "T-1",
    tenantId: "default",
    threadId: "th",
    rootExecutionId: "ex",
    askedAt: AT,
    expiresAt: new Date("2026-12-18T10:00:00.000Z"),
    input: { secret: "no" },
  };

  it("hands over every filter given and the default scope, the ids off, limit 100", async () => {
    answers.listPauses = { items: [] };

    await pauses(contextOf(["list"]));
    await pauses(
      contextOf(["list"], {
        status: "cancelled",
        target: "t",
        channel: "c",
        assignee: "a",
        "external-ref": "r",
        "expiring-before": "2027-01-01",
        "include-pause-ids": true,
        tenant: "acme",
        limit: "5",
        cursor: "cur",
      }),
    );
    await pauses(contextOf(["list"], { "all-tenants": true }));

    expect(calls).toStrictEqual([
      ["listPauses", { includePauseIds: false, limit: 100 }],
      [
        "listPauses",
        {
          tenantId: "acme",
          status: "cancelled",
          target: "t",
          channel: "c",
          assignee: "a",
          externalRef: "r",
          expiringBefore: "2027-01-01",
          includePauseIds: true,
          limit: 5,
          cursor: "cur",
        },
      ],
      ["listPauses", { allTenants: true, includePauseIds: false, limit: 100 }],
    ]);
    expect(opened).toEqual([
      { registersBuild: false },
      { registersBuild: false },
      { registersBuild: false },
    ]);
  });

  it("shows the pause by its key, never its id or its input, and the ids only when asked", async () => {
    answers.listPauses = { items: [pause], nextCursor: "next-1" };

    const hidden = await pauses(contextOf(["list"]));
    const shown = await pauses(contextOf(["list"], { "include-pause-ids": true }));

    expect(said).toEqual([
      "k-1  pending  tgt (chan)  thread th  expires 2026-12-18T10:00:00.000Z",
      "1 pause(s); more: --cursor next-1",
      "p-secret  k-1  pending  tgt (chan)  thread th  expires 2026-12-18T10:00:00.000Z",
      "1 pause(s); more: --cursor next-1",
    ]);
    const base = {
      pauseKey: "k-1",
      status: "pending",
      kind: "external-task",
      respondent: "delegate",
      step: "s",
      target: "tgt",
      channel: "chan",
      assignees: ["a"],
      externalRef: "T-1",
      tenantId: "default",
      threadId: "th",
      executionId: "ex",
      askedAt: "2026-12-17T10:00:00.000Z",
      expiresAt: "2026-12-18T10:00:00.000Z",
    };
    expect(hidden.result).toStrictEqual({ items: [base], nextCursor: "next-1" });
    expect(shown.result).toStrictEqual({
      items: [{ ...base, pauseId: "p-secret" }],
      nextCursor: "next-1",
    });
  });

  it("a pause with no channel, no deadline, no assignees and no reference, an id nobody gave, and a closed one", async () => {
    answers.listPauses = {
      items: [
        {
          ...pause,
          pauseId: undefined,
          channel: undefined,
          expiresAt: undefined,
          assignees: undefined,
          externalRef: undefined,
        },
        { ...pause, reason: "expired", closedAt: AT },
      ],
    };

    const hidden = await pauses(contextOf(["list"], { "include-pause-ids": true }));

    expect(said).toEqual([
      "-  k-1  pending  tgt  thread th",
      "p-secret  k-1  pending  tgt (chan)  thread th  expires 2026-12-18T10:00:00.000Z",
      "2 pause(s)",
    ]);
    const [bare, closedOne] = (hidden.result as { items: Record<string, unknown>[] }).items;
    for (const key of [
      "pauseId",
      "channel",
      "assignees",
      "externalRef",
      "expiresAt",
      "reason",
      "closedAt",
    ])
      expect(bare, key).not.toHaveProperty(key);
    expect(closedOne).toMatchObject({ reason: "expired", closedAt: "2026-12-17T10:00:00.000Z" });
    expect(hidden.result).not.toHaveProperty("nextCursor");
  });

  it("an unknown verb or none is usage.missing-argument, a limit past the bounds a usage error; no application opens", async () => {
    for (const positionals of [["nope"], []])
      await expect(pauses(contextOf(positionals))).rejects.toMatchObject({
        code: "usage.missing-argument",
        message:
          'expected "agboss pauses <list|answer|reassign|timeout> …" — see agboss help pauses',
      });
    await expect(pauses(contextOf(["list"], { limit: "1001" }))).rejects.toMatchObject({
      message:
        'option --limit needs a whole number from 1 to 1000, got "1001" — see agboss help pauses list',
    });
    expect(opened).toEqual([]);
  });

  it("the surface is closed after a refusal of the application, which is told as the CLI's", async () => {
    answers.listPauses = new CliError("conflict", "pause.closed", "x");

    await expect(pauses(contextOf(["list"]))).rejects.toMatchObject({ code: "pause.closed" });

    expect(closed).toBe(1);
  });
});

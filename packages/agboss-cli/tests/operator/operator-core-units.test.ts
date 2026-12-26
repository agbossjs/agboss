/**
 * Unit tests for surviving mutants in `assignment.ts`, `operator-options.ts`, `time-options.ts`,
 * `operator/refusals.ts`, and `db-assigned-pauses.ts`.
 */
import { ExecutionError, PauseRespondent } from "@agboss/core";
import { duringChange } from "../../../agboss/src/core/made-change.js";
import { describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { assignmentShown } from "../../src/cli/assignment.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { assertConfirmed, pauseCallerOf } from "../../src/cli/operator-options.js";
import { sinceTimeOf } from "../../src/cli/time-options.js";
import { assignedPausesIn, MAX_LISTED, sayAssigned } from "../../src/db-assigned-pauses.js";
import { cameLate, operatorErrorByCode } from "../../src/operator/refusals.js";

const ctxOf = (
  values: CommandContext["values"] = {},
  positionals: readonly string[] = [],
  env: NodeJS.ProcessEnv = {},
): CommandContext =>
  asFixture<CommandContext>({
    command: "threads cancel",
    values,
    positionals,
    json: false,
    io: {
      env,
      cwd: "/tmp",
      stdinIsTTY: false,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    },
    say: () => undefined,
    warn: () => undefined,
  });

const cliErrorOf = (fn: () => unknown): CliError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected CliError");
};

describe("assignmentShown", () => {
  it("includes each field only when defined", () => {
    expect(assignmentShown({})).toEqual({});
    expect(
      assignmentShown({ assignees: ["u1"], assigneeGroups: ["g1"], assigneeOrgId: "o1" }),
    ).toEqual({ assignees: ["u1"], assigneeGroups: ["g1"], assigneeOrgId: "o1" });
    expect(assignmentShown({ assigneeGroups: ["g1"] })).toEqual({ assigneeGroups: ["g1"] });
    expect(assignmentShown({ assigneeOrgId: "o1" })).toEqual({ assigneeOrgId: "o1" });
  });
});

describe("operator-options", () => {
  it("assertConfirmed omits call/place flags and keeps domain flags in nextCommand", () => {
    const error = cliErrorOf(() => {
      assertConfirmed(
        ctxOf(
          {
            json: true,
            quiet: true,
            debug: true,
            yes: false,
            "dry-run": false,
            remote: "https://agents.example",
            "token-env": "TOK",
            "token-file": "tok.file",
            "token-stdin": true,
            "allow-insecure-http": true,
            tenant: "acme",
          },
          ["cancel", "t1"],
        ),
        "threads cancel",
        "cancels a thread",
      );
    });
    expect(error.advice.nextCommand).toBe(
      "agboss threads cancel t1 --tenant acme --remote https://agents.example --token-env TOK --token-file tok.file --token-stdin --allow-insecure-http --dry-run",
    );
  });

  it("pauseCallerOf refuses --any-assignee without --answered-by with usage.option-value", () => {
    const error = cliErrorOf(() => {
      pauseCallerOf(ctxOf({ "any-assignee": true }), "pauses answer");
    });
    expect(error.code).toBe("usage.option-value");
  });
});

describe("sinceTimeOf", () => {
  it("refuses invalid durations with usage.option-value", () => {
    const error = cliErrorOf(() => sinceTimeOf("reflect summary", "bad", new Date(0)));
    expect(error.code).toBe("usage.option-value");
  });
});

describe("operator refusals", () => {
  it.each([
    ["experiment.invalid-weights", "experiment.invalid-weights"],
    ["experiment.too-many-variants", "experiment.too-many-variants"],
    ["experiment.state", "experiment.state"],
    ["experiment.conflict", "experiment.conflict"],
    ["experiment.not-monitored", "experiment.not-monitored"],
    ["experiment.no-instance", "experiment.no-instance"],
  ] as const)("maps %s to conflict %s", (appCode, cliCode) => {
    const error = operatorErrorByCode(appCode, "msg");
    expect(error?.kind).toBe("conflict");
    expect(error?.code).toBe(cliCode);
  });

  it("maps entries with hints and command-specific tables", () => {
    expect(operatorErrorByCode("reflection.judge-refused", "msg")?.advice.hint).toBe(
      "name the judge in Reflection.periodic({ judges }) with the certificate of its calibration",
    );
    expect(operatorErrorByCode("history.not-configured", "msg")?.advice.hint).toBe(
      "set retention.executionRecords, and a historyTtl other than Ttl.None",
    );
    expect(operatorErrorByCode("outbound-call.not-found", "msg", "settle")?.advice.hint).toBe(
      "check the call's id and --tenant",
    );
    expect(operatorErrorByCode("outbound-call.not-found", "msg")).toBeUndefined();
    expect(operatorErrorByCode("schedule.unknown", "msg", "schedules")?.advice.hint).toBe(
      "agboss schedules list --all-tenants names them with their tenants; pass --tenant <id>",
    );
    expect(operatorErrorByCode("schedule.reason-not-maskable", "msg", "schedules")?.code).toBe(
      "schedule.reason-not-maskable",
    );
    expect(
      operatorErrorByCode("idempotency.secret-key-missing", "msg", "schedules")?.advice.hint,
    ).toBe("set idempotencySecret in @DatabaseStorage");
  });

  it("treats CompensationFailed as late unless the command is cancel", () => {
    const error = duringChange(
      new ExecutionError.CompensationFailed({ failures: [], cause: new Error("undo failed") }),
    );
    expect(cameLate(error, "cancel")).toBe(false);
    expect(cameLate(error, "stop")).toBe(true);
    expect(cameLate(error)).toBe(true);
  });
});

describe("db-assigned-pauses", () => {
  const pause = (i: number, overrides: object = {}) => ({
    pauseKey: `pk-${String(i)}`,
    tenantId: "t1",
    target: "targ",
    respondent: PauseRespondent.Delegate,
    assignees: ["u1"],
    ...overrides,
  });

  it("computes more accurately at MAX_LISTED and forwards cursor", async () => {
    const listPauses = vi.fn().mockResolvedValueOnce({
      items: Array.from({ length: MAX_LISTED }, (_, i) =>
        pause(i, i === 0 ? { channel: undefined } : { channel: "slack" }),
      ),
      nextCursor: undefined,
    });
    const exact = await assignedPausesIn(asFixture({ listPauses }));
    expect(exact.items).toHaveLength(MAX_LISTED);
    expect(exact.more).toBe(false);
    expect("channel" in (exact.items[0] ?? {})).toBe(false);
    expect("cursor" in (listPauses.mock.calls[0]?.[0] as object)).toBe(false);

    const paged = vi
      .fn()
      .mockResolvedValueOnce({ items: [pause(1)], nextCursor: "c1" })
      .mockResolvedValueOnce({ items: [pause(2)], nextCursor: undefined });
    const two = await assignedPausesIn(asFixture({ listPauses: paged }));
    expect(two.items).toHaveLength(2);
    expect(two.more).toBe(false);
    expect(paged.mock.calls[1]?.[0]).toMatchObject({ cursor: "c1" });

    const moreByCursor = vi.fn().mockResolvedValueOnce({
      items: Array.from({ length: MAX_LISTED + 1 }, (_, i) => pause(i)),
      nextCursor: undefined,
    });
    expect((await assignedPausesIn(asFixture({ listPauses: moreByCursor }))).more).toBe(true);

    const cursorOnly = vi
      .fn()
      .mockResolvedValueOnce({
        items: Array.from({ length: MAX_LISTED }, (_, i) => pause(i)),
        nextCursor: "next",
      })
      .mockResolvedValueOnce({ items: [], nextCursor: undefined });
    const withMore = await assignedPausesIn(asFixture({ listPauses: cursorOnly }));
    expect(withMore.items).toHaveLength(MAX_LISTED);
    expect(withMore.more).toBe(false);
  });

  it("formats sayAssigned without plus when more is false and handles missing assignees", () => {
    const said: string[] = [];
    const context = asFixture<CommandContext>({ say: (line: string) => said.push(line) });
    sayAssigned(context, {
      items: [{ pauseKey: "pk-1", tenantId: "t1", target: "targ" }],
      more: false,
    });
    expect(said[0]).toMatch(/^1 open pause\(s\)/u);
    expect(said[1]).toBe("  pk-1  targ  ");
  });
});

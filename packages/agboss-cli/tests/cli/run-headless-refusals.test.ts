/**
 * #998 PR 2 AC2: every usage refusal of `agboss run` / `agboss chat` context and pause flags, with its
 * exact code, command and message (the message ends with `— see agboss help <command>`), so no refusal
 * can lose its code or point at another command's help.
 */
import { describe, expect, it } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import {
  actorFromOption,
  executionFromOption,
  runContextOf,
  tenantFromOption,
} from "../../src/cli/run-context.js";
import { pauseResumeCallOf } from "../../src/cli/run-pause.js";
import { assertChatTty, assertCreateTty } from "../../src/cli/tty-guard.js";

function ctxOf(
  command: string,
  values: OptionValues = {},
  positionals: readonly string[] = [],
): CommandContext {
  return {
    command,
    values,
    positionals,
    json: false,
    io: {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      env: {},
      cwd: "/tmp",
      stdinIsTTY: false,
    },
    say: () => undefined,
    warn: () => undefined,
  };
}

function refusalOf(fn: () => unknown): { readonly code: string; readonly message: string } {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error("expected a CliError");
}

const KEY = "option --{flag} must be a key's text: breaks control-character";
const keyMessage = (flag: string, command: string): string =>
  `${KEY.replace("{flag}", flag)} — see agboss help ${command}`;
const see = (text: string, command: string): string => `${text} — see agboss help ${command}`;

describe("run context refusals", () => {
  const usage = "usage.option-value";

  it("--tenant, --execution and --owner name their own flag, code and command", () => {
    expect(refusalOf(() => tenantFromOption("chat", "bad\u0000key"))).toEqual({
      code: usage,
      message: keyMessage("tenant", "chat"),
    });
    expect(refusalOf(() => tenantFromOption("chat", '{"tenantId":"bad\\u0000"}'))).toEqual({
      code: usage,
      message: keyMessage("tenant", "chat"),
    });
    expect(refusalOf(() => tenantFromOption("chat", "[1]"))).toEqual({
      code: usage,
      message: see("option --tenant takes a tenant id or a JSON object, not an array", "chat"),
    });
    expect(refusalOf(() => tenantFromOption("chat", '{"tenantId":5}'))).toEqual({
      code: usage,
      message: see("option --tenant field tenantId must be a string", "chat"),
    });
    expect(refusalOf(() => tenantFromOption("chat", "{bad"))).toEqual({
      code: usage,
      message: see("option --tenant is not valid JSON", "chat"),
    });
    expect(refusalOf(() => executionFromOption("chat", "[1]"))).toEqual({
      code: usage,
      message: see("option --execution must be a JSON object", "chat"),
    });
    expect(refusalOf(() => runContextOf(ctxOf("chat", { owner: "bad\u0000" })))).toEqual({
      code: usage,
      message: keyMessage("owner", "chat"),
    });
  });

  it("--answered-by names its own flag, code and command in every shape", () => {
    expect(refusalOf(() => actorFromOption("chat", '["a"]'))).toEqual({
      code: usage,
      message: see('option --answered-by takes an actor id or {"id":"…","orgId":"…"} JSON', "chat"),
    });
    expect(refusalOf(() => actorFromOption("chat", "bad\u0000"))).toEqual({
      code: usage,
      message: keyMessage("answered-by", "chat"),
    });
    expect(refusalOf(() => actorFromOption("chat", '{"id":"a","x":1}'))).toEqual({
      code: usage,
      message: see("option --answered-by allows only id and orgId (unknown: x)", "chat"),
    });
    expect(refusalOf(() => actorFromOption("chat", '{"id":5}'))).toEqual({
      code: usage,
      message: see("option --answered-by requires a string id", "chat"),
    });
    expect(refusalOf(() => actorFromOption("chat", '{"id":"bad\\u0000"}'))).toEqual({
      code: usage,
      message: keyMessage("answered-by", "chat"),
    });
    expect(refusalOf(() => actorFromOption("chat", '{"id":"a","orgId":5}'))).toEqual({
      code: usage,
      message: see("option --answered-by field orgId must be a string", "chat"),
    });
    expect(refusalOf(() => actorFromOption("chat", '{"id":"a","orgId":"bad\\u0000"}'))).toEqual({
      code: usage,
      message: keyMessage("answered-by", "chat"),
    });
  });
});

describe("pause flag refusals", () => {
  const usage = "usage.option-value";
  const refuse = (values: OptionValues, positionals: readonly string[] = [], owner?: string) =>
    refusalOf(() =>
      pauseResumeCallOf(
        ctxOf("run", values, positionals),
        owner === undefined ? {} : { ownerId: owner },
      ),
    );

  it("a pause-only flag without --pause names the flag", () => {
    for (const flag of ["decision", "reply", "answered-by"]) {
      expect(refuse({ [flag]: "x" })).toEqual({
        code: usage,
        message: see(`option --${flag} requires --pause <pauseId>`, "run"),
      });
    }
  });

  it("--pause refuses a start's flags, a bad id and ambiguous answers", () => {
    expect(refuse({ pause: "p1", decision: "{}" }, ["task"])).toEqual({
      code: usage,
      message: see(
        "--pause resumes a pending pause and takes no task, --input or --input-file",
        "run",
      ),
    });
    expect(refuse({ pause: "p1", decision: "{}", start: "s" })).toEqual({
      code: usage,
      message: see("--pause finds the workflow from the pause id and does not take --start", "run"),
    });
    expect(refuse({ pause: "p1", decision: "{}", thread: "t" })).toEqual({
      code: usage,
      message: see("--pause resumes the pause's own thread and does not take --thread", "run"),
    });
    expect(refuse({ pause: "bad\u0000", decision: "{}" })).toEqual({
      code: usage,
      message: keyMessage("pause", "run"),
    });
    expect(refuse({ pause: "p1", decision: "{}", "answered-by": "bad\u0000" })).toEqual({
      code: usage,
      message: keyMessage("answered-by", "run"),
    });
    expect(refuse({ pause: "p1", decision: "{}", "answered-by": "a" }, [], "o")).toEqual({
      code: usage,
      message: see(
        "pass --answered-by <actor> (for a channel pause) or --owner <ownerId> (for an owner pause), not both",
        "run",
      ),
    });
    expect(refuse({ pause: "p1", decision: "{}", reply: "yes" })).toEqual({
      code: usage,
      message: see("pass --decision <json> or --reply <text> with --pause, not both", "run"),
    });
    expect(refuse({ pause: "p1", decision: "{nope" })).toEqual({
      code: "input.not-json",
      message: see("option --decision is not valid JSON", "run"),
    });
    expect(refuse({ pause: "p1", reply: "  " })).toEqual({
      code: usage,
      message: see("option --reply needs non-empty text", "run"),
    });
    expect(refuse({ pause: "p1" })).toEqual({
      code: "usage.missing-option",
      message: see("agboss run --pause <pauseId> needs --decision <json> or --reply <text>", "run"),
    });
  });
});

describe("tty refusals name their own command", () => {
  it("create and chat point at their own help", () => {
    expect(
      refusalOf(() => {
        assertCreateTty(ctxOf("create"), "desk", false);
      }),
    ).toEqual({
      code: "usage.tty-required",
      message: see(
        "agboss create asks questions on a terminal: without one, a coding agent first asks the person (retention, budgets, personal data, where it runs); --yes takes the defaults for what nobody answered",
        "create",
      ),
    });
    expect(
      refusalOf(() => {
        assertChatTty(ctxOf("chat"));
      }),
    ).toEqual({
      code: "usage.tty-required",
      message: see(
        'agboss chat is an interactive terminal REPL: use agboss run "<task>" --json for a script or an agent',
        "chat",
      ),
    });
  });
});

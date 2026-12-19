/**
 * #1620 AC3 — `agboss run --dry-run`: its flags become the dry run's options, a dry-run flag without
 * `--dry-run` and `--dry-run` with `--pause` are usage refusals (exit 2) with their own codes, and the
 * summary line is the one the spec prints.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import {
  dryRunOptionsOf,
  simulationLine,
  spendLine,
  withSimulation,
} from "../../src/cli/run-dry-run.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { COMMANDS } from "../../src/cli/commands.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ctxOf(values: OptionValues, cwd = "/tmp"): CommandContext {
  return {
    command: "run",
    values,
    positionals: [],
    json: false,
    io: {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      env: {},
      cwd,
      stdinIsTTY: false,
    },
    say: () => undefined,
    warn: () => undefined,
  };
}

function refusalOf(values: OptionValues, cwd = "/tmp"): CliError {
  try {
    dryRunOptionsOf(ctxOf(values, cwd));
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("no refusal");
}

function codeOf(values: OptionValues): string {
  return refusalOf(values).code;
}

describe("#1620 AC3 agboss run --dry-run flags", () => {
  it("AC3: no --dry-run, no flag of it: a live run", () => {
    expect(dryRunOptionsOf(ctxOf({}))).toBeUndefined();
  });

  it("AC3: --dry-run alone takes every default", () => {
    expect(dryRunOptionsOf(ctxOf({ "dry-run": true }))).toEqual({});
  });

  it("AC3: --strict-dry-run and --auto-approve are the dry run's options", () => {
    expect(
      dryRunOptionsOf(ctxOf({ "dry-run": true, "strict-dry-run": true, "auto-approve": true })),
    ).toEqual({ onUnstubbedWrite: "fail", pausePolicy: "auto-approve" });
  });

  it("AC3: each --mock-* fills its table, from JSON or from a file", () => {
    const dir = mkdtempSync(join(tmpdir(), "dry-"));
    dirs.push(dir);
    writeFileSync(join(dir, "m.json"), '{"id":"f"}');

    expect(
      dryRunOptionsOf(
        ctxOf(
          {
            "dry-run": true,
            "mock-tool": ['refund={"id":"r"}'],
            "mock-action": ["book=@m.json"],
            "mock-a2a": ['agent.op={"ok":true}'],
            "mock-mcp": ['srv__t={"v":1}'],
          },
          dir,
        ),
      ),
    ).toEqual({
      mocks: {
        tools: { refund: { id: "r" } },
        actions: { book: { id: "f" } },
        a2a: { "agent.op": { ok: true } },
        mcp: { srv__t: { v: 1 } },
      },
    });
  });

  for (const flag of ["strict-dry-run", "auto-approve"]) {
    it(`AC3: --${flag} without --dry-run exits 2 usage.option-requires-dry-run`, () => {
      expect(codeOf({ [flag]: true })).toBe("usage.option-requires-dry-run");
    });
  }

  it("AC3: --mock-tool without --dry-run exits 2 usage.option-requires-dry-run", () => {
    expect(codeOf({ "mock-tool": ["a={}"] })).toBe("usage.option-requires-dry-run");
  });

  it("AC3: --dry-run with --pause exits 2 usage.option-conflict", () => {
    expect(codeOf({ "dry-run": true, pause: "p-1" })).toBe("usage.option-conflict");
  });

  it("AC3: a mock that is no name=json, no JSON or no file is a usage refusal", () => {
    expect(codeOf({ "dry-run": true, "mock-tool": ["nokey"] })).toBe("usage.option-value");
    expect(codeOf({ "dry-run": true, "mock-tool": ["a={bad"] })).toBe("input.not-json");
    expect(codeOf({ "dry-run": true, "mock-tool": ["a=@/no/such/file.json"] })).toBe(
      "input.file-not-found",
    );
  });

  it("AC3: each refusal names the command, the flag and what to do", () => {
    const dir = mkdtempSync(join(tmpdir(), "dry-"));
    dirs.push(dir);
    writeFileSync(join(dir, "bad.json"), "{nope");
    const message = (values: OptionValues): string => refusalOf(values, dir).message;

    expect(message({ "dry-run": true, "mock-tool": ["nokey"] })).toBe(
      "option --mock-tool takes <name>=<json> or <name>=@<file> — see agboss help run",
    );
    expect(message({ "dry-run": true, "mock-tool": ["=1"] })).toContain("takes <name>=<json>");
    expect(message({ "dry-run": true, "mock-tool": ["a={bad"] })).toBe(
      "option --mock-tool (a) is not valid JSON — see agboss help run",
    );
    expect(message({ "dry-run": true, "mock-tool": ["a=@bad.json"] })).toBe(
      "option --mock-tool (a) is not valid JSON — see agboss help run",
    );
    expect(message({ "dry-run": true, "mock-tool": ["a=@gone.json"] })).toBe(
      "option --mock-tool: the file gone.json does not exist — see agboss help run",
    );
    expect(message({ "strict-dry-run": true })).toBe(
      "option --strict-dry-run requires --dry-run — see agboss help run",
    );
    expect(message({ "dry-run": true, pause: "p-1" })).toBe(
      "--dry-run starts a simulated run and does not take --pause — see agboss help run",
    );
  });

  it("AC3: a flag given as false is not given: a live run", () => {
    expect(
      dryRunOptionsOf(ctxOf({ "strict-dry-run": false, "auto-approve": false })),
    ).toBeUndefined();
  });

  it("AC3: a mock file with a byte-order mark or trailing newline is read all the same", () => {
    const dir = mkdtempSync(join(tmpdir(), "dry-"));
    dirs.push(dir);
    writeFileSync(join(dir, "b.json"), '\uFEFF{"s":1}\n');

    expect(dryRunOptionsOf(ctxOf({ "dry-run": true, "mock-tool": ["a=@b.json"] }, dir))).toEqual({
      mocks: { tools: { a: { s: 1 } } },
    });
  });

  it("AC3: a mock file is read as UTF-8 text", () => {
    const dir = mkdtempSync(join(tmpdir(), "dry-"));
    dirs.push(dir);
    writeFileSync(join(dir, "u.json"), '{"s":"é"}');

    expect(dryRunOptionsOf(ctxOf({ "dry-run": true, "mock-tool": ["a=@u.json"] }, dir))).toEqual({
      mocks: { tools: { a: { s: "é" } } },
    });
  });

  it("AC3: the summary line", () => {
    expect(
      simulationLine({
        summary: { interceptedWrites: 3, synthesizedOutputs: 1, wouldPauseCount: 2 },
      }),
    ).toBe("dry-run simulation: 3 write(s) intercepted · 1 synthesized · 2 pause(s)");
  });

  it("AC3: help names every flag the command takes", () => {
    const names = (COMMANDS.run?.options ?? []).map((option) => option.name);
    for (const flag of [
      "dry-run",
      "strict-dry-run",
      "auto-approve",
      "mock-tool",
      "mock-action",
      "mock-a2a",
      "mock-mcp",
    ])
      expect(names).toContain(flag);
  });

  it("#1620 (6): a dry run prints what its model calls cost: real money, metered against the budgets", () => {
    const lines: string[] = [];
    const context = { ...ctxOf({}), warn: (line: string) => lines.push(line) };
    const spend = asFixture<Parameters<typeof spendLine>[0]>({
      totalUsd: 0.0123,
      calls: 3,
      unknownCalls: 0,
      trace: [],
    });
    const simulation = {
      summary: { interceptedWrites: 1, synthesizedOutputs: 0, wouldPauseCount: 0 },
    };

    const out = withSimulation(
      context,
      asFixture<Parameters<typeof withSimulation>[1]>({ simulation, spend }),
      { status: "finished" },
    );

    expect(out).toEqual({ status: "finished", simulation });
    expect(lines).toEqual([
      "dry-run simulation: 1 write(s) intercepted · 0 synthesized · 0 pause(s)",
      "dry-run spend: total $0.012300 (3 calls) — a dry run calls the real models; the spend is metered against the budgets",
    ]);
    expect(spendLine(spend)).toBe(lines[1]);
  });

  it("#1620 (6): a live run prints no dry-run line and adds nothing to its result", () => {
    const lines: string[] = [];
    const context = { ...ctxOf({}), warn: (line: string) => lines.push(line) };

    expect(
      withSimulation(context, asFixture<Parameters<typeof withSimulation>[1]>({ spend: {} }), {
        status: "finished",
      }),
    ).toEqual({
      status: "finished",
    });
    expect(lines).toEqual([]);
  });
});

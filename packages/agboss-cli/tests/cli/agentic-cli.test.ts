/**
 * #1494: the CLI an agent operates — typos recovered by name, enum values checked, `--quiet` real, and a
 * failure in the envelope with everything needed to act on it (`exitCode`, `hint`, `nextCommand`,
 * `humanActionRequired`, `explainCommand`).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture, type AgbossCall } from "./agboss.js";

const WORKFLOW = fixture("test-workflow/test.workflow.ts");

/** A project root with a package.json. */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-agentic-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "desk", agboss: {} }));
  return root;
}

interface Failure {
  readonly code: string;
  readonly exitCode: number;
  readonly message: string;
  readonly hint?: string;
  readonly nextCommand?: string;
  readonly humanActionRequired?: boolean;
  readonly explainCommand?: string;
  readonly details?: Record<string, unknown>;
}
const errorOf = (call: AgbossCall): Failure => (envelope(call) as { error: Failure }).error;

describe("AC3: Envelope.error carries what an agent needs to recover", () => {
  it("a failure has its code, the exit code the process ends with and the message; schema stays 1", async () => {
    const call = await agboss(["gate", "run", "pull-request", "--json"], project());

    expect(call.code).toBe(2);
    expect(envelope(call)).toMatchObject({ schema: 1, ok: false, command: "gate" });
    expect(errorOf(call)).toMatchObject({
      code: "gate.no-policy",
      exitCode: 2,
      explainCommand: "agboss explain gate.no-policy",
    });
  });

  it("an unknown option names the closest in hint and details; explain knows the code", async () => {
    const call = await agboss(["check", "--profle", "dev", "--json"], project());

    expect(call.code).toBe(2);
    expect(errorOf(call)).toMatchObject({
      code: "usage.unknown-option",
      exitCode: 2,
      hint: "use --profile",
      details: { closest: "--profile" },
      explainCommand: "agboss explain usage.unknown-option",
    });
    expect(errorOf(call).message).toContain('Did you mean "--profile"?');
  });

  it("an option that takes a list of values is checked: the closest value is named, every choice listed", async () => {
    const call = await agboss(["eval", "plan", "--mode", "stabilty", "--json"], project());

    expect(call.code).toBe(2);
    expect(errorOf(call)).toMatchObject({
      code: "usage.option-value",
      details: { option: "--mode", choices: ["fast-gate", "stability"], closest: "stability" },
    });
  });

  it("a mistyped command and a mistyped subcommand name the closest", async () => {
    const command = await agboss(["chek", "--json"], project());
    const sub = await agboss(["gate", "chek", "pull-request", "--json"], project());

    expect(errorOf(command)).toMatchObject({
      code: "usage.unknown-command",
      details: { closest: "check" },
    });
    expect(errorOf(sub)).toMatchObject({
      code: "usage.unknown-command",
      details: { closest: "check" },
    });
  });
});

describe("AC3: where nobody can touch or confirm, the command stops at once", () => {
  it("a bulk change with no --dry-run and no --yes: usage.confirmation-required, the dry run to run next", async () => {
    const call = await agboss(
      ["holds", "lift", "--build", "7f3a", "--all-tenants", "--json"],
      project(),
    );

    expect(call.code).toBe(2);
    expect(errorOf(call)).toMatchObject({
      code: "usage.confirmation-required",
      exitCode: 2,
      nextCommand: "agboss holds lift --build 7f3a --all-tenants --dry-run",
      explainCommand: "agboss explain usage.confirmation-required",
    });
    expect(errorOf(call).humanActionRequired).toBeUndefined();
    const cancel = await agboss(["holds", "cancel", "--execution", "ex-1", "--json"], project());
    expect(errorOf(cancel).code).toBe("usage.confirmation-required");
  });
});

describe("AC2: --quiet", () => {
  it("drops the progress lines on stderr under --json; the envelope and exit code are the same", async () => {
    const root = project();
    const loud = await agboss(["check", "--application", WORKFLOW, "--json"], root);
    const quiet = await agboss(["check", "--application", WORKFLOW, "--json", "--quiet"], root);

    expect(loud.stderr).not.toBe("");
    expect(quiet.stderr).toBe("");
    expect(quiet.code).toBe(loud.code);
    expect(envelope(quiet).ok).toBe(true);
  }, 120_000); // two full `agboss check` runs in child processes: slow on a loaded CI runner

  it("an error is still said on stderr", async () => {
    const call = await agboss(["nope", "--quiet"], project());

    expect(call.code).toBe(2);
    expect(call.stderr).toContain("unknown command");
  });
});

describe("AC1: describe --output keeps a large description out of the terminal", () => {
  it("writes the JSON to the file and says only where and how big", async () => {
    const root = project();
    const call = await agboss(
      ["describe", "--application", WORKFLOW, "--output", "out/describe.json", "--json"],
      root,
    );

    expect(call.code, call.stderr).toBe(0);
    expect(envelope(call).result).toMatchObject({ output: "out/describe.json" });
    expect(call.stdout.length).toBeLessThan(400);
  });
});

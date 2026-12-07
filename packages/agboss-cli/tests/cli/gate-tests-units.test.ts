/**
 * #997, #1464 decision 26: when the gate asks for the tests, and the stage that runs them in the project's root — fail-closed:
 * a policy that asks for tests and names no command has nothing to run, and a command that does not exit 0 stops the gate.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { asksTests, testsStop } from "../../src/cli/gate-tests-stage.js";
import { testsRequired } from "../../src/cli/gate-tests.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const policyOf = (parts: Record<string, unknown>): GatesPolicy => asFixture<GatesPolicy>(parts);

describe("when the gate asks for the tests", () => {
  it("is where the policy has a tests line, or the trigger has one of its own", () => {
    expect(asksTests(policyOf({}), "pull-request")).toBe(false);
    expect(asksTests(policyOf({ gates: { release: {} } }), "release")).toBe(false);
    expect(asksTests(policyOf({ tests: {} }), "pull-request")).toBe(true);
    expect(asksTests(policyOf({ gates: { release: { tests: "required" } } }), "release")).toBe(
      true,
    );
    expect(asksTests(policyOf({ gates: { release: { tests: "required" } } }), "protected")).toBe(
      false,
    );
    expect(asksTests(policyOf({ gates: {} }), "release")).toBe(false);
  });

  it("is, for the test contract, only where the policy requires it, or the trigger does", () => {
    expect(testsRequired(policyOf({}), "release")).toBe(false);
    expect(testsRequired(policyOf({ tests: { command: "npm test" } }), "release")).toBe(false);
    expect(testsRequired(policyOf({ tests: { required: false } }), "release")).toBe(false);
    expect(testsRequired(policyOf({ tests: { required: true } }), "release")).toBe(true);
    expect(testsRequired(policyOf({ gates: { release: { tests: "required" } } }), "release")).toBe(
      true,
    );
    expect(
      testsRequired(policyOf({ gates: { release: { tests: "required" } } }), "protected"),
    ).toBe(false);
    expect(testsRequired(policyOf({ gates: { release: { tests: "optional" } } }), "release")).toBe(
      false,
    );
    expect(testsRequired(policyOf({ gates: {} }), "release")).toBe(false);
  });
});

describe("the tests stage", () => {
  const said: string[] = [];
  const contextIn = (cwd: string): CommandContext => {
    said.length = 0;
    return asFixture<CommandContext>({
      io: { cwd, env: {} },
      say: (line: string) => said.push(line),
    });
  };
  const project = (withPackage = true): { root: string; sub: string } => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-tests-")));
    const sub = join(root, "pkg", "src");
    mkdirSync(sub, { recursive: true });
    if (withPackage) writeFileSync(join(root, "package.json"), "{}");
    return { root, sub };
  };
  const node = (code: string): string => `node -e "${code}"`;

  it("stops where the policy names no command: nothing passes by not being run", () => {
    const stop = testsStop(contextIn("/"), policyOf({ tests: { required: true } }));

    expect(stop?.failedStage).toBe("tests");
    expect(stop?.failure).toBeInstanceOf(CliError);
    expect([stop?.failure.kind, stop?.failure.code, stop?.failure.message]).toEqual([
      "gate",
      "gate.tests-command-missing",
      "gates.yaml requires tests and names no tests.command to run them",
    ]);
    expect(said).toEqual([]);
    expect(testsStop(contextIn("/"), policyOf({}))?.failure.code).toBe(
      "gate.tests-command-missing",
    );
  });

  it("says what it runs and passes where the command exits 0, in the folder of the nearest package.json", () => {
    const { root, sub } = project();
    const context = contextIn(sub);

    const stop = testsStop(
      context,
      policyOf({
        tests: { command: node("require('fs').writeFileSync('ran-in.txt', process.cwd())") },
      }),
    );

    expect(stop).toBeUndefined();
    expect(said).toEqual([
      `running the tests: ${node("require('fs').writeFileSync('ran-in.txt', process.cwd())")}`,
    ]);
    expect(readFileSync(join(root, "ran-in.txt"), "utf8")).toBe(root);
  });

  it("runs in the working directory where no package.json is above it", () => {
    const { sub } = project(false);
    const nearest = join(sub, "..");
    writeFileSync(join(nearest, "package.json"), "{}");
    const lone = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-tests-lone-")));

    testsStop(
      contextIn(lone),
      policyOf({
        tests: { command: node("require('fs').writeFileSync('ran-in.txt', process.cwd())") },
      }),
    );

    expect(readFileSync(join(lone, "ran-in.txt"), "utf8")).toBe(lone);
  });

  it("gives the command no input: its standard input is the null device, never a pipe left open", () => {
    const { sub } = project();

    testsStop(
      contextIn(sub),
      policyOf({
        tests: {
          command: node(
            "const s=require('fs').fstatSync(0); require('fs').writeFileSync('stdin.txt', s.isCharacterDevice() ? 'null' : 'other')",
          ),
        },
      }),
    );

    expect(readFileSync(join(sub, "..", "..", "stdin.txt"), "utf8")).toBe("null");
  });

  it("stops with the exit code of the command named, at the tests stage, where it does not exit 0", () => {
    const { sub } = project();

    const stop = testsStop(
      contextIn(sub),
      policyOf({ tests: { command: node("process.exit(3)") } }),
    );

    expect(stop?.failedStage).toBe("tests");
    expect([stop?.failure.kind, stop?.failure.code, stop?.failure.message]).toEqual([
      "gate",
      "tests.command-failed",
      "tests.command exited 3",
    ]);
  });

  it("stops, with no code, where the command is not run at all", () => {
    const { sub } = project();

    const stop = testsStop(
      contextIn(sub),
      policyOf({ tests: { command: `exec ${node("process.kill(process.pid, 'SIGKILL')")}` } }),
    );

    expect(stop?.failure.message).toBe("tests.command exited null");
  });
});

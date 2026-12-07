/**
 * #1467 (ADR-0038): the refusals of `--pr <dir>` at their edges — a place that is no folder, a request to load the tree's code,
 * the running CLI found inside the tree (the folder itself, a file below it, an entry script that is not there), and the
 * variables that steer the loader, in the process's environment as in the command's.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { prCheckoutOf } from "../../src/cli/pr-checkout.js";

const base = realpathSync(mkdtempSync(join(tmpdir(), "agboss-pr-checkout-")));
const pr = join(base, "pr");
mkdirSync(pr);
writeFileSync(join(base, "file.txt"), "");
const outside = join(base, "outside.js");

const context = (
  values: Record<string, string> = { pr },
  env: NodeJS.ProcessEnv = {},
): CommandContext => asFixture<CommandContext>({ values, io: { cwd: base, env } });

const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("not refused");
};

const argv = [...process.argv];
const processEnv = { ...process.env };
afterEach(() => {
  process.argv = [...argv];
  Reflect.deleteProperty(process.env, "NODE_OPTIONS");
  Reflect.deleteProperty(process.env, "NODE_PATH");
  Object.assign(process.env, processEnv);
});

describe("--pr", () => {
  it("is none without the option", () => {
    expect(prCheckoutOf(context({}))).toBeUndefined();
  });

  it("is the folder, as a real path, when nothing is wrong with it", () => {
    expect(prCheckoutOf(context(), [outside])).toEqual({ dir: pr });
  });

  it.each([
    ["a place that is not there", "nowhere"],
    ["a file", "file.txt"],
  ])("refuses %s: gate.pr-code-refused, exit 7", (_name, given) => {
    const error = refusal(() => prCheckoutOf(context({ pr: given }), []));

    expect(error).toMatchObject({
      kind: "gate",
      code: "gate.pr-code-refused",
      message: `--pr ${given}: not a folder — pass the pull request's checkout`,
    });
  });

  it("refuses --application: the request to load a module of the tree", () => {
    expect(refusal(() => prCheckoutOf(context({ pr, application: "a.ts" }), []))).toMatchObject({
      kind: "gate",
      code: "gate.pr-code-refused",
      message:
        "--pr reads the pull request's tree as data and loads none of its code: --application names a module of it to load. The stages that load the application run in the pull request's own checkout, after the trust checks",
    });
  });

  it.each([
    ["the folder itself", pr],
    ["a file below it", join(pr, "node_modules", "@agboss", "cli", "bin.js")],
    ["a file in a folder named like a parent", join(pr, "..odd", "bin.js")],
  ])("refuses the running CLI found in %s", (_name, file) => {
    expect(refusal(() => prCheckoutOf(context(), [outside, file]))).toMatchObject({
      kind: "gate",
      code: "gate.pr-code-refused",
      message: `the running CLI is loaded from inside the pull request's tree (${pr}): run the gate from the trusted checkout of the base branch, with its own npm ci`,
    });
  });

  it.each([
    ["the folder above", base],
    ["a folder beside it", join(base, "pr-beside", "bin.js")],
  ])("takes the running CLI in %s", (_name, file) => {
    expect(prCheckoutOf(context(), [file])).toEqual({ dir: pr });
  });
});

describe("the running CLI, as the process says where it was loaded from", () => {
  it("is refused when the entry script is a path in the tree, even one that is not there", () => {
    process.argv[1] = join(pr, "not-there", "agboss.js");

    expect(refusal(() => prCheckoutOf(context()))).toMatchObject({ code: "gate.pr-code-refused" });
  });

  it("is taken when the entry script is elsewhere, with arguments after it that name the tree", () => {
    process.argv = [process.argv[0] ?? "node", outside, "gate", join(pr, "x")];

    expect(prCheckoutOf(context())).toEqual({ dir: pr });
  });

  it("is taken when the process has no entry script", () => {
    process.argv = [process.argv[0] ?? "node"];

    expect(prCheckoutOf(context())).toEqual({ dir: pr });
  });
});

describe("the variables that steer the loader", () => {
  const names = (message: string) =>
    `NODE_OPTIONS or NODE_PATH names the pull request's tree (${pr}): the CLI would load code from it${message}`;

  it.each([
    ["NODE_OPTIONS", `--require ${join(pr, "x.js")}`],
    ["NODE_PATH", `/usr/lib:${join(pr, "node_modules")}`],
  ])("refuses %s naming the tree, in the command's environment", (name, value) => {
    expect(
      refusal(() => prCheckoutOf(context({ pr }, { [name]: value }), [outside])),
    ).toMatchObject({ kind: "gate", code: "gate.pr-code-refused", message: names("") });
  });

  it.each(["NODE_OPTIONS", "NODE_PATH"])(
    "refuses %s naming the tree, in the process's own",
    (name) => {
      process.env[name] = join(pr, "x");

      expect(refusal(() => prCheckoutOf(context(), [outside]))).toMatchObject({
        code: "gate.pr-code-refused",
        message: names(""),
      });
    },
  );

  it("takes variables that name other places, and none at all", () => {
    expect(
      prCheckoutOf(
        context({ pr }, { NODE_OPTIONS: "--max-old-space-size=4096", NODE_PATH: "/usr/lib" }),
        [outside],
      ),
    ).toEqual({ dir: pr });
    expect(prCheckoutOf(context({ pr }, {}), [outside])).toEqual({ dir: pr });
  });
});

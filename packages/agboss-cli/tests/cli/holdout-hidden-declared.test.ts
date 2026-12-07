/**
 * #1468 (decision 127): the environment of the hidden run's child is the fixed infrastructure names and exactly the variables the
 * model providers the suite calls declare — a provider with a key name of its own gets its key, a secret nothing declares never
 * reaches the child, and the tracers' off-switches win over every name. Read from the application's static assembly in the parent.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applicationOf } from "@agboss/core/internal";
import { describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { Class } from "@agboss/core";
import type { CommandContext } from "../../src/cli/context.js";
import { hiddenRunnerOf } from "../../src/eval/holdout-hidden.js";
import { declaredEnvOf, declaredNamesOf } from "../../src/eval/holdout-hidden-declared.js";
import {
  CodeJudge,
  FailoverApplication,
  NoDefaultApplication,
  OneWorkflowApplication,
  OwnProviderJudge,
  PinnedApplication,
  PlainModelJudge,
  SuiteModelProvider,
  TransportApplication,
  TwinProviderJudge,
  TwoWorkflowApplication,
} from "../fixtures/cli/holdout-env/env-world.js";

const spies = vi.hoisted(() => ({ load: vi.fn(), assemble: vi.fn() }));
vi.mock("../../src/cli/cli-application.js", async (original) => {
  const real = await original<typeof import("../../src/cli/cli-application.js")>();
  spies.load.mockImplementation(real.loadCliApplication);
  spies.assemble.mockImplementation(real.assembleApplication);
  return { ...real, loadCliApplication: spies.load, assembleApplication: spies.assemble };
});

type Suite = Parameters<typeof declaredNamesOf>[1];

/** The names the providers a suite calls declare, sorted, for an application and a suite of the given judges. */
async function declared(
  application: Class,
  suite: {
    readonly judges?: readonly Class[];
    readonly modelProvider?: Class;
    readonly cases?: Suite["cases"];
  } = {},
): Promise<readonly string[]> {
  const meta = asFixture<Suite>({ judges: [], cases: [], ...suite });
  return [...declaredNamesOf(await applicationOf(application), meta)].sort();
}

describe("the variables the model providers a suite calls declare", () => {
  it("are those of the provider the workflows' models resolve to — a key, a URL, a header, whatever the names", async () => {
    expect(await declared(OneWorkflowApplication)).toEqual(["LLM_KEY", "LLM_TOKEN", "LLM_URL"]);
  });

  it("a provider the application lists and nothing calls declares nothing the child gets", async () => {
    const names = await declared(OneWorkflowApplication);

    for (const unused of ["UNUSED_KEY", "OR_KEY", "AUDITOR_KEY", "AUDITOR_URL", "SUITE_KEY"])
      expect(names).not.toContain(unused);
  });

  it("are those of every workflow's providers: an agent that names its own is called too", async () => {
    expect(await declared(TwoWorkflowApplication)).toEqual([
      "LLM_KEY",
      "LLM_TOKEN",
      "LLM_URL",
      "OR_KEY",
    ]);
  });

  it("a judge's own provider is called: its key and its URL", async () => {
    expect(await declared(PinnedApplication, { judges: [OwnProviderJudge] })).toEqual([
      "AUDITOR_KEY",
      "AUDITOR_URL",
      "OR_KEY",
    ]);
  });

  it("a judge a case names is called as well", async () => {
    const cases = asFixture<Suite["cases"]>([{ judges: [OwnProviderJudge] }]);

    expect(await declared(PinnedApplication, { cases })).toEqual([
      "AUDITOR_KEY",
      "AUDITOR_URL",
      "OR_KEY",
    ]);
  });

  it("a judge that names no provider takes the suite's, not the application's", async () => {
    expect(
      await declared(PinnedApplication, {
        judges: [PlainModelJudge],
        modelProvider: SuiteModelProvider,
      }),
    ).toEqual(["OR_KEY", "SUITE_KEY"]);
  });

  it("a judge that names none, in a suite that names none, takes the application's", async () => {
    expect(await declared(PinnedApplication, { judges: [PlainModelJudge] })).toEqual([
      "LLM_KEY",
      "LLM_TOKEN",
      "LLM_URL",
      "OR_KEY",
    ]);
  });

  it("a judge's own provider wins over the suite's", async () => {
    expect(
      await declared(PinnedApplication, {
        judges: [OwnProviderJudge],
        modelProvider: SuiteModelProvider,
      }),
    ).toEqual(["AUDITOR_KEY", "AUDITOR_URL", "OR_KEY"]);
  });

  it("a judge that has no provider anywhere calls none; nor does a code judge", async () => {
    expect(await declared(NoDefaultApplication, { judges: [PlainModelJudge] })).toEqual(["OR_KEY"]);
    expect(await declared(PinnedApplication, { judges: [CodeJudge] })).toEqual(["OR_KEY"]);
  });

  it("a variable two providers declare is named once", async () => {
    expect(await declared(PinnedApplication, { judges: [TwinProviderJudge] })).toEqual(["OR_KEY"]);
  });

  it("an assembly that is no application's is no answer, and the error says whose it is", async () => {
    const assembled = await applicationOf(OneWorkflowApplication);
    const broken = { ...assembled, application: PlainModelJudge };

    expect(() => declaredNamesOf(broken, asFixture<Suite>({ judges: [], cases: [] }))).toThrow(
      "holdout takes an @Application class",
    );
  });

  it("include those of the providers a call falls back to, down the chain", async () => {
    expect(await declared(FailoverApplication)).toEqual(["BACKUP_KEY", "PRIMARY_KEY"]);
  });

  it("include those a transport provider reads through its `defineEnv` deps", async () => {
    expect(await declared(TransportApplication)).toEqual(["TRANSPORT_TOKEN", "TRANSPORT_URL"]);
  });
});

const APPLICATION = new URL(
  "../fixtures/cli/holdout-env/holdout-env.application.ts",
  import.meta.url,
).pathname;
const SUITE = "desk-env-eval-suite";

function contextOf(
  values: Record<string, string> = {},
  env: NodeJS.ProcessEnv = {},
  command = "gate run",
): CommandContext {
  const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-env-"));
  writeFileSync(join(dir, "package.json"), "{}");
  return {
    command,
    values: { application: APPLICATION, project: dir, ...values },
    positionals: [],
    json: false,
    io: {
      cwd: dir,
      env,
      stdinIsTTY: false,
      stdout: { write: () => true },
      stderr: { write: () => true },
      registerTypeScript: false,
    },
    say: () => undefined,
    warn: () => undefined,
  };
}

describe("the variables of a suite, read from its application", () => {
  it("are the ones its providers declare — the desk's and its judge's — and not a listed provider nothing calls", async () => {
    const context = contextOf();

    expect([...(await declaredEnvOf(context, SUITE))].sort()).toEqual([
      "AUDITOR_TOKEN",
      "DESK_MODEL_TOKEN",
    ]);
  });

  it("are read from the application as the stage has it: no project `.env`, no secret asked for, the stage's profile", async () => {
    const context = contextOf({ profile: "no-such-profile" }, {}, "eval run");

    await expect(declaredEnvOf(context, SUITE)).rejects.toThrow();

    expect(spies.load).toHaveBeenLastCalledWith(context, { projectEnv: false });
    expect(spies.assemble).toHaveBeenLastCalledWith(
      context,
      expect.objectContaining({ application: expect.any(Function) }),
      "no-such-profile",
      { withoutSecrets: true },
    );
  });

  it("a suite the application has not is no answer: the run is refused with the code", async () => {
    await expect(declaredEnvOf(contextOf(), "missing-eval-suite")).rejects.toThrow("run-failed");
  });
});

describe("the child the hidden runner starts", () => {
  /** A child entry that exits with a code of its own unless it was given exactly the environment it expects. */
  const entryOf = (body: string): string => {
    const file = join(mkdtempSync(join(tmpdir(), "agboss-hidden-env-entry-")), "child.mjs");
    writeFileSync(
      file,
      `import { readFileSync, writeSync } from "node:fs";
const request = JSON.parse(readFileSync(0, "utf8"));
${body}
writeSync(3, JSON.stringify({ passed: request.cases.length, total: request.cases.length }));
`,
    );
    return file;
  };
  const parentEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    DESK_MODEL_TOKEN: "desk-secret",
    AUDITOR_TOKEN: "auditor-secret",
    SPARE_TOKEN: "spare-secret",
    OPENAI_API_KEY: "openai-secret",
    ANTHROPIC_API_KEY: "anthropic-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    GITHUB_TOKEN: "github-secret",
    LANGCHAIN_TRACING_V2: "true",
    OTEL_TRACES_EXPORTER: "otlp",
    AGBOSS_VCR_MODE: "record",
  };
  const cases = [{ name: "a", record: { name: "a" }, surfaceHash: "s", id: "h-s" }];

  it("gets the keys its suite's providers declare, the fixed names and the switches — and no secret nothing declares", async () => {
    const entry = entryOf(`
const names = Object.keys(process.env).filter((name) => !name.startsWith("__CF")).sort().join(",");
if (names !== "AGBOSS_VCR_MODE,AGBOSS_VCR_RECORD_IN_CI,AUDITOR_TOKEN,DESK_MODEL_TOKEN,HOME,LANGCHAIN_TRACING_V2,LANGSMITH_TRACING,OTEL_LOGS_EXPORTER,OTEL_METRICS_EXPORTER,OTEL_SDK_DISABLED,OTEL_TRACES_EXPORTER,PATH,TMPDIR") process.exit(11);
if (process.env.DESK_MODEL_TOKEN !== "desk-secret" || process.env.AUDITOR_TOKEN !== "auditor-secret") process.exit(12);
if (process.env.LANGCHAIN_TRACING_V2 !== "false" || process.env.OTEL_TRACES_EXPORTER !== "none" || process.env.AGBOSS_VCR_MODE !== "replay") process.exit(13);
`);

    await expect(
      hiddenRunnerOf({ entry })(contextOf({}, parentEnv), SUITE, cases),
    ).resolves.toEqual({ passed: 1, total: 1 });
  });

  it("the check is real: a child that expects an undeclared parent secret fails the run", async () => {
    const entry = entryOf('if (process.env.SPARE_TOKEN !== "spare-secret") process.exit(21);');

    await expect(hiddenRunnerOf({ entry })(contextOf({}, parentEnv), SUITE, cases)).rejects.toThrow(
      "run-failed",
    );
  });

  it("a declared NODE_OPTIONS, LD_PRELOAD, DYLD_INSERT_LIBRARIES or PATH never reaches the child, GITHUB_TOKEN does, and each refusal is a finding that names no value", async () => {
    const entry = entryOf(`
const names = Object.keys(process.env).filter((name) => !name.startsWith("__CF")).sort().join(",");
if (names !== "AGBOSS_VCR_MODE,AGBOSS_VCR_RECORD_IN_CI,GITHUB_TOKEN,HOME,LANGCHAIN_TRACING_V2,LANGSMITH_TRACING,OTEL_LOGS_EXPORTER,OTEL_METRICS_EXPORTER,OTEL_SDK_DISABLED,OTEL_TRACES_EXPORTER,PATH,TMPDIR") process.exit(31);
if (process.env.GITHUB_TOKEN !== "github-secret") process.exit(32);
`);
    const said: string[] = [];
    const context = {
      ...contextOf(
        {},
        {
          ...parentEnv,
          NODE_OPTIONS: "--require /evil-secret.js",
          LD_PRELOAD: "/evil-secret.so",
          DYLD_INSERT_LIBRARIES: "/evil-secret.dylib",
        },
      ),
      warn: (line: string) => said.push(line),
    };
    const declare = (): Promise<readonly string[]> =>
      Promise.resolve([
        "NODE_OPTIONS",
        "LD_PRELOAD",
        "GITHUB_TOKEN",
        "DYLD_INSERT_LIBRARIES",
        "PATH",
      ]);

    await expect(
      hiddenRunnerOf({ entry, declared: declare })(context, SUITE, cases),
    ).resolves.toEqual({ passed: 1, total: 1 });

    expect(said).toEqual(
      ["NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PATH"].map(
        (name) =>
          `hidden run: ${name} is declared by a model provider and is not passed to the child — it changes how a process runs`,
      ),
    );
    expect(said.join("\n")).not.toContain("secret");
  });

  it("a suite whose application cannot be read is refused with the code, and no child is started", async () => {
    const start = vi.fn();
    const runner = hiddenRunnerOf({
      spawn: asFixture<typeof import("node:child_process").spawn>(start),
    });

    await expect(runner(contextOf(), "missing-eval-suite", cases)).rejects.toThrow("run-failed");

    expect(start).not.toHaveBeenCalled();
  });
});

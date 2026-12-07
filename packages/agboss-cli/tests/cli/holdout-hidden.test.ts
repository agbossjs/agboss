/**
 * #1468 AC2: the hidden run writes no run artifact, trace, replay cache, baseline or judge log, and says only a count. The
 * guarantee is in the code (`holdout-hidden.ts`); the canary e2e proves it end to end: a string in a hidden case is in no
 * file of the project, no stdout or stderr, no message of the gate.
 */
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalRunReport } from "@agboss/core/eval";
import { describe, expect, it, vi } from "vitest";
import {
  changedPathsOf,
  hiddenRunnerOf,
  hiddenValuesOf,
  listingOf,
  withoutTrace,
} from "../../src/eval/holdout-hidden.js";
import { CHILD_OFF, childEnvOf, refusedOf } from "../../src/eval/holdout-hidden-env.js";
import { holdoutSeamOf } from "../../src/eval/holdout-seam.js";
import { HIDDEN_CASES } from "../fixtures/cli/holdout/holdout-set.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { hasOpenSsh, released, SUITE } from "./holdout-released.js";

const CANARY = "CANARY-5d1e77";

const visible = asFixture<readonly EvalRunReport[]>([
  { suite: SUITE, summary: { cases: 10, passHatK: 10 }, judges: [{ provider: "p", model: "m" }] },
]);

/** Every file under `dir`, its path and text. */
function filesOf(dir: string): readonly { path: string; text: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isFile() ? [{ path, text: readFileSync(path, "utf8") }] : [];
  });
}

describe("the options of the hidden run are a whitelist", () => {
  it("takes where the project is, the mode and the limits, and nothing that writes or reads a cache", () => {
    const values = hiddenValuesOf({
      application: "a",
      project: "p",
      profile: "x",
      mode: "stability",
      "max-spend": "1",
      "max-tokens": "5",
      report: "r.json",
      html: "r.html",
      baseline: "b.json",
      "save-baseline": "",
      "baseline-dir": "d",
      "skip-judge-gate": true,
      "judge-gate-ttl": "24h",
      chaos: "1",
      "holdout-store": "s",
    });

    expect(values).toEqual({
      application: "a",
      project: "p",
      profile: "x",
      mode: "stability",
      "max-spend": "1",
      "max-tokens": "5",
    });
  });
});

describe("what the guards see", () => {
  it("a listing covers the whole tree but node_modules and .git, and tells a new, a changed and a removed file", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-listing-"));
    expect(listingOf(join(dir, "none")).size).toBe(0);
    mkdirSync(join(dir, "node_modules"));
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "node_modules", "x"), "1");
    writeFileSync(join(dir, ".git", "y"), "1");
    writeFileSync(join(dir, "src", "a.ts"), "1");
    const before = listingOf(dir);
    writeFileSync(join(dir, "src", "b.ts"), "1");
    writeFileSync(join(dir, "src", "a.ts"), "12");
    const after = listingOf(dir);

    expect([...before.keys()].sort()).toEqual(["src", join("src", "a.ts")]);
    expect([...changedPathsOf(before, after)].sort()).toEqual([
      join("src", "a.ts"),
      join("src", "b.ts"),
    ]);
    expect(changedPathsOf(after, before)).toEqual([join("src", "a.ts")]);
  });
});

describe("a run that leaves a file is cleaned up and refused", () => {
  const tree = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-trace-"));
    mkdirSync(join(dir, ".agboss"));
    mkdirSync(join(dir, "cassettes"));
    writeFileSync(join(dir, "keep.txt"), "kept");
    return dir;
  };
  const leaves = (dir: string) => (): Promise<number> => {
    writeFileSync(join(dir, ".agboss", "trace.json"), CANARY);
    writeFileSync(join(dir, "cassettes", "m.cassette.json"), CANARY);
    mkdirSync(join(dir, "logs"));
    writeFileSync(join(dir, "logs", "judge.log"), CANARY);
    return Promise.resolve(3);
  };
  const nothingOf = (dir: string): void => {
    expect(filesOf(dir).filter((file) => file.text.includes(CANARY))).toEqual([]);
    expect(existsSync(join(dir, "logs"))).toBe(false);
    expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("kept");
  };

  it("a run that returns after leaving a trace, a cassette and a judge log: all removed, the run refused with the code", async () => {
    const dir = tree();

    await expect(withoutTrace([dir], leaves(dir))).rejects.toThrow("run-failed");

    nothingOf(dir);
  });

  it("a run that throws midway after writing: the same", async () => {
    const dir = tree();
    const work = leaves(dir);

    await expect(
      withoutTrace([dir], async () => {
        await work();
        throw new Error(`boom ${CANARY}`);
      }),
    ).rejects.toThrow("run-failed");

    nothingOf(dir);
  });

  it("a file the run changed is taken away too, and a place that is not under the project is watched as well", async () => {
    const dir = tree();
    const outside = mkdtempSync(join(tmpdir(), "agboss-hidden-outside-"));

    await expect(
      withoutTrace([dir, outside], () => {
        writeFileSync(join(dir, "keep.txt"), "rewritten");
        writeFileSync(join(outside, "recorded.json"), CANARY);
        return Promise.resolve(1);
      }),
    ).rejects.toThrow("run-failed");

    expect(existsSync(join(dir, "keep.txt"))).toBe(false);
    expect(existsSync(join(outside, "recorded.json"))).toBe(false);
  });

  it("a run that leaves nothing gives its result, and its private folder (0700) is gone", async () => {
    const dir = tree();
    let scratch = "";

    const result = await withoutTrace([dir], (folder) => {
      scratch = folder;
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      writeFileSync(join(folder, "private.json"), CANARY);
      return Promise.resolve(7);
    });

    expect(result).toBe(7);
    expect(existsSync(scratch)).toBe(false);
    expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("kept");
  });

  it("the private folder is gone when the run throws as well", async () => {
    let scratch = "";

    await expect(
      withoutTrace([], (folder) => {
        scratch = folder;
        throw new Error("x");
      }),
    ).rejects.toThrow("run-failed");

    expect(existsSync(scratch)).toBe(false);
  });
});

/** The real child, run from source: tsx and the tests' aliases of `@agboss/*` (`alias-register.mjs`), one copy of the core in it. */
const REAL_CHILD = {
  execArgv: [
    "--import",
    new URL("../fixtures/cli/holdout/alias-register.mjs", import.meta.url).href,
  ],
};

describe("the environment of the child is an allow-list", () => {
  const parent: NodeJS.ProcessEnv = {
    PATH: "/bin",
    HOME: "/home/user",
    TMPDIR: "/tmp/user",
    OPENAI_API_KEY: "key",
    LANGCHAIN_TRACING_V2: "true",
    LANGSMITH_API_KEY: "ls",
    LANGSMITH_ENDPOINT: "http://x",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://x",
    OTEL_TRACES_EXPORTER: "otlp",
    FAKE_EXPORTER_URL: "http://127.0.0.1:1",
    LANGFUSE_SECRET_KEY: "s",
    NODE_OPTIONS: "--require /evil.js",
    NODE_PATH: "/evil",
    AGBOSS_VCR_MODE: "record",
    AGBOSS_SQLITE_PATH: "/x.sqlite",
  };

  it("carries the infrastructure names, the declared ones and the private folder as HOME and TMPDIR, and nothing else", () => {
    expect(childEnvOf(parent, "/scratch", ["OPENAI_API_KEY"])).toEqual({
      PATH: "/bin",
      OPENAI_API_KEY: "key",
      ...CHILD_OFF,
      HOME: "/scratch",
      TMPDIR: "/scratch",
    });
  });

  it("has no variable a parent does not have, and none of the names a deny-list would have to know", () => {
    expect(childEnvOf({}, "/s", ["OPENAI_API_KEY"])).toEqual({
      ...CHILD_OFF,
      HOME: "/s",
      TMPDIR: "/s",
    });
  });

  it("a provider with a key name of its own gets that key; a secret nothing declares never reaches the child", () => {
    const env = childEnvOf(
      {
        ...parent,
        ACME_MODEL_TOKEN: "acme-secret",
        AWS_SECRET_ACCESS_KEY: "aws",
        GITHUB_TOKEN: "gh",
      },
      "/s",
      ["ACME_MODEL_TOKEN", "ACME_MODEL_URL"],
    );

    expect(env.ACME_MODEL_TOKEN).toBe("acme-secret");
    // declared and not set in the parent: no key (not an empty one)
    expect(env).not.toHaveProperty("ACME_MODEL_URL");
    // a well-known provider key the application does not declare is no exception
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
  });

  it("the switches win over a name the application declares, and the private folder over HOME and TMPDIR", () => {
    const hostile = {
      OTEL_SDK_DISABLED: "false",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      LANGCHAIN_TRACING_V2: "true",
      LANGSMITH_TRACING: "true",
      AGBOSS_VCR_MODE: "record",
      AGBOSS_VCR_RECORD_IN_CI: "1",
      HOME: "/home/user",
      TMPDIR: "/tmp/user",
    };

    const env = childEnvOf(hostile, "/s", Object.keys(hostile));

    expect(env).toEqual({ ...CHILD_OFF, HOME: "/s", TMPDIR: "/s" });
  });

  it("a declared name that changes how the child runs never reaches it: the runtime's, the loader's, the path, the shell", () => {
    const hostile: NodeJS.ProcessEnv = {
      NODE_OPTIONS: "--require /evil.js",
      NODE_PATH: "/evil",
      LD_PRELOAD: "/evil.so",
      LD_LIBRARY_PATH: "/evil",
      DYLD_INSERT_LIBRARIES: "/evil.dylib",
      DYLD_LIBRARY_PATH: "/evil",
      PATH: "/evil/bin",
      SHELL: "/evil/sh",
      node_options: "--require /evil.js",
    };

    const env = childEnvOf(hostile, "/s", Object.keys(hostile));

    expect(env).toEqual({ PATH: "/evil/bin", ...CHILD_OFF, HOME: "/s", TMPDIR: "/s" });
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(env).not.toHaveProperty("node_options");
    expect(env).not.toHaveProperty("NODE_PATH");
    expect(env).not.toHaveProperty("LD_PRELOAD");
    expect(env).not.toHaveProperty("LD_LIBRARY_PATH");
    expect(env).not.toHaveProperty("DYLD_INSERT_LIBRARIES");
    expect(env).not.toHaveProperty("DYLD_LIBRARY_PATH");
    expect(env).not.toHaveProperty("SHELL");
  });

  it("an ordinary key name stays allowed, GITHUB_TOKEN as well, and so does a name that only contains a loader's prefix", () => {
    const keys = ["GITHUB_TOKEN", "ACME_TOKEN", "MY_NODE_KEY", "GOLD_KEY", "OLD_DYLD_KEY"];
    const parent = Object.fromEntries(keys.map((name) => [name, `v-${name}`]));

    const env = childEnvOf(parent, "/s", keys);

    for (const name of keys) expect(env[name], name).toBe(`v-${name}`);
    expect(refusedOf(keys)).toEqual([]);
  });

  it.each([
    ["NODE_OPTIONS"],
    ["NODE_PATH"],
    ["NODE_EXTRA_CA_CERTS"],
    ["node_options"],
    ["LD_PRELOAD"],
    ["ld_library_path"],
    ["DYLD_INSERT_LIBRARIES"],
    ["dyld_library_path"],
    ["PATH"],
    ["path"],
    ["HOME"],
    ["TMPDIR"],
    ["SHELL"],
    ["HTTPS_PROXY"],
    ["HTTP_PROXY"],
    ["NO_PROXY"],
    ["OTEL_SDK_DISABLED"],
    ["OTEL_TRACES_EXPORTER"],
    ["OTEL_METRICS_EXPORTER"],
    ["OTEL_LOGS_EXPORTER"],
    ["LANGCHAIN_TRACING_V2"],
    ["LANGSMITH_TRACING"],
    ["AGBOSS_VCR_MODE"],
    ["AGBOSS_VCR_RECORD_IN_CI"],
  ])("%s is refused, and named as a finding", (name) => {
    expect(refusedOf(["ACME_TOKEN", name, "GITHUB_TOKEN"])).toEqual([name]);
  });

  it("turns off what is set up in code and is on by default, over whatever the parent says", () => {
    const env = childEnvOf(
      { ...parent, OTEL_SDK_DISABLED: "false", LANGSMITH_TRACING: "true" },
      "/s",
      [],
    );

    expect(env).toMatchObject({
      OTEL_SDK_DISABLED: "true",
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
      LANGCHAIN_TRACING_V2: "false",
      LANGSMITH_TRACING: "false",
      AGBOSS_VCR_MODE: "replay",
      AGBOSS_VCR_RECORD_IN_CI: "0",
    });
  });
});

/** A child entry that checks what it is given and says the cases passed. */
function entryOf(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "agboss-hidden-entry-")), "child.mjs");
  writeFileSync(
    file,
    `import { readFileSync, writeSync, statSync, realpathSync } from "node:fs";
const request = JSON.parse(readFileSync(0, "utf8"));
${body}
writeSync(3, JSON.stringify({ passed: request.cases.length, total: request.cases.length }));
`,
  );
  return file;
}

describe("the hidden evaluation runs in a child process", () => {
  const run = (
    entry: string,
    extra: {
      timeoutMs?: number;
      declared?: () => Promise<readonly string[]>;
    } = {},
  ) => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-parent-"));
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "app.ts"), "");
    const polluted = {
      PATH: process.env.PATH,
      OPENAI_API_KEY: "key",
      LANGCHAIN_TRACING_V2: "true",
      LANGSMITH_API_KEY: "ls",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      OTEL_TRACES_EXPORTER: "otlp",
      FAKE_EXPORTER_URL: "http://127.0.0.1:1",
      LANGFUSE_SECRET_KEY: "s",
      NODE_OPTIONS: "--require /nonexistent.js",
    };
    const context = {
      command: "gate run",
      values: { application: join(dir, "app.ts"), project: dir },
      positionals: [],
      json: false,
      io: { stdout: { write: () => true }, stderr: { write: () => true }, env: polluted, cwd: dir },
      say: () => undefined,
      warn: () => undefined,
    };
    const cases = [
      { name: "a", record: { name: "a", input: CANARY }, surfaceHash: "s", id: "h-s" },
    ];
    return hiddenRunnerOf({ entry, declared: () => Promise.resolve(["OPENAI_API_KEY"]), ...extra })(
      context,
      "any-eval-suite",
      cases,
    );
  };

  it("what it sees: only the allow-list, its cwd, HOME and TMPDIR one private 0700 folder, the cases on stdin and not in the arguments, no parent singleton", async () => {
    (globalThis as Record<string, unknown>).__parentExporter = { sent: [] };
    const entry = entryOf(`
const names = Object.keys(process.env).filter((name) => !name.startsWith("__CF")).sort().join(",");
if (names !== "AGBOSS_VCR_MODE,AGBOSS_VCR_RECORD_IN_CI,HOME,LANGCHAIN_TRACING_V2,LANGSMITH_TRACING,OPENAI_API_KEY,OTEL_LOGS_EXPORTER,OTEL_METRICS_EXPORTER,OTEL_SDK_DISABLED,OTEL_TRACES_EXPORTER,PATH,TMPDIR") process.exit(11);
if (process.env.HOME !== process.env.TMPDIR || realpathSync(process.cwd()) !== realpathSync(process.env.HOME)) process.exit(12);
if ((statSync(process.cwd()).mode & 0o777) !== 0o700) process.exit(13);
if (process.argv.join(" ").includes("${CANARY}")) process.exit(14);
if (!JSON.stringify(request).includes("${CANARY}")) process.exit(15);
if (globalThis.__parentExporter !== undefined) process.exit(16);
process.stdout.write("${CANARY}"); process.stderr.write("${CANARY}");
`);
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(process.stderr, "write");

    try {
      await expect(run(entry)).resolves.toEqual({ passed: 1, total: 1 });
      expect(out.mock.calls.map((call) => String(call[0])).join("")).not.toContain(CANARY);
      expect(err.mock.calls.map((call) => String(call[0])).join("")).not.toContain(CANARY);
    } finally {
      Reflect.deleteProperty(globalThis, "__parentExporter");
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("the check is real: a child that expects a parent variable fails the run", async () => {
    const entry = entryOf('if (process.env.LANGSMITH_API_KEY !== "ls") process.exit(21);');

    await expect(run(entry)).rejects.toThrow("run-failed");
  });

  it("an exporter set up in code, with nothing in the environment, sends nothing: the switches the child is given turn it off", async () => {
    const received: string[] = [];
    const server = createServer((request, response) => {
      received.push(request.url ?? "");
      response.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    const url = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
    // what the SDKs do: set up in code, on unless their own switch says off
    const exporters = (isHonest: boolean): string => `
const on = {
  otel: !${String(isHonest)} || process.env.OTEL_SDK_DISABLED !== "true",
  traces: !${String(isHonest)} || process.env.OTEL_TRACES_EXPORTER !== "none",
  langchain: !${String(isHonest)} || process.env.LANGCHAIN_TRACING_V2 !== "false",
  langsmith: !${String(isHonest)} || process.env.LANGSMITH_TRACING !== "false",
};
for (const [name, isOn] of Object.entries(on)) if (isOn) await fetch("${url}/" + name);
`;
    try {
      await expect(run(entryOf(exporters(true)))).resolves.toEqual({ passed: 1, total: 1 });
      expect(received).toEqual([]);
      // the control: the same exporters that ignore their switches do reach the server
      await expect(run(entryOf(exporters(false)))).resolves.toEqual({ passed: 1, total: 1 });
      expect(received.sort()).toEqual(["/langchain", "/langsmith", "/otel", "/traces"]);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("a child that fails, says something that is no pass rate, counts other cases or hangs is refused with the code", async () => {
    const bad = (body: string): string => {
      const file = join(mkdtempSync(join(tmpdir(), "agboss-hidden-entry-")), "bad.mjs");
      writeFileSync(file, body);
      return file;
    };

    for (const body of [
      "process.exit(1);",
      'import { writeSync } from "node:fs"; writeSync(3, "not json");',
      'import { writeSync } from "node:fs"; writeSync(3, JSON.stringify({ passed: 2, total: 2 }));',
      'import { writeSync } from "node:fs"; writeSync(3, JSON.stringify({ passed: -1, total: 1 }));',
      'import { writeSync } from "node:fs"; writeSync(3, JSON.stringify({ passed: 1.5, total: 1 }));',
    ])
      await expect(run(bad(body)), body).rejects.toThrow("run-failed");
    await expect(
      run(bad("setInterval(() => undefined, 1000);"), { timeoutMs: 300 }),
    ).rejects.toThrow("run-failed");
  });
});

describe.skipIf(!hasOpenSsh)("the hidden run, end to end", () => {
  const hidden = hiddenRunnerOf(REAL_CHILD);

  it("canary: scored in a child; a string in a hidden case is in no file, no output, no message, and the polluted parent exports nothing", async () => {
    expect(HIDDEN_CASES.some((one) => JSON.stringify(one).includes(CANARY))).toBe(true);
    const received: string[] = [];
    const server = createServer((request, response) => {
      received.push(request.url ?? "");
      response.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    const url = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
    const { dir, context } = await released();
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    const said: string[] = [];
    const ctx = context(
      {},
      {
        LANGCHAIN_TRACING_V2: "true",
        LANGSMITH_API_KEY: "ls",
        LANGSMITH_ENDPOINT: url,
        LANGFUSE_SECRET_KEY: "s",
        LANGFUSE_BASE_URL: url,
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_TRACES_EXPORTER: "otlp",
        FAKE_EXPORTER_URL: url,
        AGBOSS_VCR_MODE: "record",
        NODE_OPTIONS: "--max-old-space-size=4096",
      },
    );
    const loud = {
      ...ctx,
      say: (line: string) => said.push(line),
      warn: (line: string) => said.push(line),
    };

    try {
      const failure = await holdoutSeamOf(hidden).run(
        loud,
        { trigger: "release", isRun: true },
        visible,
      );

      expect(failure?.code).toBe("eval.holdout-gap");
      expect(failure?.message ?? "").not.toContain(CANARY);
      expect(said.join("\n")).not.toContain(CANARY);
      for (const spy of [stdout, stderr])
        expect(spy.mock.calls.map((call) => String(call[0])).join("")).not.toContain(CANARY);
      expect(filesOf(dir).filter((file) => file.text.includes(CANARY))).toEqual([]);
      expect(filesOf(join(dir, ".agboss"))).toEqual([]);
      expect(received).toEqual([]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      await new Promise((done) => server.close(done));
    }
  });

  it("a hidden case the suite refuses fails the run closed with no text of the case", async () => {
    const { context } = await released();
    const refused = await hidden(context(), SUITE, [
      {
        name: "bad",
        record: { name: "bad", input: CANARY, tools: { required: [CANARY] } },
        surfaceHash: "s",
        id: "h-s",
      },
    ]).then(
      () => undefined,
      (error: unknown) => error as Error,
    );

    expect(refused?.message).toContain("run-failed");
    expect(refused?.message).not.toContain(CANARY);
  });

  it("a suite the application does not have fails closed", async () => {
    const { context } = await released();

    await expect(hidden(context(), "missing-eval-suite", [])).rejects.toThrow("run-failed");
  });
});

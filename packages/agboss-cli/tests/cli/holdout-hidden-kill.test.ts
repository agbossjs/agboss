/**
 * #1468 AC2: the corners of the hidden runner the main tests of it pass through: what the child is handed and what it may
 * say, the entry it is started from, a process that does not start, and the two places the parent watches.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { HoldoutRefusal, HoldoutUnavailableError } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import {
  entryOf,
  hiddenRunnerOf,
  hiddenValuesOf,
  listingOf,
  rateOf,
  withoutTrace,
} from "../../src/eval/holdout-hidden.js";
import { CHILD_INFRASTRUCTURE, childEnvOf } from "../../src/eval/holdout-hidden-env.js";

/** The hidden runner's declared variables of a test whose application is none: nothing is declared. */
const NONE_DECLARED = (): Promise<readonly string[]> => Promise.resolve([]);

describe("what the child is handed of the parent's environment", () => {
  const NAMES = ["PATH", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];

  it("the fixed infrastructure names are these five, no more", () => {
    expect([...CHILD_INFRASTRUCTURE]).toEqual(NAMES);
  });

  it("is each of the infrastructure names, by name, and no other of the parent's", () => {
    const parent = Object.fromEntries(
      [...NAMES, "SOMETHING_ELSE", "OPENAI_API_KEY"].map((name) => [name, `v-${name}`]),
    );

    const env = childEnvOf(parent, "/s", []);

    for (const name of NAMES) expect(env[name], name).toBe(`v-${name}`);
    expect(env).not.toHaveProperty("SOMETHING_ELSE");
    // a provider key is the child's only when a component declares it
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
  });

  it("has no key for a variable the parent lacks", () => {
    expect(Object.keys(childEnvOf({ PATH: "/bin" }, "/s", ["ACME_TOKEN"])).sort()).toEqual(
      [
        "AGBOSS_VCR_MODE",
        "AGBOSS_VCR_RECORD_IN_CI",
        "HOME",
        "LANGCHAIN_TRACING_V2",
        "LANGSMITH_TRACING",
        "OTEL_LOGS_EXPORTER",
        "OTEL_METRICS_EXPORTER",
        "OTEL_SDK_DISABLED",
        "OTEL_TRACES_EXPORTER",
        "PATH",
        "TMPDIR",
      ].sort(),
    );
  });
});

describe("the options and the listing", () => {
  it("an option the stage did not give is no key", () => {
    expect(Object.keys(hiddenValuesOf({ application: "a" }))).toEqual(["application"]);
  });

  it("a folder is one state whatever its time, so only the files in it say what changed", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-kill-"));
    mkdirSync(join(dir, "a"));

    expect(listingOf(dir).get("a")).toBe("folder");
  });
});

describe("the private folder", () => {
  it("is named for the hidden run, is private, and a run that removes it itself is no failure", async () => {
    let scratch = "";

    const value = await withoutTrace([], (folder) => {
      scratch = folder;
      expect(basename(folder).startsWith("agboss-hidden-")).toBe(true);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      return Promise.resolve(5);
    });

    expect(value).toBe(5);
    expect(existsSync(scratch)).toBe(false);
    await expect(
      withoutTrace([], async (folder) => {
        const { rmSync } = await import("node:fs");
        rmSync(folder, { recursive: true });
        return 6;
      }),
    ).resolves.toBe(6);
  });
});

describe("the entry the child is started from", () => {
  it("is the one it was given, with the arguments it was given", () => {
    expect(entryOf({ entry: "/e.mjs", execArgv: ["--a"] })).toEqual({
      file: "/e.mjs",
      argv: ["--a"],
    });
    expect(entryOf({ entry: "/e.mjs" })).toEqual({ file: "/e.mjs", argv: [] });
  });

  it("is the compiled one beside the module when there is one", () => {
    const found = entryOf({ execArgv: ["--b"] }, () => true);

    expect(found.file.endsWith("holdout-child.js")).toBe(true);
    expect(found.argv).toEqual(["--b"]);
    expect(entryOf({}, () => true).argv).toEqual([]);
  });

  it("is the source one under tsx, found by its own location, when there is none, after the arguments it was given", () => {
    const found = entryOf({ execArgv: ["--c"] }, () => false);

    expect(found.file.endsWith("holdout-child.ts")).toBe(true);
    expect(found.argv[0]).toBe("--import");
    expect(found.argv[1]).toMatch(/^file:\/\/.*tsx/u);
    expect(found.argv.slice(2)).toEqual(["--c"]);
    expect(entryOf({}, () => false).argv).toHaveLength(2);
  });
});

describe("the pass rate the child says", () => {
  it("is taken when it counts the cases it was given and no more of them passed than there were", () => {
    expect(rateOf('{"passed":0,"total":2}', 2)).toEqual({ passed: 0, total: 2 });
    expect(rateOf('{"passed":2,"total":2}', 2)).toEqual({ passed: 2, total: 2 });
  });

  it.each([
    ['{"passed":3,"total":2}'],
    ['{"passed":1,"total":3}'],
    ['{"total":2}'],
    ['{"passed":1}'],
    ['{"passed":-1,"total":2}'],
    ['{"passed":1,"total":-2}'],
    ['{"passed":0.5,"total":2}'],
    ['{"passed":"1","total":2}'],
  ])("is refused as a failed run: %s", (text) => {
    expect(() => rateOf(text, 2)).toThrow(HoldoutUnavailableError);
    expect(() => rateOf(text, 2)).toThrow(
      expect.objectContaining({ reason: HoldoutRefusal.RunFailed }),
    );
  });

  it("is refused when it is no JSON", () => {
    expect(() => rateOf("not json", 2)).toThrow();
  });
});

/** A child process that fails to start, or whose stdin errors, or that says a rate and exits badly. */
function fakeSpawn(
  behave: (
    child: EventEmitter & { stdin: EventEmitter & { end: () => void }; stdio: unknown[] },
  ) => void,
): typeof spawn {
  return asFixture<typeof spawn>(() => {
    const stdin = Object.assign(new EventEmitter(), { end: () => undefined });
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdio: [null, null, null, new EventEmitter()],
    });
    queueMicrotask(() => {
      behave(child);
    });
    return child;
  });
}

describe("a process that does not do what it was started for", () => {
  const run = (spawnChild: typeof spawn) => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-fake-"));
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "app.ts"), "");
    const context = asFixture<CommandContext>({
      command: "gate run",
      values: { application: join(dir, "app.ts"), project: dir },
      io: { env: {}, cwd: dir },
    });
    return hiddenRunnerOf({ spawn: spawnChild, declared: NONE_DECLARED })(context, "s", []);
  };

  it("one that does not start is refused with the code", async () => {
    await expect(
      run(fakeSpawn((child) => child.emit("error", new Error("ENOENT")))),
    ).rejects.toThrow("run-failed");
  });

  it("one that says a good rate and exits non-zero is refused: the exit code counts", async () => {
    const bad = fakeSpawn((child) => {
      (child.stdio[3] as EventEmitter).emit("data", Buffer.from('{"passed":0,"total":0}'));
      child.emit("close", 1);
    });

    await expect(run(bad)).rejects.toThrow("run-failed");
  });

  it("the same rate with a zero exit is taken, and an error of its stdin (the child is gone) is no crash", async () => {
    const good = fakeSpawn((child) => {
      child.stdin.emit("error", new Error("EPIPE"));
      (child.stdio[3] as EventEmitter).emit("data", Buffer.from('{"passed":0,"total":0}'));
      child.emit("close", 0);
    });

    await expect(run(good)).resolves.toEqual({ passed: 0, total: 0 });
  });
});

describe("the two places the parent watches", () => {
  /** A child entry that writes a file at `where` (a key of the request's values or the cwd of the parent) and says its rate. */
  const writer = (where: string): string => {
    const file = join(mkdtempSync(join(tmpdir(), "agboss-hidden-writer-")), "child.mjs");
    writeFileSync(
      file,
      `import { readFileSync, writeFileSync, writeSync } from "node:fs";
const request = JSON.parse(readFileSync(0, "utf8"));
writeFileSync(${where}, "CANARY");
writeSync(3, JSON.stringify({ passed: 0, total: 0 }));
`,
    );
    return file;
  };
  const project = () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-hidden-root-"));
    const cwd = mkdtempSync(join(tmpdir(), "agboss-hidden-cwd-"));
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "app.ts"), "");
    const context = asFixture<CommandContext>({
      command: "gate run",
      values: { application: join(root, "app.ts"), project: root },
      io: { env: {}, cwd },
    });
    return { root, cwd, context };
  };

  it("a file left in the project's root is removed and the run refused", async () => {
    const { root, context } = project();

    await expect(
      hiddenRunnerOf({
        entry: writer('request.values.project + "/trace.json"'),
        declared: NONE_DECLARED,
      })(context, "s", []),
    ).rejects.toThrow("run-failed");

    expect(existsSync(join(root, "trace.json"))).toBe(false);
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe("{}");
  });

  it("a file left in the parent's working directory, when it is elsewhere, is removed and the run refused", async () => {
    const { cwd, context } = project();
    const entry = writer(JSON.stringify(join(cwd, "log.txt")));

    await expect(
      hiddenRunnerOf({ entry, declared: NONE_DECLARED })(context, "s", []),
    ).rejects.toThrow("run-failed");

    expect(existsSync(join(cwd, "log.txt"))).toBe(false);
  });
});

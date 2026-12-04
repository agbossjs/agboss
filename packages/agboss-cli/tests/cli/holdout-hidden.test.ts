/**
 * #1468 AC2: the hidden run writes no run artifact, trace, replay cache, baseline or judge log, and says only a count. The
 * guarantee is in the code (`holdout-hidden.ts`); the canary e2e proves it end to end: a string in a hidden case is in no
 * file of the project, no stdout or stderr, no message of the gate.
 */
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
  hiddenRunner,
  hiddenValuesOf,
  changedPathsOf,
  listingOf,
  quietContextOf,
  silently,
  withoutTrace,
} from "../../src/eval/holdout-hidden.js";
import { hiddenEnvOf } from "../../src/eval/holdout-hidden-env.js";
import { holdoutSeamOf } from "../../src/eval/holdout-seam.js";
import { HIDDEN_CASES } from "../fixtures/cli/holdout/holdout-set.js";
import { hasOpenSsh, released, SUITE } from "./holdout-released.js";

const CANARY = "CANARY-5d1e77";

const visible = [
  { suite: SUITE, summary: { cases: 10, passHatK: 10 }, judges: [{ provider: "p", model: "m" }] },
] as unknown as readonly EvalRunReport[];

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

  it("closes the command's outputs", () => {
    const written: string[] = [];
    const open = {
      command: "gate run",
      values: { report: "r" },
      positionals: ["run"],
      json: false,
      io: {
        stdout: { write: (text: string) => written.push(text) },
        stderr: { write: (text: string) => written.push(text) },
        env: {},
        cwd: ".",
      },
      say: (line: string) => written.push(line),
      warn: (line: string) => written.push(line),
    };

    const quiet = quietContextOf(open);
    quiet.say("a");
    quiet.warn("b");
    quiet.io.stdout.write("c");
    quiet.io.stderr.write("d");

    expect(written).toEqual([]);
    expect(quiet.values).toEqual({});
    expect(quiet.command).toBe("eval run");
    expect(quiet.positionals).toEqual([]);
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

  it("silently closes the process's stdout and stderr for the work, and opens them again whatever it did", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await silently(async () => {
      process.stdout.write(CANARY);
      process.stderr.write(CANARY);
      return Promise.resolve();
    });
    await expect(
      silently(() => {
        throw new Error("x");
      }),
    ).rejects.toThrow("x");

    expect(out).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    // open again: a write reaches what was there before
    process.stdout.write("after");
    process.stderr.write("after");
    expect(out).toHaveBeenCalledWith("after");
    expect(err).toHaveBeenCalledWith("after");
    out.mockRestore();
    err.mockRestore();
  });
});

describe("the exporters and the recording are off for the hidden run", () => {
  const SET = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://x",
    OTEL_TRACES_EXPORTER: "otlp",
    LANGFUSE_SECRET_KEY: "s",
    LANGFUSE_PUBLIC_KEY: "p",
    LANGFUSE_BASE_URL: "http://l",
    AGBOSS_VCR_MODE: "record",
    AGBOSS_VCR_RECORD_IN_CI: "1",
    AGBOSS_SQLITE_PATH: "/x.sqlite",
    DD_TRACE_ENABLED: "true",
    SENTRY_DSN: "d",
    OPENAI_API_KEY: "kept",
    PATH: "/bin",
  };

  it("hiddenEnvOf drops what switches an exporter, a recording or a store path on, forces the rest off and keeps the keys the models need", () => {
    const env = hiddenEnvOf(SET, "/scratch");

    expect(env).toMatchObject({
      OPENAI_API_KEY: "kept",
      PATH: "/bin",
      OTEL_SDK_DISABLED: "true",
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
      AGBOSS_VCR_MODE: "replay",
      TMPDIR: "/scratch",
    });
    for (const name of [
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "LANGFUSE_SECRET_KEY",
      "LANGFUSE_PUBLIC_KEY",
      "LANGFUSE_BASE_URL",
      "AGBOSS_VCR_RECORD_IN_CI",
      "AGBOSS_SQLITE_PATH",
      "DD_TRACE_ENABLED",
      "SENTRY_DSN",
    ])
      expect(env, name).not.toHaveProperty(name);
  });

  it("the process's own environment is the hidden one during the work and is put back after it, even when the work throws", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, SET);
    let seen: NodeJS.ProcessEnv = {};
    try {
      await withoutTrace([], (scratch) => {
        seen = { ...process.env };
        expect(scratch).toBeTruthy();
        return Promise.resolve(1);
      });
      expect(process.env.LANGFUSE_SECRET_KEY).toBe("s");
      await expect(
        withoutTrace([], () => {
          throw new Error("x");
        }),
      ).rejects.toThrow("run-failed");
      expect(process.env.OTEL_TRACES_EXPORTER).toBe("otlp");
      expect(process.env.AGBOSS_VCR_MODE).toBe("record");
    } finally {
      for (const name of Object.keys(SET)) Reflect.deleteProperty(process.env, name);
      Object.assign(process.env, saved);
    }

    expect(seen).not.toHaveProperty("LANGFUSE_SECRET_KEY");
    expect(seen).not.toHaveProperty("DD_TRACE_ENABLED");
    expect(seen.OTEL_SDK_DISABLED).toBe("true");
    expect(seen.AGBOSS_VCR_MODE).toBe("replay");
    expect(seen.OPENAI_API_KEY).toBe("kept");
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

describe.skipIf(!hasOpenSsh)("the hidden run, end to end", () => {
  it("canary: the hidden cases are scored and a string in one of them is in no file, no output and no message", async () => {
    expect(HIDDEN_CASES.some((one) => JSON.stringify(one).includes(CANARY))).toBe(true);
    const { dir, context } = await released();
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    const said: string[] = [];
    const ctx = context(
      {},
      { LANGFUSE_SECRET_KEY: "s", OTEL_TRACES_EXPORTER: "otlp", AGBOSS_VCR_MODE: "record" },
    );
    const loud = {
      ...ctx,
      say: (line: string) => said.push(line),
      warn: (line: string) => said.push(line),
    };

    const failure = await holdoutSeamOf(hiddenRunner).run(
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
    stdout.mockRestore();
    stderr.mockRestore();
  });

  it("a hidden case the suite refuses fails the run closed with no text of the case", async () => {
    const { context } = await released();
    const refused = await hiddenRunner(context(), SUITE, [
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

    await expect(hiddenRunner(context(), "missing-eval-suite", [])).rejects.toThrow("run-failed");
  });
});

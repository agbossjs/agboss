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
  listingOf,
  quietContextOf,
  silently,
  withoutTrace,
} from "../../src/eval/holdout-hidden.js";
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
  it("a listing changes when a file is added, changed or removed, and is empty for no folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-listing-"));
    expect(listingOf(join(dir, "none"))).toEqual([]);
    const folder = join(dir, ".agboss");
    mkdirSync(folder);
    const empty = listingOf(folder);
    writeFileSync(join(folder, "a.json"), "{}");
    const one = listingOf(folder);
    writeFileSync(join(folder, "a.json"), "{ }");
    const changed = listingOf(folder);

    expect(empty).toEqual([]);
    expect(one).toHaveLength(1);
    expect(changed).not.toEqual(one);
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

describe("a run that leaves a file fails closed", () => {
  it("a file added, in either place, is refused; a run that leaves none gives its result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-trace-"));
    const [one, two] = [join(dir, "a"), join(dir, "b")];
    mkdirSync(one);

    await expect(withoutTrace([one, two], () => Promise.resolve(3))).resolves.toBe(3);
    await expect(
      withoutTrace([one, two], () => {
        writeFileSync(join(one, "trace.json"), "{}");
        return Promise.resolve(3);
      }),
    ).rejects.toThrow("left a file");
    await expect(
      withoutTrace([one, two], () => {
        mkdirSync(two);
        writeFileSync(join(two, "x"), "");
        return Promise.resolve(3);
      }),
    ).rejects.toThrow("left a file");
  });
});

describe.skipIf(!hasOpenSsh)("the hidden run, end to end", () => {
  it("canary: the hidden cases are scored and a string in one of them is in no file, no output and no message", async () => {
    expect(HIDDEN_CASES.some((one) => JSON.stringify(one).includes(CANARY))).toBe(true);
    const { dir, context } = await released();
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    const said: string[] = [];
    const ctx = context();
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

/**
 * #1461 — every way the running build can differ from its manifest, each in the words the operator reads: what the
 * registry, the files, the framework's version, the entry file and the profile say.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BuildCode } from "../../src/manifest/build-error.js";
import { problemsOf, profileProblemsOf } from "../../src/manifest/build-problems.js";
import type { ProfileManifest } from "../../src/manifest/manifest-types.js";
import { assembledHelp, builtDirectory } from "./fixture.js";
import { asFixture } from "../helpers/as-fixture.js";

const core = vi.hoisted(() => ({ version: undefined as string | undefined, fake: false }));
vi.mock("../../src/package-json.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/package-json.js")>();
  return {
    ...original,
    frameworkPackageJson: () =>
      core.fake ? { version: core.version } : original.frameworkPackageJson(),
  };
});

const profile = (parts: Partial<ProfileManifest> = {}): ProfileManifest => ({
  workflows: {},
  runtimeConfigHash: "runtime",
  models: {},
  prompts: {},
  ...parts,
});
const prompt = (renderedPromptDigest: string) => ({ renderedPromptDigest });
const model = (modelIdentityDigest: string, extra = "") =>
  asFixture<ProfileManifest["models"][string]>({ modelIdentityDigest, provider: extra });
const messages = (sealed: ProfileManifest | undefined, live: ProfileManifest) =>
  profileProblemsOf(sealed, live, "prod").map((one) => one.message);

describe("what differs between the sealed profile and the live one", () => {
  it("says the manifest holds no such profile", () => {
    expect(profileProblemsOf(undefined, profile(), "prod,economy")).toStrictEqual([
      { code: BuildCode.ProfileDiffers, message: 'the manifest holds no profile "prod,economy"' },
    ]);
  });

  it("finds nothing between two profiles that read the same", () => {
    const same = profile({
      workflows: { w: "v1" },
      models: { "w/agent:a": model("d1") },
      prompts: { "w/agent:a": prompt("p1") },
    });
    expect(
      profileProblemsOf(same, { ...same, models: { "w/agent:a": model("d1", "other") } }, "prod"),
    ).toEqual([]);
  });

  it("names each prompt that differs by its component and its slot, sorted, one that is on one side only too", () => {
    expect(
      messages(
        profile({
          prompts: {
            "w/router:r": prompt("1"),
            "w/agent:b": prompt("1"),
            "w/agent:gone": prompt("1"),
          },
        }),
        profile({
          prompts: {
            "w/router:r": prompt("2"),
            "w/agent:b": prompt("1"),
            "w/agent:new": prompt("1"),
          },
        }),
      ),
    ).toEqual([
      "the prompt of gone differs (w/agent:gone)",
      "the prompt of new differs (w/agent:new)",
      "the prompt of r differs (w/router:r)",
    ]);
  });

  it("names the component of a slot by what follows its last slash, and strips only a leading kind", () => {
    expect(
      messages(
        profile({
          prompts: { "a/b/agent:name": prompt("1"), "w/1x:other": prompt("1"), plain: prompt("1") },
        }),
        profile(),
      ),
    ).toEqual([
      "the prompt of name differs (a/b/agent:name)",
      "the prompt of plain differs (plain)",
      "the prompt of 1x:other differs (w/1x:other)",
    ]);
  });

  it("lists the slots in text order whichever side names them first", () => {
    expect(
      messages(profile({ prompts: { b: prompt("1") } }), profile({ prompts: { a: prompt("1") } })),
    ).toEqual(["the prompt of a differs (a)", "the prompt of b differs (b)"]);
  });

  it("names each model whose identity digest differs, and one on a single side", () => {
    expect(
      messages(
        profile({
          models: { "w/agent:a": model("1"), "w/judge:j": model("1"), "w/router:gone": model("1") },
        }),
        profile({
          models: { "w/agent:a": model("2"), "w/judge:j": model("1"), "w/router:new": model("1") },
        }),
      ),
    ).toEqual([
      "the model of w/agent:a differs",
      "the model of w/router:gone differs",
      "the model of w/router:new differs",
    ]);
  });

  it("names the workflows whose configuration differs, five at most and the count of the rest", () => {
    const sealed = (names: string[]) =>
      profile({ workflows: Object.fromEntries(names.map((name) => [name, "v1"])) });
    const live = (names: string[]) =>
      profile({ workflows: Object.fromEntries(names.map((name) => [name, "v2"])) });
    expect(messages(sealed(["a", "b"]), live(["a", "b"]))).toEqual([
      "the configuration of workflow a, b differs",
    ]);
    const five = ["a", "b", "c", "d", "e"];
    expect(messages(sealed(five), live(five))).toEqual([
      "the configuration of workflow a, b, c, d, e differs",
    ]);
    const six = [...five, "f"];
    expect(messages(sealed(six), live(six))).toEqual([
      "the configuration of workflow a, b, c, d, e and 1 more differs",
    ]);
    expect(messages(sealed([...six, "g", "h"]), live([...six, "g", "h"]))).toEqual([
      "the configuration of workflow a, b, c, d, e and 3 more differs",
    ]);
    expect(messages(sealed(["a"]), sealed(["a"]))).toEqual([]);
  });

  it("names the runtime configuration when its hash differs, and says nothing when it does not", () => {
    expect(messages(profile(), profile({ runtimeConfigHash: "other" }))).toEqual([
      "the runtime configuration (limits, providers, budgets, storage) differs",
    ]);
    expect(messages(profile(), profile())).toEqual([]);
  });

  it("lists prompts, models, workflows and the runtime configuration in that order, each as a profile difference", () => {
    const problems = profileProblemsOf(
      profile({ prompts: { x: prompt("1") }, models: { y: model("1") }, workflows: { z: "1" } }),
      profile({
        prompts: { x: prompt("2") },
        models: { y: model("2") },
        workflows: { z: "2" },
        runtimeConfigHash: "other",
      }),
      "prod",
    );
    expect(problems.map((one) => one.code)).toEqual(Array(4).fill(BuildCode.ProfileDiffers));
    expect(problems.map((one) => one.message.split(" ").slice(0, 3).join(" "))).toEqual([
      "the prompt of",
      "the model of",
      "the configuration of",
      "the runtime configuration",
    ]);
  });
});

/** A built directory, the surroundings of a start in it and the problems of that start. */
async function started(
  options: { attest?: boolean } = {},
  overrides: {
    env?: (pin: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    entry?: (directory: string) => string | undefined;
    cwd?: (directory: string) => string;
  } = {},
) {
  const assembled = await assembledHelp();
  const built = await builtDirectory(assembled, options);
  const cwd = overrides.cwd?.(built.directory) ?? built.directory;
  const problems = (key = "dev") =>
    problemsOf(
      built.manifest,
      built.directory,
      {
        assembled,
        env: overrides.env?.(built.pin) ?? built.pin,
        entry:
          overrides.entry === undefined
            ? path.join(built.directory, "dist", "main.js")
            : overrides.entry(built.directory),
        cwd,
      },
      key,
    );
  return { built, problems };
}

describe("a build that is what the manifest says", () => {
  it("has no problem", async () => {
    expect(await (await started()).problems()).toEqual([]);
  });
});

describe("the registry", () => {
  it("is missing where nothing names it and no copy is found", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "agboss-empty-"));
    const { built, problems } = await started({}, { env: () => ({}), cwd: () => empty });
    await rm(path.join(built.directory, "signers.jsonl"));
    expect(await problems()).toStrictEqual([
      {
        code: BuildCode.RegistryMissing,
        message:
          "no signers.jsonl: with AGBOSS_SIGNERS_ROOT set, AGBOSS_SIGNERS_PATH names the operator's copy",
      },
    ]);
  });

  it("is the build's own copy, or the working directory's, where the root is not pinned", async () => {
    const own = await started({}, { env: () => ({}) });
    expect(await own.problems()).toEqual([]);

    const elsewhere = await mkdtemp(path.join(tmpdir(), "agboss-cwd-"));
    const inCwd = await started({}, { env: () => ({}), cwd: () => elsewhere });
    await writeFile(path.join(elsewhere, "signers.jsonl"), inCwd.built.registryText);
    await rm(path.join(inCwd.built.directory, "signers.jsonl"));
    expect(await inCwd.problems()).toEqual([]);
  });

  it("is the operator's path where it is named, read against the working directory, and an empty name names none", async () => {
    const relative = await started(
      {},
      { env: (pin) => ({ ...pin, AGBOSS_SIGNERS_PATH: "signers.jsonl" }) },
    );
    expect(await relative.problems()).toEqual([]);
    const blank = await started({}, { env: () => ({ AGBOSS_SIGNERS_PATH: "" }) });
    expect(await blank.problems()).toEqual([]);
    const blankRoot = await started(
      {},
      { env: () => ({ AGBOSS_SIGNERS_ROOT: "", AGBOSS_SIGNERS_CHECKPOINT: "" }) },
    );
    expect(await blankRoot.problems()).toEqual([]);
  });

  it("is read from nowhere else where the root is pinned", async () => {
    const { problems } = await started(
      {},
      { env: (pin) => ({ AGBOSS_SIGNERS_ROOT: pin.AGBOSS_SIGNERS_ROOT }) },
    );
    expect((await problems()).map((one) => one.code)).toEqual([BuildCode.RegistryMissing]);
  });

  it("is refused for a pinned root with no checkpoint, in these words", async () => {
    const { problems } = await started(
      {},
      {
        env: (pin) => {
          const { AGBOSS_SIGNERS_CHECKPOINT: _checkpoint, ...rest } = pin;
          return rest;
        },
      },
    );
    expect(await problems()).toStrictEqual([
      {
        code: BuildCode.RegistryInvalid,
        message:
          "AGBOSS_SIGNERS_ROOT is set without AGBOSS_SIGNERS_CHECKPOINT: a rolled-back registry cannot be told",
      },
    ]);
  });

  it("is refused when it does not verify, with what it says, up to five and the count of the rest", async () => {
    const { problems } = await started(
      {},
      { env: (pin) => ({ ...pin, AGBOSS_SIGNERS_CHECKPOINT: `99:${"0".repeat(64)}` }) },
    );
    expect(await problems()).toStrictEqual([
      {
        code: BuildCode.RegistryInvalid,
        message:
          "signers.jsonl does not verify ([signers.rollback] the registry ends at sequence 1, below the pinned minimum 99)",
      },
    ]);
  });

  it("is checked against the head and the root the operator pinned", async () => {
    const { problems } = await started(
      {},
      { env: (pin) => ({ ...pin, AGBOSS_SIGNERS_CHECKPOINT: `1:${"0".repeat(64)}` }) },
    );
    expect((await problems()).map((one) => one.message)).toEqual([
      "signers.jsonl does not verify ([signers.rollback] the record at the pinned sequence 1 is not the pinned head (AGBOSS_SIGNERS_CHECKPOINT): the registry is a fork of the pinned one)",
    ]);
  });
});

describe("the files and the framework's version", () => {
  it("name what was modified, what is missing and what is unexpected, each list in its words", async () => {
    const { built, problems } = await started();
    await writeFile(path.join(built.directory, "dist", "main.js"), "export const main = 2;\n");
    await writeFile(path.join(built.directory, "dist", "extra.js"), "1");
    expect((await problems()).filter((one) => one.code === BuildCode.FilesDiffer)).toStrictEqual([
      {
        code: BuildCode.FilesDiffer,
        message: "modified dist/main.js; unexpected dist/extra.js",
      },
    ]);
    await rm(path.join(built.directory, "dist", "main.js"));
    const files = (await problems()).filter((one) => one.code === BuildCode.FilesDiffer);
    expect(files.map((one) => one.message)).toEqual([
      "missing dist/main.js; unexpected dist/extra.js",
    ]);
  });

  it("name the framework's version when the build was attested with another", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    const manifest = { ...built.manifest, coreVersion: "0.0.1" };
    const all = await problemsOf(
      manifest,
      built.directory,
      {
        assembled,
        env: built.pin,
        entry: path.join(built.directory, "dist", "main.js"),
        cwd: built.directory,
      },
      "dev",
    );
    const version = all.filter((one) => one.code === BuildCode.CoreVersion);
    expect(version).toHaveLength(1);
    expect(version[0]?.message).toMatch(
      /^@agboss\/core is \S+, the build was attested with 0\.0\.1$/,
    );
  });

  it("do not name a version of a framework that has none", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    core.fake = true;
    try {
      core.version = undefined;
      const surroundings = {
        assembled,
        env: built.pin,
        entry: path.join(built.directory, "dist", "main.js"),
        cwd: built.directory,
      };
      const all = await problemsOf(built.manifest, built.directory, surroundings, "dev");
      expect(all.map((one) => one.code)).not.toContain(BuildCode.CoreVersion);
      core.version = "9.9.9";
      const other = await problemsOf(built.manifest, built.directory, surroundings, "dev");
      expect(other.find((one) => one.code === BuildCode.CoreVersion)?.message).toBe(
        `@agboss/core is 9.9.9, the build was attested with ${built.manifest.coreVersion}`,
      );
    } finally {
      core.fake = false;
    }
  });
});

describe("the entry file", () => {
  const entryProblems = async (entry: (directory: string) => string | undefined) =>
    (await (await started({}, { entry })).problems()).filter(
      (one) => one.code === BuildCode.EntryNotInBuild,
    );

  it("is unknown when the program names none", async () => {
    expect(await entryProblems(() => undefined)).toStrictEqual([
      { code: BuildCode.EntryNotInBuild, message: "the program's entry file is unknown" },
    ]);
  });

  it("cannot be resolved when there is no such file", async () => {
    expect(
      await entryProblems((directory) => path.join(directory, "dist", "none.js")),
    ).toStrictEqual([
      {
        code: BuildCode.EntryNotInBuild,
        message: "the program's entry file cannot be resolved",
      },
    ]);
  });

  it("is outside the attested directory when it is its root, or another program", async () => {
    const outside = "the program's entry file is outside the attested build's directory";
    expect((await entryProblems((directory) => directory)).map((one) => one.message)).toEqual([
      outside,
    ]);
    const other = path.join(await mkdtemp(path.join(tmpdir(), "agboss-other-")), "main.js");
    await writeFile(other, "export {};");
    expect((await entryProblems(() => other)).map((one) => one.message)).toEqual([outside]);
    const sibling = path.join(await mkdtemp(path.join(tmpdir(), "agboss-sib-")), "x.js");
    await writeFile(sibling, "1");
    expect((await entryProblems(() => sibling)).map((one) => one.message)).toEqual([outside]);
  });

  it("is not one of the build's files when the build does not list it, named by its relative path", async () => {
    const { built, problems } = await started(
      {},
      { entry: (directory) => path.join(directory, "dist", "sub", "unlisted.js") },
    );
    await mkdir(path.join(built.directory, "dist", "sub"));
    await writeFile(path.join(built.directory, "dist", "sub", "unlisted.js"), "1");
    const entry = (await problems()).filter((one) => one.code === BuildCode.EntryNotInBuild);
    expect(entry).toStrictEqual([
      {
        code: BuildCode.EntryNotInBuild,
        message: "the program's entry file dist/sub/unlisted.js is not one of the build's files",
      },
    ]);
  });
});

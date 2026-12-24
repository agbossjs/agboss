/** #1625 (the spec's answer on --fuzz with a test): which workflows are proved with no test, and what their process is given. */
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { proofJobsOf } from "../../src/test/direct-proofs.js";
import { permissionsOf, sealedEnvOf } from "../../src/test/proof-process.js";
import { freshRoot, removeRoots } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const workflow = (name: string) => ({
  name: `${name}-workflow`,
  className: `${name}Workflow`,
  decorator: "Workflow",
  file: `${name}.ts`,
});
const target = (name: string) => ({
  name: `${name}-workflow`,
  className: `${name}Workflow`,
  file: `${name}.ts`,
});
const run = [{ violations: [] }];
const none = { fuzz: [], chaos: [] };
const both = { fuzz: true, chaos: true };

describe("the workflows proved with no test", () => {
  it("one no test covers gets every proof asked for, whatever the suites proved", () => {
    const targets = { filters: [], untested: [workflow("pay")], tested: [] };

    expect(proofJobsOf(both, targets, none)).toEqual([{ targets: [target("pay")], ...both }]);
    expect(proofJobsOf({ fuzz: true, chaos: false }, targets, { fuzz: run, chaos: [] })).toEqual([
      { targets: [target("pay")], fuzz: true, chaos: false },
    ]);
  });

  it("a tested one gets the proofs its tests did not make, and no other", () => {
    const targets = { filters: ["pay.test.ts"], untested: [], tested: [workflow("pay")] };

    expect(proofJobsOf(both, targets, { fuzz: run, chaos: [] })).toEqual([
      { targets: [target("pay")], fuzz: false, chaos: true },
    ]);
    expect(proofJobsOf(both, targets, { fuzz: run, chaos: run })).toEqual([]);
  });

  it("a tested and an untested one are two jobs", () => {
    const targets = {
      filters: ["pay.test.ts"],
      untested: [workflow("look")],
      tested: [workflow("pay")],
    };

    expect(proofJobsOf(both, targets, { fuzz: [], chaos: run })).toEqual([
      { targets: [target("look")], ...both },
      { targets: [target("pay")], fuzz: true, chaos: false },
    ]);
  });

  it("no target is every workflow; a file alone is none; no flag is nothing", () => {
    const all = { filters: [], untested: [], tested: [] };

    expect(proofJobsOf(both, all, none)).toEqual([{ targets: "every", ...both }]);
    expect(proofJobsOf(both, { ...all, filters: ["a.test.ts"] }, none)).toEqual([]);
    expect(proofJobsOf({ fuzz: false, chaos: false }, all, none)).toEqual([]);
  });
});

describe("what the process of a proof is given", () => {
  it("the harmless variables by name, in any case, and folders of its own; nothing else", () => {
    const dir = freshRoot("sealed-env");

    const env = sealedEnvOf(
      {
        Path: "/bin",
        LC_ALL: "C",
        TZ: "Etc/UTC",
        HOME: "/home/person",
        TMPDIR: "/tmp",
        NODE_OPTIONS: "--require ./evil.cjs",
        DATABASE_URL: "postgres://production",
        ALC_KEY: "x",
      },
      dir,
    );

    const home = join(dir, "home");
    const temporary = join(dir, "tmp");
    expect(env).toEqual({
      Path: "/bin",
      LC_ALL: "C",
      TZ: "Etc/UTC",
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      XDG_CONFIG_HOME: home,
      TMPDIR: temporary,
      TEMP: temporary,
      TMP: temporary,
      NODE_ENV: "test",
    });
    expect([existsSync(home), existsSync(temporary)]).toEqual([true, true]);
  });

  it("Node's permission model: writes in the folder alone, as named and as it is, and no addon", () => {
    const root = freshRoot("sealed-args");
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));

    expect(permissionsOf(join(root, "link"))).toEqual([
      "--permission",
      "--allow-fs-read=*",
      `--allow-fs-write=${root}/link/`,
      `--allow-fs-write=${realpathSync(root)}/real/`,
      "--allow-child-process",
      "--allow-worker",
      "--disable-warning=SecurityWarning",
    ]);
  });
});

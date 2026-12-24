/** #1625 (the spec's answer on --fuzz with a test): which workflows are proved with no test, and what their process is given. */
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { proofJobOf } from "../../src/test/direct-proofs.js";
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
/** What a suite of the toolkit tells of the workflows it proved. */
const run = (...names: readonly string[]) => [
  { workflows: names.map((name) => `${name}-workflow`), violations: [] },
];
const none = { fuzz: [], chaos: [] };
const both = { fuzz: true, chaos: true };

describe("the workflows proved with no test", () => {
  it("one no test covers gets every proof asked for", () => {
    const targets = { filters: [], untested: [workflow("pay")], tested: [] };

    expect(proofJobOf(both, targets, none)).toEqual({
      targets: [target("pay")],
      ...both,
      proved: none,
    });
    expect(proofJobOf({ fuzz: true, chaos: false }, targets, none)).toMatchObject({
      fuzz: true,
      chaos: false,
    });
  });

  it("proves a workflow whose suite's recovery met no seam: the direct proof tells whether it has one (R1)", () => {
    const targets = { filters: ["pay.test.ts"], untested: [], tested: [workflow("pay")] };
    const empty = { workflows: ["pay-workflow"], seams: 0, violations: [], nothingToVerify: true };

    const job = proofJobOf({ fuzz: false, chaos: true }, targets, { fuzz: [], chaos: [empty] });

    expect(job).toMatchObject({ targets: [target("pay")], proved: { chaos: [] } });
  });

  it("a tested one gets the proofs its tests did not make, and no other", () => {
    const targets = { filters: ["pay.test.ts"], untested: [], tested: [workflow("pay")] };

    expect(proofJobOf(both, targets, { fuzz: run("pay"), chaos: [] })).toEqual({
      targets: [target("pay")],
      fuzz: false,
      chaos: true,
      proved: { fuzz: ["pay-workflow"], chaos: [] },
    });
    expect(proofJobOf(both, targets, { fuzz: run("pay"), chaos: run("pay") })).toBeUndefined();
  });

  it("a suite answers for the workflows it names alone", () => {
    const targets = {
      filters: ["pay.test.ts"],
      untested: [workflow("look")],
      tested: [workflow("pay")],
    };
    const proofsLeft = (suites: Parameters<typeof proofJobOf>[2]) => {
      const { fuzz, chaos } = proofJobOf(both, targets, suites) ?? { fuzz: false, chaos: false };
      return { fuzz, chaos };
    };

    expect(proofsLeft({ fuzz: run("spare"), chaos: run("pay") })).toEqual(both);
    expect(proofsLeft({ fuzz: run("pay", "look"), chaos: run("pay") })).toEqual({
      fuzz: false,
      chaos: true,
    });
    expect(
      proofsLeft({ fuzz: [...run("pay"), ...run("look")], chaos: run("look", "pay") }),
    ).toEqual({ fuzz: false, chaos: false });
    // a run that names none answers for none
    expect(
      proofsLeft({ fuzz: [{ violations: [] }], chaos: [{ workflows: "pay-workflow" }] }),
    ).toEqual(both);
  });

  it("no target is every workflow, but those the suites proved; a file alone is none; no flag is nothing", () => {
    const all = { filters: [], untested: [], tested: [] };

    expect(proofJobOf(both, all, { fuzz: run("pay"), chaos: [] })).toEqual({
      targets: "every",
      ...both,
      proved: { fuzz: ["pay-workflow"], chaos: [] },
    });
    expect(proofJobOf(both, { ...all, filters: ["a.test.ts"] }, none)).toBeUndefined();
    expect(proofJobOf({ fuzz: false, chaos: false }, all, none)).toBeUndefined();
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

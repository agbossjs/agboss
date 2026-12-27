/**
 * Direct behavior tests for `runOf` (`src/deploy/deploy-command.ts`): shells, wrappers, package managers,
 * environment assignments, migration scripts, redirections, variables, quoting, and undecided scripts.
 */
import { describe, expect, it } from "vitest";
import { runOf } from "../../src/deploy/deploy-command.js";
import { jsonOf, yamlOf } from "../../src/deploy/yaml-emit.js";
import { readManifests } from "../../src/deploy/manifest-read.js";

describe("runOf: wrappers, assignments, and shells", () => {
  it("recognizes every shell, wrapper, and package manager runner", () => {
    for (const shell of ["sh", "bash", "ash", "dash", "zsh"]) {
      expect(runOf([shell, "-c", "agboss db migrate"]), shell).toEqual({ kind: "migration" });
    }
    for (const wrapper of [
      "tini",
      "dumb-init",
      "docker-init",
      "exec",
      "env",
      "npx",
      "bunx",
      "node",
    ]) {
      expect(runOf([wrapper, "agboss", "db", "migrate"]), wrapper).toEqual({ kind: "migration" });
    }
    for (const [manager, sub] of [
      ["npm", "exec"],
      ["pnpm", "dlx"],
      ["yarn", "exec"],
      ["bun", "x"],
    ] as const) {
      expect(runOf([manager, sub, "agboss", "db", "migrate"]), `${manager} ${sub}`).toEqual({
        kind: "migration",
      });
    }
    expect(runOf(["npx", "--package", "@agboss/cli", "agboss", "db", "migrate"])).toEqual({
      kind: "migration",
    });
    expect(runOf(["npx", "-p", "@agboss/cli@1.0.0", "agboss", "db", "migrate"])).toEqual({
      kind: "migration",
    });
    // wrapper with no wrapped program stays a process and never loops
    expect(runOf(["tini"])).toEqual({ kind: "process", words: ["tini"], migratesFirst: false });
    expect(runOf(["npx", "-y"])).toEqual({
      kind: "process",
      words: ["npx", "-y"],
      migratesFirst: false,
    });
    expect(runOf(["npx", "--package"])).toEqual({
      kind: "process",
      words: ["npx", "--package"],
      migratesFirst: false,
    });
  });

  it("handles environment assignments strictly at word start", () => {
    expect(runOf(["FOO=bar", "agboss", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["_X1=val", "agboss", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["sh", "-c", "FOO=1"])).toEqual({
      kind: "process",
      words: ["FOO=1"],
      migratesFirst: false,
    });
    // non-identifier prefixes or missing identifier chars are not assignments
    expect(runOf(["1FOO=bar", "agboss", "db", "migrate"]).kind).toBe("process");
    expect(runOf(["foo-bar=1", "agboss", "db", "migrate"]).kind).toBe("process");
    expect(runOf(["a=1", "agboss", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["a=1", "node", "app.js"]).kind).toBe("process");
    expect(runOf(["AB=1", "agboss", "db", "migrate"]).kind).toBe("migration");
    expect(runOf(["A!=1", "agboss", "db", "migrate"]).kind).toBe("process");
    expect(runOf(["foo/BAR=1", "agboss", "db", "migrate"]).kind).toBe("process");
  });

  it("recognizes migration scripts, CLI packages, JS extensions, and store CLIs", () => {
    expect(runOf(["npm", "run", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["npm", "run", "db:migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["npm", "run", "--silent", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["bun", "run", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["npm", "run", "x-", "migrate"]).kind).toBe("process");
    expect(runOf(["npm", "run", "migrate:all"]).kind).toBe("process");
    expect(runOf(["npm", "run", "pre/migrate"]).kind).toBe("process");
    expect(runOf(["npm", "run"]).kind).toBe("process");
    expect(runOf(["npx", "@agboss/cli", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["npx", "@agboss/cli@0.1.3", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["npx", "x@agboss/cli", "db", "migrate"]).kind).toBe("process");
    expect(runOf(["npx", "@agboss/cli-extra", "db", "migrate"]).kind).toBe("process");
    expect(runOf(["/usr/bin/agboss.js", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["/usr/bin/agboss.mjs", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["/usr/bin/agboss.cjs", "db", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["/usr/bin/agboss.js.bak", "db", "migrate"]).kind).toBe("process");
    expect(runOf(["/usr/bin/agbossXjs", "db", "migrate"]).kind).toBe("process");
    expect(runOf(["agboss", "db", "status"]).kind).toBe("process");
    expect(runOf(["agboss", "other", "migrate"]).kind).toBe("process");
    expect(runOf(["agboss", "db"]).kind).toBe("process");
    expect(runOf(["agboss-postgres", "migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["agboss-pg.jsbar", "migrate"]).kind).toBe("process");
    expect(runOf(["agboss-postgres", "check"]).kind).toBe("process");
    expect(runOf(["xagboss-postgres", "migrate"]).kind).toBe("process");
    expect(runOf(["agboss-postgres1", "migrate"]).kind).toBe("process");
    expect(runOf(["agboss", "migrate"]).kind).toBe("process");
    expect(runOf(["node", "app.js"])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: false,
    });
  });

  it("ignores preparation steps and distinguishes single process, migration, nothing, and multiple programs", () => {
    for (const prep of [
      "cd /app",
      "chmod +x run",
      "chown app run",
      "echo starting",
      "export A=1",
      "mkdir -p /tmp/x",
      "set -e",
      "sleep 1",
      "true",
      "umask 022",
    ]) {
      expect(runOf(["sh", "-c", `${prep} && node app.js`]), prep).toEqual({
        kind: "process",
        words: ["node", "app.js"],
        migratesFirst: false,
      });
    }
    expect(runOf(["sh", "-c", "set -e ; echo hi"])).toEqual({
      kind: "undecided",
      why: "its shell script starts nothing",
    });
    expect(runOf(["sh", "-c", "node a.js && node b.js"])).toEqual({
      kind: "undecided",
      why: "its shell script runs 2 programs",
    });
    expect(runOf(["sh", "-c", "agboss db migrate && node app.js"])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: true,
    });
    expect(runOf(["sh", "-c", "node app.js   "])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-c", "agboss db migrate\nnode app.js"])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: true,
    });
    expect(runOf(["sh", "-c", "agboss db migrate   \n   node app.js"])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: true,
    });
    expect(runOf(["sh", "-c", ";; node app.js ;;"])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-c", 'node "main.js"'])).toEqual({
      kind: "process",
      words: ["node", "main.js"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-c", "node ''"])).toEqual({
      kind: "process",
      words: ["node", ""],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-c", "agboss db migrate && node app.js >&2"])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: true,
    });
    expect(runOf(["sh", "-c", "node app.js 2>&1; echo ok"])).toEqual({
      kind: "process",
      words: ["node", "app.js"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-c", "node app.js a>&2"])).toEqual({
      kind: "process",
      words: ["node", "app.js", "a"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-c", "node app.js 2>&2x"])).toEqual({
      kind: "undecided",
      why: "its shell script expands, groups or redirects something",
    });
    expect(runOf(["sh", "-c", "$CMD"])).toEqual({
      kind: "undecided",
      why: "its shell script expands, groups or redirects something",
    });
    expect(runOf(["sh", "-c", "agboss db migrate && $CMD"])).toEqual({
      kind: "undecided",
      why: "its shell script expands, groups or redirects something",
    });
    expect(runOf(["sh", "-c", "FOO=1 && agboss db migrate"])).toEqual({
      kind: "process",
      words: ["FOO=1"],
      migratesFirst: true,
    });
    expect(runOf(["sh", "-c", "node app.js $(date)"])).toEqual({
      kind: "undecided",
      why: "its shell script expands, groups or redirects something",
    });
  });

  it("reads inline shell flags strictly before the script", () => {
    expect(runOf(["sh", "-e", "-c", "agboss db migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["sh", "-ec", "agboss db migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["sh", "-ce", "agboss db migrate"])).toEqual({ kind: "migration" });
    expect(runOf(["sh", "-c"])).toEqual({
      kind: "process",
      words: ["sh", "-c"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "script.sh", "-c"])).toEqual({
      kind: "process",
      words: ["sh", "script.sh", "-c"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-e", "script.sh"])).toEqual({
      kind: "process",
      words: ["sh", "-e", "script.sh"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "x-c", "agboss db migrate"]).kind).toBe("process");
    expect(runOf(["sh", "-c1", "agboss db migrate"]).kind).toBe("process");
    expect(runOf(["sh", "-x-c", "agboss db migrate"]).kind).toBe("process");
    expect(runOf(["node", "-c", "agboss db migrate"]).kind).toBe("process");
    expect(runOf(["mytool", "-c", "agboss db migrate"])).toEqual({
      kind: "process",
      words: ["mytool", "-c", "agboss db migrate"],
      migratesFirst: false,
    });
    expect(runOf(["sh", "-c", "agboss db migrate", "arg"]).kind).toBe("migration");
  });
});

describe("yamlOf, jsonOf, and readManifests core schema", () => {
  it("emits scalar list items, empty maps/lists, nested maps, and valid JSON", () => {
    expect(yamlOf(["a", 1, true, null, {}, []])).toBe("- a\n- 1\n- true\n- null\n- {}\n- []\n");
    expect(yamlOf([{ a: 1, b: undefined }, { empty: undefined }])).toBe("- a: 1\n- {}\n");
    expect(yamlOf("hello world")).toBe('"hello world"\n');
    expect(yamlOf(42)).toBe("42\n");
    expect(yamlOf(true)).toBe("true\n");
    expect(yamlOf(null)).toBe("null\n");
    expect(yamlOf(Number.NaN)).toBe("NaN\n");
    expect(yamlOf(Number.NEGATIVE_INFINITY)).toBe("-Infinity\n");
    expect(yamlOf([{ x: 1 }, ["nested"]])).toBe("- x: 1\n- - nested\n");
    expect(jsonOf({ a: 1 })).toBe('{\n  "a": 1\n}\n');
  });

  it("reads manifests with YAML 1.2 core schema (yes stays a string, octal 0o10 is 8)", () => {
    const read = readManifests("flag: yes\noctal: 0o10\n");
    expect(read.problem).toBeUndefined();
    expect(read.documents).toEqual([{ flag: "yes", octal: 8 }]);
  });
});

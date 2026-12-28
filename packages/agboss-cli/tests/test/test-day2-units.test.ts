/**
 * In-process unit tests closing survivor gaps in `src/test/` (#1625, shard `cli-day2`).
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { moduleEntryOf } from "../../src/test/child-entry.js";
import { proofJobOf, UNMOCKED } from "../../src/test/direct-proofs.js";
import { failuresOf, refusalOf } from "../../src/test/proof-failures.js";
import { sealedEnvOf } from "../../src/test/proof-process.js";
import { endOf, rethrowStop, runChild } from "../../src/test/run-child.js";
import { tellPermissions } from "../../src/test/seal-permissions.js";
import { closeSqlite } from "../../src/test/seal-sqlite.js";
import { addressOf, sealProcess } from "../../src/test/seal.js";
import { refusalIn, SealedError, type Surface } from "../../src/test/sealed-error.js";
import { PROFILE_VARIABLE, summariesOf, unverifiedOf } from "../../src/test/summaries.js";
import { resolveTargets } from "../../src/test/targets.js";
import { fixture as cliFixture } from "../cli/agboss.js";
import { freshRoot, removeRoots, TSCONFIG, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

describe("child-entry: replaces only the trailing .js extension", () => {
  it("keeps intermediate .js segments intact", () => {
    const entry = moduleEntryOf(pathToFileURL("/tmp/pkg.js.dir/prove-child.js"), () => false);
    expect(entry.at(-1)).toBe("/tmp/pkg.js.dir/prove-child.ts");
  });
});

describe("direct-proofs: profile isolation and UNMOCKED message", () => {
  it("does not reuse suite proofs when a profile is explicitly requested", () => {
    const wf = {
      name: "pay-workflow",
      className: "PayWorkflow",
      decorator: "Workflow",
      file: "pay.ts",
    };
    const targets = { filters: ["pay.test.ts"], untested: [], tested: [wf] };
    const suites = { fuzz: [{ workflows: ["pay-workflow"], violations: [] }], chaos: [] };
    expect(proofJobOf({ fuzz: true, chaos: false, profile: "staging" }, targets, suites)).toEqual({
      targets: [{ name: "pay-workflow", className: "PayWorkflow", file: "pay.ts" }],
      fuzz: true,
      chaos: false,
      proved: { fuzz: [], chaos: [] },
    });
    expect(UNMOCKED).toBe(
      "--chaos with no test runs the actions' own code, unmocked, in a sealed process: in-memory stores, no network, no other process, files written in a temporary folder only",
    );
  });
});

describe("proof-failures: refusalOf hint, non-Error code, and config.environment advice", () => {
  it("reports sealed refusal with hint and only appends unrelated thrown message", () => {
    const first = new SealedError("connect to db:1");
    const second = new SealedError("spawn psql");
    const res = refusalOf(new Error(`failed after ${first.message}`), [first, second]);
    expect(res).toEqual({
      kind: "gate",
      code: "proof.sealed",
      message: `${first.message}; ${second.message}`,
      advice: {
        hint: "do it in onStart or on the first call, not while the module loads; or write a test of the workflow",
      },
    });
  });

  it("ignores code on non-Error values, drops non-string codes, and adds config.environment advice", () => {
    const plain = { code: "config.environment", message: "nope" };
    expect(failuresOf({ file: "a.ts", name: "wf" }, "fuzz", [], { error: plain })).toEqual([
      { file: "a.ts", test: "wf --fuzz", message: "[object Object]" },
    ]);

    const numCode = Object.assign(new Error("bad"), { code: 42 });
    expect(failuresOf({ file: "a.ts", name: "wf" }, "fuzz", [], { error: numCode })).toEqual([
      { file: "a.ts", test: "wf --fuzz", message: "bad" },
    ]);

    const envErr = Object.assign(new Error("missing X"), { code: "config.environment" });
    expect(failuresOf({ file: "a.ts", name: "wf" }, "fuzz", [], { error: envErr })).toEqual([
      {
        file: "a.ts",
        test: "wf --fuzz",
        code: "config.environment",
        message:
          "missing X — a proof with no test does not see the shell's variables: set this one with configureEnv in the project's test profile",
      },
    ]);
  });
});

describe("proof-process: passes every HARMLESS env var", () => {
  it("keeps all harmless variables in sealedEnvOf", () => {
    const dir = freshRoot("sealed-all-harmless");
    const env: NodeJS.ProcessEnv = {
      PATHEXT: ".EXE",
      SYSTEMROOT: "C:\\Windows",
      WINDIR: "C:\\Windows",
      LANG: "en_US.UTF-8",
      LANGUAGE: "en",
      TERM: "xterm",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      CI: "true",
      SECRET: "nope",
    };
    const out = sealedEnvOf(env, dir);
    for (const key of [
      "PATHEXT",
      "SYSTEMROOT",
      "WINDIR",
      "LANG",
      "LANGUAGE",
      "TERM",
      "NO_COLOR",
      "FORCE_COLOR",
      "CI",
    ])
      expect(out[key]).toBe(env[key]);
    expect(out.SECRET).toBeUndefined();
  });
});

describe("summaries: PROFILE_VARIABLE, unverifiedOf, and unreadable error details", () => {
  it("exposes PROFILE_VARIABLE and reports exact unreadable error fields", () => {
    expect(PROFILE_VARIABLE).toBe("AGBOSS_TEST_PROFILE");
    try {
      summariesOf("{bad");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect(error).toMatchObject({
        kind: "gate",
        code: "tests.failed",
        message: "a fuzz or chaos summary of the tests is not JSON",
        advice: { hint: "the suites write them with recordTestSummary of @agboss/core/testing" },
      });
    }
  });

  it("unverifiedOf returns deduplicated workflows without a verifying run", () => {
    expect(
      unverifiedOf([
        { workflows: ["wf-a", "wf-b", "wf-a"], seams: 1, violations: [] },
        { workflows: ["wf-b"], seams: 0, violations: [], nothingToVerify: true },
        { workflows: ["wf-c"], seams: 0, violations: [], nothingToVerify: true },
      ]),
    ).toEqual(["wf-c"]);
  });
});

describe("targets: default isProving and tested workflow filtering", () => {
  it("throws test.missing by default (isProving=false) for untested workflows", () => {
    const root = cliFixture("cli/prove");
    const app = () => join(root, "pay.application.ts");
    expect(() => resolveTargets(root, root, ["pay-workflow"], app)).toThrowError(
      expect.objectContaining({ code: "test.missing" }),
    );
  });

  it("populates tested with covered workflows only, excluding agents and untested workflows", () => {
    const root = freshRoot("targets-tested");
    writeFiles(root, {
      "package.json": "{}",
      "tsconfig.json": TSCONFIG,
      "src/app.ts": [
        'import { Application } from "@agboss/core";',
        'import { PayAgent } from "./pay.agent.js";',
        'import { PayWorkflow } from "./pay.workflow.js";',
        'import { UntestedWorkflow } from "./untested.workflow.js";',
        "@Application({ agents: [PayAgent], workflows: [PayWorkflow, UntestedWorkflow] })",
        "export class App {}",
      ].join("\n"),
      "src/pay.agent.ts":
        'import { Agent } from "@agboss/core";\n@Agent({ name: "pay-agent", description: "x" })\nexport class PayAgent {}\n',
      "src/pay.workflow.ts":
        'import { Workflow } from "@agboss/core";\n@Workflow({ name: "pay-workflow", version: "1", flow: [] })\nexport class PayWorkflow {}\n',
      "src/untested.workflow.ts":
        'import { Workflow } from "@agboss/core";\n@Workflow({ name: "untested-workflow", version: "1", flow: [] })\nexport class UntestedWorkflow {}\n',
      "tests/pay.test.ts":
        'import { PayAgent } from "../src/pay.agent.js";\nimport { PayWorkflow } from "../src/pay.workflow.js";\nimport { expect, it } from "vitest";\nit("t", () => { expect(PayAgent).toBeDefined(); expect(PayWorkflow).toBeDefined(); });\n',
    });
    const app = () => join(root, "src/app.ts");
    const resolved = resolveTargets(
      root,
      root,
      ["pay-workflow", "pay-agent", "untested-workflow", "tests/pay.test.ts"],
      app,
      true,
    );
    expect(resolved.untested.map((t) => t.name)).toEqual(["untested-workflow"]);
    expect(resolved.tested.map((t) => t.name)).toEqual(["pay-workflow"]);
    expect(resolved.filters).toEqual(["tests/pay.test.ts"]);
  });
});

describe("sealed-error, seal-permissions, seal-sqlite, and seal", () => {
  it("refusalIn handles empty/missing resource and permission, and walks beyond default errorChainOf limit", () => {
    const noResource = Object.assign(new Error("denied"), {
      code: "ERR_ACCESS_DENIED",
      permission: "FileSystemWrite",
      resource: "",
    });
    expect(refusalIn(noResource)?.attempt).toBe("use what needs a permission (FileSystemWrite)");

    const undefResource = Object.assign(new Error("denied"), {
      code: "ERR_ACCESS_DENIED",
      permission: "FileSystemWrite",
    });
    expect(refusalIn(undefResource)?.attempt).toBe("use what needs a permission (FileSystemWrite)");

    const emptyPerm = Object.assign(new Error("fallback msg"), {
      code: "ERR_ACCESS_DENIED",
      permission: "",
    });
    expect(refusalIn(emptyPerm)?.attempt).toBe("use what needs a permission (fallback msg)");

    const undefPerm = Object.assign(new Error("other msg"), {
      code: "ERR_ACCESS_DENIED",
    });
    expect(refusalIn(undefPerm)?.attempt).toBe("use what needs a permission (other msg)");

    const nonWriteWithResource = Object.assign(new Error("denied"), {
      code: "ERR_ACCESS_DENIED",
      permission: "ChildProcessSpawn",
      resource: "/bin/sh",
    });
    expect(refusalIn(nonWriteWithResource)?.attempt).toBe(
      "use what needs a permission (ChildProcessSpawn)",
    );

    // deep cause chain beyond MAX_ERROR_WALK (4096)
    let deep: Error = new SealedError("connect to deep:1");
    for (let i = 0; i < 4100; i += 1) deep = new Error(`wrap-${String(i)}`, { cause: deep });
    expect(refusalIn(deep)?.attempt).toBe("connect to deep:1");
  });

  it("tellPermissions ignores non-trailing callbacks, uppercase names, non-functions, and non-refusal dlopen errors, and wraps trailing callbacks past index 1", () => {
    const attempts: SealedError[] = [];
    const cb = vi.fn(() => "ok");
    const helper = () => "cls";
    const deniedWrite = Object.assign(new Error("Use --allow-fs-write"), {
      code: "ERR_ACCESS_DENIED",
      permission: "FileSystemWrite",
      resource: "/out",
    });
    const fs: Surface = {
      takeEarlyCb: (fn: unknown, trailing: unknown) => `${typeof fn}:${String(trailing)}`,
      writeThreeArgs: (_path: unknown, data: unknown, done: unknown) => {
        expect(data).toBe("payload");
        (done as (err: unknown) => void)(deniedWrite);
      },
      aWatch: () => "watched",
      Helper: helper,
      note: "not-a-function",
      promises: {},
    };
    const proc = {
      dlopen: (arg: unknown) => {
        if (arg === "non-error") {
          const notAnError: unknown = "string-err";
          throw notAnError;
        }
        throw new Error("ordinary");
      },
    };
    tellPermissions(fs, proc, (r) => attempts.push(r));
    expect((fs.takeEarlyCb as (...args: unknown[]) => unknown)(cb, "end")).toBe("function:end");
    expect((fs.aWatch as () => unknown)()).toBe("watched");
    expect(fs.Helper).toBe(helper);
    expect(fs.note).toBe("not-a-function");
    expect(() => proc.dlopen("non-error")).toThrow("string-err");
    expect(() => proc.dlopen("err")).toThrow("ordinary");
    expect(attempts).toEqual([]);

    const trailing = vi.fn();
    (fs.writeThreeArgs as (...args: unknown[]) => unknown)("/out", "payload", trailing);
    expect(trailing).toHaveBeenCalledExactlyOnceWith(deniedWrite);
    expect(attempts.map((one) => one.attempt)).toEqual(["write /out"]);
  });

  it("closeSqlite allows non-string sql and blocks enableLoadExtension when present", () => {
    class FakeDb {
      exec(sql: unknown) {
        return sql;
      }
      prepare(sql: unknown) {
        return sql;
      }
      enableLoadExtension() {
        return "real";
      }
    }
    const sqlite: Surface = { DatabaseSync: FakeDb };
    closeSqlite(sqlite, (attempt) => new SealedError(attempt));
    const Db = sqlite.DatabaseSync as new (path: string) => {
      exec: (s: unknown) => unknown;
      enableLoadExtension: () => unknown;
    };
    const db = new Db(":memory:");
    expect(db.exec(123)).toBe(123);
    const fileLike = { toString: () => "ATTACH '/tmp/x.db' AS x" };
    expect(db.exec(fileLike)).toBe(fileLike);
    expect(() => db.enableLoadExtension()).toThrow("node:sqlite enableLoadExtension: refused");
  });

  it("seal addressOf and command formatting cover numeric strings and trimmed commands", () => {
    expect(addressOf(["8080"])).toBe("localhost:8080");
    expect(addressOf([1234])).toBe("localhost:1234");
    expect(addressOf([null])).toBe("localhost:null");
    expect(addressOf([undefined])).toBe("localhost:undefined");
    expect(addressOf([{}])).toBe("localhost:undefined");

    const attempts: SealedError[] = [];
    class Stub {
      readonly stub = true;
    }
    class Resolver {
      cancel() {
        return "real";
      }
    }
    const dns: Surface = { Resolver, promises: { Resolver: Stub } };
    const childProc: Surface = {
      spawn: () => "real",
      nonFn: "value",
      ChildProcess: Stub,
    };
    const cls = Stub;
    sealProcess((r) => attempts.push(r), {
      load: (name) =>
        name === "node:child_process"
          ? childProc
          : name === "node:net"
            ? { Socket: cls, Server: cls }
            : name === "node:dgram"
              ? { Socket: cls }
              : name === "node:fs"
                ? { promises: {} }
                : name === "node:sqlite"
                  ? { DatabaseSync: cls }
                  : name === "node:dns"
                    ? dns
                    : {},
      process: { pid: 1, kill: () => true, dlopen: () => undefined },
    });
    expect(childProc.nonFn).toBe("value");
    expect(childProc.exec).toBeUndefined();
    expect(new Resolver().cancel()).toBe("real");
    expect(() => (childProc.spawn as (...args: unknown[]) => unknown)("   psql arg")).toThrow(
      SealedError,
    );
    expect(attempts.at(-1)?.attempt).toBe("spawn psql");
  });

  it("sealProcess uses own builtins by default and syncs built-in ESM exports", () => {
    const sealUrl = JSON.stringify(new URL("../../src/test/seal.ts", import.meta.url).href);
    const script = [
      'import * as traceEvents from "node:trace_events";',
      `import { sealProcess } from ${sealUrl};`,
      "const before = traceEvents.createTracing;",
      "const attempts = [];",
      "sealProcess((refusal) => attempts.push(refusal.attempt));",
      "const after = traceEvents.createTracing;",
      "let code;",
      "try { traceEvents.createTracing({ categories: [] }); } catch (error) { code = error.code; }",
      "process.stdout.write(JSON.stringify({ changed: after !== before, code, attempts }));",
    ].join("\n");
    const output = execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
      encoding: "utf8",
    });
    expect(JSON.parse(output)).toEqual({
      changed: true,
      code: "proof.sealed",
      attempts: ["write a trace file"],
    });
  });
});

describe("run-child: error event, endOf, and rethrowStop", () => {
  it("rejects on spawn error (missing cwd) and rethrowStop sends signal to self", async () => {
    await expect(
      runChild({
        argv: ["-e", ""],
        cwd: join(freshRoot("run-child-missing"), "does-not-exist"),
        env: {},
        timeoutMs: undefined,
        forward: () => undefined,
      }),
    ).rejects.toThrow();

    expect(endOf({ status: 0, signal: null })).toBe("exited 0");
    expect(endOf({ status: null, signal: "SIGTERM" })).toBe("was ended by SIGTERM");

    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      rethrowStop({ status: null, signal: "SIGKILL", timedOut: false, stoppedBy: undefined });
      expect(killSpy).not.toHaveBeenCalled();
      rethrowStop({ status: null, signal: "SIGKILL", timedOut: false, stoppedBy: "SIGTERM" });
      expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGTERM");
    } finally {
      killSpy.mockRestore();
    }
  });
});

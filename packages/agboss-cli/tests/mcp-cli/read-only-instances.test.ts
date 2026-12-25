import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseRepository, HoldReason } from "@agboss/core";
import type * as Internal from "@agboss/core/internal";
import { openStoragesForReading } from "@agboss/core/internal";
import { EvalTier } from "@agboss/core/eval";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { COMMANDS } from "../../src/cli/commands.js";
import { toolEntriesOf } from "../../src/mcp-cli/tool-schemas.js";
import { agboss } from "../cli/agboss.js";
import {
  APPLICATION as HOLDOUT_APPLICATION,
  hasOpenSsh,
  SUITE,
  world,
} from "../cli/holdout-world.js";
import { artifactOf, REFUNDS_ARTIFACT } from "../eval-html/artifacts.js";
import { baselineOf, caseOf, sectionOf } from "../eval/baseline-fixtures.js";
import { endServers, soundProject } from "./live-server.js";

/**
 * #1625: every command a `--read-only` server offers is called, and proved to change nothing: no file, no row, and no
 * instance that registers a build. Such an instance works: it takes over executions whose lease ran out, resumes erasures,
 * deletes what is out of its time and claims queued executions.
 */

/** What each instance a command started was told: whether it registers a build. */
const started = vi.hoisted((): boolean[] => []);

vi.mock("@agboss/core/internal", async (original) => {
  const internal = await original<typeof Internal>();
  return {
    ...internal,
    createAppWith: (...args: Parameters<typeof internal.createAppWith>) => {
      started.push(args[1].registersBuild);
      return internal.createAppWith(...args);
    },
    builtApplicationOf: (...args: Parameters<typeof internal.builtApplicationOf>) => {
      started.push(args[2].registersBuild);
      return internal.builtApplicationOf(...args);
    },
  };
});

interface Envelope {
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
/** A value that is there. */
function defined<TValue>(value: TValue | undefined): TValue {
  if (value === undefined) throw new Error("no value");
  return value;
}
const CWD = mkdtempSync(join(tmpdir(), "agboss-read-only-"));
const DATABASE = join(CWD, "app.db");
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: DATABASE,
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "read-only-test-idempotency-secret-0123456789",
};

/** A call: its arguments, and the refusal that shows it did its work when it is not to succeed. */
interface Tried {
  readonly args: readonly string[];
  /** Absent: the command succeeds. */
  readonly code?: string;
}

/** The commands that start an instance, with what each needs to get so far. */
const STARTING: Readonly<Record<string, Tried>> = {
  // the application keeps no execution records, which only an open instance knows
  "executions list": { args: [], code: "records.not-kept" },
  "executions get": { args: ["e1"], code: "records.not-kept" },
  "executions audit": { args: ["e1"] },
  "executions outbound": { args: ["e1"] },
  "executions pending-outbound": { args: [] },
  "holds list": { args: [] },
  "experiments list": { args: [] },
  "experiments status": { args: ["--id", "e1"], code: "experiment.not-found" },
  "experiments gate": {
    args: ["--id", "e1", "--variant", "v1"],
    code: "experiment.not-found",
  },
  "reflect summary": { args: [] },
  "reflect hotspots": { args: [] },
  "reflect anomalies": { args: [] },
  "reflect sample": { args: ["exec-42"], code: "records.not-found" },
  "schedules list": { args: [] },
  "pauses list": { args: [] },
  health: { args: [] },
  doctor: { args: [] },
  "threads history": { args: ["t1"] },
  "snapshots export": { args: [] },
  "erase status": { args: ["j1"], code: "erase.unknown-job" },
};

/** It starts one on a database of this build only, for the open pauses that name assignees (#1520); it reads any other without one. */
const STARTING_ON_CURRENT: Readonly<Record<string, Tried>> = { "db check": { args: [] } };

/** The others: they read files, or what the application declares. */
const STARTING_NONE: Readonly<Record<string, Tried>> = {
  "db status": { args: [] },
  "deploy check": { args: ["deployment"] },
  describe: { args: [] },
  "eval calibrate": { args: ["--report", "run.json"] },
  "eval diff": { args: ["base.json", "candidate.json"] },
  "eval find-provenance": { args: ["--execution", "e1"] },
  "eval plan": { args: ["--all"] },
  "eval review": { args: ["--list"] },
  "eval status": { args: [] },
  "eval surfaces": { args: ["--all"] },
  explain: { args: ["--list"] },
  "features diff": { args: ["HEAD"] },
  "gate check": { args: ["pull-request"] },
  help: { args: [] },
  "observability check": { args: ["--dir", "observability"] },
  "signers list": { args: [] },
  "skills status": { args: [] },
};

/** Those that need a project of their own to do their work in; each has its own test below. */
const ELSEWHERE = ["holdout status", "holdout verify", "inspect", "test"];

const offered = new Map(
  toolEntriesOf(COMMANDS, { readOnly: true }).map(
    (one) => [one.words.join(" "), one.spec] as const,
  ),
);

/** The files of a folder by what they hold; the database's own are read as rows, and what vitest keeps of its timings in `node_modules` is not the project's. */
const filesIn = (folder: string): readonly string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((one) => one.isFile() && !one.name.startsWith("app.db"))
    .filter((one) => !one.parentPath.split(sep).includes("node_modules"))
    .map((one) => join(one.parentPath, one.name))
    .map((path) => `${path} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`)
    .sort();

/** Every row of every table, and the schema with its stamp. */
function rowsOf(path: string): unknown {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = database
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();
    return [
      database.prepare("PRAGMA user_version").get(),
      ...tables.map((table) => [
        table,
        database.prepare(`SELECT * FROM "${String(table.name)}"`).all(),
      ]),
    ];
  } finally {
    database.close();
  }
}

const generated = join(dirname(APPLICATION), ".agboss");
const project = () => ({
  files: [
    ...filesIn(CWD),
    ...filesIn(dirname(APPLICATION)),
    ...(existsSync(generated) ? filesIn(generated) : []),
  ],
  rows: rowsOf(DATABASE),
});

const call = (words: string, args: readonly string[]) =>
  agboss(
    [
      ...words.split(" "),
      ...args,
      ...(offered.get(words)?.options.some((one) => one.name === "application") === true
        ? ["--application", APPLICATION]
        : []),
      "--json",
    ],
    CWD,
    ENV,
  );

/** A whole database beside the one the commands are given: what a test starts from. */
const KEPT = join(CWD, "kept", "current.db");
const digestOf = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** What the commands that read a file or a commit are given: a run with its labels, two baselines, the artifacts, a repository. */
async function writeInputs(): Promise<void> {
  const inCwd = (name: string, value: unknown): void => {
    writeFileSync(join(CWD, name), JSON.stringify(value));
  };
  inCwd("run.json", artifactOf(REFUNDS_ARTIFACT.cases.slice(0, 1)));
  mkdirSync(join(CWD, "eval/labels"), { recursive: true });
  inCwd("eval/labels/refunds-eval-suite.jsonl", {
    runId: "refund-within-policy#1",
    executionId: "execution-1",
    judge: "polite-refund-judge",
    labeler: "anna",
    passed: true,
    failureTags: [],
  });
  const baseline = baselineOf({ full: sectionOf([{ ...caseOf("a"), tier: EvalTier.Full }]) });
  inCwd("base.json", baseline);
  inCwd("candidate.json", baseline);
  for (const args of [
    ["observability", "generate", "--out-dir", "observability"],
    ["deploy", "generate", "--target", "kubernetes", "--output", "deployment"],
  ]) {
    const made = await agboss([...args, "--application", APPLICATION], CWD, ENV);
    if (made.code !== 0) throw new Error(made.stderr);
  }
  for (const args of [
    ["init", "-q"],
    ["add", "package.json", "tsconfig.json"],
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "one"],
  ])
    execFileSync("git", args, { cwd: CWD, stdio: "ignore" });
}

describe("a command of a read-only server", () => {
  beforeAll(async () => {
    writeFileSync(
      join(CWD, "package.json"),
      JSON.stringify({ agboss: { application: APPLICATION } }),
    );
    writeFileSync(join(CWD, "tsconfig.json"), JSON.stringify({ files: [] }));
    mkdirSync(dirname(KEPT));
    await writeInputs();
    const { createAppWith } = await import("@agboss/core/internal");
    const app = await createAppWith(SqliteCheckoutApplication, {
      processEnv: ENV,
      registersBuild: true,
    });
    await app
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(
        { tenantId: "default", rootExecutionId: "run-a" },
        { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "bad-build" },
      );
    await app.close();
  });

  it("is one this test calls: a new one is added here", () => {
    expect([...offered.keys()].sort()).toEqual(
      [
        ...Object.keys({ ...STARTING, ...STARTING_ON_CURRENT, ...STARTING_NONE }),
        ...ELSEWHERE,
      ].sort(),
    );
  });

  it.each([
    ...Object.entries({ ...STARTING, ...STARTING_ON_CURRENT }).map(
      ([words, tried]) => [words, tried, [false]] as const,
    ),
    ...Object.entries(STARTING_NONE).map(([words, tried]) => [words, tried, []] as const),
  ])(
    "%s changes no file and no row, and starts no instance that works",
    async (words, { args, code }, instances) => {
      const before = project();
      started.length = 0;

      const { stdout } = await call(words, args);

      expect(started).toEqual(instances);
      expect(project()).toEqual(before);
      // it did its work, and was not turned away for a file that is missing
      expect((JSON.parse(stdout) as Envelope).error?.code).toBe(code);
    },
  );

  it("inspect and test change no file of a project whose workflow they read and test", async () => {
    const { root } = soundProject();
    mkdirSync(join(root, "tests"));
    writeFileSync(
      join(root, "tests/look.test.ts"),
      `import { expect, it } from "vitest";\nimport { LookWorkflow } from "../pay.application.js";\nit("covers", () => {\n  expect(LookWorkflow).toBeDefined();\n});\n`,
    );
    const before = filesIn(root);
    started.length = 0;

    const inspected = await agboss(["inspect", "look-workflow", "--json"], root);
    const tested = await agboss(["test", "look-workflow", "--vcr", "replay", "--json"], root);

    expect([inspected.code, tested.code], inspected.stderr + tested.stderr).toEqual([0, 0]);
    expect((JSON.parse(tested.stdout) as Envelope).result).toMatchObject({ totals: { passed: 1 } });
    expect(started).toEqual([]);
    expect(filesIn(root)).toEqual(before);
    endServers();
  }, 120_000);

  it.skipIf(!hasOpenSsh)(
    "holdout status and verify change neither project nor store",
    async () => {
      const { dir, store, holdout, cases, bob } = await world();
      const published = await holdout(["rotate", "--suite", SUITE, "--cases", cases, "--key", bob]);
      expect(published.code, published.stderr).toBe(0);
      const application = ["--application", HOLDOUT_APPLICATION];
      const before = [filesIn(dir), filesIn(store)];
      started.length = 0;

      const status = await holdout(["status", ...application], { tty: false });
      const verified = await holdout(["verify", ...application], { tty: false });

      expect([status.code, verified.code], status.stderr + verified.stderr).toEqual([0, 0]);
      expect(started).toEqual([]);
      expect([filesIn(dir), filesIn(store)]).toEqual(before);
    },
    60_000,
  );

  it.each([
    ["holds lift", ["--reason", "checkpoint-unreadable", "--all-tenants", "--dry-run"]],
    ["holds cancel", ["--reason", "checkpoint-unreadable", "--all-tenants", "--dry-run"]],
    ["erase owner", ["--owner", "u-1", "--tenant", "default", "--dry-run"]],
    ["erase cancel", ["j1", "--dry-run"]],
  ])("so is the dry run of %s", async (words, args) => {
    const before = project();
    started.length = 0;

    await agboss([...words.split(" "), ...args, "--application", APPLICATION, "--json"], CWD, ENV);

    expect(started).toEqual([false]);
    expect(project()).toEqual(before);
  });

  describe("opens a database for reading (#1849)", () => {
    let release: () => void = () => undefined;

    beforeEach(() => {
      const database = new DatabaseSync(DATABASE);
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      database.close();
      copyFileSync(DATABASE, KEPT);
      release = openStoragesForReading();
    });
    afterEach(() => {
      release();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${DATABASE}${suffix}`, { force: true });
      copyFileSync(KEPT, DATABASE);
    });

    /** The file as another build left it: at `version`, for builds from `minReader` on. */
    const stamped = (version: number, minReader = version): void => {
      const database = new DatabaseSync(DATABASE);
      database
        .prepare("UPDATE agboss_schema SET version = ?, min_reader_version = ?")
        .run(version, minReader);
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      database.close();
    };
    const starting = [
      ...Object.entries(STARTING),
      ["executions watch", { args: ["e1", "--no-follow"] }] as const,
    ];
    const answerOf = async (words: string, args: readonly string[]): Promise<Envelope> => {
      const lines = (await call(words, args)).stdout.trim();
      // a watch writes a line for each event before its envelope
      return JSON.parse(
        lines.startsWith("{\n") ? lines : defined(lines.split("\n").at(-1)),
      ) as Envelope;
    };

    const expectRefused = (words: string, { error, result }: Envelope): void => {
      if (words !== "doctor") {
        expect(error).toMatchObject({ code: "db.schema-missing" });
        expect(error?.message).toContain("agboss db status");
        return;
      }
      // the report goes on: the check that starts the application says it cannot
      const { checks } = result as {
        readonly checks: readonly { readonly check: string; readonly level: string }[];
      };
      expect(checks).toContainEqual(expect.objectContaining({ check: "readiness", level: "fail" }));
    };

    it.each(starting)("%s makes no file where there is none", async (words, { args }) => {
      rmSync(DATABASE, { force: true });
      const before = filesIn(CWD);

      const answer = await answerOf(words, args);

      expectRefused(words, answer);
      expect(existsSync(DATABASE)).toBe(false);
      expect(filesIn(CWD)).toEqual(before);
    });

    it.each(starting)("%s leaves the file of an older build as it is", async (words, { args }) => {
      stamped(107);
      const before = digestOf(DATABASE);

      const answer = await answerOf(words, args);

      expectRefused(words, answer);
      expect(digestOf(DATABASE)).toBe(before);
    });

    it("refuses the file of a newer build as every start does", async () => {
      stamped(100_000);
      const before = digestOf(DATABASE);

      expect((await answerOf("holds list", [])).error).toMatchObject({
        code: "db.schema-too-new",
      });
      expect(digestOf(DATABASE)).toBe(before);
    });

    it("reads the file of a newer build that this one may read", async () => {
      stamped(100_000, 109);
      const before = digestOf(DATABASE);

      expect((await answerOf("holds list", [])).error).toBeUndefined();
      expect(digestOf(DATABASE)).toBe(before);
    });

    it.skipIf(process.getuid?.() === 0)(
      "says that it may not write to the database's folder, not what SQLite calls it",
      async () => {
        for (const suffix of ["-wal", "-shm"]) rmSync(`${DATABASE}${suffix}`, { force: true });
        chmodSync(dirname(DATABASE), 0o500);
        try {
          const answers = [await answerOf("holds list", []), await answerOf("db status", [])];

          for (const { error } of answers) {
            expect(error).toMatchObject({ code: "db.deployment-unsupported" });
            expect(error?.message).toContain(DATABASE);
          }
        } finally {
          chmodSync(dirname(DATABASE), 0o700);
        }
      },
    );

    it.each(starting)(
      "%s answers on a current file as it does elsewhere",
      async (words, { args }) => {
        const before = rowsOf(DATABASE);
        const reading = await answerOf(words, args);
        expect(rowsOf(DATABASE)).toEqual(before);
        release();

        const usual = await answerOf(words, args);

        expect(reading.error).toEqual(usual.error);
        expect(shapeOf(reading.result)).toEqual(shapeOf(usual.result));
      },
    );

    it("db status and db check still say what a missing and an older database are", async () => {
      stamped(107);
      const old = await answerOf("db status", []);
      rmSync(DATABASE, { force: true });
      const missing = await answerOf("db status", []);

      expect([old.result, missing.result]).toMatchObject([
        { rollout: "stop-required" },
        { rollout: "uninitialized" },
      ]);
      expect(existsSync(DATABASE)).toBe(false);
    });
  });
});

/** What an answer holds without its times: two calls are made one after the other. */
function shapeOf(result: unknown): unknown {
  return JSON.parse(
    JSON.stringify(result ?? null, (key, value: unknown) =>
      /At$|Ms$|^duration$/u.test(key)
        ? undefined
        : typeof value === "string"
          ? value.replace(/oldest \d+s/gu, "oldest")
          : value,
    ),
  ) as unknown;
}

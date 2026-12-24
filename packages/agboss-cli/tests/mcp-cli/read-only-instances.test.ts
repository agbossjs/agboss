import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseRepository, HoldReason } from "@agboss/core";
import type * as Internal from "@agboss/core/internal";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { COMMANDS } from "../../src/cli/commands.js";
import { toolEntriesOf } from "../../src/mcp-cli/tool-schemas.js";
import { agboss } from "../cli/agboss.js";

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
  readonly error?: { readonly code: string };
}

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-read-only-"));
const DATABASE = join(CWD, "app.db");
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: DATABASE,
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "read-only-test-idempotency-secret-0123456789",
};

/** The commands that start an instance, with what each needs to get so far. */
const STARTING: Readonly<Record<string, readonly string[]>> = {
  "executions list": [],
  "executions get": ["e1"],
  "executions audit": ["e1"],
  "executions outbound": ["e1"],
  "executions pending-outbound": [],
  "holds list": [],
  "pauses list": [],
  health: [],
  doctor: [],
  "threads history": ["t1"],
  "snapshots export": [],
  "erase status": ["j1"],
};

/** The others: they read files, or what the application declares. */
const STARTING_NONE: Readonly<Record<string, readonly string[]>> = {
  "db check": [],
  "db status": [],
  describe: [],
  "eval calibrate": ["--report", "run.json"],
  "eval diff": ["a.json", "b.json"],
  "eval find-provenance": ["--execution", "e1"],
  "eval plan": ["--all"],
  "eval review": ["--list"],
  "eval status": [],
  "eval surfaces": ["--all"],
  // it opens the stream's store alone
  "executions watch": ["e1", "--no-follow"],
  explain: ["--list"],
  "features diff": ["HEAD"],
  "gate check": ["pull-request"],
  help: [],
  "holdout status": [],
  "holdout verify": [],
  inspect: ["checkout-workflow"],
  "observability check": ["--dir", "observability"],
  "signers list": [],
  "skills status": [],
  test: ["checkout-workflow"],
};

const offered = new Map(
  toolEntriesOf(COMMANDS, { readOnly: true }).map(
    (one) => [one.words.join(" "), one.spec] as const,
  ),
);

/** The files of a folder by what they hold; the database's own are read as rows. */
const filesIn = (folder: string): readonly string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((one) => one.isFile() && !one.name.startsWith("app.db"))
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

describe("a command of a read-only server", () => {
  beforeAll(async () => {
    writeFileSync(
      join(CWD, "package.json"),
      JSON.stringify({ agboss: { application: APPLICATION } }),
    );
    writeFileSync(join(CWD, "tsconfig.json"), JSON.stringify({ files: [] }));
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
      [...Object.keys(STARTING), ...Object.keys(STARTING_NONE)].sort(),
    );
  });

  it.each([
    ...Object.entries(STARTING).map(([words, args]) => [words, args, [false]] as const),
    ...Object.entries(STARTING_NONE).map(([words, args]) => [words, args, []] as const),
  ])(
    "%s changes no file and no row, and starts no instance that works",
    async (words, args, instances) => {
      const before = project();
      started.length = 0;

      const { stdout } = await call(words, args);

      expect(started).toEqual(instances);
      expect(project()).toEqual(before);
      // called as it is meant to be, not turned away at its options
      expect(String((JSON.parse(stdout) as Envelope).error?.code)).not.toMatch(/^usage\./u);
    },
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
});

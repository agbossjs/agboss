/**
 * #1626: what a user, a build or a store named reaches the operator's terminal and shell as text only — every command an
 * operator is told to run next reads back as the same words, and no stored text is a control or a line of its own.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ExecutionLeaseRepository, HoldReason } from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { agboss, envelope } from "./agboss.js";
import { NASTY, wordsOf } from "./shell-words.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-safe-output-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "safe-output-idempotency-secret-0123456789",
};
const BASE = ["--application", APPLICATION] as const;

/** A build id that clears the screen and writes a line of its own. */
const FAKING = "b\u001b[2J\u009b1m\nheld: 0";
const FAKING_SHOWN = "b\\u{1b}[2J\\u{9b}1m\\u{a}held: 0";
const CONTROL = /[^\P{Cc}\n\t]/u;

const call = (argv: readonly string[]) => agboss([...argv, ...BASE], CWD, ENV);

const nextOf = async (argv: readonly string[]): Promise<readonly string[]> => {
  const refused = envelope(await call([...argv, "--json"])) as { error: { nextCommand: string } };
  return wordsOf(refused.error.nextCommand);
};

beforeAll(async () => {
  const app = await createAppWith(SqliteCheckoutApplication, {
    processEnv: ENV,
    registersBuild: true,
  });
  try {
    const leases = app.resolve(ExecutionLeaseRepository);
    for (const [rootExecutionId, heldByBuildId] of [
      ["run-quoted", NASTY],
      ["run-faking", FAKING],
    ] as const)
      await leases.raiseFrameworkHold(
        { tenantId: "default", rootExecutionId },
        { reason: HoldReason.NoCompatibleBuild, heldByBuildId },
      );
  } finally {
    await app.close();
  }
});

describe("#1626: a suggested command reads back as the words it names", () => {
  it("holds list recommends the lift of the build as stored", async () => {
    const { groups } = envelope(await call(["holds", "list", "--json"])).result as {
      readonly groups: readonly { heldByBuildId: string; recommendedCommand: string }[];
    };

    expect(groups.map((one) => one.heldByBuildId).sort()).toEqual([FAKING, NASTY].sort());
    for (const { heldByBuildId, recommendedCommand } of groups)
      expect(wordsOf(recommendedCommand)).toEqual([
        "holds",
        "lift",
        "--reason",
        "no-compatible-build",
        "--build",
        heldByBuildId,
        ...BASE,
        "--dry-run",
      ]);
  });

  // what it changes and where is repeated: the tenant, the owner, the application
  it.each([
    [["holds", "lift", "--build", NASTY, "--thread", NASTY], undefined],
    [["snapshots", "activate", "--build", NASTY], undefined],
    [
      ["threads", "stop", NASTY, "--tenant", NASTY, "--owner", "o-1"],
      ["threads", "stop", NASTY, "--tenant", NASTY, "--owner", "o-1"],
    ],
    [
      ["pauses", "reassign", "p-1", "--assignee", "a b", "--assignee", "c", "--tenant", "acme"],
      [
        ...["pauses", "reassign", "p-1", "--assignee", "a b", "--assignee", "c"],
        ...["--tenant", "acme"],
      ],
    ],
    [["erase", "cancel", NASTY], undefined],
    [
      ["erase", "thread", "--thread", NASTY],
      ["erase", "thread", "--tenant", "default", "--thread", NASTY],
    ],
  ] as const)("%j refused without a confirmation", async (argv, expected) => {
    const words = await nextOf(argv);
    expect([...words].sort()).toEqual([...(expected ?? argv), ...BASE, "--dry-run"].sort());
    expect(words.slice(0, 2)).toEqual(argv.slice(0, 2));
  });
});

describe("#1626: stored text is shown and does nothing", () => {
  it("holds list: no control reaches the terminal and the build id makes no line of its own", async () => {
    const { code, stdout } = await call(["holds", "list"]);

    expect(code).toBe(0);
    expect(stdout).not.toMatch(CONTROL);
    expect(stdout).toContain(`build ${FAKING_SHOWN}  1 held`);
    expect(stdout.split("\n").filter((line) => line.startsWith("held: "))).toEqual(["held: 2"]);
  });

  it.each([
    ["snapshots", ["snapshots", "activate", "--build", FAKING, "--dry-run"]],
    ["erase", ["erase", "cancel", FAKING]],
    ["holds", ["holds", "list", "--reason", FAKING]],
  ] as const)("%s: an error that repeats the text is one harmless line", async (_, argv) => {
    const { code, stderr } = await call(argv);

    expect(code).not.toBe(0);
    expect(stderr).not.toMatch(CONTROL);
    expect(stderr).toContain("\\u{1b}[2J");
    expect(stderr.split("\n").filter((line) => line.startsWith("held: "))).toEqual([]);
  });

  it("--json: the envelope holds no control and parses to the stored text", async () => {
    const answer = await call(["holds", "list", "--json"]);
    expect(answer.stdout).not.toMatch(CONTROL);
    expect(JSON.stringify(envelope(answer))).toContain(JSON.stringify(FAKING).slice(1, -1));
  });
});

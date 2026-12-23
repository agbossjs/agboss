/**
 * #726 AC2: the period spend ledger of `gate run` — one immutable record per run attempt (a reservation, then its
 * settlement), parallel runs and re-runs of a failed CI job accumulating without overwriting each other, a period with
 * nothing left stopping the run at $0 (exit 8), and a limit with no `spendStore` refused by `gate check` (exit 7).
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { periodBudgeted } from "../../src/cli/gate-period-budget.js";
import { periodCapsOf } from "../../src/cli/gate-period-caps.js";
import {
  earliestStartOf,
  keyOf,
  monthsBetween,
  readLedger,
  recordOf,
  remainingOf,
  spentIn,
  windowStartOf,
  type SpendRecord,
  type SpendStore,
} from "../../src/eval/period-spend-ledger.js";
import { localDiskStore, s3Store, spendLedgerOf } from "../../src/eval/period-spend-store.js";
import { S3Client, SystemClock } from "@agboss/core/internal";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/gate-eval/gate-eval.application.ts", import.meta.url)
  .pathname;

function project(policy: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-period-spend-"));
  writeFileSync(join(cwd, "gates.yaml"), policy);
  return cwd;
}

const gate = (cwd: string, env: NodeJS.ProcessEnv = {}, verb = "run"): Promise<AgbossCall> =>
  agboss(["gate", verb, "pull-request", "--application", APPLICATION, "--json"], cwd, env);

const errorOf = (call: AgbossCall) =>
  envelope(call).error as { code: string; exitCode: number; message: string };

const LEDGER = ".agboss/eval-spend";
const month = (): string => new Date().toISOString().slice(0, 7);

/** The ledger's files of this month, sorted. */
const filesOf = (cwd: string): string[] => {
  try {
    return readdirSync(join(cwd, LEDGER, month())).sort();
  } catch {
    return [];
  }
};
const recordsIn = (cwd: string): SpendRecord[] =>
  filesOf(cwd).map(
    (name) => JSON.parse(readFileSync(join(cwd, LEDGER, month(), name), "utf8")) as SpendRecord,
  );

const record = (over: Partial<SpendRecord> = {}): SpendRecord => ({
  kind: "agboss.eval-spend",
  schemaVersion: 1,
  gate: "pull-request",
  invocation: "inv-1",
  phase: "settled",
  reservedAt: new Date().toISOString(),
  runId: "100",
  attempt: 1,
  spentUsd: 3,
  spentTokens: 0,
  ...over,
});

/** Writes `records` into the project's ledger, each under its own key. */
function seed(cwd: string, records: readonly SpendRecord[]): void {
  for (const one of records) {
    const key = keyOf(LEDGER, one);
    mkdirSync(join(cwd, key, ".."), { recursive: true });
    writeFileSync(join(cwd, key), JSON.stringify(one));
  }
}

const POLICY = (cap: string, store = "spendStore: { kind: local-disk }\n"): string =>
  `${store}gates:\n  pull-request:\n    eval: { maxSpend: 5 USD, maxTokens: 1000000 }\n    maxSpendPerPeriod: ${cap}\n`;

describe("#726 AC2: the period spend ledger", () => {
  it("accumulates a failed attempt 1 ($3) and its re-run attempt 2 ($3): attempt 3 under a 5 USD limit stops at $0 with exit 8", async () => {
    const cwd = project(POLICY("{ maxSpend: 5 USD, window: calendar-month }"));
    seed(cwd, [
      record({ invocation: "a1", attempt: 1, phase: "reserved", spentUsd: 5 }),
      record({ invocation: "a1", attempt: 1, phase: "settled", spentUsd: 3 }),
      record({ invocation: "a2", attempt: 2, phase: "settled", spentUsd: 3 }),
    ]);
    const before = filesOf(cwd);

    const call = await gate(cwd, { GITHUB_RUN_ID: "100", GITHUB_RUN_ATTEMPT: "3" });

    expect(call.code).toBe(8);
    expect(errorOf(call).code).toBe("eval.period-budget-exceeded");
    expect(errorOf(call).message).toContain("$6.0000");
    expect(errorOf(call).message).toContain("no model was called");
    expect(filesOf(cwd)).toEqual(before);
    expect(call.stderr).not.toContain("spent $");
  });

  it("writes a reservation and a settlement per run; a re-run of the same CI run writes beside it, never over it", async () => {
    const cwd = project(
      POLICY("{ maxSpend: 50 USD, maxTokens: 50000000, window: calendar-month }"),
    );

    const first = await gate(cwd, { GITHUB_RUN_ID: "100", GITHUB_RUN_ATTEMPT: "1" });
    const second = await gate(cwd, { GITHUB_RUN_ID: "100", GITHUB_RUN_ATTEMPT: "2" });

    expect(first.code, first.stderr).toBe(0);
    expect(second.code, second.stderr).toBe(0);
    const files = filesOf(cwd);
    expect(files).toHaveLength(4);
    expect(files.filter((name) => name.includes("-100-attempt-1-"))).toHaveLength(2);
    expect(files.filter((name) => name.includes("-100-attempt-2-"))).toHaveLength(2);
    const records = recordsIn(cwd);
    const settled = records.filter((one) => one.phase === "settled");
    const reserved = records.filter((one) => one.phase === "reserved");
    expect(reserved.map((one) => [one.spentUsd, one.spentTokens])).toEqual([
      [5, 1000000],
      [5, 1000000],
    ]);
    const spent = (envelope(first).result as { eval: { spentUsd: number } }).eval.spentUsd;
    expect(settled[0]?.spentUsd).toBeCloseTo(spent, 10);
    expect(settled.every((one) => one.spentTokens > 0)).toBe(true);
    expect(new Set(records.map((one) => one.invocation)).size).toBe(2);
  });

  it("clamps the stage's limits to what the period has left: the meter stops the run before the period is breached", async () => {
    const cwd = project(POLICY("{ maxTokens: 1500000, window: calendar-month }"));
    seed(cwd, [record({ invocation: "old", spentUsd: 0, spentTokens: 1499990 })]);

    const call = await gate(cwd);

    expect(call.code).toBe(8);
    expect(errorOf(call).code).toBe("eval.budget-exceeded");
    const own = recordsIn(cwd).filter((one) => one.invocation !== "old");
    expect(own.find((one) => one.phase === "reserved")?.spentTokens).toBe(10);
  });

  it("an eval line with no maxSpend gets the period's USD left as its limit", async () => {
    const cwd = project(
      "spendStore: { kind: local-disk, prefix: .agboss/spend }\neval: { maxTokens: 1000000, maxSpendPerPeriod: { maxSpend: 0.5 USD, window: 7d } }\ngates:\n  pull-request:\n    eval: {}\n",
    );

    const call = await gate(cwd);

    expect(call.code, call.stderr).toBe(0);
    const names = readdirSync(join(cwd, ".agboss/spend", month()));
    const reserved = names.find((name) => name.endsWith("-reserved.json")) ?? "";
    expect(
      JSON.parse(readFileSync(join(cwd, ".agboss/spend", month(), reserved), "utf8")),
    ).toMatchObject({
      spentUsd: 0.5,
      runId: "local",
      attempt: 1,
    });
  });

  it("a record that is not one blocks at $0: a ledger that cannot be summed never reads as zero", async () => {
    const cwd = project(POLICY("{ maxSpend: 50 USD, window: calendar-month }"));
    mkdirSync(join(cwd, LEDGER, month()), { recursive: true });
    writeFileSync(join(cwd, LEDGER, month(), "x.json"), "{ not json");

    const call = await gate(cwd);

    expect(call.code).toBe(8);
    expect(errorOf(call)).toMatchObject({ code: "eval.spend-ledger-unavailable" });
  });

  it("a ledger folder that is a link is never written through", async () => {
    const cwd = project(POLICY("{ maxSpend: 50 USD, window: calendar-month }"));
    const elsewhere = mkdtempSync(join(tmpdir(), "agboss-elsewhere-"));
    mkdirSync(join(cwd, ".agboss"));
    symlinkSync(elsewhere, join(cwd, LEDGER));

    const call = await gate(cwd);

    expect(call.code).toBe(8);
    expect(errorOf(call)).toMatchObject({ code: "eval.spend-ledger-unavailable" });
    expect(errorOf(call).message).toBe(
      `the period spend ledger is not reachable: .agboss/eval-spend/${month()}/ passes through a link`,
    );
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  describe("[gate.period-budget-needs-store]", () => {
    const NO_STORE = POLICY("{ maxSpend: 5 USD, window: calendar-month }", "");

    it("gate check refuses a period limit with no spendStore: exit 7", async () => {
      const call = await gate(project(NO_STORE), {}, "check");

      expect(call.code).toBe(7);
      const result = envelope(call).result as {
        problems: { code: string; file: string }[];
        checks: string[];
      };
      expect(result.checks).toContain("period-budget");
      expect(result.problems).toEqual([
        expect.objectContaining({ code: "gate.period-budget-needs-store", file: "gates.yaml" }),
      ]);
    });

    it("gate run stops at the gate stage, before any model", async () => {
      const call = await gate(project(NO_STORE));

      expect(call.code).toBe(7);
      expect((envelope(call).result as { failedStage: string }).failedStage).toBe("gate");
    });

    it("a project-wide limit is the trigger's too; a project with a store, or no limit, is told nothing", async () => {
      const project_ = await gate(
        project(
          "eval: { maxSpendPerPeriod: { maxTokens: 10, window: 1d } }\ngates:\n  pull-request: {}\n",
        ),
        {},
        "check",
      );
      expect(project_.code).toBe(7);

      const stored = await gate(
        project(POLICY("{ maxSpend: 5 USD, window: calendar-month }")),
        {},
        "check",
      );
      expect(stored.code, stored.stderr).toBe(0);
      expect((envelope(stored).result as { checks: string[] }).checks).toContain("period-budget");

      const none = await gate(project("gates:\n  pull-request: {}\n"), {}, "check");
      expect((envelope(none).result as { checks: string[] }).checks).not.toContain("period-budget");
    });
  });

  describe("gates.yaml", () => {
    it.each([
      [
        "a limit with neither spend nor tokens",
        "maxSpendPerPeriod: { window: 7d }",
        "a period limit names maxSpend, maxTokens or both",
      ],
      [
        "a window of no length",
        "maxSpendPerPeriod: { maxTokens: 5, window: 0d }",
        "maxSpendPerPeriod.window",
      ],
      [
        "a local folder outside .agboss/",
        "spendStore: { kind: local-disk, prefix: spend }",
        "a folder under .agboss/",
      ],
      [
        "a local folder that climbs out",
        "spendStore: { kind: local-disk, prefix: .agboss/../x }",
        "a folder under .agboss/",
      ],
      ["an s3 store with no bucket", "spendStore: { kind: s3 }", "spendStore.bucket"],
      ["an unknown store", "spendStore: { kind: database }", "spendStore.kind"],
    ])("%s is gates.invalid", async (_name, line, said) => {
      const lines = line.startsWith("spendStore")
        ? `${line}\ngates:\n  pull-request: {}\n`
        : `gates:\n  pull-request:\n    ${line}\n`;

      const call = await gate(project(lines), {}, "check");

      expect(call.code).toBe(7);
      expect(errorOf(call)).toMatchObject({ code: "gates.invalid" });
      expect(errorOf(call).message).toContain(said);
    });
  });
});

describe("the ledger's arithmetic", () => {
  const at = new Date("2026-12-10T15:30:00.000Z"); // a Thursday

  it("a window starts at the UTC day, the Monday, the 1st, or a rolling duration back", () => {
    expect(windowStartOf("calendar-day", at).toISOString()).toBe("2026-12-10T00:00:00.000Z");
    expect(windowStartOf("calendar-week", at).toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(windowStartOf("calendar-week", new Date("2026-12-13T23:00:00Z")).toISOString()).toBe(
      "2026-12-07T00:00:00.000Z",
    );
    expect(windowStartOf("calendar-week", new Date("2026-12-07T00:00:00Z")).toISOString()).toBe(
      "2026-12-07T00:00:00.000Z",
    );
    expect(windowStartOf("calendar-month", at).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(windowStartOf("7d", at).toISOString()).toBe("2026-12-03T15:30:00.000Z");
    expect(windowStartOf("48h", at).toISOString()).toBe("2026-12-08T15:30:00.000Z");
  });

  it("reads every month a window spans", () => {
    expect(monthsBetween(new Date("2026-11-28T00:00:00Z"), at)).toEqual(["2026-11", "2026-12"]);
    expect(monthsBetween(new Date("2026-12-01T00:00:00Z"), at)).toEqual(["2026-12"]);
    expect(
      monthsBetween(new Date("2025-12-31T00:00:00Z"), new Date("2026-01-01T00:00:00Z")),
    ).toEqual(["2025-12", "2026-01"]);
    expect(
      earliestStartOf(
        [
          { scope: "gate", window: "calendar-day" },
          { scope: "project", window: "30d" },
        ],
        at,
      ).toISOString(),
    ).toBe("2026-11-10T15:30:00.000Z");
  });

  it("a key names the month, the instant, the CI run and attempt, the run and the phase", () => {
    expect(
      keyOf(
        "p",
        record({
          reservedAt: at.toISOString(),
          runId: "9/x",
          attempt: 2,
          invocation: "u-1",
          phase: "reserved",
        }),
      ),
    ).toBe("p/2026-12/20261210T153000000Z-9_x-attempt-2-u-1-reserved.json");
  });

  it("a settlement wins over its reservation; an unsettled reservation counts whole; the window and the gate filter", () => {
    const records = [
      record({
        invocation: "a",
        phase: "reserved",
        spentUsd: 5,
        spentTokens: 50,
        reservedAt: at.toISOString(),
      }),
      record({
        invocation: "a",
        phase: "settled",
        spentUsd: 1,
        spentTokens: 10,
        reservedAt: at.toISOString(),
      }),
      record({
        invocation: "b",
        phase: "reserved",
        spentUsd: 2,
        spentTokens: 20,
        reservedAt: at.toISOString(),
      }),
      record({
        invocation: "c",
        gate: "schedule",
        spentUsd: 4,
        spentTokens: 40,
        reservedAt: at.toISOString(),
      }),
      record({
        invocation: "d",
        spentUsd: 8,
        spentTokens: 80,
        reservedAt: "2026-11-30T23:59:59.999Z",
      }),
    ];

    expect(
      spentIn(records, { scope: "gate", window: "calendar-month" }, "pull-request", at),
    ).toEqual({ usd: 3, tokens: 30 });
    expect(
      spentIn(records, { scope: "project", window: "calendar-month" }, "pull-request", at),
    ).toEqual({ usd: 7, tokens: 70 });
    expect(spentIn(records, { scope: "project", window: "30d" }, "pull-request", at)).toEqual({
      usd: 15,
      tokens: 150,
    });
    // a settlement read before its reservation still wins
    expect(
      spentIn(
        [...records].slice(0, 2).reverse(),
        { scope: "gate", window: "1d" },
        "pull-request",
        at,
      ),
    ).toEqual({ usd: 1, tokens: 10 });
  });

  it("what a cap leaves: an unset limit leaves everything", () => {
    expect(
      remainingOf({ scope: "gate", window: "1d", maxSpendUsd: 5 }, { usd: 2, tokens: 9 }),
    ).toEqual({ usd: 3, tokens: Infinity });
    expect(
      remainingOf({ scope: "gate", window: "1d", maxTokens: 10 }, { usd: 2, tokens: 9 }),
    ).toEqual({ usd: Infinity, tokens: 1 });
  });

  it.each([
    ["not JSON", "x", "not JSON"],
    [
      "another kind",
      JSON.stringify({ ...record(), kind: "x" }),
      "not an agboss.eval-spend record of version 1",
    ],
    ["another version", JSON.stringify({ ...record(), schemaVersion: 2 }), "version 1"],
    ["no gate", JSON.stringify({ ...record(), gate: 1 }), "version 1"],
    ["no invocation", JSON.stringify({ ...record(), invocation: undefined }), "version 1"],
    ["an unknown phase", JSON.stringify({ ...record(), phase: "x" }), "version 1"],
    ["no instant", JSON.stringify({ ...record(), reservedAt: 7 }), "version 1"],
    ["an instant that is none", JSON.stringify({ ...record(), reservedAt: "soon" }), "version 1"],
    ["a negative spend", JSON.stringify({ ...record(), spentUsd: -1 }), "version 1"],
    ["a spend that is no number", JSON.stringify({ ...record(), spentUsd: "1" }), "version 1"],
    ["infinite tokens", JSON.stringify({ ...record(), spentTokens: null }), "version 1"],
    ["null", "null", "version 1"],
  ])("a record of %s is refused", (_name, body, said) => {
    expect(() => recordOf("k", body)).toThrow(said);
    try {
      recordOf("k", body);
    } catch (error) {
      expect((error as CliError).code).toBe("eval.spend-ledger-unavailable");
      expect((error as CliError).kind).toBe("eval-blocked");
    }
  });

  it("a key listed and then gone is refused", async () => {
    const store: SpendStore = {
      create: () => Promise.resolve(),
      keys: () => Promise.resolve(["p/2026-12/a.json"]),
      read: () => Promise.resolve(undefined),
    };

    await expect(readLedger(store, "p", at, at)).rejects.toThrow("listed and then gone");
  });

  it("the local store creates each file once, lists only records, and reads nothing for a missing key", async () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-spend-store-"));
    const store = localDiskStore(root);

    await store.create(".agboss/x/2026-12/a.json", "1");
    await expect(store.create(".agboss/x/2026-12/a.json", "2")).rejects.toThrow();
    writeFileSync(join(root, ".agboss/x/2026-12/notes.txt"), "");
    expect(await store.keys(".agboss/x/2026-12/")).toEqual([".agboss/x/2026-12/a.json"]);
    expect(await store.keys(".agboss/x/2026-11/")).toEqual([]);
    expect(await store.read(".agboss/x/2026-12/a.json")).toBe("1");
    expect(await store.read(".agboss/x/2026-12/b.json")).toBeUndefined();
    writeFileSync(join(root, ".agboss/file"), "");
    await expect(store.keys(".agboss/file/")).rejects.toThrow("cannot be listed");
  });
});

describe("the S3 store", () => {
  /** A bucket in memory behind `fetch`: PUT with If-None-Match, GET, ListObjectsV2 in pages of two. */
  function bucket(failWith?: number) {
    const objects = new Map<string, string>();
    const calls: string[] = [];
    const put = (key: string, init: RequestInit): Response => {
      if ((init.headers as Record<string, string>)["if-none-match"] !== "*")
        throw new Error("a create is conditional");
      if (objects.has(key)) return new Response("", { status: 412 });
      objects.set(key, Buffer.from(init.body as Uint8Array).toString("utf8"));
      return new Response("", { status: 200 });
    };
    const list = (url: URL): Response => {
      const prefix = url.searchParams.get("prefix") ?? "";
      const all = [...objects.keys()].filter((one) => one.startsWith(prefix)).sort();
      const from = Number(url.searchParams.get("continuation-token") ?? "0");
      const page = all.slice(from, from + 2);
      const more = from + 2 < all.length;
      const next = more ? `<NextContinuationToken>${String(from + 2)}</NextContinuationToken>` : "";
      return new Response(
        `<ListBucketResult>${page.map((one) => `<Contents><Key>${one}</Key></Contents>`).join("")}<IsTruncated>${String(more)}</IsTruncated>${next}</ListBucketResult>`,
      );
    };
    const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
      if (failWith !== undefined) return new Response("", { status: failWith });
      const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\/?/u, ""));
      if (init.method === "PUT") return put(key, init);
      if (url.searchParams.get("list-type") === "2") return list(url);
      const body = objects.get(key);
      return body === undefined ? new Response("", { status: 404 }) : new Response(body);
    }) as typeof fetch;
    return { objects, calls, fetcher };
  }

  const ENV = { AWS_REGION: "eu-west-1", AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" };
  const S3 = { kind: "s3" as const, bucket: "acme-spend", endpoint: "https://minio.test" };

  it("creates once, lists every page, reads what it wrote", async () => {
    const { calls, fetcher } = bucket();
    const { store, prefix } = spendLedgerOf(S3, "/nowhere", ENV, fetcher);

    expect(prefix).toBe("agboss-eval-spend");
    for (const name of ["a", "b", "c"]) await store.create(`${prefix}/2026-12/${name}.json`, name);
    await expect(store.create(`${prefix}/2026-12/a.json`, "again")).rejects.toThrow(
      "exists already",
    );
    expect(await store.keys(`${prefix}/2026-12/`)).toEqual([
      "agboss-eval-spend/2026-12/a.json",
      "agboss-eval-spend/2026-12/b.json",
      "agboss-eval-spend/2026-12/c.json",
    ]);
    expect(await store.read(`${prefix}/2026-12/b.json`)).toBe("b");
    expect(await store.read(`${prefix}/2026-12/z.json`)).toBeUndefined();
    expect(calls[0]).toBe("PUT /acme-spend/agboss-eval-spend/2026-12/a.json");
  });

  it("a prefix and a region of the policy win over the environment's", () => {
    const { fetcher } = bucket();
    const place = spendLedgerOf(
      { ...S3, prefix: "team/spend", region: "us-east-1" },
      "/",
      { AWS_ACCESS_KEY_ID: "i", AWS_SECRET_ACCESS_KEY: "k" },
      fetcher,
    );

    expect(place.prefix).toBe("team/spend");
  });

  it.each([
    ["no region", { AWS_ACCESS_KEY_ID: "i", AWS_SECRET_ACCESS_KEY: "k" }],
    ["no key id", { AWS_REGION: "r", AWS_SECRET_ACCESS_KEY: "k" }],
    ["no secret", { AWS_REGION: "r", AWS_ACCESS_KEY_ID: "i" }],
  ])("a bucket with %s in the environment is unavailable", (_name, env) => {
    expect(() => spendLedgerOf(S3, "/", env, bucket().fetcher)).toThrow(
      "spendStore s3 needs its region",
    );
  });

  it("an endpoint with a password in it is refused before a request, and is not shown (#1400)", () => {
    const { calls, fetcher } = bucket();
    const open = (): unknown =>
      spendLedgerOf({ ...S3, endpoint: "https://root:HUNTER2@minio.test" }, "/", ENV, fetcher);

    expect(open).toThrow(/the S3 endpoint must be an http or https URL/u);
    expect(open).not.toThrow(/HUNTER2/u);
    expect(calls).toEqual([]);
  });

  it.each([
    ["create", (store: SpendStore) => store.create("k", "b")],
    ["list", (store: SpendStore) => store.keys("p/")],
    ["read", (store: SpendStore) => store.read("k")],
  ])("a bucket that answers 500 to a %s is unavailable, never zero", async (_name, call) => {
    const { store } = spendLedgerOf(S3, "/", ENV, bucket(500).fetcher);

    await expect(call(store)).rejects.toThrow(
      /the period spend ledger is not reachable: S3 \w+ failed: HTTP 500/u,
    );
  });

  it("an error that is not the bucket's goes through as it is", async () => {
    const broken = (() => Promise.reject(new TypeError("offline"))) as typeof fetch;
    const store = s3Store(
      new S3Client(
        {
          bucket: "b",
          region: "r",
          auth: { kind: "credentials", keys: { accessKeyId: "i", secretAccessKey: "k" } },
        },
        new SystemClock(),
        broken,
      ),
    );

    await expect(store.read("k")).rejects.toBeInstanceOf(TypeError);
    await expect(store.keys("p/")).rejects.toBeInstanceOf(TypeError);
  });
});

describe("periodBudgeted: two runs, one limit", () => {
  const context = (warned: string[]): CommandContext =>
    asFixture<CommandContext>({
      io: { cwd: "/", env: {}, trustedEnv: { GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "x" } },
      warn: (line: string) => {
        warned.push(line);
      },
    });
  const policy: GatesPolicy = {
    spendStore: { kind: "local-disk" },
    gates: {
      "pull-request": {
        eval: { maxSpend: "2 USD", maxTokens: 1000 },
        maxSpendPerPeriod: { maxSpend: "5 USD", window: "calendar-month" },
      },
    },
  };
  const now = new Date("2026-12-10T10:00:00.000Z");

  /** A store in memory; `onCreate` runs after each create (another run reserving at that moment). */
  function memory(onCreate: (objects: Map<string, string>) => void = () => undefined) {
    const objects = new Map<string, string>();
    const store: SpendStore = {
      create: (key, body) => {
        if (objects.has(key)) return Promise.reject(new Error("exists"));
        objects.set(key, body);
        onCreate(objects);
        return Promise.resolve();
      },
      keys: (prefix) =>
        Promise.resolve([...objects.keys()].filter((one) => one.startsWith(prefix))),
      read: (key) => Promise.resolve(objects.get(key)),
    };
    return { objects, store };
  }

  it("a run that sees another's reservation push the window past its limit backs off at $0", async () => {
    const other = record({
      invocation: "other",
      phase: "reserved",
      spentUsd: 4,
      reservedAt: now.toISOString(),
    });
    let isRaced = false;
    const { objects, store } = memory((all) => {
      if (isRaced) return;
      isRaced = true;
      all.set(keyOf(".agboss/eval-spend", other), JSON.stringify(other));
    });
    let ran = false;

    const call = periodBudgeted(
      context([]),
      "pull-request",
      policy,
      async () => {
        ran = true;
        return { spent: { usd: 1, tokens: 1 } };
      },
      now,
      store,
    );

    await expect(call).rejects.toThrow("another gate run reserved the same period limit");
    expect(ran).toBe(false);
    const own = [...objects.values()]
      .map((one) => JSON.parse(one) as SpendRecord)
      .filter((one) => one.invocation !== "other");
    expect(own.map((one) => [one.phase, one.spentUsd, one.runId, one.attempt])).toEqual([
      ["reserved", 2, "7", 1],
      ["settled", 0, "7", 1],
    ]);
  });

  it("a stage that throws keeps its whole reservation counted", async () => {
    const { objects, store } = memory();

    const call = periodBudgeted(
      context([]),
      "pull-request",
      policy,
      () => Promise.reject(new Error("crash")),
      now,
      store,
    );

    await expect(call).rejects.toThrow("crash");
    const settled = [...objects.values()]
      .map((one) => JSON.parse(one) as SpendRecord)
      .find((one) => one.phase === "settled");
    expect(settled).toMatchObject({ spentUsd: 2, spentTokens: 1000 });
  });

  it("a stage that cannot say what it spent counts its reservation; one that can counts that", async () => {
    const quiet = memory();
    await periodBudgeted(
      context([]),
      "pull-request",
      policy,
      () => Promise.resolve({}),
      now,
      quiet.store,
    );
    const said = memory();
    await periodBudgeted(
      context([]),
      "pull-request",
      policy,
      () => Promise.resolve({ spent: { usd: 0.25, tokens: 40 } }),
      now,
      said.store,
    );

    const settledOf = (objects: Map<string, string>) =>
      [...objects.values()]
        .map((one) => JSON.parse(one) as SpendRecord)
        .find((one) => one.phase === "settled");
    expect(settledOf(quiet.objects)).toMatchObject({ spentUsd: 2, spentTokens: 1000 });
    expect(settledOf(said.objects)).toMatchObject({ spentUsd: 0.25, spentTokens: 40 });
  });

  it("the stage runs under the clamped limits, and a settlement that cannot be written is a warning", async () => {
    const warned: string[] = [];
    const { store } = memory();
    const seen: GatesPolicy[] = [];
    let creates = 0;
    const failing: SpendStore = {
      ...store,
      create: (key, body) =>
        ++creates === 2 ? Promise.reject(new Error("disk full")) : store.create(key, body),
    };
    await store.create(
      keyOf(
        ".agboss/eval-spend",
        record({ invocation: "old", spentUsd: 4.5, spentTokens: 0, reservedAt: now.toISOString() }),
      ),
      JSON.stringify(
        record({ invocation: "old", spentUsd: 4.5, spentTokens: 0, reservedAt: now.toISOString() }),
      ),
    );

    await periodBudgeted(
      context(warned),
      "pull-request",
      policy,
      (clamped) => {
        seen.push(clamped);
        return Promise.resolve({ spent: { usd: 0.1, tokens: 1 } });
      },
      now,
      failing,
    );

    expect(seen[0]?.gates?.["pull-request"]?.eval).toMatchObject({
      maxSpend: "0.5 USD",
      maxTokens: 1000,
    });
    expect(warned).toEqual([
      "the period spend of this run was not settled (Error: disk full): its whole reservation stays counted",
    ]);
  });

  it("a limit with no store never runs: gate check refused it first, and the guard refuses it again", async () => {
    const { spendStore: _none, ...unstored } = policy;
    let ran = false;

    const call = periodBudgeted(context([]), "pull-request", unstored, () => {
      ran = true;
      return Promise.resolve({});
    });

    await expect(call).rejects.toMatchObject({ code: "gate.failed", kind: "gate" });
    expect(ran).toBe(false);
  });

  it("with no limit the stage runs as it is and nothing is read", async () => {
    let read = false;
    const store: SpendStore = {
      create: () => Promise.reject(new Error("no")),
      keys: () => {
        read = true;
        return Promise.resolve([]);
      },
      read: () => Promise.resolve(undefined),
    };
    const bare: GatesPolicy = { gates: { "pull-request": { eval: { maxTokens: 10 } } } };

    const ran = await periodBudgeted(
      context([]),
      "pull-request",
      bare,
      (given) => Promise.resolve({ given, spent: { usd: 0, tokens: 0 } }),
      now,
      store,
    );

    expect(ran.given).toBe(bare);
    expect(read).toBe(false);
    expect(periodCapsOf(bare, "pull-request")).toEqual([]);
  });

  it("the caps: the gate's own, then the project's, each with its limits", () => {
    expect(
      periodCapsOf(
        {
          eval: { maxSpendPerPeriod: { maxTokens: 9, window: "1d" } },
          gates: {
            schedule: { maxSpendPerPeriod: { maxSpend: "1.5 USD", window: "calendar-week" } },
          },
        },
        "schedule",
      ),
    ).toEqual([
      { scope: "gate", window: "calendar-week", maxSpendUsd: 1.5 },
      { scope: "project", window: "1d", maxTokens: 9 },
    ]);
  });
});

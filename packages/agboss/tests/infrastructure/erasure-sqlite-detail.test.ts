/**
 * #1471 (ADR-0037) — what the SQLite lease store writes for an erasure that its public methods do not show: the
 * block rows, the job rows it refuses to read when corrupt, the claim's refusal of another owner's thread, the
 * lease store's own data map executed, and the checkpoint that scrubs the log.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { randomIdGenerator, systemClock } from "../../src/infrastructure/clock.js";
import { answerOf } from "../../src/testing/contracts/pause-answer-data.js";
import { seconds } from "../../src/units/index.js";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import {
  boundToSource,
  isSourceErased,
} from "../../src/infrastructure/sqlite/sqlite-erasure-source.js";
import { treeGoneIn } from "../../src/infrastructure/sqlite/sqlite-erasure-trees.js";
import { scrubbingOn } from "../../src/infrastructure/sqlite/sqlite-scrub.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const make = () => {
  const connection = connectionTo(temporarySqlitePath());
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(new VirtualClock()),
    applicationContextOf({
      name: "erasure-application",
      version: "1.0.0",
      instanceId: "instance-1",
      startedAt: new Date(0),
      profiles: ["test"],
    }),
  );
  const rows = (sql: string, ...values: string[]) =>
    connection.database.prepare(sql).all(...values);
  return { connection, leases, rows };
};
const owner = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "t",
  ownerId,
});
const thread = (threadId: string): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId: "t",
  threadId,
});
const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "t" };

describe("#1471: the SQLite lease store's erasure rows", () => {
  it("a scope's block row carries its own key and an empty other, an actor's request none", async () => {
    const { leases, rows } = make();
    await leases.openErasure({ jobId: "o", selector: owner("u1"), options: "{}" });
    await leases.openErasure({ jobId: "h", selector: thread("th"), options: "{}" });
    await leases.openErasure({ jobId: "a", selector: tenant, options: "{}" });
    await leases.openErasure({
      jobId: "x",
      selector: { kind: ErasureKind.Actor, tenantId: "t", lookupHash: "hash" },
      options: "{}",
    });
    expect(
      rows("SELECT job_id, kind, owner_id, thread_id FROM agboss_erasure_blocks ORDER BY job_id"),
    ).toEqual([
      { job_id: "a", kind: "tenant", owner_id: "", thread_id: "" },
      { job_id: "h", kind: "thread", owner_id: "", thread_id: "th" },
      { job_id: "o", kind: "owner", owner_id: "u1", thread_id: "" },
    ]);
  });

  it("a block on an owner with the empty id blocks no start that names no owner", async () => {
    const { leases } = make();
    await leases.openErasure({ jobId: "o", selector: owner(""), options: "{}" });
    expect(await leases.claimExecutionId({ tenantId: "t", executionId: "a" })).toBe(true);
    await leases.openErasure({ jobId: "h", selector: thread(""), options: "{}" });
    expect(await leases.claimExecutionId({ tenantId: "t", executionId: "b", ownerId: "u" })).toBe(
      true,
    );
    await expect(
      leases.claimExecutionId({ tenantId: "t", executionId: "c", ownerId: "" }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
  });

  it("reads each kind of job back with its own key, and refuses a row that lost it", async () => {
    const { leases, connection } = make();
    const selectors = [
      owner("u1"),
      thread("th"),
      { kind: ErasureKind.Actor as const, tenantId: "t", lookupHash: "hash" },
      tenant,
    ];
    for (const [index, selector] of selectors.entries()) {
      const job = await leases.openErasure({ jobId: `j${String(index)}`, selector, options: "{}" });
      expect(job.selector).toEqual(selector);
      expect((await leases.erasureJobOf(job.jobId))?.selector).toEqual(selector);
    }
    for (const [column, job] of [
      ["owner_id", "j0"],
      ["thread_id", "j1"],
      ["actor_hash", "j2"],
    ] as const)
      expect(() => {
        connection.database.exec(
          `UPDATE agboss_erasure_jobs SET ${column} = NULL WHERE job_id = '${job}'`,
        );
      }).not.toThrow();
    for (const job of ["j0", "j1", "j2"])
      expect(() => leases.erasureJobOf(job)).toThrow(
        "an erasure job row lacks the key its kind names",
      );
  });

  it("a second request of an actor selector with no actor attached finds the first", async () => {
    const { leases } = make();
    const selector = { kind: ErasureKind.Actor as const, tenantId: "t", lookupHash: "hash" };
    const first = await leases.openErasure({ jobId: "a", selector, options: "{}" });
    expect((await leases.openErasure({ jobId: "b", selector, options: "{}" })).jobId).toBe(
      first.jobId,
    );
  });

  it("a request for the tenant ends its actor requests once, and not again while its own runs", async () => {
    const { leases } = make();
    const actor = {
      sealedActorId: "seal",
      rewrites: [{ lookupHash: "h", pseudonym: "p", anonymiseOrgId: false, keyChecks: ["k"] }],
    } as const;
    await leases.openErasure({ jobId: "t1", selector: tenant, options: "{}" });
    await leases.openErasure({
      jobId: "a",
      selector: { kind: ErasureKind.Actor, tenantId: "t", lookupHash: "h" },
      options: "{}",
      actor,
    });
    expect((await leases.openErasure({ jobId: "t2", selector: tenant, options: "{}" })).jobId).toBe(
      "t1",
    );
    expect((await leases.erasureJobOf("a"))?.status).toBe("erasing");
  });
});

describe("#1471: the claim writes a fence row only when it carries a key", () => {
  it("none for a claim with no key, one with the keys it names for any other", async () => {
    const { leases, rows } = make();
    await leases.claimExecutionId({ tenantId: "t", executionId: "a" });
    expect(rows("SELECT 1 FROM agboss_tree_fences")).toEqual([]);
    await leases.claimExecutionId({ tenantId: "t", executionId: "b", ownerId: "u" });
    await leases.claimExecutionId({ tenantId: "t", executionId: "c", threadId: "th" });
    expect(
      rows(
        "SELECT root_execution_id AS r, owner_id AS o, thread_id AS th FROM agboss_tree_fences ORDER BY 1",
      ),
    ).toEqual([
      { r: "b", o: "u", th: null },
      { r: "c", o: null, th: "th" },
    ]);
  });
});

describe("#1471: the claim of a thread of another owner", () => {
  const records = (connection: ReturnType<typeof make>["connection"]) => {
    connection.database.exec(
      "CREATE TABLE thread_owners (tenant_id TEXT, thread_id TEXT, owner TEXT)",
    );
    connection.database.exec("INSERT INTO thread_owners VALUES ('t', 'th', 'u1')");
  };

  it("is refused with the thread's name and nothing else, and a claim of its own or a free thread is not", async () => {
    const { leases, connection } = make();
    records(connection);
    const refused = await leases
      .claimExecutionId({ tenantId: "t", executionId: "a", ownerId: "u2", threadId: "th" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    expect(refused).toMatchObject({
      message: 'Thread "th" belongs to another owner',
      details: { thread: "th" },
    });
    expect(
      await leases.claimExecutionId({
        tenantId: "t",
        executionId: "b",
        ownerId: "u1",
        threadId: "th",
      }),
    ).toBe(true);
    expect(
      await leases.claimExecutionId({
        tenantId: "t",
        executionId: "c",
        ownerId: "u2",
        threadId: "free",
      }),
    ).toBe(true);
    expect(await leases.claimExecutionId({ tenantId: "t", executionId: "d", threadId: "th" })).toBe(
      true,
    );
    expect(await leases.claimExecutionId({ tenantId: "t", executionId: "e", ownerId: "u2" })).toBe(
      true,
    );
    expect(
      await leases.claimExecutionId({
        tenantId: "other",
        executionId: "f",
        ownerId: "u2",
        threadId: "th",
      }),
    ).toBe(true);
  });
});

describe("#1471: the lease store's data map, executed", () => {
  it("clears the free text of the fence rows of the scope, and of the tenant", async () => {
    const { leases } = make();
    await leases.claimExecutionId({
      tenantId: "t",
      executionId: "a",
      ownerId: "u1",
      threadId: "th",
    });
    await leases.claimExecutionId({ tenantId: "t", executionId: "b", ownerId: "u2" });
    const erase = (scope: ErasureScope) =>
      leases.eraseData({ scope, keys: () => Promise.resolve({ roots: [], threads: [] }) });
    const done = (cleared: number) => ({
      // no worker refused any of its work (#786)
      erased: { agboss_wake_refusals: 0 },
      tombstoned: {},
      cleared: { agboss_tree_fences: cleared },
      notSelected: [],
    });
    expect(await erase(owner("u1"))).toEqual(done(1));
    expect(await erase(thread("th"))).toEqual(done(1));
    expect(await erase(tenant)).toEqual(done(2));
  });
});

describe("#1471: every erasure write of the lease store waits for another process's lock", () => {
  const writes: readonly [
    string,
    (leases: ReturnType<typeof make>["leases"]) => Promise<unknown>,
  ][] = [
    [
      "openErasure",
      (leases) => leases.openErasure({ jobId: "j", selector: tenant, options: "{}" }),
    ],
    ["claimErasure", (leases) => leases.claimErasure("j", seconds(30))],
    ["cancelErasure", (leases) => leases.cancelErasure("j")],
    ["markErased", (leases) => leases.markErased({ tenantId: "t", rootExecutionId: "r" })],
    [
      "eraseData",
      (leases) =>
        leases.eraseData({
          scope: tenant,
          keys: () => Promise.resolve({ roots: [], threads: [] }),
        }),
    ],
  ];

  it.each(writes)(
    "%s held past the deadline is StoreError.LockTimeout, never `database is locked`",
    async (_name, write) => {
      const path = temporarySqlitePath();
      const connection = connectionTo(path);
      const leases = new SqliteExecutionLeaseRepository(
        connection,
        storeClockOf(new VirtualClock()),
        applicationContextOf({
          name: "a",
          version: "1.0.0",
          instanceId: "i",
          startedAt: new Date(0),
          profiles: ["test"],
        }),
      );
      const holder = new DatabaseSync(path);
      holder.exec("PRAGMA busy_timeout = 0");
      holder.exec("BEGIN IMMEDIATE");
      let looks = 0;
      const spy = vi
        .spyOn(systemClock, "monotonicNow")
        .mockImplementation(() => (looks += 3_600_000));
      try {
        const failed = await (async () => write(leases))().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failed).toBeInstanceOf(StoreError.LockTimeout);
      } finally {
        spy.mockRestore();
        holder.exec("ROLLBACK");
        holder.close();
      }
    },
  );
});

describe("#1471: the checkpoint that scrubs the log", () => {
  const connectionAnswering = (answer: unknown) => ({
    path: "/some/file.sqlite",
    rewrite: { problem: () => Promise.resolve(undefined) },
    serve: <T>(work: () => T) => Promise.resolve(work()),
    database: { prepare: () => ({ get: () => answer }) },
  });

  it("names the file and is clean only when the log was emptied", async () => {
    const scrub = (answer: unknown) => scrubbingOn(() => connectionAnswering(answer) as never)();
    expect(await scrub({ busy: 0, log: 0, checkpointed: 0 })).toEqual({
      file: "/some/file.sqlite",
      isClean: true,
    });
    expect(await scrub({ busy: 1 })).toEqual({ file: "/some/file.sqlite", isClean: false });
    expect(await scrub({ busy: 0n })).toEqual({ file: "/some/file.sqlite", isClean: true });
    await expect(scrub(undefined)).rejects.toThrow();
  });

  it("really checkpoints a file", async () => {
    const { connection } = make();
    expect(await scrubbingOn(() => connection)()).toEqual({ file: connection.path, isClean: true });
  });
});

describe("#1471/#1621: SQLite erasure late writes, refusals, source binding, tree marks, and fork keys", () => {
  it("names savePauseAnswer when rejecting a late pause answer on an erased tree", async () => {
    const { connection, leases } = make();
    const records = new SqliteExecutionRecordRepository(
      connection,
      new VirtualClock(),
      applicationContextOf({
        name: "erasure-application",
        version: "1.0.0",
        instanceId: "instance-1",
        startedAt: new Date(0),
        profiles: ["test"],
      }),
      randomIdGenerator,
    );
    await leases.markErased({ tenantId: "t", rootExecutionId: "r-erased" });
    await expect(
      records.savePauseAnswer("t", "r-erased", answerOf("alice", true, "step-1")),
    ).rejects.toMatchObject({ details: { effect: "savePauseAnswer" } });
  });

  it("forgets SQLite wake refusals on successful finishErasure, cancelErasure, and markErased", async () => {
    const { connection, leases } = make();
    const db = connection.database;
    const insertRefusal = db.prepare(
      `INSERT INTO agboss_wake_refusals (
        tenant_id, kind, row_id, application_name, build_id, root_execution_id,
        build_sequence, row_version, reason, attempts, refused_at, next_attempt_at
      ) VALUES ('t', ?, ?, 'app', '', ?, 0, '1', 'failed', 1, 0, 1000)`,
    );
    const opened = await leases.openErasure({
      jobId: "job-fin",
      selector: owner("u1"),
      options: "{}",
    });
    const claimed = await leases.claimErasure(opened.jobId, seconds(60));
    if (claimed === undefined) throw new Error("expected claim");
    await leases.openErasure({ jobId: "job-can", selector: owner("u2"), options: "{}" });
    insertRefusal.run("erasure", "job-fin", "");
    insertRefusal.run("erasure", "job-can", "");
    insertRefusal.run("erasure", "job-other", "");
    insertRefusal.run("root", "root-1", "root-1");
    insertRefusal.run("root", "root-2", "root-2");

    const has = (kind: string, rowId: string) =>
      db
        .prepare(
          "SELECT 1 FROM agboss_wake_refusals WHERE tenant_id = 't' AND kind = ? AND row_id = ?",
        )
        .get(kind, rowId) !== undefined;

    expect(await leases.finishErasure({ ...claimed, epoch: claimed.epoch - 1 }, "{}")).toBe(false);
    expect(has("erasure", "job-fin")).toBe(true);
    expect(await leases.finishErasure(claimed, "{}")).toBe(true);
    expect(has("erasure", "job-fin")).toBe(false);
    expect(has("erasure", "job-other")).toBe(true);

    expect((await leases.cancelErasure("job-can")).kind).toBe("cancelled");
    expect(has("erasure", "job-can")).toBe(false);
    expect(has("erasure", "job-other")).toBe(true);

    await leases.markErased({ tenantId: "t", rootExecutionId: "root-1" });
    expect(has("root", "root-1")).toBe(false);
    expect(has("root", "root-2")).toBe(true);
  });

  it("checks source owner and thread blocks from fence rows and handles keyless source in boundToSource", async () => {
    const ownerCase = make();
    await ownerCase.leases.claimExecutionId({
      tenantId: "t",
      executionId: "src-owner",
      ownerId: "u1",
      threadId: "th1",
    });
    await ownerCase.leases.openErasure({ jobId: "j-o", selector: owner("u1"), options: "{}" });
    expect(
      isSourceErased(ownerCase.connection.database, {
        tenantId: "t",
        rootExecutionId: "src-owner",
      }),
    ).toBe(true);

    const threadCase = make();
    await threadCase.leases.claimExecutionId({
      tenantId: "t",
      executionId: "src-thread",
      ownerId: "u1",
      threadId: "th1",
    });
    await threadCase.leases.openErasure({ jobId: "j-t", selector: thread("th1"), options: "{}" });
    expect(
      isSourceErased(threadCase.connection.database, {
        tenantId: "t",
        rootExecutionId: "src-thread",
      }),
    ).toBe(true);

    const bareCase = make();
    await bareCase.leases.claimExecutionId({ tenantId: "t", executionId: "src-bare" });
    const shadow = queuedRoot("shadow", { tenantId: "t", sourceExecutionId: "src-bare" });
    expect(boundToSource(bareCase.connection.database, shadow)).toStrictEqual({
      ...shadow,
      ownerId: undefined,
    });
  });

  it("names tree marks when treeGoneIn reads a corrupt row", () => {
    const { connection } = make();
    const db = connection.database;
    const origPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementationOnce((sql: string) => {
      const stmt = origPrepare(sql);
      vi.spyOn(stmt, "get").mockReturnValueOnce({ is_erased: "bad" });
      return stmt;
    });
    expect(() => treeGoneIn(db, { tenantId: "t", executionId: "x" })).toThrow(
      StoreError.UnreadableRecord,
    );
    spy.mockRestore();
    const spy2 = vi.spyOn(db, "prepare").mockImplementationOnce((sql: string) => {
      const stmt = origPrepare(sql);
      vi.spyOn(stmt, "get").mockReturnValueOnce({ is_erased: "bad" });
      return stmt;
    });
    expect(() => treeGoneIn(db, { tenantId: "t", executionId: "x" })).toThrow(/tree marks/);
    spy2.mockRestore();
  });

  it("writes origin ownerId/threadId onto a keyless source fence only when provided", async () => {
    const { leases, rows } = make();
    for (const id of ["src-none", "src-owner", "src-thread"])
      await leases.claimExecutionId({ tenantId: "t", executionId: id });
    await leases.claimExecutionId({
      tenantId: "t",
      executionId: "f-none",
      forkedFrom: { rootExecutionId: "src-none" },
    });
    await leases.claimExecutionId({
      tenantId: "t",
      executionId: "f-owner",
      forkedFrom: { rootExecutionId: "src-owner", ownerId: "u1" },
    });
    await leases.claimExecutionId({
      tenantId: "t",
      executionId: "f-thread",
      forkedFrom: { rootExecutionId: "src-thread", threadId: "th1" },
    });
    expect(
      rows(
        "SELECT root_execution_id, owner_id, thread_id FROM agboss_tree_fences WHERE root_execution_id LIKE 'src-%' ORDER BY root_execution_id",
      ).map((row) => ({ ...row })),
    ).toStrictEqual([
      { root_execution_id: "src-owner", owner_id: "u1", thread_id: null },
      { root_execution_id: "src-thread", owner_id: null, thread_id: "th1" },
    ]);
  });
});

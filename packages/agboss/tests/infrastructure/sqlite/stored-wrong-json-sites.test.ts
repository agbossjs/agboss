/**
 * #1230 (#1121, #1166, #1194): a stored value that IS JSON but of the wrong type for its record (null, a
 * number, a string, an array), a column of the wrong type (a BLOB where text is kept) and a text nested
 * too deep are the coded `StoreError.UnreadableRecord` at every core SQLite / disk / object-store reader,
 * as a text that is no JSON is — never a raw ZodError, TypeError or RangeError, and no stored value in the error.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { acceptedOf } from "../../../src/a2a/client/a2a-message.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import {
  MAX_STORED_JSON_DEPTH,
  parsedStoredJson,
  readStoredRow,
} from "../../../src/core/stored-json.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { LocalDiskFileRepository } from "../../../src/infrastructure/local-disk-file.repository.js";
import { pauseKeyOf } from "../../../src/infrastructure/pause-record.js";
import {
  completionOfBody,
  expiryOfBody,
  ownerOfEntryBody,
  storedMetadataOf,
} from "../../../src/infrastructure/s3/s3-file-layout.js";
import { directMessageOf } from "../../../src/infrastructure/sqlite/sqlite-a2a-direct-message-rows.js";
import { messageOf, taskOf } from "../../../src/infrastructure/sqlite/sqlite-a2a-task-rows.js";
import { SqliteExecutionAuditLogRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-audit-log.repository.js";
import { SqliteExecutionHistoryRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionTreeRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { SqliteFencedEffectRepository } from "../../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteMeshRequestRepository } from "../../../src/infrastructure/sqlite/sqlite-mesh-request.repository.js";
import { recordOf } from "../../../src/infrastructure/sqlite/sqlite-outbound-call-schema.js";
import { SqliteOutboundCallRepository } from "../../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { SqlitePausedExecutionRepository } from "../../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { PAUSES_SCHEMA } from "../../../src/infrastructure/sqlite/sqlite-pause-schema.js";
import { toMailbox } from "../../../src/infrastructure/sqlite/sqlite-pause-notice-schema.js";
import { businessKeyOf } from "../../../src/testing/contracts/fenced-effect-data.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { hours } from "../../../src/units/index.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";
import { pauseJson } from "./stored-rows.fixtures.js";
import { z } from "zod";

const SECRET = "ssn-078-05-1230";
/** JSON of the wrong type for a record: nothing, a number, a text, a list. The secret rides in the ones that carry a value. */
const TEXTS: readonly (readonly [string, string])[] = [
  ["null", "null"],
  ["a number", "42"],
  ["a string", JSON.stringify(SECRET)],
  ["an array", JSON.stringify([SECRET, { startInput: SECRET }])],
];
const iso = "2026-01-05T09:00:00.000Z";
const clock = new VirtualClock(new Date(0));

/** The error `read` throws (a promise rejects as it throws). */
async function thrownBy(read: () => unknown): Promise<unknown> {
  return Promise.resolve()
    .then(read)
    .then(
      () => new Error("it was read"),
      (thrown: unknown) => thrown,
    );
}

/** The refusal: the coded class, its record and ids, no stored value anywhere. */
async function refused(read: () => unknown, record: string, ids: string): Promise<void> {
  const error = await thrownBy(read);
  expect(error, "the read must refuse with the coded error").toBeInstanceOf(
    StoreError.UnreadableRecord,
  );
  if (!(error instanceof StoreError.UnreadableRecord)) throw new TypeError("not the coded error");
  expect(error.code).toBe("store.unreadable-record");
  expect(error.record).toBe(record);
  expect(error.ids).toBe(ids);
  const shown = inspect(error, { depth: 12 });
  expect(shown).not.toContain(SECRET);
  expect(shown).not.toContain("startInput");
}

const folders: string[] = [];
afterAll(() => {
  for (const each of folders) rmSync(each, { recursive: true, force: true });
});

const taskRow = (changes: Record<string, unknown>): Record<string, unknown> => ({
  endpoint: "orders-a2a-expose",
  tenant_id: "default",
  task_id: "task-1",
  owner_id: "",
  context_id: "c-1",
  skill: "s",
  state: "TASK_STATE_WORKING",
  status: "{}",
  version: 1,
  accepted_at: iso,
  status_at: iso,
  caller_peer: null,
  mesh_body_hash: null,
  ...changes,
});
const directRow = (changes: Record<string, unknown>): Record<string, unknown> => ({
  endpoint: "orders-a2a-expose",
  tenant_id: "default",
  owner_id: "",
  message_id: "message-1",
  request_hash: "h",
  skill: "s",
  context_id: "c-1",
  state: "completed",
  attempt_id: "a-1",
  calls_model: 0,
  created_at: iso,
  started_at: iso,
  expires_at: iso,
  caller_peer: null,
  mesh_body_hash: null,
  reply: "{}",
  completed_at: iso,
  ...changes,
});
const mailboxRow = (changes: Record<string, unknown>): Record<string, unknown> => ({
  tenant_id: "default",
  pause_id: "p1",
  recipient: "r",
  notices: "[]",
  delivered: 0,
  attempts: 0,
  next_attempt_at: iso,
  head_written_at: null,
  is_dead: 0,
  problem: null,
  claim_token: null,
  claimed_until: null,
  ...changes,
});

describe.each(TEXTS)(
  "#1230: JSON of the wrong type (%s) is the coded unreadable refusal",
  (_name, WRONG) => {
    it("an a2a task's status", async () => {
      await refused(() => taskOf(taskRow({ status: WRONG })), "a2a task status", "taskId task-1");
    });

    it("an a2a direct message's reply", async () => {
      await refused(
        () => directMessageOf(directRow({ reply: WRONG })),
        "a2a direct message reply",
        "messageId message-1",
      );
    });

    it("a pause notice mailbox", async () => {
      await refused(
        () => toMailbox(mailboxRow({ notices: WRONG })),
        "pause notice mailbox",
        `pause ${pauseKeyOf("default", "p1")}`,
      );
    });

    it("a pause row's pause column", async () => {
      const path = temporarySqlitePath();
      const connection = connectionTo(path);
      connection.database.exec(PAUSES_SCHEMA);
      connection.database
        .prepare(
          "INSERT INTO pauses (tenant_id, pause_id, step_key, root_execution_id, status, is_sent, pause, answer, resolution, resolved_at) VALUES ('default', 'p1', 'run-1:s:1', 'run-1', 'resolved', 1, ?, NULL, 'replied', '2026-01-05T09:05:00.000Z')",
        )
        .run(WRONG);
      const pauses = new SqlitePausedExecutionRepository(connectionTo(path), clock);

      await refused(
        () => pauses.findByTenantIdAndPauseId("default", "p1"),
        "pause",
        `pause ${pauseKeyOf("default", "p1")}`,
      );
    });

    it("an audit event row", async () => {
      const connection = connectionTo(temporarySqlitePath());
      const audit = new SqliteExecutionAuditLogRepository(connection);
      connection.database
        .prepare(
          "INSERT INTO execution_lease_events (tenant_id, root_execution_id, occurred_at, record) VALUES ('default', 'run-1', 1, ?)",
        )
        .run(WRONG);

      await refused(
        () => audit.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("default", "run-1"),
        "execution audit event",
        "",
      );
    });

    it("an outbound call record", async () => {
      const connection = connectionTo(temporarySqlitePath());
      const calls = new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock()));
      connection.database
        .prepare(
          "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, expires_at, record, business_key) VALUES ('s', 'i', 'charge', 'default', 'run-1', 'pending', NULL, ?, NULL)",
        )
        .run(WRONG);

      // Listing marks the damaged row unreadable from its columns (#1843)
      const listed = await calls.findAllByTenantIdAndRootExecutionId("default", "run-1");
      expect(listed).toMatchObject([
        {
          tenantId: "default",
          rootExecutionId: "run-1",
          name: "charge",
          status: "pending",
          unreadable: true,
        },
      ]);
      expect(inspect(listed, { depth: 12 })).not.toContain(SECRET);

      // Reading ONE call still refuses with UnreadableRecord
      await refused(() => recordOf({ record: WRONG }), "outbound call record", "");
    });

    it("a business key's facts", async () => {
      const clock = new VirtualClock();
      const connection = connectionTo(temporarySqlitePath());
      const application = applicationContextOf({
        name: "fenced-application",
        version: "1.0.0",
        instanceId: "instance-1",
        startedAt: clock.now(),
        profiles: ["test"],
      });
      const effects = new SqliteFencedEffectRepository(connection, storeClockOf(clock));
      const leases = new SqliteExecutionLeaseRepository(
        connection,
        storeClockOf(clock),
        application,
      );
      const lease = await leases.acquire("default", "execution-1", hours(1));
      if (lease === undefined) throw new Error("the lease is held");
      const business = businessKeyOf(lease);
      await effects.runOnce(business, () => "done");
      connection.database.prepare("UPDATE fenced_effect_business_results SET facts = ?").run(WRONG);

      await refused(
        () => effects.runOnce(business, () => "again"),
        "fenced effect facts",
        "name charge",
      );
    });

    it("an a2a file's metadata on disk", async () => {
      const folder = mkdtempSync(join(tmpdir(), "agboss-1230-files-"));
      folders.push(folder);
      const files = new LocalDiskFileRepository({ kind: "local-disk", directory: folder });
      const name = (text: string) => createHash("sha256").update(text).digest("hex");
      mkdirSync(join(folder, name("default")), { recursive: true });
      writeFileSync(join(folder, name("default"), `${name("file-1")}.json`), WRONG);

      await refused(
        () => files.findMetadata({ tenantId: "default", fileId: "file-1" }),
        "a2a file metadata",
        "",
      );
    });

    it("an a2a file's metadata, index entry, completion and expiry in an object store", async () => {
      await refused(
        () => storedMetadataOf(Buffer.from(`${WRONG}\nbytes`)),
        "a2a file metadata",
        "",
      );
      await refused(() => ownerOfEntryBody(Buffer.from(WRONG)), "a2a file index entry", "");
      await refused(() => completionOfBody(Buffer.from(WRONG)), "file completion", "");
      await refused(() => expiryOfBody(Buffer.from(WRONG)), "file completion", "");
    });

    it("an a2a call's stored reply message", async () => {
      await refused(
        () =>
          acceptedOf(
            { kind: "message", message: WRONG, mesh: false } as never,
            undefined,
            false,
            "m",
          ),
        "a2a call reply message",
        "",
      );
    });
  },
);

describe("#1230: an object without what a record has at least is the coded unreadable refusal", () => {
  it.each(["{}", '{"kind":5}', '{"name":"charge"}'])(
    "an audit event row and an outbound call record of %s",
    async (text) => {
      const connection = connectionTo(temporarySqlitePath());
      const audit = new SqliteExecutionAuditLogRepository(connection);
      connection.database
        .prepare(
          "INSERT INTO execution_lease_events (tenant_id, root_execution_id, occurred_at, record) VALUES ('default', 'run-1', 1, ?)",
        )
        .run(text);
      const calls = new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock()));
      connection.database
        .prepare(
          "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, expires_at, record, business_key) VALUES ('s', 'i', 'charge', 'default', 'run-1', 'pending', NULL, ?, NULL)",
        )
        .run(text);

      await refused(
        () => audit.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("default", "run-1"),
        "execution audit event",
        "",
      );
      const listed = await calls.findAllByTenantIdAndRootExecutionId("default", "run-1");
      expect(listed).toMatchObject([
        {
          tenantId: "default",
          rootExecutionId: "run-1",
          name: "charge",
          status: "pending",
          unreadable: true,
        },
      ]);
      await refused(() => recordOf({ record: text }), "outbound call record", "");
    },
  );

  it.each(["{}", '{"tenantId":"t"}', '{"tenantId":"t","fileId":"f","ownerId":"o"}'])(
    "an a2a file's metadata and an index entry of %s lacking a field",
    async (text) => {
      await refused(() => storedMetadataOf(Buffer.from(`${text}\nbytes`)), "a2a file metadata", "");
      if (text !== '{"tenantId":"t"}') return;
      await refused(() => ownerOfEntryBody(Buffer.from(text)), "a2a file index entry", "");
    },
  );

  it("a completion or an expiry entry without its fields", async () => {
    await refused(
      () => completionOfBody(Buffer.from('{"tenantId":"t","ownerId":"o"}')),
      "file completion",
      "",
    );
    await refused(() => expiryOfBody(Buffer.from("{}")), "file completion", "");
  });
});

describe("#1230: a stored value that is any JSON is a value, not a refusal", () => {
  it("a tree value, a mesh response and an a2a message reply may be null, a number, a text or a list", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const trees = new SqliteExecutionTreeRepository(connection);
    for (const [name, json] of TEXTS)
      connection.database
        .prepare("INSERT INTO execution_tree_keys VALUES ('default', 'run-1', ?, ?)")
        .run(name, json);

    await expect(
      trees.findByIdInTree({ tenantId: "default", rootExecutionId: "run-1" }, "null"),
    ).resolves.toBeNull();
    await expect(
      trees.findByIdInTree({ tenantId: "default", rootExecutionId: "run-1" }, "a number"),
    ).resolves.toBe(42);
    expect(messageOf({ ...messageRowOf(), reply: "null" })).toMatchObject({ reply: null });
  });
});

const messageRowOf = (): Record<string, unknown> => ({
  endpoint: "orders-a2a-expose",
  tenant_id: "default",
  owner_id: "",
  message_id: "message-1",
  request_hash: "h",
  task_id: "task-1",
  saved_at: iso,
});

describe("#1230: a stored text nested too deep is unreadable, never walked", () => {
  const deep = (depth: number): string => `${"[".repeat(depth)}${"]".repeat(depth)}`;

  it("an execution tree value 100 000 deep is the coded refusal, not a RangeError", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const trees = new SqliteExecutionTreeRepository(connection);
    connection.database
      .prepare("INSERT INTO execution_tree_keys VALUES ('default', 'run-1', 'k1', ?)")
      .run(deep(100_000));
    connection.database
      .prepare("INSERT INTO execution_tree_keys VALUES ('default', 'run-1', 'k2', ?)")
      .run(deep(MAX_STORED_JSON_DEPTH));

    await refused(
      () => trees.findByIdInTree({ tenantId: "default", rootExecutionId: "run-1" }, "k1"),
      "execution tree value",
      "key k1",
    );
    await expect(
      trees.findByIdInTree({ tenantId: "default", rootExecutionId: "run-1" }, "k2"),
    ).resolves.toBeDefined();
  });

  it("the bound is on nesting only: brackets inside strings, escapes and long flat lists do not count", () => {
    const text = JSON.stringify({
      note: "[[[[".repeat(1000),
      quote: '\\"[[[[',
      flat: Array.from({ length: 5000 }, () => [1]),
    });

    expect(() => parsedStoredJson({ what: "x", text })).not.toThrow();
    expect(() => parsedStoredJson({ what: "x", text: deep(MAX_STORED_JSON_DEPTH + 1) })).toThrow(
      StoreError.UnreadableRecord,
    );
    expect(() =>
      parsedStoredJson({ what: "x", text: `{"a":${deep(MAX_STORED_JSON_DEPTH)}}` }),
    ).toThrow(StoreError.UnreadableRecord);
  });

  it("the depth check is iterative: a valid text 3 000 000 deep is the coded refusal, never a RangeError", () => {
    const error = thrownSync(() => parsedStoredJson({ what: "x", text: deep(3_000_000) }));

    expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
    expect(error).not.toMatchObject({ isNotJson: true });
  });

  it("a text that is no JSON stays the not-JSON refusal, however deep", () => {
    const error = thrownSync(() => parsedStoredJson({ what: "x", text: "[".repeat(1_000_000) }));

    expect(error).toMatchObject({ isNotJson: true });
  });
});

/** The error a synchronous read throws. */
function thrownSync(read: () => unknown): unknown {
  try {
    read();
  } catch (error) {
    return error;
  }
  return new Error("it was read");
}

describe("#1230: a column of the wrong type is the coded unreadable refusal", () => {
  const BLOB = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

  it.each([
    ["an a2a task's status", () => taskOf(taskRow({ status: BLOB })), "a2a task", "taskId task-1"],
    [
      "an a2a direct message's reply",
      () => directMessageOf(directRow({ reply: BLOB })),
      "a2a direct message",
      "messageId message-1",
    ],
    [
      "a pause notice mailbox's notices",
      () => toMailbox(mailboxRow({ notices: BLOB })),
      "pause notice mailbox",
      `pause ${pauseKeyOf("default", "p1")}`,
    ],
    [
      "an a2a message's reply",
      () => messageOf({ ...messageRowOf(), reply: BLOB }),
      "a2a message",
      "messageId message-1",
    ],
  ])("%s", async (_name, read, record, ids) => {
    await refused(read, record, ids);
  });

  it("a stored row of any table: the schema's own error is the cause, only its field paths are named", () => {
    const error = thrownSync(() =>
      readStoredRow({ what: "x", row: { a: BLOB }, schema: z.object({ a: z.string() }) }),
    );

    expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
    expect(error).toMatchObject({ fields: "a", ids: "" });
  });

  it("a history row, an execution tree value, an audit row and a mesh response", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const history = new SqliteExecutionHistoryRepository(connection);
    connection.database
      .prepare(
        "INSERT INTO execution_history (tenant_id, execution_id, thread_id, started_at, started_ms, ended_at, workflow, route, status, feedback_count, anomaly_count, payload_compacted, record) VALUES ('default', 'run-1', 't-1', ?, 0, NULL, 'w', 'r', 'completed', 0, 0, 0, ?)",
      )
      .run(iso, BLOB);
    const trees = new SqliteExecutionTreeRepository(connection);
    connection.database
      .prepare("INSERT INTO execution_tree_keys VALUES ('default', 'run-1', 'k1', ?)")
      .run(BLOB);
    const audit = new SqliteExecutionAuditLogRepository(connection);
    connection.database
      .prepare(
        "INSERT INTO execution_lease_events (tenant_id, root_execution_id, occurred_at, record) VALUES ('default', 'run-1', 1, ?)",
      )
      .run(BLOB);
    const mesh = new SqliteMeshRequestRepository(connection);
    const key = { tenantId: "default", peer: "peer-1", idempotencyKey: "key-1" };
    await mesh.saveIfAbsent({
      ...key,
      tool: "t",
      requestHash: "h",
      createdAt: iso,
      attemptId: "a",
      expiresAt: iso,
      lockedUntil: iso,
    });
    connection.database.prepare("UPDATE mesh_requests SET response = ?").run(BLOB);

    await refused(
      () => history.findByTenantIdAndExecutionId("default", "run-1"),
      "execution history record",
      "executionId run-1",
    );
    await refused(
      () => trees.findByIdInTree({ tenantId: "default", rootExecutionId: "run-1" }, "k1"),
      "execution tree value",
      "key k1",
    );
    await refused(
      () => audit.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("default", "run-1"),
      "execution audit event",
      "",
    );
    await refused(() => mesh.findByKey(key), "mesh request", "peer peer-1, idempotencyKey key-1");
  });

  it("an outbound call row's record", async () => {
    const connection = connectionTo(temporarySqlitePath());
    const calls = new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock()));
    connection.database
      .prepare(
        "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, expires_at, record, business_key) VALUES ('s', 'i', 'charge', 'default', 'run-1', 'pending', NULL, ?, NULL)",
      )
      .run(BLOB);

    const listed = await calls.findAllByTenantIdAndRootExecutionId("default", "run-1");
    expect(listed).toMatchObject([
      {
        tenantId: "default",
        rootExecutionId: "run-1",
        name: "charge",
        status: "pending",
        unreadable: true,
      },
    ]);
    await refused(() => recordOf({ record: BLOB }), "outbound call record", "");
  });

  it("a fenced effect's stored result and facts, replayed", async () => {
    const clock = new VirtualClock();
    const connection = connectionTo(temporarySqlitePath());
    const application = applicationContextOf({
      name: "fenced-application",
      version: "1.0.0",
      instanceId: "instance-1",
      startedAt: clock.now(),
      profiles: ["test"],
    });
    const effects = new SqliteFencedEffectRepository(connection, storeClockOf(clock));
    const leases = new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), application);
    const lease = await leases.acquire("default", "execution-1", hours(1));
    if (lease === undefined) throw new Error("the lease is held");
    const business = businessKeyOf(lease);
    await effects.runOnce(business, () => "done");
    connection.database.prepare("UPDATE fenced_effect_business_results SET result = ?").run(BLOB);

    await refused(() => effects.runOnce(business, () => "again"), "fenced effect", "name charge");
  });

  it("a pause row's pause column", async () => {
    const path = temporarySqlitePath();
    const connection = connectionTo(path);
    connection.database.exec(PAUSES_SCHEMA);
    connection.database
      .prepare(
        "INSERT INTO pauses (tenant_id, pause_id, step_key, root_execution_id, status, is_sent, pause, answer, resolution, resolved_at) VALUES ('default', 'p1', 'run-1:s:1', 'run-1', 'resolved', 1, ?, NULL, 'replied', '2026-01-05T09:05:00.000Z')",
      )
      .run(BLOB);
    connection.database
      .prepare(
        "INSERT INTO pauses (tenant_id, pause_id, step_key, root_execution_id, status, is_sent, pause, answer, resolution, resolved_at) VALUES ('default', 'p2', 'run-1:s:2', 'run-1', 'resolved', 1, ?, ?, 'replied', '2026-01-05T09:05:00.000Z')",
      )
      .run(pauseJson, BLOB);
    const pauses = new SqlitePausedExecutionRepository(connectionTo(path), clock);

    await refused(
      () => pauses.findByTenantIdAndPauseId("default", "p1"),
      "pause",
      `pause ${pauseKeyOf("default", "p1")}`,
    );
    await refused(
      () => pauses.findByTenantIdAndPauseId("default", "p2"),
      "pause",
      `pause ${pauseKeyOf("default", "p2")}`,
    );
  });
});

/**
 * #1324b (the environment flip): the keys that make a payment's fingerprint and a PII token must not
 * change with the way they are resolved. The expected values below were captured on main BEFORE the
 * flip, from fixed key texts; they are literals, never recomputed — a different value is a different
 * fingerprint (a repeated charge, or a false refusal) or a different token (a masked value that no
 * longer matches what was stored).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { fingerprintsUnder } from "../../src/infrastructure/fenced-effect-fingerprint.js";
import { createAppWith } from "../../src/application/create-app.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { DatabaseStorage, SqliteDriver, env, secret } from "../../src/index.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { runTokenOf } from "../helpers/tokens.js";
import {
  BookOrderStart,
  BookOrderWorkflow,
} from "../app/fixtures/rotation/rotation.application.js";

const CURRENT = "golden-idempotency-secret";
const PREVIOUS = "golden-previous-secret";

/** Fingerprints captured on main for `{ amountUsd: 10 }` under the two keys above. */
const GOLDEN_FINGERPRINT = "db71727be8a20191b5ad88a9cc824a9f6905f6a1a30e6d947f807ce3606da89d";
const GOLDEN_PREVIOUS_FINGERPRINT =
  "b9f59f38f009e8ef003a8c5b3499222191a35e0fb6cd665cdc69394ae8de836f";
/** The business key `order:42` as the store keeps it: its digest under the current key. */
const GOLDEN_BUSINESS_KEY = "IrCBn1ps82vKW3Y4ps4UZ-ryGcmZ3wBB4ctn1tmhYu4";

describe("#1324b golden: business-key fingerprints", () => {
  it("fingerprintsUnder: the same digests as before the flip", () => {
    expect(fingerprintsUnder({ current: CURRENT, previous: PREVIOUS }, { amountUsd: 10 })).toEqual({
      fingerprint: GOLDEN_FINGERPRINT,
      previousFingerprint: GOLDEN_PREVIOUS_FINGERPRINT,
    });
  });
});

describe("#1324b golden: the stored fingerprint of a real application", () => {
  const folder = mkdtempSync(join(tmpdir(), "agboss-golden-"));
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  @DatabaseStorage({
    name: "golden-storage",
    driver: SqliteDriver({ path: env("GOLDEN_SQLITE_PATH") }),
    auditLogTtl: hours(24),
    ledgerEntriesTtl: hours(24),
    idempotencySecret: secret("GOLDEN_IDEMPOTENCY"),
    previousIdempotencySecret: secret("GOLDEN_PREVIOUS_IDEMPOTENCY"),
  })
  class GoldenStorage {}

  @Application({
    name: "golden-application",
    version: "1.0.0",
    workflows: [BookOrderWorkflow],
    storage: GoldenStorage,
    budgets: TEST_BUDGETS,
  })
  class GoldenApplication {}

  it("a missing secret fails the start closed, naming the variable and never a value", async () => {
    const processEnv = {
      GOLDEN_SQLITE_PATH: join(folder, "closed.sqlite"),
      GOLDEN_PREVIOUS_IDEMPOTENCY: PREVIOUS,
    };

    const failure = await createAppWith(GoldenApplication, {
      registersBuild: true,
      processEnv,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    const text = (failure as Error).message;
    expect(text).toContain("GOLDEN_IDEMPOTENCY is not set");
    expect(text).not.toContain(PREVIOUS);
  });

  it("an order booked under `order:42` is stored under the golden fingerprint, never under a key's text", async () => {
    const file = join(folder, "golden.sqlite");
    const processEnv = {
      GOLDEN_SQLITE_PATH: file,
      GOLDEN_IDEMPOTENCY: CURRENT,
      GOLDEN_PREVIOUS_IDEMPOTENCY: PREVIOUS,
    };
    const app = await createTestAppWith(GoldenApplication, { processEnv });
    try {
      await execute(app, BookOrderStart, { orderId: "42", amountUsd: 10 });
    } finally {
      await app.close();
    }

    const database = new DatabaseSync(file);
    try {
      const rows = database
        .prepare("SELECT business_key, facts FROM fenced_effect_business_results")
        .all()
        .map((row) => ({ business_key: String(row.business_key), facts: String(row.facts) }));
      expect(rows).toHaveLength(1);
      const serialised = JSON.stringify(rows);
      expect(serialised).toContain(GOLDEN_FINGERPRINT);
      expect(serialised).not.toContain(GOLDEN_PREVIOUS_FINGERPRINT);
      expect(serialised).not.toContain(CURRENT);
      expect(serialised).not.toContain(PREVIOUS);
      expect(rows[0]?.business_key).toBe(GOLDEN_BUSINESS_KEY);
    } finally {
      database.close();
    }
  });
});

describe("#1324b golden: the production path, piiSecret and idempotencySecret under createApp", () => {
  const folder = mkdtempSync(join(tmpdir(), "agboss-golden-prod-"));
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  @DatabaseStorage({
    name: "golden-production-storage",
    driver: SqliteDriver({ path: env("GOLDEN_PROD_SQLITE_PATH") }),
    auditLogTtl: hours(24),
    ledgerEntriesTtl: hours(24),
    idempotencySecret: secret("GOLDEN_PROD_IDEMPOTENCY"),
    piiSecret: secret("GOLDEN_PROD_PII"),
  })
  class ProductionStorage {}

  @Application({
    name: "golden-production-application",
    version: "1.0.0",
    workflows: [BookOrderWorkflow],
    storage: ProductionStorage,
    budgets: TEST_BUDGETS,
  })
  class ProductionApplication {}

  it("`order:42` and `{ amountUsd: 10 }` are stored under the digests main stores for these secrets, never the test's keys", async () => {
    const file = join(folder, "production.sqlite");
    const app = await createAppWith(ProductionApplication, {
      registersBuild: true,
      processEnv: {
        GOLDEN_PROD_SQLITE_PATH: file,
        GOLDEN_PROD_IDEMPOTENCY: "probe-idem",
        GOLDEN_PROD_PII: "probe-pii-secret",
      },
      handleSignals: false,
    });
    try {
      await execute(app, BookOrderStart, { orderId: "42", amountUsd: 10 });
    } finally {
      await app.close();
    }

    const database = new DatabaseSync(file);
    try {
      const [row] = database
        .prepare("SELECT business_key, facts FROM fenced_effect_business_results")
        .all();
      // literals captured on main before the flip, from `piiSecret` = "probe-pii-secret", `idempotencySecret` = "probe-idem"
      expect(row?.business_key).toBe("i1pG_-d-zPej_9j539o2YSly_BPBwZFigBAK1oqoITo");
      expect(String(row?.facts)).toContain(
        "a4b7d9f19808f41d619d0e047f12081792d8537ac6491f837accd3bc56f87909",
      );
      expect(row?.business_key).not.toBe(GOLDEN_BUSINESS_KEY);
    } finally {
      database.close();
    }
  });
});

describe("#1324b golden: PII tokens", () => {
  const key = "shared-app-key";

  // computed apart from the code: HMAC(HKDF(HMAC(HKDF(secret), "default")), value), label `agboss-pii-tokenize-v1` (0.1.4: bound to the tenant)
  it("a run's token of each value", () => {
    expect(runTokenOf("employee-token", "EMP-0042", key)).toBe("<employee-token:38e27c416dcfb1ff>");
    expect(runTokenOf("user-id", "zoe-7", key)).toBe("<user-id:6459d9e0870581c2>");
    expect(runTokenOf("phone", "+1 555 123 4567", key)).toBe("<phone:cbbedca762e5bb0c>");
    expect(runTokenOf("email", "alice@example.com", "golden-pii-secret")).toBe(
      "<email:ad25ff375137edce>",
    );
  });
});

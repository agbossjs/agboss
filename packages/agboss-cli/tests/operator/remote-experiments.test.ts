/**
 * #1665 + #1626: `agboss experiments ... --remote` against a real loopback control plane backed by SQLite —
 * parity with local output, exit codes and `--json` envelopes, plus RBAC, refusal, date revival and lost-connection safety.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  controlPlaneHttpListener,
  secret,
  StaticBearerControlPlaneAuthenticator,
} from "@agboss/core";
import { builtApplicationOf } from "@agboss/core/internal";
import { agboss, envelope } from "../cli/agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;

const TOKENS = {
  VIEWER: "viewer-token-value-0123456789-0123456789-0123456789",
  OPERATOR: "operator-token-value-0123456789-0123456789-0123456789",
  ADMIN: "admin-token-value-0123456789-0123456789-0123456789",
};

interface Host {
  readonly cwd: string;
  readonly origin: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stop: () => Promise<void>;
}

async function startHost(): Promise<Host> {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-remote-exp-"));
  const env = {
    AGBOSS_SQLITE_TEST_PATH: join(cwd, "app.db"),
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "remote-experiments-test-secret-0123456",
  };
  const { SqliteCheckoutApplication } = (await import(APPLICATION)) as {
    readonly SqliteCheckoutApplication: Parameters<typeof builtApplicationOf>[0];
  };
  const built = await builtApplicationOf(
    SqliteCheckoutApplication,
    { processEnv: env },
    { registersBuild: false },
  );
  const identity = (
    id: string,
    key: keyof typeof TOKENS,
    role: "viewer" | "operator" | "admin",
  ) => ({
    token: secret(key),
    actor: { id },
    roles: [role],
    allowedTenants: "all" as const,
  });
  const listener = controlPlaneHttpListener(built.app, {
    authenticator: new StaticBearerControlPlaneAuthenticator({
      env: TOKENS,
      tokens: [
        identity("viewer-vera", "VIEWER", "viewer"),
        identity("sre-olga", "OPERATOR", "operator"),
        identity("sre-alice", "ADMIN", "admin"),
      ],
    }),
  });
  const server: Server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    cwd,
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    env,
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await built.app.close();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

let host: Host | undefined;
function currentHost(): Host {
  if (host === undefined) throw new Error("test host not started");
  return host;
}
beforeEach(async () => {
  host = await startHost();
});
afterEach(async () => {
  await host?.stop();
});

const local = (...args: string[]) =>
  agboss(
    ["experiments", ...args, "--application", APPLICATION, "--json"],
    currentHost().cwd,
    currentHost().env,
  );

const remote = (token: string, ...args: string[]) =>
  agboss(["experiments", ...args, "--remote", currentHost().origin, "--json"], currentHost().cwd, {
    AGBOSS_REMOTE_TOKEN: token,
  });

function writeCanary(name: string, more: object = {}): string {
  writeFileSync(
    join(currentHost().cwd, name),
    JSON.stringify({
      name: "next build",
      workflow: "sqlite-checkout-workflow",
      tenantScope: "*",
      mode: "build-split",
      control: { buildId: "build-1" },
      variants: [{ variantId: "v1", buildId: "build-2", weightBps: 500, stepsBps: [1000, 2500] }],
      ...more,
    }),
  );
  return name;
}

describe("#1665 + #1626: agboss experiments --remote", () => {
  it("matches local create, list, status, gate, reweight, add-variant, step, abort, promote and close", async () => {
    const file = writeCanary("canary.json");
    const created = await remote(TOKENS.ADMIN, "create", "--file", file, "--yes");
    expect(created.code).toBe(0);
    const createdEnv = envelope(created);
    const id = (createdEnv.result as { experiment: { experimentId: string } }).experiment
      .experimentId;

    // status and gate match local byte-for-byte in result & exit code
    expect(envelope(await remote(TOKENS.VIEWER, "status", "--id", id)).result).toEqual(
      envelope(await local("status", "--id", id)).result,
    );
    expect(envelope(await remote(TOKENS.VIEWER, "list", "--status", "active")).result).toEqual(
      envelope(await local("list", "--status", "active")).result,
    );
    const remoteHold = await remote(TOKENS.VIEWER, "gate", "--id", id, "--variant", "v1");
    const localHold = await local("gate", "--id", id, "--variant", "v1");
    expect(remoteHold.code).toBe(localHold.code);
    expect(envelope(remoteHold).result).toEqual(envelope(localHold).result);
    expect(envelope(remoteHold).error).toMatchObject({ code: "experiment.undecided" });

    // add-variant, step, reweight, abort variant, promote, close
    expect(
      (
        await remote(
          TOKENS.ADMIN,
          "add-variant",
          "--id",
          id,
          "--variant",
          "v2",
          "--build",
          "build-3",
          "--weight-bps",
          "100",
          "--yes",
        )
      ).code,
    ).toBe(0);
    const stepped = await remote(TOKENS.ADMIN, "step", "--id", id, "--variant", "v1", "--yes");
    expect(
      (envelope(stepped).result as { experiment: { variants: { weightBps: number }[] } }).experiment
        .variants[0]?.weightBps,
    ).toBe(1000);
    const weighed = await remote(
      TOKENS.ADMIN,
      "reweight",
      "--id",
      id,
      "--variant",
      "v1",
      "--weight-bps",
      "1200",
      "--yes",
    );
    expect(
      (envelope(weighed).result as { experiment: { variants: { weightBps: number }[] } }).experiment
        .variants[0]?.weightBps,
    ).toBe(1200);
    expect((await remote(TOKENS.ADMIN, "abort", "--id", id, "--variant", "v2", "--yes")).code).toBe(
      0,
    );
    expect((await remote(TOKENS.VIEWER, "gate", "--id", id, "--variant", "v2")).code).toBe(5);
    expect(
      (await remote(TOKENS.ADMIN, "promote", "--id", id, "--variant", "v1", "--yes")).code,
    ).toBe(0);
    expect((await remote(TOKENS.VIEWER, "gate", "--id", id, "--variant", "v1")).code).toBe(0);
    expect((await remote(TOKENS.ADMIN, "close", "--id", id, "--yes")).code).toBe(0);
  });

  it("refuses unconfirmed changes, operator on build-split, and matches error codes with local", async () => {
    const file = writeCanary("unconfirmed.json");
    const unconfirmed = await remote(TOKENS.ADMIN, "create", "--file", file);
    expect([unconfirmed.code, envelope(unconfirmed).error]).toMatchObject([
      2,
      { code: "usage.confirmation-required" },
    ]);

    const forbidden = await remote(TOKENS.OPERATOR, "create", "--file", file, "--yes");
    expect([forbidden.code, envelope(forbidden).error]).toMatchObject([
      2,
      { code: "control.capability-forbidden" },
    ]);

    const typo = writeCanary("typo.json", { guardrails: { maxErorRateDelta: 0.01 } });
    const remoteInvalid = await remote(TOKENS.ADMIN, "create", "--file", typo, "--yes");
    const localInvalid = await local("create", "--file", typo, "--yes");
    expect(remoteInvalid.code).toBe(localInvalid.code);
    expect((envelope(remoteInvalid).error as { code: string }).code).toBe(
      (envelope(localInvalid).error as { code: string }).code,
    );

    const remoteMissing = await remote(TOKENS.VIEWER, "status", "--id", "none");
    const localMissing = await local("status", "--id", "none");
    expect(remoteMissing.code).toBe(localMissing.code);
    expect((envelope(remoteMissing).error as { code: string }).code).toBe(
      (envelope(localMissing).error as { code: string }).code,
    );
  });

  it("reports outcome-unknown with a safe read command when a change loses its connection", async () => {
    const file = writeCanary("lost.json", {
      tenantScope: "acme",
      mode: "profile-split",
      control: { profile: "dev" },
      variants: [{ variantId: "v1", profile: "dev", weightBps: 500 }],
    });
    const lost = await agboss(
      [
        "experiments",
        "create",
        "--file",
        file,
        "--yes",
        "--remote",
        "http://127.0.0.1:9",
        "--json",
      ],
      currentHost().cwd,
      { AGBOSS_REMOTE_TOKEN: TOKENS.ADMIN },
      false,
      { fetch: () => Promise.reject(new TypeError("terminated")) },
    );
    expect(lost.code).toBe(9);
    expect(envelope(lost).error).toMatchObject({
      code: "remote.outcome-unknown",
      nextCommand: expect.stringContaining("experiments list --tenant acme"),
    });
  });

  it("never falls back to local on option typo or old server 404 (P2-3)", async () => {
    const env = {
      AGBOSS_REMOTE_URL: currentHost().origin,
      AGBOSS_REMOTE_TOKEN: TOKENS.ADMIN,
    };
    writeFileSync(
      join(currentHost().cwd, "package.json"),
      JSON.stringify({ agboss: { application: "does-not-exist.application.ts" } }),
    );
    const typo = await agboss(
      ["experiments", "list", "--unknown-flag", "--json"],
      currentHost().cwd,
      env,
    );
    expect([typo.code, envelope(typo).error]).toMatchObject([2, { code: "usage.unknown-option" }]);

    const oldServer = await agboss(
      ["experiments", "list", "--json"],
      currentHost().cwd,
      env,
      false,
      {
        fetch: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                ok: false,
                error: { code: "control.not-found", message: "no such route" },
              }),
              { status: 404 },
            ),
          ),
      },
    );
    expect([oldServer.code, envelope(oldServer).error]).toMatchObject([
      4,
      { code: "remote.refused" },
    ]);
  });

  it("revives oldestQueuedAt over HTTP in experiments status --remote (P2-3)", async () => {
    const queuedAt = "2026-12-01T12:00:00.000Z";
    const remoteAnswer = await agboss(
      ["experiments", "status", "--id", "exp-1", "--remote", currentHost().origin, "--json"],
      currentHost().cwd,
      { AGBOSS_REMOTE_TOKEN: TOKENS.VIEWER },
      false,
      {
        fetch: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                ok: true,
                data: {
                  experiment: {
                    experimentId: "exp-1",
                    name: "canary",
                    workflow: "support",
                    tenantScope: "*",
                    mode: "build-split",
                    stickyBy: "thread",
                    control: { buildId: "b1" },
                    variants: [
                      { variantId: "v1", buildId: "b2", weightBps: 500, status: "active" },
                    ],
                    salt: "s",
                    slotMap: [],
                    status: "active",
                    version: 1,
                    createdAt: queuedAt,
                    updatedAt: queuedAt,
                  },
                  isStale: false,
                  isMonitored: true,
                  queued: [
                    {
                      experimentId: "exp-1",
                      variantId: "v1",
                      targetBuildId: "b2",
                      isShadowDryRun: false,
                      queued: 3,
                      oldestQueuedAt: queuedAt,
                    },
                  ],
                },
              }),
              { status: 200 },
            ),
          ),
      },
    );
    expect(remoteAnswer.code).toBe(0);
    expect(envelope(remoteAnswer).messages ?? envelope(remoteAnswer).result).toBeDefined();
    expect(
      (
        envelope(remoteAnswer).result as {
          readonly queued: readonly { readonly oldestQueuedAt: string }[];
        }
      ).queued[0]?.oldestQueuedAt,
    ).toBe(queuedAt);
  });

  it("uses AGBOSS_REMOTE_URL and never opens the project's own application", async () => {
    const env = {
      AGBOSS_REMOTE_URL: currentHost().origin,
      AGBOSS_REMOTE_TOKEN: TOKENS.ADMIN,
    };
    writeFileSync(
      join(currentHost().cwd, "package.json"),
      JSON.stringify({ agboss: { application: "does-not-exist.application.ts" } }),
    );
    const file = writeCanary("env-remote.json");
    const created = await agboss(
      ["experiments", "create", "--file", file, "--yes", "--json"],
      currentHost().cwd,
      env,
    );
    expect(created.code).toBe(0);
    const listed = await agboss(["experiments", "list", "--json"], currentHost().cwd, env);
    expect(listed.code).toBe(0);
    expect((envelope(listed).result as { readonly items: readonly unknown[] }).items).toHaveLength(
      1,
    );
  });
});

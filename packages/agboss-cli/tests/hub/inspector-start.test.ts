/**
 * #1613 AC4 — `startedInspector`: what `agboss dev --inspect` and `agboss hub ui --live` start — the port it reads, the
 * line that says where the inspector is, the picker over the kept executions, the warning of an application that
 * records nothing, and the close that lets everything go.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CliIo, CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { portOf, startedInspector } from "../../src/live/inspector-start.js";

const opens: unknown[][] = [];
const surfaces: { options: unknown; listed: unknown[] }[] = [];
/** What the records store of the next inspector fails with. */
let recordsFail: Error | undefined;

vi.mock("@agboss/core/internal", async (original) => {
  const module = await original<typeof import("@agboss/core/internal")>();
  return {
    ...module,
    openExecutionStream: (...args: Parameters<typeof module.openExecutionStream>) => {
      opens.push(args);
      return module.openExecutionStream(...args);
    },
  };
});

vi.mock("../../src/operator/local-surface.js", async (original) => {
  const module = await original<typeof import("../../src/operator/local-surface.js")>();
  return {
    ...module,
    openLocalOperatorSurface: async (
      ...args: Parameters<typeof module.openLocalOperatorSurface>
    ) => {
      const surface = await module.openLocalOperatorSurface(...args);
      const seen = { options: args[1], listed: [] as unknown[] };
      surfaces.push(seen);
      return {
        ...surface,
        listExecutions: (query: Parameters<typeof surface.listExecutions>[0]) => {
          seen.listed.push(query);
          if (recordsFail !== undefined) return Promise.reject(recordsFail);
          return surface.listExecutions(query);
        },
      };
    },
  };
});

const RECORDING = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/stream.application.ts",
  import.meta.url,
).pathname;
const NOT_RECORDING = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/history.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-inspector-start-"));

afterAll(() => {
  rmSync(CWD, { recursive: true, force: true });
});

/** A command context that writes to what it gives back. */
function contextOf(values: OptionValues) {
  const said = { stderr: "", warned: [] as string[] };
  const context = asFixture<CommandContext>({
    command: "dev",
    values,
    positionals: [],
    json: false,
    io: asFixture<CliIo>({
      cwd: CWD,
      env: {
        AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
        AGBOSS_SQLITE_TEST_IDEMPOTENCY: "inspector-start-test-secret-0123456789",
      },
      stdout: { write: () => true },
      stderr: {
        write: (text: string) => {
          said.stderr += text;
          return true;
        },
      },
      stdinIsTTY: false,
      registerTypeScript: false,
    }),
    say: () => undefined,
    warn: (line: string) => said.warned.push(line),
  });
  return { context, said };
}

describe("--port (#1613)", () => {
  const port = (given: string | undefined) =>
    portOf(contextOf(given === undefined ? {} : { port: given }).context, "dev");

  it("is 4318 when not given, and 0 (a free port) to 65535 when it is", () => {
    expect(port(undefined)).toBe(4318);
    expect(port("0")).toBe(0);
    expect(port("1")).toBe(1);
    expect(port("65534")).toBe(65_534);
    expect(port("65535")).toBe(65_535);
  });

  it.each(["65536", "-1", "1.5", "abc", "", "0x10", "1e9", " 5", "5 ", "007777", "123456", "+5"])(
    "%j is a usage error that names it",
    (given) => {
      let told: unknown;
      try {
        port(given);
      } catch (error) {
        told = error;
      }
      expect(told).toBeInstanceOf(CliError);
      expect(told).toMatchObject({
        kind: "usage",
        code: "usage.option-value",
        message: `--port must be 0–65535, got "${given}" — see agboss help dev`,
      });
    },
  );
});

describe("the inspector a command starts (#1613)", () => {
  it("opens the stream with the profile and environment given, as the command that asked, and the records read-only, listing what the picker asks", async () => {
    opens.length = 0;
    surfaces.length = 0;
    const { context } = contextOf({ application: RECORDING, profile: "dev" });
    const inspector = await startedInspector(context, "hub ui", 0);

    try {
      await fetch(
        `http://127.0.0.1:${String(inspector.port)}/api/executions?token=${inspector.token}`,
      );
    } finally {
      await inspector.close();
    }

    expect(opens).toHaveLength(1);
    expect(opens[0]?.[1]).toMatchObject({ profile: "dev", command: "agboss hub ui" });
    expect(opens[0]?.[1]).toHaveProperty("processEnv.AGBOSS_SQLITE_TEST_PATH", join(CWD, "app.db"));
    expect(surfaces).toStrictEqual([
      { options: { registersBuild: false }, listed: [{ limit: 100 }] },
    ]);
  });

  it("listens on a free port when told to, says where on stderr, and lists the kept executions", async () => {
    const { context, said } = contextOf({ application: RECORDING });
    const inspector = await startedInspector(context, "hub ui", 0);

    try {
      expect(inspector.port).toBeGreaterThan(0);
      expect(said.stderr).toBe(
        `inspector: http://127.0.0.1:${String(inspector.port)}/?token=${inspector.token}   (the token is in the URL; Ctrl+C to stop)\n`,
      );
      expect(inspector.url).toBe(
        `http://127.0.0.1:${String(inspector.port)}/?token=${inspector.token}`,
      );
      expect(said.warned).toEqual([]);
      const listed = await fetch(
        `http://127.0.0.1:${String(inspector.port)}/api/executions?token=${inspector.token}`,
      );
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({ items: [] });
    } finally {
      await inspector.close();
    }
    await expect(fetch(inspector.url)).rejects.toThrow();
  });

  it.each([
    ["a store that fails", new Error("disk I/O error")],
    ["another refusal", new CliError("language", "records.not-found", "none")],
  ])("%s is an error, never an empty list", async (_what, error) => {
    recordsFail = error;
    const { context } = contextOf({ application: RECORDING });
    const inspector = await startedInspector(context, "hub ui", 0);
    try {
      const listed = await fetch(
        `http://127.0.0.1:${String(inspector.port)}/api/executions?token=${inspector.token}`,
      );
      expect(listed.status).toBe(500);
      expect(await listed.json()).not.toHaveProperty("items");
    } finally {
      recordsFail = undefined;
      await inspector.close();
    }
  });

  it("an explicit port beats --port, and --port is read when there is none", async () => {
    const { context } = contextOf({ application: RECORDING, port: "1" });
    const overridden = await startedInspector(context, "dev", 0);
    await overridden.close();
    expect(overridden.port).not.toBe(1);

    const { context: given } = contextOf({ application: RECORDING, port: "70000" });
    await expect(startedInspector(given, "dev")).rejects.toMatchObject({
      code: "usage.option-value",
    });
  });

  it("an application that records no stream is warned of, by name, and still served", async () => {
    const { context, said } = contextOf({ application: NOT_RECORDING });
    const inspector = await startedInspector(context, "dev", 0);

    try {
      expect(said.warned).toEqual([
        "sqlite-history-application does not record execution streams: set @Application({ retention: { executionStream } }) for the inspector to have anything to follow",
      ]);
      expect((await fetch(inspector.url)).status).toBe(200);
    } finally {
      await inspector.close();
    }
  });
});

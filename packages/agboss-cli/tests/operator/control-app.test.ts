/**
 * Unit tests for `openControlApp` (`src/operator/control-app.ts`): local application startup passes
 * `profile`, `processEnv`, `registersBuild`, and optional `role`, and attaches `schedules` and
 * `changeSchedule` delegates over the core helpers.
 */
import { ExecutionRole } from "@agboss/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({
  mockApp: { name: "mock-app", close: vi.fn(() => Promise.resolve()) },
  loadCliApplication: vi.fn(() => Promise.resolve({ application: { name: "loaded" } })),
  createAppWith: vi.fn(),
  schedulesWithin: vi.fn(() => Promise.resolve([{ name: "s1" }])),
  scheduleToChange: vi.fn(() => Promise.resolve({ name: "target" })),
  changedSchedule: vi.fn(() => Promise.resolve({ changed: true })),
}));
mocks.createAppWith.mockResolvedValue(mocks.mockApp);

vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: mocks.loadCliApplication,
}));
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  createAppWith: mocks.createAppWith,
  schedulesWithin: mocks.schedulesWithin,
  scheduleToChange: mocks.scheduleToChange,
  changedSchedule: mocks.changedSchedule,
}));

const { createAppWith, schedulesWithin, scheduleToChange, changedSchedule } = mocks;

import { openControlApp } from "../../src/operator/control-app.js";

const ctxOf = (
  values: CommandContext["values"] = {},
  env: NodeJS.ProcessEnv = {},
): CommandContext =>
  asFixture<CommandContext>({
    command: "schedules list",
    values,
    positionals: [],
    json: false,
    io: {
      env,
      cwd: "/tmp",
      stdinIsTTY: false,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    },
    say: () => undefined,
    warn: () => undefined,
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("openControlApp (local)", () => {
  it("passes profile, processEnv, registersBuild, and optional role, and wires schedules helpers", async () => {
    const env = { FOO: "bar" };
    const app = await openControlApp(ctxOf({ profile: "prod" }, env), {
      registersBuild: true,
      role: ExecutionRole.Ingress,
    });

    expect(createAppWith).toHaveBeenCalledWith(
      { name: "loaded" },
      { profile: "prod", processEnv: env, registersBuild: true, role: ExecutionRole.Ingress },
    );

    const scope = { tenantId: "acme" };
    expect(await app.schedules(scope)).toEqual([{ name: "s1" }]);
    expect(schedulesWithin).toHaveBeenCalledWith(app, scope);

    const change = asFixture<Parameters<typeof app.changeSchedule>[0]>({
      name: "s1",
      action: "pause",
      tenantId: "acme",
    });
    expect(await app.changeSchedule(change)).toEqual({ changed: true });
    expect(scheduleToChange).toHaveBeenCalledWith(app, change);
    expect(changedSchedule).toHaveBeenCalledWith(app, change, { name: "target" });
  });

  it("omits role when the duty specifies none", async () => {
    const env = { BAR: "baz" };
    await openControlApp(ctxOf({}, env), { registersBuild: false });

    const options = createAppWith.mock.calls[0]?.[1];
    expect(options).toEqual({ profile: undefined, processEnv: env, registersBuild: false });
    expect("role" in Object(options)).toBe(false);
  });
});

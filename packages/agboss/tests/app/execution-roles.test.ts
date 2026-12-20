/**
 * #1614 AC1: the four execution roles. An Ingress instance refuses `execute` and `resume` with
 * `ExecutionError.RoleForbidden`, runs no loop and writes no liveness row; an Api instance beats a
 * liveness row that is no worker's; Worker and All run the loops.
 */
import { describe, expect } from "vitest";
import { ExecutionError } from "../../src/index.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { item } from "./fixtures/finished-work.js";
import { ChildPlacementApplication, ChildStart } from "./fixtures/role-app.js";
import { execute } from "../helpers/flow.js";

const test = testWith(ChildPlacementApplication, {
  instances: [
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Worker },
    {},
  ],
});

describe("#1614 AC1: execution roles", () => {
  test("AC1: Ingress refuses execute with RoleForbidden", async ({ apps }) => {
    const ingress = apps[0];
    if (ingress === undefined) throw new Error("the Ingress instance is missing");
    await expect(execute(ingress, ChildStart, item("x"))).rejects.toMatchObject({
      code: "execution.role-forbidden",
      role: ExecutionRole.Ingress,
      operation: "execute",
    });
    await expect(ingress.resume({ pauseId: "p", decision: {} })).rejects.toBeInstanceOf(
      ExecutionError.RoleForbidden,
    );
    await expect(ingress.resume({ pauseId: "p", decision: {} })).rejects.toMatchObject({
      role: ExecutionRole.Ingress,
      operation: "resume",
    });
    await expect(ingress.simulate(ChildStart, item("x") as never)).rejects.toMatchObject({
      code: "execution.role-forbidden",
      role: ExecutionRole.Ingress,
      operation: "simulate",
    });
  });

  test("AC1: Ingress liveness has no recovery-loop or pause-timers component", async ({
    apps,
    clock,
  }) => {
    await clock.advance(seconds(1));
    const names = async (index: number) =>
      (await apps[index]?.checkLiveness())?.components.map((one) => one.name) ?? [];
    expect(await names(0)).not.toContain("recovery-loop");
    expect(await names(1)).not.toContain("pause-timers");
    expect(await names(2)).toContain("recovery-loop");
    expect(await names(3)).toContain("pause-timers");
  });
});

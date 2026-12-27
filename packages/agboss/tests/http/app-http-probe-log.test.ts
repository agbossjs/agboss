/**
 * #1617 AC1: what the host is told of its probes — anyone may ask them, every few seconds or a thousand times: an unhealthy
 * instance is told once until what is unhealthy changes, and a `503` that only says "busy" is told to nobody.
 */
import { describe, expect, it } from "vitest";
import { ms } from "../../src/units/index.js";
import {
  HealthComponentKind,
  HealthStatus,
  type HealthReport,
} from "../../src/health/health-check.js";
import { logLineOf, reportLineOf } from "../../src/http/app-http-probes.js";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import { fakeApp, reportOf } from "./fixtures/fake-app.js";

const downOf = (name: string): HealthReport =>
  ({
    ...reportOf(HealthStatus.Unhealthy),
    components: [{ name, kind: "storage", status: HealthStatus.Unhealthy, reason: "refused" }],
  }) as never;

function probes() {
  const told: unknown[] = [];
  const fake = fakeApp();
  const handler = createAppHttpHandler(fake.app, { onError: (error) => told.push(error) });
  return {
    fake,
    told,
    ask: async (path: string, times: number) => {
      const statuses = new Set<number>();
      for (let count = 0; count < times; count += 1)
        statuses.add((await handler.fetch(new Request(`http://adapter.test${path}`))).status);
      return [...statuses];
    },
  };
}

describe("#1617 AC1: the probes and the log", () => {
  it("a healthy instance that is busy answers 503 a hundred times and nobody is told", async () => {
    const { fake, told, ask } = probes();
    fake.health = {
      ...fake.health,
      readiness: reportOf(HealthStatus.Degraded, { isBusy: true }),
    };

    expect(await ask("/readyz", 100)).toEqual([503]);
    expect(fake.logged).toEqual([]);
    expect(told).toEqual([]);
  });

  it("an unhealthy one is told once, again when another component fails, and again after it was well", async () => {
    const { fake, told, ask } = probes();
    const readiness = async (report: HealthReport): Promise<void> => {
      fake.health = { ...fake.health, readiness: report };
      await ask("/readyz", 10);
    };

    await readiness(downOf("orders-storage"));
    expect([fake.logged.length, told.length]).toEqual([1, 1]);
    await readiness(downOf("files-storage"));
    expect([fake.logged.length, told.length]).toEqual([2, 2]);
    await readiness(reportOf(HealthStatus.Healthy));
    expect([fake.logged.length, told.length]).toEqual([2, 2]);
    await readiness(downOf("files-storage"));
    expect([fake.logged.length, told.length]).toEqual([3, 3]);
  });

  it("each probe has its own verdict, whichever of its paths is asked", async () => {
    const { fake, ask } = probes();
    fake.health = { liveness: downOf("loop"), readiness: downOf("loop") };

    await ask("/livez", 3);
    await ask("/health/live", 3);
    await ask("/readyz", 3);

    expect(fake.logged).toHaveLength(2);
  });

  it("an instance that is draining tells nobody", async () => {
    const fake = fakeApp();
    const handler = createAppHttpHandler(fake.app);
    await handler.drain();

    expect((await handler.fetch(new Request("http://adapter.test/readyz"))).status).toBe(503);
    expect(fake.logged).toEqual([]);
  });

  it("logLineOf and reportLineOf join multiple unhealthy components with '; ' and omit missing reasons", () => {
    const report: HealthReport = {
      ...reportOf(HealthStatus.Unhealthy),
      components: [
        {
          name: "db",
          kind: HealthComponentKind.Storage,
          status: HealthStatus.Unhealthy,
          reason: "refused",
          duration: ms(1),
        },
        {
          name: "cache",
          kind: HealthComponentKind.Storage,
          status: HealthStatus.Degraded,
          duration: ms(1),
        },
      ],
    };

    expect(logLineOf(report)).toBe("db (storage, unhealthy); cache (storage, degraded)");
    expect(reportLineOf(report)).toBe("db (unhealthy): refused; cache (degraded)");
  });
});

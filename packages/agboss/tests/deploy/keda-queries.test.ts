/**
 * #786 AC4: the wake query a KEDA scaler asks at zero pods is the driver's own; the core hands it the driver's settings and
 * the build, and refuses — never guesses — when there is none.
 */
import { describe, expect, it, vi } from "vitest";
import { kedaWakeQueryOf, type KedaWakeQuery } from "../../src/deploy/keda-queries.js";
import { StoreErrorKind } from "../../src/core/error-families/store-errors.js";
import { SqliteDriver } from "../../src/storage/index.js";

const QUERY: KedaWakeQuery = { scaler: "postgresql", query: "SELECT 1 AS wake_demand" };
const settings = { kind: "postgres", schema: "app" };

describe("#786: kedaWakeQueryOf", () => {
  it("gives the driver's query, made from its settings and the build asked for", () => {
    const kedaWakeQuery = vi.fn(() => QUERY);
    const driver = { backend: "postgres", settings, kedaWakeQuery };

    expect(kedaWakeQueryOf(driver)).toBe(QUERY);
    expect(kedaWakeQueryOf(driver, { buildId: "2026.12.24-a1" })).toBe(QUERY);

    const primary = { primaryBuildId: "2026.12.24-a2", application: "shop-application" };
    expect(kedaWakeQueryOf(driver, primary)).toBe(QUERY);

    expect(kedaWakeQuery.mock.calls).toEqual([
      [settings, {}],
      [settings, { buildId: "2026.12.24-a1" }],
      [settings, { primaryBuildId: "2026.12.24-a2", application: "shop-application" }],
    ]);
  });

  it("a query is one pool's: a canary's build and the primary's together are refused", () => {
    const kedaWakeQuery = vi.fn(() => QUERY);
    const driver = { backend: "postgres", settings, kedaWakeQuery };
    expect(() => kedaWakeQueryOf(driver, { buildId: "a", primaryBuildId: "b" })).toThrow(
      expect.objectContaining({
        kind: StoreErrorKind.SettingsInvalid,
        message: expect.stringContaining("not both") as string,
      }) as Error,
    );
    expect(kedaWakeQuery).not.toHaveBeenCalled();
  });

  it("a driver with no query is refused by its backend: SQLite is one host, nothing scales it", () => {
    expect(() => kedaWakeQueryOf(SqliteDriver({ path: "app.sqlite" }))).toThrow(
      expect.objectContaining({
        kind: StoreErrorKind.DeploymentUnsupported,
        message: expect.stringContaining("sqlite") as string,
      }) as Error,
    );
  });

  it("an empty query is refused: it would read as no work", () => {
    const driver = {
      backend: "mysql",
      settings,
      kedaWakeQuery: () => ({ scaler: "mysql", query: "  " }) as const,
    };
    expect(() => kedaWakeQueryOf(driver)).toThrow(
      expect.objectContaining({ kind: StoreErrorKind.DeploymentUnsupported }) as Error,
    );
  });

  it("a MongoDB query names its database and its collection, or is refused: KEDA takes no trigger without them", () => {
    const query: KedaWakeQuery = {
      scaler: "mongodb",
      query: "{}",
      collection: "agboss_wake_demand",
      database: "app",
    };
    const driverOf = (made: KedaWakeQuery) => ({
      backend: "mongodb",
      settings,
      kedaWakeQuery: () => made,
    });
    expect(kedaWakeQueryOf(driverOf(query))).toBe(query);
    for (const lacking of [{ collection: undefined }, { database: undefined }])
      expect(() => kedaWakeQueryOf(driverOf({ ...query, ...lacking }))).toThrow(
        expect.objectContaining({ kind: StoreErrorKind.DeploymentUnsupported }) as Error,
      );
  });

  it.each(["", "a' OR 1=1 --", "a\nb", "-a", "a".repeat(201)])(
    "a build id or a name that a query could read as syntax is refused before the driver sees it: %j",
    (text) => {
      const kedaWakeQuery = vi.fn(() => QUERY);
      const driver = { backend: "postgres", settings, kedaWakeQuery };
      for (const options of [{ buildId: text }, { primaryBuildId: text }, { application: text }])
        expect(() => kedaWakeQueryOf(driver, options)).toThrow(
          expect.objectContaining({ kind: StoreErrorKind.SettingsInvalid }) as Error,
        );
      expect(kedaWakeQuery).not.toHaveBeenCalled();
    },
  );
});

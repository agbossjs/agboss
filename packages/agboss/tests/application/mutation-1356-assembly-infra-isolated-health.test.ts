/**
 * #1356 (shard `assembly-infra`): what `withIsolatedStorage` makes of each shape of `storage` (the forks' shared file replaces
 * the built-in in-memory database and nothing else of it), and what `@HealthCheck` records of a description.
 */
import { describe, expect, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import { isTemporaryStorage, withIsolatedStorage } from "../../src/application/isolated-storage.js";
import type { Class } from "../../src/components/injection.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import { HealthCheck, healthCheckOf } from "../../src/health/health-check.js";
import { HealthCheckResult } from "../../src/index.js";
import { InMemoryDatabaseStorage } from "../../src/storage/in-memory-storage.js";
import { seconds, Ttl, days } from "../../src/units/index.js";
import { ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart } from "../helpers/flow.js";

/** A parent workflow with one child that runs in an isolated worker. */
function isolatedParent(): Class {
  @WorkflowStart({ name: "iso-health-workflow-start", description: "d", input: ItemDto })
  class Start {
    readonly isStub = true;
  }
  @WorkflowFinish({ name: "iso-health-workflow-finish", description: "d", output: ItemDto })
  class Finish {
    readonly isStub = true;
  }
  @Workflow({
    name: "iso-health-child-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    placement: ChildPlacement.IsolatedWorker,
    flow: [onStart(Start).toFinish(Finish)],
  })
  class Child {
    readonly isStub = true;
  }
  @WorkflowStart({ name: "iso-health-parent-workflow-start", description: "d", input: ItemDto })
  class ParentStart {
    readonly isStub = true;
  }
  @Workflow({
    name: "iso-health-parent-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(ParentStart).toWorkflow(Child).toFinish(Finish)],
  })
  class Parent {
    readonly isStub = true;
  }
  return Parent;
}

const optionsWith = (storage: unknown): ApplicationOptions =>
  ({
    name: "isolated-application",
    version: "1.0.0",
    workflows: [isolatedParent()],
    isolatedWorker: { entry: "file:///app/main.js" },
    ...(storage === undefined ? {} : { storage }),
  }) as never;

describe("#1356: the shape of `storage` after the file replaces the in-memory database", () => {
  it("no storage: the file's database itself", async () => {
    const { storage } = await withIsolatedStorage(optionsWith(undefined), undefined);

    expect(typeof storage).toBe("function");
  });

  it("the in-memory database as a class: the file's database as a class", async () => {
    const { storage } = await withIsolatedStorage(optionsWith(InMemoryDatabaseStorage), undefined);

    expect(typeof storage).toBe("function");
    expect(storage).not.toBe(InMemoryDatabaseStorage);
  });

  it("an object keeps its other components and swaps its database only", async () => {
    class Cluster {
      readonly isStub = true;
    }
    class Objects {
      readonly isStub = true;
    }
    const { storage } = await withIsolatedStorage(
      optionsWith({ database: InMemoryDatabaseStorage, cluster: Cluster, objects: Objects }),
      undefined,
    );

    expect(typeof storage).toBe("object");
    expect(storage).toMatchObject({ cluster: Cluster, objects: Objects });
    expect((storage as { database: unknown }).database).not.toBe(InMemoryDatabaseStorage);
    expect(typeof (storage as { database: unknown }).database).toBe("function");
  });

  it("an object with no database names the file's one", async () => {
    const { storage } = await withIsolatedStorage(optionsWith({ cluster: Object }), undefined);

    expect(typeof (storage as { database: unknown }).database).toBe("function");
    expect((storage as { cluster: unknown }).cluster).toBe(Object);
  });

  it("marks the generated storage as temporary and does not cache it when isShared is false", async () => {
    const options = optionsWith(undefined);
    const first = await withIsolatedStorage(options, undefined, false);
    const second = await withIsolatedStorage(options, undefined, false);
    const shared = await withIsolatedStorage(options, undefined, true);
    const sharedDefault = await withIsolatedStorage(options, undefined);

    expect(first.storage).not.toBe(second.storage);
    expect(shared.storage).not.toBe(first.storage);
    expect(sharedDefault.storage).toBe(shared.storage);
    expect(isTemporaryStorage(first.storage as Class)).toBe(true);
    expect(isTemporaryStorage(InMemoryDatabaseStorage)).toBe(false);
  });
});

describe("#1356: what @HealthCheck records", () => {
  it("a description only when one is given", () => {
    @HealthCheck({ name: "plain-health-check" })
    class Plain {
      check(): HealthCheckResult {
        return HealthCheckResult.healthy();
      }
    }
    @HealthCheck({
      name: "described-health-check",
      description: "Is the queue up",
      timeout: seconds(2),
    })
    class Described {
      check(): HealthCheckResult {
        return HealthCheckResult.healthy();
      }
    }

    expect(healthCheckOf(Plain)).toStrictEqual({
      name: "plain-health-check",
      timeout: seconds(5),
      deps: [],
    });
    expect(healthCheckOf(Described)).toStrictEqual({
      name: "described-health-check",
      timeout: seconds(2),
      deps: [],
      description: "Is the queue up",
    });
  });
});

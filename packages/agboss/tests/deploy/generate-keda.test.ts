/**
 * #1617, #786: `agboss deploy generate --keda` — the ScaledObject that wakes a pool from zero with the wake query of the
 * application's own driver, the authentication its trigger reads the database with, and the check that knows that query from another.
 */
import { describe, expect, it } from "vitest";
import {
  checkDeployment,
  DeployTarget,
  generateDeployment,
  manifestsOf,
  readDeployment,
  type DeployFacts,
} from "../../src/deploy/index.js";
import type { KedaWakeQuery } from "../../src/deploy/keda-queries.js";
import { manifestDocuments } from "./keda-documents.js";
import { FACTS, REQUEST } from "./facts.js";

const SQL = `SELECT count(*) AS wake_demand
  FROM "agboss_execution_records" WHERE status = 'running'`;
const POSTGRES: KedaWakeQuery = { scaler: "postgresql", query: SQL };
const MYSQL: KedaWakeQuery = { scaler: "mysql", query: SQL };
const MONGO: KedaWakeQuery = {
  scaler: "mongodb",
  query: "{}",
  collection: "agboss_wake_demand",
  database: "app",
};

const ZERO: DeployFacts = {
  ...FACTS,
  scaleToZero: true,
  maxConcurrentSteps: 4,
  wakeQuery: POSTGRES,
};
const KEDA = { ...REQUEST, minReplicas: 0, keda: true };

const documentsOf = (facts: DeployFacts = ZERO, request = KEDA) =>
  manifestDocuments(generateDeployment(facts, request).files);

function codesOf(facts: DeployFacts, request = KEDA, edit = (text: string) => text): string[] {
  const files = manifestsOf(generateDeployment(facts, request).files).map((file) => ({
    ...file,
    text: edit(file.text),
  }));
  const read = readDeployment(files);
  return [...read.problems, ...checkDeployment(read.units, facts)].map(({ code }) => code);
}

describe("#1617: deploy generate --keda", () => {
  it("writes a ScaledObject of the worker with the driver's query as it is, an instance per maxConcurrentSteps", () => {
    const scaled = documentsOf()["worker-scaled-object.yaml"];

    expect(scaled).toMatchObject({
      apiVersion: "keda.sh/v1alpha1",
      kind: "ScaledObject",
      metadata: { name: "orders-app-worker" },
      spec: {
        scaleTargetRef: { name: "orders-app-worker" },
        minReplicaCount: 0,
        maxReplicaCount: 4,
        triggers: [
          {
            type: "postgresql",
            metadata: { query: SQL, targetQueryValue: "4" },
            authenticationRef: { name: "orders-app-database" },
          },
        ],
      },
    });
  });

  it.each([
    [POSTGRES, "postgres", "connection", { query: SQL, targetQueryValue: "4" }],
    [MYSQL, "mysql", "connectionString", { query: SQL, queryValue: "4" }],
    [
      MONGO,
      "mongodb",
      "connectionString",
      { query: "{}", queryValue: "4", collection: "agboss_wake_demand", dbName: "app" },
    ],
  ])(
    "$0.scaler: the fields its scaler reads, the connection from a Secret",
    (wakeQuery, backend, parameter, metadata) => {
      const documents = documentsOf({ ...ZERO, backend, wakeQuery });

      expect(documents["worker-scaled-object.yaml"]).toMatchObject({
        spec: { triggers: [{ type: wakeQuery.scaler, metadata }] },
      });
      expect(documents["database-trigger-authentication.yaml"]).toMatchObject({
        kind: "TriggerAuthentication",
        metadata: { name: "orders-app-database" },
        spec: {
          secretTargetRef: [{ parameter, name: "orders-app-database", key: "connection-string" }],
        },
      });
    },
  );

  it("the scaled Deployment names no replicas: an apply would undo what KEDA set; the ingress keeps its own", () => {
    const documents = documentsOf(ZERO, { ...KEDA, minReplicas: 1 });

    expect(documents["worker-deployment.yaml"]).not.toHaveProperty("spec.replicas");
    expect(documents["ingress-deployment.yaml"]).toMatchObject({ spec: { replicas: 1 } });
    expect(documents).not.toHaveProperty(["ingress-scaled-object.yaml"]);
  });

  it("a worker at rest at zero keeps an ingress and an api at one: nothing wakes them", () => {
    const documents = documentsOf(ZERO, { ...KEDA, withApi: true });
    expect(documents["ingress-deployment.yaml"]).toMatchObject({ spec: { replicas: 1 } });
    expect(documents["api-deployment.yaml"]).toMatchObject({ spec: { replicas: 1 } });
    expect(documents).not.toHaveProperty(["api-scaled-object.yaml"]);
  });

  it("a unified topology scales its one workload", () => {
    const documents = documentsOf(ZERO, { ...KEDA, topology: "unified", minReplicas: 1 });
    expect(documents["all-scaled-object.yaml"]).toMatchObject({ spec: { minReplicaCount: 1 } });
  });

  it("what it writes passes its own check, at zero too: the query is the driver's", () => {
    expect(codesOf(ZERO)).toEqual([]);
    expect(codesOf({ ...ZERO, backend: "mongodb", wakeQuery: MONGO })).toEqual([]);
    expect(codesOf({ ...ZERO, backend: "mysql", wakeQuery: MYSQL })).toEqual([]);
  });

  it.each([
    ["another query", (text: string) => text.replace("'running'", "'queued'")],
    [
      "an activation value, under which work sleeps",
      (text: string) =>
        text.replace(
          'targetQueryValue: "4"',
          'targetQueryValue: "4"\n        activationTargetQueryValue: "3"',
        ),
    ],
  ])("a manifest with %s is not verified", (_name, edit) => {
    expect(codesOf(ZERO, KEDA, edit)).toEqual(["deploy.wake-query-not-verified"]);
  });

  it("another collection of the same database is not verified", () => {
    const facts = { ...ZERO, backend: "mongodb", wakeQuery: MONGO };
    expect(
      codesOf(facts, KEDA, (text) =>
        text.replace("agboss_wake_demand", "agboss_execution_records"),
      ),
    ).toEqual(["deploy.wake-query-not-verified"]);
  });

  it("an activation value of 0 is KEDA's own default", () => {
    const edit = (text: string) =>
      text.replace(
        'targetQueryValue: "4"',
        'targetQueryValue: "4"\n        activationTargetQueryValue: "0"',
      );
    expect(codesOf(ZERO, KEDA, edit)).toEqual([]);
  });

  it("a driver with no wake query is refused, nothing is written", () => {
    const made = generateDeployment({ ...ZERO, wakeQuery: undefined }, KEDA);
    expect(made.files).toEqual([]);
    expect(made.problems).toMatchObject([
      { code: "deploy.wake-query-missing", severity: "error", file: "" },
    ]);
    expect(made.problems[0]?.message).toContain("postgres");

    const ecs = generateDeployment(ZERO, { ...KEDA, target: DeployTarget.Ecs });
    expect(ecs.files).toEqual([]);
    expect(ecs.problems).toMatchObject([
      { code: "deploy.wake-query-missing", severity: "error", file: "" },
    ]);
    expect(ecs.problems[0]?.message).toContain("ecs has none");
  });

  it("an application that caps no steps gets an instance per ten pieces of work, and is told", () => {
    const facts = { ...ZERO, maxConcurrentSteps: undefined };
    expect(documentsOf(facts)["worker-scaled-object.yaml"]).toMatchObject({
      spec: { triggers: [{ metadata: { targetQueryValue: "10" } }] },
    });
    expect(generateDeployment(facts, KEDA).warnings.join("\n")).toContain("maxConcurrentSteps");
    expect(generateDeployment(ZERO, KEDA).warnings.join("\n")).not.toContain("maxConcurrentSteps");
  });

  it("says which Secret to make, and applies the authentication and the scaler last", () => {
    const { warnings, files } = generateDeployment(ZERO, KEDA);
    expect(warnings.join("\n")).toMatch(/Secret orders-app-database.*connection-string/s);
    const rollout = files.find(({ path }) => path === "ROLLOUT.md")?.content ?? "";
    const at = (file: string) => rollout.indexOf(`kubectl apply -f ${file}`);
    expect(at("worker-deployment.yaml")).toBeGreaterThan(0);
    expect(at("database-trigger-authentication.yaml")).toBeGreaterThan(
      at("worker-deployment.yaml"),
    );
    expect(at("worker-scaled-object.yaml")).toBeGreaterThan(
      at("database-trigger-authentication.yaml"),
    );
  });

  it("a query of no build is told, with where to generate it; one of an attested build is not", () => {
    const warningsOf = (facts: DeployFacts) => generateDeployment(facts, KEDA).warnings.join("\n");
    expect(warningsOf(ZERO)).toMatch(
      /names no build.*where the image's attested build manifest is/,
    );
    expect(warningsOf({ ...ZERO, buildId: "build-7" })).not.toContain("names no build");
  });

  it("the rollout says, before the workloads, how a Deployment applied with replicas keeps its pods", () => {
    const rolloutOf = (request: typeof KEDA) =>
      generateDeployment(ZERO, request).files.find(({ path }) => path === "ROLLOUT.md")?.content ??
      "";
    const written = rolloutOf(KEDA);
    const at = written.indexOf("kubectl apply edit-last-applied deployment/<name>");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(written.indexOf("kubectl apply -f worker-deployment.yaml"));
    expect(rolloutOf({ ...KEDA, keda: false, minReplicas: 1 })).not.toContain("edit-last-applied");
  });

  it("without --keda nothing of it is written", () => {
    const { files } = generateDeployment(ZERO, { ...REQUEST, target: DeployTarget.Kubernetes });
    expect(files.map(({ path }) => path).filter((path) => /scaled|trigger/.test(path))).toEqual([]);
  });

  it("the file names the build of its query and says what an older one, or one of no build, does", () => {
    const fileOf = (facts: DeployFacts) =>
      generateDeployment(facts, KEDA).files.find(({ path }) => path.includes("scaled-object"))
        ?.content ?? "";
    const named = fileOf({ ...ZERO, buildId: "build-7" });

    expect(named).toMatch(/^# The query is of build build-7:/);
    expect(named).toContain("Generate this\n# file again with every release");
    expect(named).toContain("A query that names no build counts the queued work of every build");
    expect(fileOf(ZERO)).toMatch(/^# The query names no build,/);
    expect(fileOf(ZERO)).toContain(
      "that is pinned to another one, then keeps this pool above zero.",
    );
  });

  it("the check takes the query of this build and the one of no build, not that of another build", () => {
    const whole: KedaWakeQuery = { ...POSTGRES, query: `${SQL} /* every build */` };
    const facts = { ...ZERO, buildId: "build-7", wholeWakeQuery: whole };
    const written = (wakeQuery: KedaWakeQuery) => {
      const files = manifestsOf(generateDeployment({ ...facts, wakeQuery }, KEDA).files);
      return checkDeployment(readDeployment(files).units, facts).map(({ code }) => code);
    };

    expect(written(POSTGRES)).toEqual([]);
    expect(written(whole)).toEqual([]);
    expect(written({ ...POSTGRES, query: `${SQL} /* build-6 */` })).toEqual([
      "deploy.wake-query-not-verified",
    ]);
  });
});

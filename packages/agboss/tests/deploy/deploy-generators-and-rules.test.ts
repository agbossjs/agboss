/**
 * Targeted behavior tests covering remaining edge cases across:
 * `deploy-rules`, `deploy-probe-rules`, `deploy-scaling`, `deploy-storage`, `deploy-facts`,
 * `deploy-left-out`, `deploy-manifests`, `deploy-generator`, `generate-cloud-run`, `generate-ecs`,
 * `generate-keda`, `generate-rollout`, `generate-types`, and `keda-queries`.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { StoreError, StoreErrorKind } from "../../src/core/error-families/store-errors.js";
import { checkDeployment } from "../../src/deploy/deploy-rules.js";
import { generateDeployment } from "../../src/deploy/deploy-generator.js";
import { readDeployment } from "../../src/deploy/deploy-manifests.js";
import { writeCloudRun } from "../../src/deploy/generate-cloud-run.js";
import { writeEcs } from "../../src/deploy/generate-ecs.js";
import { kedaProblemsOf, kedaWarningsOf, writeKeda } from "../../src/deploy/generate-keda.js";
import { writeRollout } from "../../src/deploy/generate-rollout.js";
import {
  MIN_REPLICAS_LABEL,
  MIGRATE_COMMAND,
  ROLE_LABEL,
  argsOf,
} from "../../src/deploy/generate-types.js";
import { kedaWakeQueryOf } from "../../src/deploy/keda-queries.js";
import {
  DEPLOY_PORT,
  DeploySeverity,
  DeployTarget,
  type DeployFacts,
  type DeployUnit,
} from "../../src/deploy/deploy-model.js";
import { readManifests } from "../../src/deploy/manifest-read.js";
import { FACTS, REQUEST, SQLITE } from "./facts.js";
import { asFixture } from "../helpers/as-fixture.js";

const unit = (over: Partial<DeployUnit> = {}): DeployUnit => ({
  file: "f.yaml",
  target: DeployTarget.Kubernetes,
  name: "app",
  kind: "Deployment",
  image: "repo/app",
  role: ExecutionRole.All,
  minReplicas: 1,
  maxReplicas: 2,
  graceSeconds: 60,
  preStopSeconds: 0,
  liveness: undefined,
  readiness: undefined,
  cpuAlwaysAllocated: undefined,
  fargate: false,
  storage: undefined,
  ...over,
});

describe("deploy-rules, probe rules, and connection/grace edge messages", () => {
  it("reports grace seconds with and without preStop, Cloud Run throttling, scale-to-zero, and connection budget", () => {
    const withLivenessGrace = checkDeployment(
      [
        unit({
          graceSeconds: 60,
          liveness: {
            path: "/livez",
            periodSeconds: 30,
            timeoutSeconds: 1,
            failureThreshold: 3,
            graceSeconds: 10,
          },
        }),
      ],
      { ...FACTS, shutdownTimeoutMs: 30_000 },
    );
    expect(
      withLivenessGrace.find((p) => p.code === "deploy.grace-period-too-short")?.message,
    ).toContain("gives 10 s to stop when its liveness probe fails");

    const withoutLivenessGrace = checkDeployment([unit({ graceSeconds: 10 })], {
      ...FACTS,
      shutdownTimeoutMs: 30_000,
    });
    expect(
      withoutLivenessGrace.find((p) => p.code === "deploy.grace-period-too-short")?.message,
    ).toContain("gives 10 s to stop; it needs");

    const missingProbes = checkDeployment(
      [unit({ readiness: undefined, startup: undefined })],
      FACTS,
    );
    expect(missingProbes.map((p) => p.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "app has no readiness probe: an instance that is stopping or busy goes on getting requests",
        ),
      ]),
    );

    const cloudRun = checkDeployment(
      [
        unit({
          target: DeployTarget.CloudRun,
          cpuAlwaysAllocated: false,
          minReplicas: 0,
          graceSeconds: undefined,
        }),
      ],
      { ...FACTS, shutdownTimeoutMs: 5_000, maxConcurrentSteps: 4 },
    );
    expect(cloudRun.find((p) => p.code === "deploy.request-billing-on-worker")?.message).toContain(
      "app runs the background duties but Cloud Run gives it CPU only during a request",
    );
    expect(
      cloudRun.find((p) => p.code === "deploy.scale-to-zero-without-app-flag")?.message,
    ).toContain("app may scale to zero but @Application({");
    expect(
      cloudRun.find((p) => p.code === "deploy.scale-to-zero-missing-store-trigger"),
    ).toBeDefined();

    // empty sqlite units still pass without crashing on units[0]?.file
    expect(checkDeployment([], SQLITE)).toEqual([]);
    // empty units over a zero connection limit report file: ""
    expect(checkDeployment([], FACTS, { maxDbConnections: 0 })).toEqual([
      expect.objectContaining({
        code: "deploy.connection-budget-exceeded",
        file: "",
      }),
    ]);

    // migration unit is excluded from sqliteRules (only serving units checked)
    const migAndServing = checkDeployment(
      [
        unit({
          name: "mig",
          role: "migrate",
          storage: undefined,
        }),
        unit({
          name: "app",
          role: ExecutionRole.All,
          maxReplicas: 1,
          storage: {
            mounts: [{ path: "/data", keeps: true, what: "pvc" }],
            environment: new Map(),
            workingDir: undefined,
            overlapsOnUpdate: false,
          },
        }),
      ],
      { ...SQLITE, sqliteFile: { path: "/data/agboss.db" } },
    );
    expect(migAndServing.some((p) => p.code === "deploy.sqlite-without-volume")).toBe(false);
    expect(migAndServing.some((p) => p.code === "deploy.sqlite-shared-across-pods")).toBe(false);
  });

  it("reports missing probe HTTP path, elsewhere note, and wrong path with exact text", () => {
    const noPath = checkDeployment(
      [
        unit({
          liveness: { path: undefined, periodSeconds: 10, timeoutSeconds: 1, failureThreshold: 3 },
          readiness: {
            path: "/wrong",
            periodSeconds: 10,
            timeoutSeconds: 1,
            failureThreshold: 3,
          },
          startup: {
            path: "/s",
            periodSeconds: 10,
            timeoutSeconds: 1,
            failureThreshold: 3,
            elsewhere: "asks port 9999",
          },
        }),
      ],
      FACTS,
    );
    expect(noPath.map((p) => p.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("app's liveness probe asks no HTTP path"),
        expect.stringContaining(
          "app's readiness probe asks /wrong; the adapter answers /readyz and /health/ready",
        ),
        expect.stringContaining("app's startup probe asks port 9999"),
      ]),
    );
  });
});

describe("deploy-scaling, deploy-storage, deploy-left-out, and deploy-manifests", () => {
  it("reports unreadable HPA/ScaledObject, namespace in target message, and paused-at-zero across two scalers", () => {
    const badHpa = readDeployment([
      {
        path: "hpa.yaml",
        text: "apiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata:\n  name: h\nspec: {}\n",
      },
    ]);
    expect(badHpa.problems).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("a HorizontalPodAutoscaler does not say what it scales"),
      }),
    ]);

    const paused = readDeployment([
      {
        path: "all.yaml",
        text: [
          "apiVersion: apps/v1",
          "kind: Deployment",
          "metadata:",
          "  name: app",
          "  namespace: prod",
          "  labels:",
          `    ${ROLE_LABEL}: all`,
          "spec:",
          "  replicas: 1",
          "  template:",
          "    spec:",
          "      containers:",
          "        - image: app:1",
          "---",
          "apiVersion: keda.sh/v1alpha1",
          "kind: ScaledObject",
          "metadata:",
          "  name: s1",
          "  namespace: prod",
          "spec:",
          "  scaleTargetRef:",
          "    name: app",
          "  minReplicaCount: 0",
          "  maxReplicaCount: 2",
          "  triggers:",
          "    - type: cpu",
          "---",
          "apiVersion: keda.sh/v1alpha1",
          "kind: ScaledObject",
          "metadata:",
          "  name: s2",
          "  namespace: prod",
          "  annotations:",
          '    autoscaling.keda.sh/paused-replicas: "0"',
          "spec:",
          "  scaleTargetRef:",
          "    name: app",
          "  minReplicaCount: 0",
          "  maxReplicaCount: 2",
          "  triggers:",
          "    - type: cpu",
          "---",
          "apiVersion: keda.sh/v1alpha1",
          "kind: ScaledObject",
          "metadata:",
          "  name: s3",
          "  namespace: prod",
          "spec:",
          "  scaleTargetRef:",
          "    name: ghost",
          "  minReplicaCount: 0",
          "  maxReplicaCount: 2",
          "  triggers:",
          "    - type: cpu",
        ].join("\n"),
      },
    ]);
    expect(paused.units[0]?.isPausedAtZero).toBe(true);
    const notFound = readDeployment([
      {
        path: "ghost.yaml",
        text: [
          "apiVersion: apps/v1",
          "kind: Deployment",
          "metadata:",
          "  name: other",
          "  namespace: staging",
          "spec:",
          "  replicas: 1",
          "  template:",
          "    spec:",
          "      containers:",
          "        - image: app:1",
          "---",
          "apiVersion: keda.sh/v1alpha1",
          "kind: ScaledObject",
          "metadata:",
          "  name: s-ghost",
          "  namespace: prod",
          "spec:",
          "  scaleTargetRef:",
          "    name: missing",
          "  minReplicaCount: 1",
          "  maxReplicaCount: 2",
          "  triggers:",
          "    - type: cpu",
        ].join("\n"),
      },
    ]);
    expect(notFound.problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining("an autoscaler scales Deployment/missing of prod"),
        }),
      ]),
    );
  });

  it("handles unknown volume types, missing volumes, and List/TaskDefinition manifest wrappers", () => {
    const storage = readDeployment([
      {
        path: "s.yaml",
        text: [
          "apiVersion: apps/v1",
          "kind: Deployment",
          "metadata:",
          "  name: app",
          "spec:",
          "  replicas: 1",
          "  template:",
          "    spec:",
          "      volumes:",
          "        - name: empty",
          "        - name: claim",
          "          persistentVolumeClaim:",
          "            claimName: c",
          "      containers:",
          "        - image: app:1",
          "          env:",
          "            - name: X",
          "              value: $(OTHER)",
          "            - value: orphan",
          "          volumeMounts:",
          "            - name: empty",
          "            - name: missing",
          "              mountPath: /m",
          "            - name: claim",
          "              mountPath: /sub",
          "              subPathExpr: $(POD_NAME)",
        ].join("\n"),
      },
    ]);
    expect(storage.units[0]?.storage?.mounts).toEqual([
      { path: "/", keeps: false, what: "a volume of no type, which is no claim" },
      { path: "/m", keeps: false, what: "a volume that the pod does not have, which is no claim" },
      { path: "/sub", keeps: undefined, what: "a folder of a claim that its subPathExpr names" },
    ]);

    const list = readDeployment([
      {
        path: "l.yaml",
        text: [
          "apiVersion: v1",
          "kind: MyList",
          "items:",
          "  - family: web",
          "    containerDefinitions:",
          "      - image: app:1",
        ].join("\n"),
      },
    ]);
    expect(list.units[0]).toMatchObject({ kind: "TaskDefinition", name: "web" });

    const unmarked = readDeployment(
      [
        {
          path: "u.yaml",
          text: [
            "apiVersion: run.googleapis.com/v1",
            "kind: WorkerPool",
            "metadata:",
            "  name: pool-a",
            "spec:",
            "  template:",
            "    spec:",
            "      containers:",
            "        - image: a:1",
            "---",
            "apiVersion: run.googleapis.com/v1",
            "kind: WorkerPool",
            "metadata:",
            "  name: pool-b",
            "spec:",
            "  template:",
            "    spec:",
            "      containers:",
            "        - image: b:1",
          ].join("\n"),
        },
      ],
      { workloads: ["foo", "bar"] },
    );
    expect(unmarked.problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining(
            "none of the workloads is known to be the application's",
          ),
        }),
      ]),
    );
    expect(
      unmarked.problems.find((p) => p.message.includes("none of the workloads"))?.message,
    ).toContain("and none is called foo or bar");
  });
});

describe("generators: Cloud Run, ECS, KEDA, rollout, types, and keda-queries", () => {
  it("generates exact Cloud Run Job, Service, and ECS task definitions", () => {
    const crJob = readManifests(
      writeCloudRun(FACTS, REQUEST, {
        role: "migrate",
        name: "orders-migrate",
        args: [],
        minReplicas: 1,
      }).content,
    ).documents[0];
    expect(crJob).toMatchObject({
      spec: {
        template: {
          spec: {
            template: {
              spec: {
                containers: [{ image: REQUEST.image, command: [...MIGRATE_COMMAND] }],
              },
            },
          },
        },
      },
    });

    const crSvc = readManifests(
      writeCloudRun(FACTS, REQUEST, {
        role: ExecutionRole.All,
        name: "orders",
        args: [],
        minReplicas: 1,
      }).content,
    ).documents[0];
    const crContainer = (
      crSvc as { spec: { template: { spec: { containers: Record<string, unknown>[] } } } }
    ).spec.template.spec.containers[0];
    expect(crContainer).not.toHaveProperty("args");
    expect(crContainer?.ports).toEqual([{ containerPort: DEPLOY_PORT }]);

    const ecsMig = writeEcs(FACTS, REQUEST, {
      role: "migrate",
      name: "orders-migrate",
      args: [],
      minReplicas: 1,
    });
    expect(ecsMig.path).toBe("migration-task-definition.json");
    expect(JSON.parse(ecsMig.content)).toMatchObject({
      networkMode: "awsvpc",
      cpu: "512",
      memory: "1024",
      tags: expect.arrayContaining([{ key: ROLE_LABEL, value: "migrate" }]),
      containerDefinitions: [{ name: "app", essential: true, portMappings: [] }],
    });

    const ecsWorker = writeEcs(FACTS, REQUEST, {
      role: ExecutionRole.Worker,
      name: "orders-worker",
      args: ["--role", "worker"],
      minReplicas: 1,
    });
    expect(JSON.parse(ecsWorker.content)).toMatchObject({
      containerDefinitions: [
        { name: "app", essential: true, portMappings: [{ containerPort: DEPLOY_PORT }] },
      ],
    });
  });

  it("handles KEDA missing query/target, notes, rollout guides, roleArgsOf, and generator SQLite relative paths", () => {
    expect(argsOf(ExecutionRole.All)).toEqual([]);
    expect(argsOf("migrate")).toEqual([]);
    expect(argsOf(ExecutionRole.Worker)).toEqual(["--role", "worker"]);
    expect(MIN_REPLICAS_LABEL).toBe("agboss.dev/min-replicas");

    expect(kedaProblemsOf({ ...FACTS, backend: undefined }, { ...REQUEST, keda: true })).toEqual([
      expect.objectContaining({
        code: "deploy.wake-query-missing",
        severity: DeploySeverity.Error,
        message: expect.stringContaining("the in-memory store gives no KEDA wake query"),
      }),
    ]);
    expect(
      kedaProblemsOf(FACTS, { ...REQUEST, target: DeployTarget.CloudRun, keda: true }),
    ).toEqual([
      expect.objectContaining({
        code: "deploy.wake-query-missing",
        message: expect.stringContaining("--keda writes a ScaledObject, which is Kubernetes' own"),
      }),
    ]);
    expect(
      writeKeda(
        { ...FACTS, wakeQuery: undefined },
        { ...REQUEST, keda: true },
        { role: ExecutionRole.Worker, name: "w", args: [], minReplicas: 0 },
        "orders-app",
      ),
    ).toEqual([]);

    const withQuery = writeKeda(
      {
        ...FACTS,
        buildId: undefined,
        maxConcurrentSteps: undefined,
        wakeQuery: { scaler: "postgresql", query: "SELECT 1" },
      },
      { ...REQUEST, keda: true },
      { role: ExecutionRole.Worker, name: "w", args: [], minReplicas: 0 },
      "orders-app",
    );
    expect(withQuery[0]?.content).toContain("apiVersion: keda.sh/v1alpha1");
    expect(withQuery[1]?.content).toContain("of every build");
    expect(withQuery[1]?.content).toContain("that is pinned to another one");
    expect(
      kedaWarningsOf(
        { ...FACTS, buildId: "b1", maxConcurrentSteps: 4 },
        { ...REQUEST, keda: true },
        "orders-app",
      ),
    ).toHaveLength(1);

    const k8sGuide = writeRollout({
      target: DeployTarget.Kubernetes,
      release: "1.0.0",
      workloads: [{ role: ExecutionRole.Worker, name: "w", path: "w.yaml" }],
      migration: "mig",
      scalers: ["s.yaml"],
    }).content;
    expect(k8sGuide).toContain("kubectl rollout status deployment/w");
    expect(k8sGuide).toContain("s.yaml");

    const ecsGuide = writeRollout({
      target: DeployTarget.Ecs,
      release: "1.0.0",
      workloads: [
        { role: ExecutionRole.Ingress, name: "ing", path: "ing.json" },
        { role: ExecutionRole.Worker, name: "w", path: "w.json" },
      ],
      migration: "mig",
    }).content;
    expect(ecsGuide).toContain("The migration is a task of the family `mig`");
    expect(ecsGuide).toContain(
      'aws ecs wait services-stable --cluster "$CLUSTER" --services ing w',
    );

    const badName = generateDeployment({ ...FACTS, applicationName: "123" }, REQUEST);
    expect(badName.problems[0]?.file).toBe("");

    const relSqlite = generateDeployment(
      { ...SQLITE, sqliteFile: { path: "data/agboss.db" } },
      REQUEST,
    );
    expect(relSqlite.problems).toEqual([
      expect.objectContaining({
        file: "",
        message: expect.stringContaining("the SQLite file is at data/agboss.db, relative to the"),
      }),
    ]);

    const nonK8sSqlite = generateDeployment(
      { ...SQLITE, sqliteFile: { path: "data/agboss.db" } },
      {
        ...REQUEST,
        target: DeployTarget.CloudRun,
      },
    );
    expect(nonK8sSqlite.problems).toEqual([]);
  });

  it("validates kedaWakeQueryOf inputs and driver results strictly", () => {
    const baseDriver = asFixture<Parameters<typeof kedaWakeQueryOf>[0]>({
      backend: "postgresql",
      kedaWakeQuery: () => ({ scaler: "postgresql", query: "   " }),
    });
    expect(() => kedaWakeQueryOf(baseDriver, { buildId: "bad id!" })).toThrow(
      StoreError.SettingsInvalid,
    );
    try {
      kedaWakeQueryOf(baseDriver, { buildId: "bad id!" });
    } catch (error) {
      expect(error).toMatchObject({
        kind: StoreErrorKind.SettingsInvalid,
        message: expect.stringContaining("a wake query takes a build id of letters, digits and"),
      });
    }
    try {
      kedaWakeQueryOf(baseDriver, { application: "bad app!" });
    } catch (error) {
      expect(error).toMatchObject({
        kind: StoreErrorKind.SettingsInvalid,
        message: expect.stringContaining("a wake query takes an application's name of letters"),
      });
    }
    try {
      kedaWakeQueryOf(baseDriver, {});
    } catch (error) {
      expect(error).toMatchObject({
        kind: StoreErrorKind.DeploymentUnsupported,
        message: expect.stringContaining("gave a KEDA wake query without a query"),
      });
    }
    const mongoNoColl = asFixture<Parameters<typeof kedaWakeQueryOf>[0]>({
      backend: "mongodb",
      kedaWakeQuery: () => ({ scaler: "mongodb", query: "{}", database: "db" }),
    });
    expect(() => kedaWakeQueryOf(mongoNoColl, {})).toThrow(/without a collection/);
    const mongoNoDb = asFixture<Parameters<typeof kedaWakeQueryOf>[0]>({
      backend: "mongodb",
      kedaWakeQuery: () => ({ scaler: "mongodb", query: "{}", collection: "col" }),
    });
    expect(() => kedaWakeQueryOf(mongoNoDb, {})).toThrow(/without a database/);
  });

  it("keeps deployFacts defaults predictable", () => {
    const facts: DeployFacts = FACTS;
    expect(facts.backend).toBe("postgres");
  });
});

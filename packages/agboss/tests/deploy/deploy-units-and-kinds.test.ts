/**
 * Edge-case tests for `deploy-kinds`, `deploy-containers`, `deploy-keda`, `deploy-units-cloud`, and `generate-kubernetes`.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { besideOf, containersIn } from "../../src/deploy/deploy-kinds.js";
import {
  appContainerOf,
  preStopSecondsOf,
  probeOf,
  repositoryOf,
} from "../../src/deploy/deploy-containers.js";
import { kedaProblems, triggersOf } from "../../src/deploy/deploy-keda.js";
import { cloudRunUnit, ecsUnit } from "../../src/deploy/deploy-units-cloud.js";
import {
  kubernetesNameOf,
  writeDatabaseClaim,
  writeKubernetes,
} from "../../src/deploy/generate-kubernetes.js";
import {
  DEPLOY_PORT,
  DeploySeverity,
  DeployTarget,
  type DeployUnit,
} from "../../src/deploy/deploy-model.js";
import { Reading } from "../../src/deploy/deploy-read.js";
import { readManifests, type Parsed } from "../../src/deploy/manifest-read.js";
import {
  CLOUD_RUN_ROLE_LABEL,
  MAX_REPLICAS_LABEL,
  MIN_REPLICAS_LABEL,
  ROLE_LABEL,
} from "../../src/deploy/generate-types.js";
import { FACTS, REQUEST, SQLITE } from "./facts.js";

const unit = (over: Partial<DeployUnit> = {}): DeployUnit => ({
  file: "f.yaml",
  target: DeployTarget.Kubernetes,
  name: "worker",
  kind: "Deployment",
  image: "repo/app",
  role: ExecutionRole.Worker,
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

describe("deploy-kinds: overrides, inert kinds, containers, and unknown targets", () => {
  it("reports every override kind with its tool command", () => {
    for (const [kind, cmd] of [
      ["Kustomization", "flux build kustomization"],
      ["HelmRelease", "helm template"],
      ["HelmChart", "helm template"],
      ["Application", "argocd app manifests"],
      ["ApplicationSet", "argocd app manifests"],
    ] as const) {
      const reading = new Reading("o.yaml");
      const found = besideOf(
        {
          document: { kind, metadata: { name: "x" } },
          kind,
          name: "x",
          reading,
          isMarked: false,
          mayHaveRole: false,
        },
        [unit()],
        new Set(),
      );
      expect(found, kind).toEqual({ foreign: [], unknown: [] });
      expect(reading.problems, kind).toEqual([
        expect.objectContaining({
          code: "deploy.overrides-not-applied",
          severity: DeploySeverity.Unverified,
          message: expect.stringContaining(cmd),
        }),
      ]);
    }
  });

  it("treats every inert kind and Job as silent even if it names workloads", () => {
    for (const kind of [
      "Certificate",
      "ClusterRole",
      "ClusterRoleBinding",
      "ClusterTriggerAuthentication",
      "ConfigMap",
      "CustomResourceDefinition",
      "EndpointSlice",
      "Endpoints",
      "ExternalSecret",
      "Gateway",
      "HTTPRoute",
      "Ingress",
      "IngressClass",
      "LimitRange",
      "List",
      "Namespace",
      "NetworkPolicy",
      "PersistentVolume",
      "PersistentVolumeClaim",
      "PodDisruptionBudget",
      "PodMonitor",
      "PriorityClass",
      "PrometheusRule",
      "ResourceQuota",
      "Role",
      "RoleBinding",
      "SealedSecret",
      "Secret",
      "SecretStore",
      "Service",
      "ServiceAccount",
      "ServiceMonitor",
      "StorageClass",
      "TriggerAuthentication",
      "VerticalPodAutoscaler",
      "Job",
    ]) {
      const reading = new Reading("i.yaml");
      const found = besideOf(
        {
          document: {
            kind,
            metadata: { name: "x" },
            spec: { target: { kind: "Deployment", name: "worker" } },
          },
          kind,
          name: "x",
          reading,
          isMarked: false,
          mayHaveRole: false,
        },
        [unit()],
        new Set(),
      );
      expect(found, kind).toEqual({ foreign: [], unknown: [] });
      expect(reading.problems, kind).toEqual([]);
    }
  });

  it("handles containersIn, images without image field, foreign containers, and unknown targets", () => {
    expect(containersIn({ containerDefinitions: [{ name: "a" }] })).toEqual([{ name: "a" }]);

    // unit with no image still treats another container with a known image as foreign
    const r1 = new Reading("f.yaml");
    const foreign = besideOf(
      {
        document: { kind: "CronJob", spec: { containers: [{ name: "job", image: "busybox:1" }] } },
        kind: "CronJob",
        name: "nightly",
        reading: r1,
        isMarked: false,
        mayHaveRole: false,
      },
      [unit({ image: undefined })],
      new Set(),
    );
    expect(foreign).toEqual({ foreign: ["CronJob/nightly"], unknown: [] });

    // unknown kind with kinds array containing a non-string and a workload
    const r2 = new Reading("u.yaml");
    besideOf(
      {
        document: { kind: "CustomPolicy", spec: { kinds: [123, "apps/Deployment"] } },
        kind: "CustomPolicy",
        name: "pol",
        reading: r2,
        isMarked: false,
        mayHaveRole: false,
      },
      [unit()],
      new Set(["other"]),
    );
    expect(r2.problems[0]?.message).toBe(
      `CustomPolicy pol is of a kind that is not known and names workloads: whether it changes the replicas or the pods is not checked. Label it ${ROLE_LABEL}: none if it does not`,
    );

    // unknown kind with kinds array containing only non-matching strings
    const r3 = new Reading("u3.yaml");
    const unknown = besideOf(
      {
        document: { kind: "CustomPolicy", spec: { kinds: ["Service"] } },
        kind: "CustomPolicy",
        name: "svc-pol",
        reading: r3,
        isMarked: false,
        mayHaveRole: false,
      },
      [unit()],
      new Set(),
    );
    expect(unknown).toEqual({ foreign: [], unknown: ["CustomPolicy/svc-pol"] });

    // unknown kind targeting another workload is foreign/unknown (not unchecked)
    const r4 = new Reading("u4.yaml");
    const otherTarget = besideOf(
      {
        document: { kind: "CustomPolicy", spec: { target: { kind: "Deployment", name: "other" } } },
        kind: "CustomPolicy",
        name: "other-pol",
        reading: r4,
        isMarked: false,
        mayHaveRole: false,
      },
      [unit()],
      new Set(["other"]),
    );
    expect(otherTarget).toEqual({ foreign: [], unknown: ["CustomPolicy/other-pol"] });
    expect(r4.problems).toEqual([]);

    // unknown kind targeting our own workload names that target
    const r5 = new Reading("u5.yaml");
    besideOf(
      {
        document: {
          kind: "CustomPolicy",
          spec: { target: { kind: "Deployment", name: "worker" } },
        },
        kind: "CustomPolicy",
        name: "own-pol",
        reading: r5,
        isMarked: false,
        mayHaveRole: false,
      },
      [unit()],
      new Set(),
    );
    expect(r5.problems[0]?.message).toContain("names worker:");

    // CronJob with one matching image and one unrelated container is not foreign
    const r6 = new Reading("u6.yaml");
    const mixedContainers = besideOf(
      {
        document: {
          kind: "CronJob",
          spec: {
            containers: [
              { name: "other", image: "busybox:1" },
              { name: "same", image: "repo/app:2" },
            ],
          },
        },
        kind: "CronJob",
        name: "mixed-cron",
        reading: r6,
        isMarked: false,
        mayHaveRole: false,
      },
      [unit()],
      new Set(),
    );
    expect(mixedContainers).toEqual({ foreign: [], unknown: [] });
  });
});

describe("deploy-containers: selection, repositories, preStop, and probes", () => {
  it("strips digest and tag accurately and selects app containers", () => {
    expect(repositoryOf({ image: "reg:5000/org/app:v1@sha256:abc" })).toBe("reg:5000/org/app");
    expect(repositoryOf({ image: "reg:5000/org/app" })).toBe("reg:5000/org/app");

    const rEmpty = new Reading("e.yaml");
    expect(appContainerOf("my-dep", [], rEmpty)).toBeUndefined();
    expect(rEmpty.problems).toEqual([
      expect.objectContaining({ message: expect.stringContaining("my-dep has no container") }),
    ]);

    const rAmbiguous = new Reading("a.yaml");
    const c1 = { ports: [{ containerPort: 9999 }] };
    const c2 = { name: "side" };
    appContainerOf("ambig", [c1, c2], rAmbiguous);
    expect(rAmbiguous.problems[0]?.message).toContain(
      "the containers of ambig ((unnamed), side) do not say which is the application",
    );

    const rPort = new Reading("p.yaml");
    const app = { name: "main", ports: [{ containerPort: 1 }, { containerPort: DEPLOY_PORT }] };
    const side = { image: "busybox" };
    expect(appContainerOf("svc", [side, app], rPort)).toBe(app);
    expect(rPort.problems[0]?.message).toBe(
      "svc: main is checked as the application, (unnamed) not",
    );

    const rNamed = new Reading("named.yaml");
    const namedApp = { name: "app", image: "repo/app:1" };
    const sameImgSide = { name: "side", image: "repo/app:2" };
    expect(appContainerOf("svc", [sameImgSide, namedApp], rNamed)).toBe(namedApp);
    expect(rNamed.problems[0]?.message).toBe(
      "svc: app is checked as the application, side not, which may be an instance of it too: run it in a workload of its own",
    );
  });

  it("handles preStop null, exec sleep units, and probe null/host/port edges", () => {
    const r = new Reading("p.yaml");
    expect(preStopSecondsOf("w", { lifecycle: { preStop: null } }, r)).toBe(0);
    expect(
      preStopSecondsOf("w", { lifecycle: { preStop: { exec: { command: ["sleep", "2m"] } } } }, r),
    ).toBe(120);
    expect(
      preStopSecondsOf(
        "w",
        { lifecycle: { preStop: { exec: { command: ["sh", "-c", "sleep 1.5h"] } } } },
        r,
      ),
    ).toBe(5400);
    expect(
      preStopSecondsOf("w", { lifecycle: { preStop: { exec: { command: ["sleep", "1d"] } } } }, r),
    ).toBe(86_400);
    expect(
      preStopSecondsOf("w", { lifecycle: { preStop: { exec: { command: ["sleep", "10"] } } } }, r),
    ).toBe(10);
    expect(
      preStopSecondsOf("w", { lifecycle: { preStop: { exec: { command: ["sleep", "10 "] } } } }, r),
    ).toBe(10);
    expect(r.problems).toEqual([]);

    expect(probeOf({ livenessProbe: null }, "livenessProbe", r)).toBeUndefined();
    const withHost = probeOf(
      { livenessProbe: { httpGet: { path: "/h", host: "127.0.0.1" } } },
      "livenessProbe",
      r,
    );
    expect(withHost?.elsewhere).toBe('asks the host "127.0.0.1"');

    const withOwnPort = probeOf(
      {
        ports: [{ containerPort: 8080 }, { name: "health" }],
        livenessProbe: { httpGet: { path: "/h", port: "health" } },
      },
      "livenessProbe",
      r,
    );
    expect(withOwnPort?.elsewhere).toBeUndefined();

    const withUnknownPort = probeOf(
      {
        ports: [{ containerPort: 8080 }],
        livenessProbe: { httpGet: { path: "/h", port: 9090 } },
      },
      "livenessProbe",
      r,
    );
    expect(withUnknownPort?.elsewhere).toBe("asks port 9090, which the container does not name");

    const withNullPort = probeOf(
      { livenessProbe: { httpGet: { path: "/h", port: null } } },
      "livenessProbe",
      r,
    );
    expect(withNullPort?.elsewhere).toBeUndefined();
  });
});

describe("deploy-keda: triggers, thresholds, and wake query problems", () => {
  it("reads triggers strictly and rejects malformed thresholds or missing types", () => {
    const r = new Reading("s.yaml");
    const doc: Parsed = {
      spec: {
        triggers: [
          { metadata: {} },
          { type: "cpu", metadata: { value: "50" } },
          { type: "postgresql", metadata: { query: "SELECT 1", targetQueryValue: "12x" } },
          { type: "postgresql", metadata: { query: "SELECT 1", targetQueryValue: "x12" } },
          { type: "postgresql", metadata: { query: "SELECT 1", targetQueryValue: "2.5" } },
          { type: "postgresql", metadata: { query: "SELECT 1", targetQueryValue: "12" } },
          { type: "postgresql", metadata: { query: "SELECT 1", activationQueryValue: "0" } },
        ],
      },
    };
    const parsed = triggersOf(doc, r);
    expect(parsed.map((t) => [t.type, t.threshold, t.isCompared])).toEqual([
      ["cpu", undefined, false],
      ["postgresql", undefined, false],
      ["postgresql", undefined, false],
      ["postgresql", 2.5, true],
      ["postgresql", 12, true],
      ["postgresql", undefined, true],
    ]);
    expect(parsed[5]?.asks?.activation).toBe("0");
    expect(r.problems.map((p) => p.message)).toEqual([
      expect.stringContaining("a trigger of a ScaledObject names no type"),
      expect.stringContaining('metadata.targetQueryValue is "12x", which spells no number'),
      expect.stringContaining('metadata.targetQueryValue is "x12", which spells no number'),
    ]);
  });

  it("reports wake query mismatches, mongodb dbName, missing backend, and threshold mismatches", () => {
    const pgFacts = {
      ...FACTS,
      backend: undefined,
      maxConcurrentSteps: 5,
      wakeQuery: { scaler: "postgresql" as const, query: "SELECT 1" },
    };
    const blind = kedaProblems([unit({ minReplicas: 0, triggers: undefined })], pgFacts);
    expect(blind[0]?.message).toBe(
      "worker may be at zero, and no KEDA trigger can see the work left in the application's store: cpu, memory and cron do not. With no instance alive nobody takes a queued or handed-over execution, a due schedule or a due pause",
    );

    const cloudRunZero = kedaProblems(
      [unit({ target: DeployTarget.CloudRun, minReplicas: 0 })],
      pgFacts,
    );
    expect(cloudRunZero[0]?.message).toContain(
      "nothing on this platform starts an instance for work that is left in the store: keep at least one",
    );

    const matching = kedaProblems(
      [
        unit({
          minReplicas: 0,
          triggers: [
            {
              type: "postgresql",
              threshold: 5,
              isCompared: true,
              asks: {
                query: " SELECT 1 ",
                collection: undefined,
                database: undefined,
                activation: undefined,
              },
            },
          ],
        }),
      ],
      pgFacts,
    );
    expect(matching).toEqual([]);

    const mismatch = kedaProblems(
      [
        unit({
          minReplicas: 0,
          triggers: [
            {
              type: "mongodb",
              threshold: undefined,
              isCompared: true,
              asks: {
                query: "q",
                collection: "c",
                database: "wrong",
                activation: undefined,
              },
            },
          ],
        }),
      ],
      {
        ...pgFacts,
        wakeQuery: { scaler: "mongodb", query: "q", collection: "c", database: "right" },
      },
    );
    expect(mismatch.map((p) => p.code)).toEqual([
      "deploy.wake-query-not-verified",
      "deploy.keda-threshold-mismatch",
    ]);
    expect(mismatch[0]?.message).toContain("(mongodb)");
    expect(mismatch[1]?.message).toBe(
      "the mongodb trigger of worker names no threshold; an instance runs maxConcurrentSteps 5",
    );

    const nonZeroActivation = kedaProblems(
      [
        unit({
          minReplicas: 0,
          triggers: [
            {
              type: "postgresql",
              threshold: 5,
              isCompared: true,
              asks: {
                query: "SELECT 1",
                collection: undefined,
                database: undefined,
                activation: "1",
              },
            },
          ],
        }),
      ],
      pgFacts,
    );
    expect(nonZeroActivation[0]?.code).toBe("deploy.wake-query-not-verified");

    const mixedTriggers = kedaProblems(
      [
        unit({
          minReplicas: 0,
          triggers: [
            { type: "cpu", threshold: undefined, isCompared: false, asks: undefined },
            {
              type: "postgresql",
              threshold: 5,
              isCompared: true,
              asks: {
                query: "SELECT 1",
                collection: undefined,
                database: undefined,
                activation: "0",
              },
            },
          ],
        }),
      ],
      pgFacts,
    );
    expect(mixedTriggers).toEqual([]);

    const twoBlind = kedaProblems(
      [
        unit({
          minReplicas: 0,
          triggers: [
            { type: "mysql", threshold: undefined, isCompared: true, asks: undefined },
            { type: "redis", threshold: undefined, isCompared: true, asks: undefined },
          ],
        }),
      ],
      pgFacts,
    );
    expect(twoBlind[0]?.message).toContain("mysql, redis");

    const missingAsks = kedaProblems(
      [
        unit({
          minReplicas: 0,
          triggers: [{ type: "postgresql", threshold: 5, isCompared: true, asks: undefined }],
        }),
      ],
      pgFacts,
    );
    expect(missingAsks[0]?.code).toBe("deploy.wake-query-not-verified");
  });
});

describe("deploy-units-cloud: Cloud Run and ECS edges", () => {
  it("handles Cloud Run manual scaling, WorkerPool, Job, and unknown kinds", () => {
    const r1 = new Reading("cr.yaml");
    expect(
      cloudRunUnit({ apiVersion: "serving.knative.dev/v1", kind: "Other" }, r1),
    ).toBeUndefined();
    expect(cloudRunUnit({ apiVersion: "serving.knative.dev/v1" }, r1)).toBeUndefined();

    const rJob = new Reading("job.yaml");
    const job = cloudRunUnit(
      {
        apiVersion: "run.googleapis.com/v1",
        kind: "Job",
        metadata: { name: "mig", labels: { [CLOUD_RUN_ROLE_LABEL]: "migrate" } },
        spec: {
          template: {
            spec: {
              template: {
                spec: {
                  containers: [{ image: "app:1", command: ["agboss", "db", "migrate"] }],
                },
              },
            },
          },
        },
      },
      rJob,
    );
    expect(job?.role).toBe("migrate");

    const rPool = new Reading("pool.yaml");
    const pool = cloudRunUnit(
      {
        apiVersion: "run.googleapis.com/v1",
        kind: "WorkerPool",
        metadata: { name: "w" },
        spec: { template: { spec: { containers: [{ image: "app:1" }] } } },
      },
      rPool,
    );
    expect(pool?.cpuAlwaysAllocated).toBeUndefined();
    expect(pool?.fargate).toBe(false);
    expect(pool?.replicasUnknown).toBe(
      "w does not say how many instances it runs: run.googleapis.com/manualInstanceCount in its metadata.annotations",
    );

    const rManual = new Reading("m.yaml");
    const manual = cloudRunUnit(
      {
        apiVersion: "run.googleapis.com/v1",
        kind: "Service",
        metadata: {
          name: "s",
          annotations: {
            "run.googleapis.com/scalingMode": "automatic",
            "run.googleapis.com/manualInstanceCount": "3",
          },
        },
        spec: { template: { spec: { containers: [{ image: "app:1" }] } } },
      },
      rManual,
    );
    expect(manual?.minReplicas).toBe(0);

    const rManualDefault = new Reading("md.yaml");
    const manualDefault = cloudRunUnit(
      {
        apiVersion: "run.googleapis.com/v1",
        kind: "Service",
        metadata: {
          name: "s2",
          annotations: {
            "run.googleapis.com/manualInstanceCount": "3",
          },
        },
        spec: { template: { spec: { containers: [{ image: "app:1" }] } } },
      },
      rManualDefault,
    );
    expect(manualDefault?.minReplicas).toBe(3);
  });

  it("handles ECS healthCheck defaults, EC2 missing stopTimeout, and unnamed/partial tags", () => {
    const r = new Reading("ecs.yaml");
    const def = ecsUnit(
      {
        containerDefinitions: [
          {
            image: "app:1",
            healthCheck: { command: ["CMD-SHELL", "curl http://localhost:3000/live"] },
          },
        ],
        tags: [{ key: MIN_REPLICAS_LABEL, value: "2" }],
      },
      r,
    );
    expect(def?.name).toBe("(unnamed)");
    expect(def?.minReplicas).toBe(2);
    expect(def?.replicasUnknown).toBe(
      `how many tasks of (unnamed) run is its ECS service's to say: tag the definition ${MIN_REPLICAS_LABEL} and ${MAX_REPLICAS_LABEL}`,
    );
    expect(def?.liveness).toEqual({
      path: "/live",
      periodSeconds: 30,
      timeoutSeconds: 5,
      failureThreshold: 3,
    });
    expect(r.problems[0]?.message).toBe(
      "(unnamed) gives no stopTimeout, and off Fargate the setting of the host's agent decides it: set it",
    );

    const rNoTags = new Reading("ecs2.yaml");
    const def2 = ecsUnit(
      {
        family: "f",
        containerDefinitions: [{ image: "app:1", stopTimeout: 45 }],
        tags: [],
      },
      rNoTags,
    );
    expect(def2?.minReplicas).toBe(1);
    expect(def2?.graceSeconds).toBe(45);
    expect(rNoTags.problems).toEqual([]);

    const rBadStop = new Reading("ecs3.yaml");
    ecsUnit(
      {
        family: "f",
        containerDefinitions: [
          {
            image: "app:1",
            stopTimeout: "bad",
            healthCheck: { command: ["CMD-SHELL", "exit 0"], timeout: 0 },
          },
        ],
        tags: [{ key: MIN_REPLICAS_LABEL, value: "0" }],
      },
      rBadStop,
    );
    expect(rBadStop.problems).toEqual([
      expect.objectContaining({ message: expect.stringContaining("stopTimeout") }),
    ]);
    const rEcsZero = new Reading("ecs4.yaml");
    const ecsZero = ecsUnit(
      {
        family: "f2",
        containerDefinitions: [
          {
            image: "app:1",
            stopTimeout: 30,
            healthCheck: { command: ["CMD-SHELL", "exit 0"], timeout: 0 },
          },
        ],
        tags: [{ key: MIN_REPLICAS_LABEL, value: "0" }],
      },
      rEcsZero,
    );
    expect(ecsZero?.minReplicas).toBe(0);
    expect(ecsZero?.liveness).toEqual({
      path: undefined,
      periodSeconds: 30,
      timeoutSeconds: 0,
      failureThreshold: 3,
    });
  });
});

describe("generate-kubernetes: exact manifest structure", () => {
  it("normalizes names by trimming runs of dashes", () => {
    expect(kubernetesNameOf("---My__App!!!---")).toBe("my-app");
  });

  it("writes the SQLite PVC and Deployment with exact fields", () => {
    const pvc = readManifests(writeDatabaseClaim(SQLITE).content).documents[0];
    expect(pvc).toEqual({
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: "orders-app-database" },
      spec: {
        accessModes: ["ReadWriteOnce"],
        resources: { requests: { storage: "1Gi" } },
      },
    });

    const job = readManifests(
      writeKubernetes(FACTS, REQUEST, {
        role: "migrate",
        name: "orders-app-migrate",
        args: [],
        minReplicas: 1,
      }).content,
    ).documents[0];
    expect(job).toMatchObject({
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { labels: { [ROLE_LABEL]: "migrate" } },
      spec: {
        template: {
          spec: {
            restartPolicy: "Never",
            containers: [{ name: "migrate", image: REQUEST.image }],
          },
        },
      },
    });

    const dep = readManifests(
      writeKubernetes(SQLITE, REQUEST, {
        role: ExecutionRole.All,
        name: "orders-app",
        args: [],
        minReplicas: 2,
      }).content,
    ).documents[0];
    expect(dep).toMatchObject({
      apiVersion: "apps/v1",
      kind: "Deployment",
      spec: {
        selector: {
          matchLabels: {
            "app.kubernetes.io/name": "orders-app",
            [ROLE_LABEL]: ExecutionRole.All,
          },
        },
        template: {
          metadata: {
            labels: {
              "app.kubernetes.io/name": "orders-app",
              [ROLE_LABEL]: ExecutionRole.All,
            },
          },
          spec: {
            volumes: [{ name: "database" }],
            containers: [
              {
                name: "app",
                ports: [{ containerPort: DEPLOY_PORT }],
                volumeMounts: [{ name: "database", mountPath: "/var/lib/orders" }],
              },
            ],
          },
        },
      },
    });
    const noPathSqlite = readManifests(
      writeKubernetes({ ...SQLITE, sqliteFile: { variable: "DB_PATH" } }, REQUEST, {
        role: ExecutionRole.All,
        name: "orders-app",
        args: [],
        minReplicas: 1,
      }).content,
    ).documents[0];
    expect(noPathSqlite).toMatchObject({
      spec: {
        template: {
          spec: {
            containers: [{ volumeMounts: [{ name: "database", mountPath: "/data" }] }],
          },
        },
      },
    });
    const spec = (
      dep as { spec: { template: { spec: { containers: Record<string, unknown>[] } } } }
    ).spec;
    expect(spec.template.spec.containers[0]).not.toHaveProperty("args");
  });
});

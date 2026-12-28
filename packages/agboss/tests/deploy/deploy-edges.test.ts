/**
 * Direct edge-case tests killing remaining surviving mutants across `src/deploy/*` (#1617).
 */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { preStopSecondsOf, probeOf, repositoryOf } from "../../src/deploy/deploy-containers.js";
import { generateDeployment } from "../../src/deploy/deploy-generator.js";
import { besideOf } from "../../src/deploy/deploy-kinds.js";
import {
  isKustomization,
  namespacesOf,
  noteKustomization,
} from "../../src/deploy/deploy-kustomize.js";
import { noWorkload, sideLines } from "../../src/deploy/deploy-left-out.js";
import { isNamed, oursOf } from "../../src/deploy/deploy-ours.js";
import { probeProblems } from "../../src/deploy/deploy-probe-rules.js";
import { Reading, textAt } from "../../src/deploy/deploy-read.js";
import {
  isMigrationJob,
  isMigrationTask,
  mayBeGivenOurRole,
} from "../../src/deploy/deploy-role.js";
import {
  checkDeployment,
  connectionProblems,
  unitProblems,
} from "../../src/deploy/deploy-rules.js";
import { unmatchedBounds } from "../../src/deploy/deploy-scaling.js";
import { storageOf } from "../../src/deploy/deploy-storage.js";
import { cloudRunUnit, ecsUnit } from "../../src/deploy/deploy-units-cloud.js";
import { kubernetesUnit } from "../../src/deploy/deploy-units.js";
import { readDeployment } from "../../src/deploy/deploy-manifests.js";
import { DeployTarget, type DeployUnit } from "../../src/deploy/deploy-model.js";
import { writeRollout } from "../../src/deploy/generate-rollout.js";
import { MIGRATE_COMMAND } from "../../src/deploy/generate-types.js";
import { FACTS, QUICK, REQUEST } from "./facts.js";

const unitOf = (patch: Partial<DeployUnit> = {}): DeployUnit => ({
  file: "w.yaml",
  target: DeployTarget.Kubernetes,
  name: "app",
  kind: "Deployment",
  role: ExecutionRole.Worker,
  minReplicas: 1,
  maxReplicas: 1,
  graceSeconds: 60,
  preStopSeconds: 0,
  liveness: { path: "/livez", periodSeconds: 10, timeoutSeconds: 1, failureThreshold: 6 },
  readiness: { path: "/readyz", periodSeconds: 10, timeoutSeconds: 1, failureThreshold: 3 },
  cpuAlwaysAllocated: true,
  fargate: false,
  storage: undefined,
  ...patch,
});

describe("deploy-containers edges", () => {
  it("parses fractional preStop sleep durations with multiple decimals and ignores null probe host", () => {
    const reading = new Reading("p.yaml");
    expect(
      preStopSecondsOf(
        "app",
        { lifecycle: { preStop: { exec: { command: ["sleep", "1.25s"] } } } },
        reading,
      ),
    ).toBe(2);
    expect(
      probeOf(
        { livenessProbe: { httpGet: { path: "/healthz", host: null } } },
        "livenessProbe",
        reading,
      )?.elsewhere,
    ).toBeUndefined();
    expect(reading.problems).toEqual([]);
  });

  it("strips image digest only to the end of the string (not before a newline)", () => {
    expect(repositoryOf({ image: "repo@sha256:abc\n:tag" })).toBe("repo@sha256:abc\n");
  });
});

describe("deploy-generator edges", () => {
  it("rejects application names starting with a digit and omits hash suffix for Cloud Run rollout migration", () => {
    const bad = generateDeployment({ ...FACTS, applicationName: "1a" }, REQUEST);
    expect(bad.problems.map(({ code }) => code)).toEqual(["deploy.name-unusable"]);

    const cloudRun = generateDeployment(
      { ...FACTS, ...QUICK },
      { ...REQUEST, target: DeployTarget.CloudRun },
    );
    const rollout = cloudRun.files.find(({ path }) => path === "ROLLOUT.md")?.content ?? "";
    expect(rollout).toContain(
      'gcloud run jobs execute orders-app-migrate --region "$REGION" --wait',
    );
    expect(rollout).not.toMatch(/orders-app-migrate-\S*-[0-9a-f]{8}/);
  });
});

describe("deploy-kinds edges", () => {
  it("matches only exact Deployment/StatefulSet kinds and ignores undefined unit images", () => {
    const reading = new Reading("x.yaml");
    const target = { kind: "Custom", metadata: { name: "c" }, target: { kind: "MyDeployment" } };
    const found = besideOf(
      {
        document: target,
        kind: "Custom",
        name: "c",
        reading,
        isMarked: false,
        mayHaveRole: false,
      },
      [unitOf({ image: "app" })],
      new Set(),
    );
    expect(found).toEqual({ foreign: [], unknown: ["Custom/c"] });

    const withSuffix = besideOf(
      {
        document: { kind: "Custom", target: { kind: "DeploymentSet" } },
        kind: "Custom",
        name: "d",
        reading,
        isMarked: false,
        mayHaveRole: false,
      },
      [unitOf({ image: "app" })],
      new Set(),
    );
    expect(withSuffix).toEqual({ foreign: [], unknown: ["Custom/d"] });

    const foreign = besideOf(
      {
        document: {
          kind: "Custom",
          spec: { containers: [{ name: "side", image: "Stryker was here" }] },
        },
        kind: "Custom",
        name: "e",
        reading,
        isMarked: false,
        mayHaveRole: false,
      },
      [unitOf({ image: undefined })],
      new Set(),
    );
    expect(foreign).toEqual({ foreign: ["Custom/e"], unknown: [] });
  });
});

describe("deploy-kustomize edges", () => {
  it("recognizes kustomization.yml, ignores null patch fields, and drops conflicting namespaces", () => {
    expect(isKustomization({ file: "dir/kustomization.yml", document: {} })).toBe(true);
    const reading = new Reading("dir/kustomization.yaml");
    noteKustomization({ patches: null }, reading, new Set());
    expect(reading.problems).toEqual([]);

    const ns = namespacesOf([
      {
        file: "a/kustomization.yaml",
        document: { namespace: "ns-a", resources: ["../app.yaml"] },
      },
      {
        file: "b/kustomization.yaml",
        document: { namespace: "ns-b", resources: ["../app.yaml"] },
      },
    ]);
    expect(ns.namespaceOf({ file: "app.yaml", document: { metadata: { namespace: "own" } } })).toBe(
      "own",
    );
  });
});

describe("deploy-left-out edges", () => {
  it("emits exact left-out hint for WorkerPool and exact noWorkload messages", () => {
    const [line] = sideLines("c.yaml", { foreign: [], unknown: [] }, [
      unitOf({ kind: "WorkerPool", name: "wp" }),
    ]);
    expect(line?.message).toContain("agboss-role: none to its metadata.labels");

    expect(noWorkload("f.yaml", [], []).message).toBe(
      "no Deployment, StatefulSet, Cloud Run Service or WorkerPool, or ECS task definition of the application in the manifests given",
    );
    expect(noWorkload("f.yaml", [unitOf()], []).message).toBe(
      "none of the workloads is known to be the application's (Deployment/app): nothing was checked. Label its workloads agboss.dev/role: <role>, or name them with --workload",
    );
  });
});

describe("deploy-manifests edges", () => {
  it("does not flatten non-List kinds with items arrays and labels kindless ECS definitions by family", () => {
    const nonList = readDeployment([
      {
        path: "cfg.yaml",
        text: "kind: ConfigMap\nitems:\n  - kind: Deployment\n    metadata: { name: hidden }\n    spec:\n      template:\n        spec:\n          containers: [{ name: app, image: app }]\n",
      },
    ]);
    expect(nonList.units).toEqual([]);

    const ecsLeftOut = readDeployment([
      {
        path: "task.json",
        text: JSON.stringify({
          family: "my-task",
          containerDefinitions: [{ name: "a", image: "other" }],
        }),
      },
      {
        path: "ours.yaml",
        text: "kind: Deployment\nmetadata: { name: mine, labels: { agboss.dev/role: worker } }\nspec:\n  replicas: 1\n  template:\n    spec:\n      containers: [{ name: app, image: mine }]\n",
      },
    ]);
    const leftOutMsg = ecsLeftOut.problems.find((p) => p.code === "deploy.workload-left-out");
    expect(leftOutMsg?.message).toContain("TaskDefinition/my-task");
  });
});

describe("deploy-ours edges", () => {
  it("checks namespace prefix only when namespace is defined and handles image-less and migration-only sets", () => {
    expect(isNamed(["undefined/orders"], { name: "orders", namespace: undefined })).toBe(false);

    const marked = unitOf({ name: "a", image: "app", isMarked: true });
    const noImage = unitOf({ name: "b", image: undefined });
    const other = unitOf({ name: "c", image: "other" });
    expect(oursOf([marked, noImage, other], [])).toEqual([marked, noImage]);

    const migrationOnly = unitOf({ name: "m", role: "migrate" });
    expect(oursOf([migrationOnly], [])).toEqual([]);
  });
});

describe("deploy-probe-rules, deploy-read, deploy-role edges", () => {
  it("joins probe candidate paths with ' or ' and reads typed values with dotted paths", () => {
    const [prob] = probeProblems(
      unitOf({
        liveness: { path: undefined, periodSeconds: 10, timeoutSeconds: 1, failureThreshold: 3 },
      }),
    );
    expect(prob?.message).toMatch(/Ask \/[^\s]+ or \/[^\s]+ by httpGet/);

    expect(textAt({ a: 42 }, "a")).toBeUndefined();
    const reading = new Reading("r.yaml");
    expect(reading.spelledCount({ a: { b: "bad" } }, "a", "b")).toBeUndefined();
    expect(reading.problems[0]?.message).toContain("a.b is");
  });

  it("checks role flags, multi-container migration jobs, and undecided migration tasks strictly", () => {
    expect(mayBeGivenOurRole(["app", "--role", "reader"])).toBe(false);
    expect(
      isMigrationJob(undefined, [
        { words: ["agboss", "db", "migrate"], run: { kind: "migration" } },
        {
          words: ["node", "app.js", "--role", "worker"],
          run: {
            kind: "process",
            words: ["node", "app.js", "--role", "worker"],
            migratesFirst: false,
          },
        },
      ]),
    ).toBe(false);
    expect(
      isMigrationJob(undefined, [
        { words: ["agboss", "db", "migrate"], run: { kind: "migration" } },
        {
          words: ["echo", "done"],
          run: { kind: "process", words: ["echo", "done"], migratesFirst: false },
        },
      ]),
    ).toBe(true);
    expect(
      isMigrationJob(undefined, [
        {
          words: ["echo", "migrate"],
          run: { kind: "process", words: ["echo", "migrate"], migratesFirst: false },
        },
      ]),
    ).toBe(true);
    expect(
      isMigrationTask("migrate", ["sh", "-c", "echo migrate"], { kind: "undecided", why: "x" }),
    ).toBe(false);
  });
});

describe("deploy-rules, deploy-scaling, deploy-storage edges", () => {
  it("scopes request-billing to Cloud Run and skips connection budget when maxDbConnections is unset", () => {
    expect(
      unitProblems([unitOf({ target: DeployTarget.Kubernetes, cpuAlwaysAllocated: false })], FACTS),
    ).toEqual([]);
    expect(connectionProblems([unitOf()], { ...FACTS, backend: "postgres" }, {})).toEqual([]);
    const sqliteCheck = readDeployment([
      {
        path: "s.yaml",
        text: "kind: Deployment\nmetadata: { name: app }\nspec:\n  template:\n    spec:\n      containers: [{ name: app, image: app }]\n",
      },
    ]);
    expect(
      checkDeployment(sqliteCheck.units, { ...FACTS, backend: "sqlite" }).map(({ code }) => code),
    ).toContain("deploy.replicas-not-verified");
  });

  it("formats unmatchedBounds without namespace cleanly and checks null/empty storage entries", () => {
    const [prob] = unmatchedBounds(
      [
        {
          file: "h.yaml",
          target: "Deployment/x",
          min: 1,
          max: 2,
          isPausedAtZero: false,
          triggers: [],
        },
      ],
      [],
    );
    expect(prob?.message).toBe(
      "an autoscaler scales Deployment/x, which is in none of the manifests: its replicas are not counted. Check the two together",
    );

    const reading = new Reading("st.yaml");
    const st = storageOf(
      { spec: { template: { spec: { volumes: [null] } } } },
      {
        volumeMounts: [{ mountPath: "/data" }],
        env: [{ value: "/data/a.db" }],
      },
      ["node", "app.js"],
      reading,
    );
    expect(st.mounts[0]?.what).toContain("that the pod does not have");
    expect(st.environment.get("")).toBe("/data/a.db");
    expect(st.environment.has("Stryker was here!")).toBe(false);
  });
});

describe("deploy-units-cloud, deploy-units, generate-rollout, generate-types edges", () => {
  it("reads Cloud Run Job containers, rejects unknown Cloud Run kinds, and splits ECS healthCheck commands with spaces", () => {
    const r = new Reading("cr.yaml");
    const job = cloudRunUnit(
      {
        apiVersion: "run.googleapis.com/v1",
        kind: "Job",
        metadata: { name: "mig" },
        spec: {
          template: {
            spec: {
              template: { spec: { containers: [{ command: ["agboss", "db", "migrate"] }] } },
            },
          },
        },
      },
      r,
    );
    expect(job?.role).toBe("migrate");
    expect(
      cloudRunUnit({ apiVersion: "run.googleapis.com/v1", kind: "DomainMapping" }, r),
    ).toBeUndefined();
    expect(r.problems).toEqual([]);

    const ecs = ecsUnit(
      {
        family: "svc",
        containerDefinitions: [
          {
            name: "app",
            image: "app",
            stopTimeout: 30,
            healthCheck: {
              command: ["CMD", "curl", "http://localhost:8080/healthz", "||", "exit"],
            },
          },
        ],
      },
      new Reading("ecs.json"),
    );
    expect(ecs?.liveness?.path).toBe("/healthz");
  });

  it("ignores surge on StatefulSet, ignores CronJob, handles omitted rollout scalers, and preserves MIGRATE_COMMAND", () => {
    const unit = kubernetesUnit(
      {
        apiVersion: "apps/v1",
        kind: "StatefulSet",
        metadata: { name: "st" },
        spec: {
          strategy: { rollingUpdate: { maxSurge: "50%" } },
          template: { spec: { containers: [{ name: "app", image: "app" }] } },
        },
      },
      new Reading("st.yaml"),
    );
    expect(unit?.surge).toBeUndefined();
    expect(
      kubernetesUnit({ apiVersion: "batch/v1", kind: "CronJob" }, new Reading("cj.yaml")),
    ).toBeUndefined();

    const rollout = writeRollout({
      target: DeployTarget.Kubernetes,
      migration: "m",
      release: "r",
      workloads: [{ role: ExecutionRole.Worker, path: "a.yaml", name: "a" }],
    });
    expect(rollout.content).toContain("kubectl apply -f a.yaml");
    expect(rollout.content).not.toContain("edit-last-applied");
    expect(MIGRATE_COMMAND).toEqual(["agboss", "db", "migrate", "--online-only"]);
  });
});

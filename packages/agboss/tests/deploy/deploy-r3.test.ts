/**
 * Round-3 mutation tests for deploy-rules (#1617): covers remaining killable survivors in
 * deploy-command, deploy-keda, deploy-kinds, deploy-kustomize, deploy-manifests, deploy-role,
 * deploy-units, generate-keda, and generate-rollout.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { runOf } from "../../src/deploy/deploy-command.js";
import { generateDeployment } from "../../src/deploy/deploy-generator.js";
import { kedaProblems, triggersOf } from "../../src/deploy/deploy-keda.js";
import { besideOf } from "../../src/deploy/deploy-kinds.js";
import { namespacesOf } from "../../src/deploy/deploy-kustomize.js";
import { readDeployment } from "../../src/deploy/deploy-manifests.js";
import { DeployTarget, type DeployUnit } from "../../src/deploy/deploy-model.js";
import { Reading } from "../../src/deploy/deploy-read.js";
import { isMigrationJob, roleOf } from "../../src/deploy/deploy-role.js";
import { kubernetesUnit } from "../../src/deploy/deploy-units.js";
import { writeRollout } from "../../src/deploy/generate-rollout.js";
import { FACTS, REQUEST } from "./facts.js";

const unitOf = (patch: Partial<DeployUnit> = {}): DeployUnit => ({
  file: "w.yaml",
  target: DeployTarget.Kubernetes,
  name: "app",
  kind: "Deployment",
  role: ExecutionRole.Worker,
  minReplicas: 0,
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

describe("deploy-rules r3: remaining killable survivors", () => {
  it("deploy-command rejects a shell script starting directly with a variable", () => {
    expect(runOf(["sh", "-c", "$CMD"])).toEqual({
      kind: "undecided",
      why: "its shell script expands, groups or redirects something",
    });
  });

  it("deploy-keda ignores collection/database on postgres wake queries and skips thresholdOf for unknown trigger types", () => {
    const query = "SELECT count(*) FROM jobs";
    const facts = {
      ...FACTS,
      backend: "postgresql",
      wakeQuery: { scaler: "postgresql" as const, query },
      wholeWakeQuery: { scaler: "postgresql" as const, query },
    };
    const unit = unitOf({
      triggers: [
        {
          type: "postgresql",
          threshold: 4,
          isCompared: true,
          asks: { query, collection: "ignored", database: "ignored", activation: "0" },
        },
      ],
    });
    expect(kedaProblems([unit], facts)).toEqual([]);

    const reading = new Reading("s.yaml");
    triggersOf(
      {
        spec: {
          triggers: [{ type: "kafka", metadata: { undefined: "not-a-number" } }],
        },
      },
      reading,
    );
    expect(reading.problems).toEqual([]);
  });

  it("deploy-kinds rejects non-string kinds entries and trailing characters after Deployment", () => {
    const reading = new Reading("k.yaml");
    const found = besideOf(
      {
        document: { kind: "Custom", metadata: { name: "c" }, spec: { kinds: [["Deployment"]] } },
        kind: "Custom",
        name: "c",
        reading,
        isMarked: false,
        mayHaveRole: false,
      },
      [],
      new Set(),
    );
    expect(found.unknown).toEqual(["Custom/c"]);
    expect(reading.problems).toEqual([]);

    const reading2 = new Reading("k2.yaml");
    const found2 = besideOf(
      {
        document: {
          kind: "Custom",
          metadata: { name: "c2" },
          target: { kind: "DeploymentExtra" },
        },
        kind: "Custom",
        name: "c2",
        reading: reading2,
        isMarked: false,
        mayHaveRole: false,
      },
      [],
      new Set(),
    );
    expect(found2.unknown).toEqual(["Custom/c2"]);
  });

  it("deploy-kustomize ignores kustomizations without a resources array", () => {
    const ns = namespacesOf([{ file: "kustomization.yaml", document: { namespace: "prod" } }]);
    expect(ns.namespaceOf({ file: "Stryker was here", document: {} })).toBeUndefined();
  });

  it("deploy-manifests labels left-out ECS task definitions as TaskDefinition/<family>", () => {
    const read = readDeployment([
      {
        path: "ecs.json",
        text: JSON.stringify([
          {
            family: "main-svc",
            tags: [{ key: "agboss.dev/role", value: "worker" }],
            containerDefinitions: [{ name: "app", image: "app:1", command: ["--role", "worker"] }],
          },
          {
            family: "sidecar-svc",
            tags: [{ key: "agboss.dev/role", value: "none" }],
            containerDefinitions: [{ name: "sidecar", image: "other:1" }],
          },
        ]),
      },
    ]);
    expect(read.problems.some((p) => p.message.includes("TaskDefinition/sidecar-svc"))).toBe(true);
  });

  it("deploy-role reports empty string for dangling --role and recognizes migration kind without word migrate", () => {
    const reading = new Reading("r.yaml");
    roleOf(
      "app",
      { label: undefined, run: { kind: "process", words: ["--role"], migratesFirst: false } },
      reading,
    );
    expect(reading.problems[0]?.message).toContain('is ""');
    expect(reading.problems[0]?.message).not.toContain("Stryker was here!");

    expect(
      isMigrationJob(undefined, [{ words: ["agboss", "db", "run"], run: { kind: "migration" } }]),
    ).toBe(true);
  });

  it("deploy-units rejects batch/v1 CronJob even when labeled migrate", () => {
    const unit = kubernetesUnit(
      {
        apiVersion: "batch/v1",
        kind: "CronJob",
        metadata: { name: "nightly", labels: { "agboss.dev/role": "migrate" } },
        spec: {
          template: {
            spec: {
              containers: [{ name: "c", image: "img", command: ["agboss", "db", "migrate"] }],
            },
          },
        },
      },
      new Reading("cj.yaml"),
    );
    expect(unit).toBeUndefined();
  });

  it("generate-keda includes the pinned-build caveat line and generate-rollout omits placeholder scaler", () => {
    const query = "SELECT 1";
    const out = generateDeployment(
      {
        ...FACTS,
        backend: "postgresql",
        buildId: "build-123",
        wakeQuery: { scaler: "postgresql", query },
        wholeWakeQuery: { scaler: "postgresql", query },
      },
      { ...REQUEST, keda: true },
    );
    const scaler =
      out.files.find(({ path }) => path.endsWith("-scaled-object.yaml"))?.content ?? "";
    expect(scaler).toContain("that is pinned to another one, then keeps this pool above zero.");

    const rollout = writeRollout({
      target: DeployTarget.Kubernetes,
      migration: "m",
      release: "r",
      workloads: [{ role: ExecutionRole.Worker, path: "a.yaml", name: "a" }],
    });
    expect(rollout.content).not.toContain("Stryker was here");
  });
});

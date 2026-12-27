/**
 * Edge-case tests for `deploy-ours`, `deploy-kustomize`, `deploy-role`, `deploy-read`, `deploy-sqlite-rules`, and `deploy-units`.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { isMarked, isNamed, mayBeGivenRoleIn, oursOf } from "../../src/deploy/deploy-ours.js";
import {
  isKustomization,
  namespacesOf,
  noteKustomization,
} from "../../src/deploy/deploy-kustomize.js";
import {
  isGivenOurRole,
  isMigrationJob,
  isMigrationTask,
  mayBeGivenOurRole,
  roleOf,
} from "../../src/deploy/deploy-role.js";
import { Reading, at } from "../../src/deploy/deploy-read.js";
import { sqliteProblems } from "../../src/deploy/deploy-sqlite-rules.js";
import { kubernetesUnit, migrationUnit, nameOf } from "../../src/deploy/deploy-units.js";
import { DeploySeverity, DeployTarget, type DeployUnit } from "../../src/deploy/deploy-model.js";
import { CLOUD_RUN_ROLE_LABEL, ROLE_LABEL } from "../../src/deploy/generate-types.js";
import { FACTS, SQLITE } from "./facts.js";

const unit = (over: Partial<DeployUnit> = {}): DeployUnit => ({
  file: "f.yaml",
  target: DeployTarget.Kubernetes,
  name: "app",
  kind: "Deployment",
  image: "repo/app",
  role: ExecutionRole.All,
  minReplicas: 1,
  maxReplicas: 1,
  graceSeconds: 60,
  preStopSeconds: 0,
  liveness: undefined,
  readiness: undefined,
  cpuAlwaysAllocated: undefined,
  fargate: false,
  storage: undefined,
  ...over,
});

describe("deploy-ours", () => {
  it("detects marks from tags, Cloud Run labels, roles, migrations, and handles null/array metadata", () => {
    expect(isMarked({ metadata: { labels: null, annotations: ["x"] }, tags: "bad" })).toBe(false);
    expect(
      isMarked({
        tags: [{ key: CLOUD_RUN_ROLE_LABEL, value: "worker" }],
      }),
    ).toBe(true);
    expect(
      isMarked({
        spec: { containers: [{ command: ["sh", "-c", "agboss db migrate && node app.js"] }] },
      }),
    ).toBe(true);
    expect(
      isMarked({
        spec: { containers: [{ command: ["node", "app.js", "--role", "worker"] }] },
      }),
    ).toBe(true);
    expect(
      isMarked({
        spec: {
          containers: [{ command: ["node", "a.js"] }, { command: ["agboss", "db", "migrate"] }],
        },
      }),
    ).toBe(true);
    expect(
      mayBeGivenRoleIn({
        spec: {
          containers: [
            { command: ["node", "a.js"] },
            { command: ["node", "b.js", "--role", "$R"] },
          ],
        },
      }),
    ).toBe(true);
    expect(
      isMarked({
        metadata: { labels: { "other/key": "val" } },
      }),
    ).toBe(false);
    expect(
      isMarked({
        metadata: { labels: { "agboss.dev/role": "worker" } },
      }),
    ).toBe(true);
  });

  it("matches names with and without namespaces and selects ours properly", () => {
    expect(isNamed(["prod/app"], { name: "app", namespace: "prod" })).toBe(true);
    expect(isNamed(["prod/app"], { name: "app", namespace: undefined })).toBe(false);
    expect(isNamed(["staging/app"], { name: "app", namespace: "prod" })).toBe(false);

    const mig = unit({ name: "mig", role: "migrate", isMarked: true, image: "repo/mig" });
    const noImg = unit({ name: "no-img", image: undefined, isMarked: false });
    expect(oursOf([mig, noImg], [])).toEqual([mig, noImg]);

    const a = unit({ name: "a", image: "repo/a" });
    const b = unit({ name: "b", image: "repo/a" });
    expect(oursOf([a, b], [])).toEqual([a, b]);

    const c = unit({ name: "c", image: "repo/c" });
    expect(oursOf([a, c], [])).toEqual([]);
  });
});

describe("deploy-kustomize", () => {
  it("recognizes kustomization files and kinds strictly", () => {
    expect(isKustomization({ file: "dir/kustomization.yaml", document: {} })).toBe(true);
    expect(isKustomization({ file: "x.yaml", document: { kind: "Kustomization" } })).toBe(true);
    expect(
      isKustomization({
        file: "x.yaml",
        document: { kind: "Kustomization", apiVersion: "kustomize.toolkit.fluxcd.io/v1" },
      }),
    ).toBe(false);
  });

  it("notes empty/null overrides, non-yaml/json resources, missing files, and multi-namespace files", () => {
    const r = new Reading("apps/kustomization.yaml");
    noteKustomization(
      {
        replicas: [{ name: "a", count: 2 }],
        patches: [{ patch: "x" }],
        resources: ["base.yaml", "a.yml", "b.json", "http://example.com/x.yaml", "a.yaml.bak"],
      },
      r,
      new Set(["apps/base.yaml"]),
    );
    expect(r.problems.map((p) => [p.code, p.message])).toEqual([
      [
        "deploy.overrides-not-applied",
        'the kustomization apps/kustomization.yaml changes the manifests before they are applied (replicas, patches), and that is not done here: check what "kubectl kustomize <folder>" prints',
      ],
      [
        "deploy.overrides-not-applied",
        'the kustomization apps/kustomization.yaml takes resources that are not read here (http://example.com/x.yaml, a.yaml.bak): check what "kubectl kustomize <folder>" prints',
      ],
      [
        "deploy.resource-not-given",
        "the kustomization apps/kustomization.yaml lists a.yml, b.json, which the manifests given do not hold",
      ],
    ]);

    const ns = namespacesOf([
      { file: "a/kustomization.yaml", document: { resources: [123, "../shared.yaml"] } },
      {
        file: "b/kustomization.yaml",
        document: { namespace: "prod", resources: ["../shared.yaml"] },
      },
    ]);
    expect(ns.severalOf([unit({ file: "shared.yaml", name: "web" })])).toEqual([
      {
        code: "deploy.overrides-not-applied",
        severity: DeploySeverity.Unverified,
        file: "shared.yaml",
        message:
          'web of shared.yaml is applied by 2 kustomizations, into a namespace not said and prod: check each environment by what "kubectl kustomize <folder>" prints',
      },
    ]);
  });
});

describe("deploy-role", () => {
  it("handles --role flags, labels, expansions, unknowns, and migrations", () => {
    expect(isGivenOurRole(["node", "--role"])).toBe(false);
    expect(isGivenOurRole(["node", "--role=worker"])).toBe(true);
    expect(mayBeGivenOurRole(["node", "--role=$ROLE"])).toBe(true);

    const r1 = new Reading("r.yaml");
    expect(
      roleOf(
        "w",
        {
          label: "worker",
          run: { kind: "process", words: ["node", "--role=$R"], migratesFirst: false },
        },
        r1,
      ),
    ).toBe(ExecutionRole.All);
    expect(r1.problems[0]?.message).toContain("its command takes it from $R");

    const r2 = new Reading("r.yaml");
    expect(
      roleOf(
        "w",
        { label: "bogus", run: { kind: "process", words: ["node"], migratesFirst: false } },
        r2,
      ),
    ).toBe(ExecutionRole.All);
    expect(r2.problems[0]?.message).toBe(
      'the role of w is "bogus", which no serving instance runs',
    );

    const r3 = new Reading("r.yaml");
    expect(
      roleOf(
        "w",
        {
          label: "api",
          run: { kind: "process", words: ["node", "--role", "worker"], migratesFirst: false },
        },
        r3,
      ),
    ).toBe(ExecutionRole.All);
    expect(r3.problems[0]?.message).toBe(
      'the role of w is "api" by its label and "worker" by its command',
    );

    const r4 = new Reading("r.yaml");
    roleOf(
      "w",
      { label: "worker", run: { kind: "process", words: ["node"], migratesFirst: false } },
      r4,
    );
    expect(r4.problems[0]?.message).toContain(
      'the role of w is not known: its label says "worker" and its command says no role',
    );

    const r5 = new Reading("r.yaml");
    roleOf(
      "w",
      {
        label: undefined,
        run: {
          kind: "process",
          words: ["node", "--role", "api", "--role", "worker"],
          migratesFirst: false,
        },
      },
      r5,
    );
    expect(r5.problems[0]?.message).toContain(
      "the role of w is not known: its command gives --role api and worker",
    );

    expect(
      isMigrationJob(undefined, [
        { words: ["node", "app.js"], run: { kind: "undecided", why: "x" } },
      ]),
    ).toBe(false);
    expect(
      isMigrationJob("migrate", [
        {
          words: ["node", "--role", "worker"],
          run: { kind: "process", words: ["node", "--role", "worker"], migratesFirst: false },
        },
      ]),
    ).toBe(false);
    expect(
      isMigrationJob(undefined, [
        {
          words: ["./migrate.sh"],
          run: { kind: "process", words: ["./migrate.sh"], migratesFirst: false },
        },
      ]),
    ).toBe(true);
    expect(
      isMigrationJob("migrate", [
        {
          words: ["./run.sh"],
          run: { kind: "process", words: ["./run.sh"], migratesFirst: false },
        },
      ]),
    ).toBe(true);

    expect(
      isMigrationTask("migrate", ["--migrate"], {
        kind: "process",
        words: ["--migrate"],
        migratesFirst: false,
      }),
    ).toBe(false);
    expect(
      isMigrationTask("migrate", ["make", "migrate"], {
        kind: "process",
        words: ["make", "migrate"],
        migratesFirst: false,
      }),
    ).toBe(true);
    expect(
      isMigrationTask("migrate", ["make", "migrate"], {
        kind: "process",
        words: ["make", "migrate"],
        migratesFirst: true,
      }),
    ).toBe(false);
    expect(
      isMigrationTask("migrate", ["node", "--role", "worker", "migrate"], {
        kind: "process",
        words: ["node", "--role", "worker", "migrate"],
        migratesFirst: false,
      }),
    ).toBe(false);
  });
});

describe("deploy-read", () => {
  it("reports unreadable fields with exact paths and values", () => {
    expect(at({ a: 1 }, "toString")).toBeUndefined();
    const r = new Reading("r.yaml");
    expect(r.count({ a: { b: -1 } }, "a", "b")).toBeUndefined();
    expect(r.count({ a: { b: 1.5 } }, "a", "b")).toBeUndefined();
    expect(r.text({ a: { b: 5 } }, "a", "b")).toBeUndefined();
    expect(r.spelledCount({ a: "1x" }, "a")).toBeUndefined();
    expect(r.spelledCount({ a: "x1" }, "a")).toBeUndefined();
    expect(r.list({ a: { b: "not-list" } }, "a", "b")).toEqual([]);
    expect(r.words({ a: { b: [1] } }, "a", "b")).toEqual([]);
    const longVal = "x".repeat(200);
    expect(r.count({ a: longVal }, "a")).toBeUndefined();
    expect(r.problems.map((p) => p.message)).toEqual([
      "a.b is -1, not a whole number",
      "a.b is 1.5, not a whole number",
      "a.b is 5, not a text",
      'a is "1x", which spells no whole number',
      'a is "x1", which spells no whole number',
      'a.b is "not-list", not a list',
      "a.b holds 1, not a text",
      `a is ${JSON.stringify(longVal).slice(0, 60)}, not a whole number`,
    ]);
  });
});

const storageOf = (
  mounts: { path: string; keeps: boolean | undefined; what: string }[],
  overlapsOnUpdate = false,
) => ({
  mounts,
  environment: new Map<string, string>(),
  workingDir: undefined,
  overlapsOnUpdate,
});

describe("deploy-sqlite-rules", () => {
  it("reports every sqlite storage failure message accurately", () => {
    const noFile = sqliteProblems(
      [unit({ storage: storageOf([{ path: "/data", keeps: true, what: "pvc" }]) })],
      { ...SQLITE, sqliteFile: undefined },
    );
    expect(noFile[0]?.message).toContain("the application does not say where it is");

    const temp = sqliteProblems(
      [unit({ storage: storageOf([{ path: "/data", keeps: true, what: "pvc" }]) })],
      { ...SQLITE, sqliteFile: { isTemporary: true } },
    );
    expect(temp[0]?.message).toContain("keeps it in a temporary file");

    const noVar = sqliteProblems(
      [unit({ storage: storageOf([{ path: "/data", keeps: true, what: "pvc" }]) })],
      { ...SQLITE, sqliteFile: { variable: "DB_PATH" } },
    );
    expect(noVar[0]?.message).toContain("the manifest gives no value of DB_PATH");

    const noDisk = sqliteProblems([unit({ storage: undefined })], SQLITE);
    expect(noDisk[0]?.message).toContain(
      "runs on a platform with no disk that outlives an instance",
    );

    const noKept = sqliteProblems(
      [unit({ storage: storageOf([{ path: "/tmp", keeps: false, what: "emptyDir" }]) })],
      SQLITE,
    );
    expect(noKept[0]?.message).toContain("mounts no persistent volume it can write to");

    const outside = sqliteProblems(
      [
        unit({
          storage: storageOf([
            { path: "/var/db", keeps: true, what: "pvc" },
            { path: "/mnt/data", keeps: true, what: "pvc" },
          ]),
        }),
      ],
      { ...SQLITE, sqliteFile: { path: "/other/agboss.db" } },
    );
    expect(outside[0]?.message).toContain(
      "keeps it at /other/agboss.db, outside its volume (/var/db, /mnt/data)",
    );

    const unknownMount = sqliteProblems(
      [unit({ storage: storageOf([{ path: "/data", keeps: undefined, what: "csi" }]) })],
      { ...SQLITE, sqliteFile: { path: "/data/agboss.db" } },
    );
    expect(unknownMount[0]?.message).toContain("/data/agboss.db is on csi mounted at /data/");

    const rolling = sqliteProblems(
      [unit({ storage: storageOf([{ path: "/data", keeps: true, what: "pvc" }], true) })],
      { ...SQLITE, sqliteFile: { path: "/data/agboss.db" } },
    );
    expect(rolling[0]?.message).toContain("starts the new pod beside the old one");

    expect(sqliteProblems([unit()], FACTS)).toEqual([]);
  });
});

describe("deploy-units", () => {
  it("handles names, migrationUnit, Job api check, and maxSurge percent edges", () => {
    expect(nameOf({ kind: "Deployment" })).toBe("Deployment");
    expect(nameOf({})).toBe("(unnamed)");
    expect(migrationUnit("m.yaml", DeployTarget.Kubernetes, "mig", undefined)).toMatchObject({
      kind: "Job",
      fargate: false,
    });
    expect(
      kubernetesUnit(
        {
          apiVersion: "other/v1",
          kind: "Job",
          metadata: { labels: { [ROLE_LABEL]: "migrate" } },
        },
        new Reading("j.yaml"),
      ),
    ).toBeUndefined();
    expect(
      kubernetesUnit({ apiVersion: "apps/v1", kind: "Service" }, new Reading("s.yaml")),
    ).toBeUndefined();

    const rBadSurge = new Reading("d.yaml");
    const dep = kubernetesUnit(
      {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: "d" },
        spec: {
          replicas: 1,
          strategy: { rollingUpdate: { maxSurge: "x10%" } },
          template: { spec: { containers: [{ image: "app:1" }] } },
        },
      },
      rBadSurge,
    );
    expect(dep?.surge).toEqual({ percent: 25 });
    expect(rBadSurge.problems).toHaveLength(1);

    const dep2 = kubernetesUnit(
      {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: "d2" },
        spec: {
          replicas: 1,
          strategy: { rollingUpdate: { maxSurge: "10%x" } },
          template: { spec: { containers: [{ image: "app:1" }] } },
        },
      },
      new Reading("d2.yaml"),
    );
    expect(dep2?.surge).toEqual({ percent: 25 });
  });
});

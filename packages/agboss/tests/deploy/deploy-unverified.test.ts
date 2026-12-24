/**
 * #1617: `agboss deploy check` passes only what it understood. A role, a place of the database, a replica count or a grace period
 * that the manifests do not establish is `unverified`: neither wrong nor a pass — and never silent.
 */
import { describe, expect, it } from "vitest";
import {
  checkDeployment,
  readDeployment,
  type DeployCheckOptions,
  type DeployFacts,
} from "../../src/deploy/index.js";
import { FACTS, QUICK, SQLITE } from "./facts.js";

const GOOD_PROBES = `livenessProbe: { httpGet: { path: /livez, port: 8080 }, failureThreshold: 9 }
          readinessProbe: { httpGet: { path: /readyz, port: 8080 } }`;
const FAST_PROBES = GOOD_PROBES.replace("failureThreshold: 9", "failureThreshold: 1");

interface Pod {
  readonly label?: string;
  readonly spec?: string;
  readonly pod?: string;
  readonly container?: string;
  readonly probes?: string;
  readonly replicas?: string;
}
const deployment = ({
  label = "",
  spec = "strategy: { type: Recreate }",
  pod = "restartPolicy: Always",
  container = "image: orders:1",
  probes = GOOD_PROBES,
  replicas = "replicas: 1",
}: Pod = {}): string => `apiVersion: apps/v1
kind: Deployment
metadata: { name: orders, labels: { ${label} } }
spec:
  ${replicas}
  ${spec}
  template:
    spec:
      terminationGracePeriodSeconds: 60
      ${pod}
      containers:
        - name: app
          ${container}
          ${probes}
`;

function check(
  texts: string | readonly string[],
  facts: DeployFacts = FACTS,
  options: DeployCheckOptions = {},
) {
  const files = [texts].flat().map((text, at) => ({ path: `${String(at)}.yaml`, text }));
  const read = readDeployment(files);
  const problems = [...read.problems, ...checkDeployment(read.units, facts, options)];
  return {
    units: read.units,
    problems,
    said: problems.map(({ code, severity }) => `${severity} ${code.replace("deploy.", "")}`),
  };
}

const withCommand = (command: readonly string[], more: Pod = {}) =>
  deployment({
    container: `image: orders:1\n          command: ${JSON.stringify(command)}`,
    ...more,
  });

describe("#1617: the role is that of the process the container runs", () => {
  const SERVE = "node dist/main.js --role worker";
  it.each([
    ["the exec form", ["node", "dist/main.js", "--role", "worker"]],
    ["one word", ["node", "dist/main.js", "--role=worker"]],
    ["a shell", ["sh", "-c", SERVE]],
    ["a shell under an init", ["/usr/bin/tini", "-g", "--", "/bin/bash", "-ec", `exec ${SERVE}`]],
    ["after a migration", ["sh", "-c", `agboss db migrate --online-only && exec ${SERVE}`]],
    ["after another store's", ["sh", "-c", `npx -y agboss-postgres migrate; ${SERVE}`]],
    ["with preparations", ["sh", "-c", `set -e\nmkdir -p /tmp/a\nNODE_ENV=production ${SERVE}`]],
    ["quoted", ["sh", "-c", `node "dist/main.js" '--role' worker`]],
  ])("%s", (_name, command) => {
    const { units, said } = check(withCommand(command));
    expect([units[0]?.role, said]).toEqual(["worker", []]);
    // a worker's own rule holds: a probe that kills it before its lease can be taken over
    expect(check(withCommand(command, { probes: FAST_PROBES })).said).toEqual([
      "error liveness-shorter-than-takeover",
    ]);
  });

  it.each([
    ["an expansion", ["sh", "-c", 'exec node dist/main.js --role "$ROLE"']],
    ["positional words", ["sh", "-c", 'exec node dist/main.js "$@"', "--", "--role", "worker"]],
    ["a redirection", ["sh", "-c", `${SERVE} > /dev/null`]],
    ["two programs", ["sh", "-c", `./other & ${SERVE}`]],
    ["a condition", ["sh", "-c", `if ./ready; then ${SERVE}; fi`]],
    ["nothing that stays", ["sh", "-c", "sleep 5"]],
    ["two roles", ["node", "dist/main.js", "--role", "ingress", "--role", "worker"]],
  ])("%s leaves it undecided: said, and held to the rules of every role", (_name, command) => {
    const { units, said, problems } = check(
      withCommand(command, { label: "agboss.dev/role: ingress" }),
    );
    expect([units[0]?.role, said]).toEqual(["all", ["unverified role-not-verified"]]);
    expect(problems[0]?.message).toContain("held to the rules of every role");
    expect(check(withCommand(command, { probes: FAST_PROBES })).said).toContain(
      "error liveness-shorter-than-takeover",
    );
  });

  it("a flag with no value is a role that is none", () => {
    expect(check(withCommand(["node", "dist/main.js", "--role"])).said).toEqual([
      "error field-unreadable",
    ]);
  });

  it("a label alone switches no rule off", () => {
    const labelled = { label: "agboss.dev/role: ingress" };
    expect(check(deployment({ ...labelled, probes: FAST_PROBES }))).toMatchObject({
      units: [{ role: "all" }],
      said: ["unverified role-not-verified", "error liveness-shorter-than-takeover"],
    });
    expect(check(deployment({ label: "agboss.dev/role: all" })).said).toEqual([]);
  });
});

describe("#1617: a migration is a command that migrates and nothing else", () => {
  const task = (container: Record<string, unknown>, more: Record<string, unknown> = {}): string =>
    JSON.stringify({
      family: "w",
      requiresCompatibilities: ["FARGATE"],
      tags: [
        { key: "agboss.dev/min-replicas", value: "1" },
        { key: "agboss.dev/max-replicas", value: "1" },
      ],
      containerDefinitions: [
        {
          name: "app",
          image: "orders:1",
          stopTimeout: 45,
          healthCheck: {
            command: ["CMD", "x", "http://localhost:8080/livez"],
            retries: 9,
            interval: 10,
          },
          ...container,
        },
      ],
      ...more,
    });
  const both = "agboss db migrate --online-only && exec node dist/main.js --role worker";

  it("an ECS service that migrates and then serves is held to every rule, beside a good one too", () => {
    expect(check(task({})).said).toEqual([]);
    for (const command of [
      { command: ["sh", "-c", both] },
      { entryPoint: ["sh", "-c"], command: [both] },
    ]) {
      const { units, said } = check([
        task({}),
        task({ ...command, stopTimeout: 2, healthCheck: undefined }, { family: "w2" }),
      ]);
      expect(units.map(({ role }) => role)).toEqual(["all", "worker"]);
      expect(said).toEqual(["error grace-period-too-short", "warning probe-missing"]);
    }
  });

  it.each([
    [["agboss", "db", "migrate", "--online-only"]],
    [["npx", "--no-install", "agboss", "db", "migrate"]],
    [["node", "node_modules/.bin/agboss", "db", "migrate"]],
    [["agboss-postgres", "migrate"]],
    [["sh", "-c", "sleep 2; agboss db migrate"]],
  ])("%j is one", (command) => {
    expect(
      check([task({}), task({ command }, { family: "m" })]).units.map(({ role }) => role),
    ).toEqual(["all", "migrate"]);
  });

  const job = (command: readonly string[], labels = ""): string =>
    `apiVersion: batch/v1\nkind: Job\nmetadata: { name: j, labels: { ${labels} } }\nspec: { template: { spec: { containers: [{ command: ${JSON.stringify(command)} }] } } }\n`;

  it("a Job that serves after the migration is none, whatever its label says", () => {
    for (const command of [
      ["sh", "-c", both],
      ["sh", "-c", "agboss db migrate && node dist/main.js"],
      ["sh", "-c", "agboss db migrate && $START"],
    ])
      expect(check([deployment(), job(command, "agboss.dev/role: migrate")])).toMatchObject({
        units: [{ role: "all" }],
        said: ["unverified workload-not-checked"],
      });
    expect(check([deployment(), job(["./migrate.sh"])]).units).toHaveLength(2);
    // a variable is an argument: it adds no command
    expect(
      check([deployment(), job(["sh", "-c", 'agboss db migrate "$MODE"'])]).units,
    ).toHaveLength(2);
  });

  it("ECS says neither how many tasks run nor, off Fargate, a grace that is not given", () => {
    const open = task({}, { tags: [] });
    expect(check(open).said).toEqual([]);
    expect(check(open, FACTS, { maxDbConnections: 100 }).said).toEqual([
      "unverified replicas-not-verified",
    ]);
    const ec2 = task({ stopTimeout: undefined }, { requiresCompatibilities: ["EC2"] });
    expect(check(ec2)).toMatchObject({
      units: [{ graceSeconds: undefined }],
      said: ["unverified grace-not-verified"],
    });
    expect(check(task({ stopTimeout: undefined })).said).toEqual(["error grace-period-too-short"]);
  });
});

describe("#1617: SQLite is where the innermost mount puts it", () => {
  const at = (mounts: string, volumes: string, container = "image: orders:1") =>
    deployment({
      container: `${container}\n          volumeMounts: [${mounts}]`,
      pod: `volumes: [${volumes}]`,
    });
  const CLAIM = "{ name: d, persistentVolumeClaim: { claimName: d } }";
  const DATA = "{ name: d, mountPath: /var/lib }";

  it.each([
    [
      "an emptyDir over the folder of the file",
      `${DATA}, { name: t, mountPath: /var/lib/orders }`,
      `${CLAIM}, { name: t, emptyDir: {} }`,
      "a volume emptyDir, which is no claim mounted at /var/lib/orders/",
    ],
    [
      "a claim the volume only reads",
      `${DATA}, { name: r, mountPath: /var/lib/orders/ }`,
      `${CLAIM}, { name: r, persistentVolumeClaim: { claimName: r, readOnly: true } }`,
      "a claim it may only read",
    ],
    [
      "the file mounted alone",
      `${DATA}, { name: d, mountPath: /var/lib/orders/orders.db, subPath: orders.db }`,
      CLAIM,
      "without the journal",
    ],
  ])("%s loses it", (_name, mounts, volumes, text) => {
    const { said, problems } = check(at(mounts, volumes), SQLITE);
    expect(said).toEqual(["error sqlite-without-volume"]);
    expect(problems[0]?.message).toContain(text);
  });

  it("a claim over an emptyDir keeps it, in either order, and a mount beside it says nothing", () => {
    const inner = "{ name: d, mountPath: /var/lib/orders }";
    const outer = "{ name: t, mountPath: /var }";
    const volumes = `${CLAIM}, { name: t, emptyDir: {} }`;
    for (const mounts of [`${inner}, ${outer}`, `${outer}, ${inner}`])
      expect(check(at(mounts, volumes), SQLITE).said).toEqual([]);
    const beside = `${inner}, { name: t, mountPath: /var/lib/orders-tmp }`;
    expect(check(at(beside, volumes), SQLITE).said).toEqual([]);
  });

  it("a folder that subPathExpr names may be another for the next pod: not verified", () => {
    const own = "{ name: d, mountPath: /var/lib/orders, subPathExpr: $(POD_NAME) }";
    expect(check(at(own, CLAIM), SQLITE).said).toEqual(["unverified sqlite-path-unknown"]);
  });

  it("a relative path is resolved against the workingDir, and is an error with none", () => {
    const facts = { ...SQLITE, sqliteFile: { path: "./data/x.db" } };
    const mount = "{ name: d, mountPath: /srv/data }";
    const from = (more: string) => check(at(mount, CLAIM, `image: x${more}`), facts);
    expect(from("\n          workingDir: /srv").said).toEqual([]);
    expect(from("\n          workingDir: /opt").said).toEqual(["error sqlite-without-volume"]);
    expect(from("").said).toEqual(["error sqlite-path-relative"]);
    expect(from("").problems[0]?.message).toContain("./data/x.db, relative to a working directory");
    // a script that changes the folder says no more where the process starts
    const moved =
      '\n          workingDir: /srv\n          command: [sh, -c, "cd /opt && node main.js"]';
    expect(from(moved).said).toEqual(["error sqlite-path-relative"]);
  });

  it("a variable that the command itself sets is not the manifest's to say", () => {
    const facts = { ...SQLITE, sqliteFile: { variable: "ORDERS_DB" } };
    const container = `image: x
          env: [{ name: ORDERS_DB, value: /var/lib/orders/a.db }]
          command: [sh, -c, "ORDERS_DB=/tmp/a.db node main.js"]`;
    expect(check(at(DATA, CLAIM, container), facts).said).toEqual([
      "unverified sqlite-path-unknown",
    ]);
  });
});

describe("#1617: what changes the manifests, or runs beside them, is said", () => {
  const GOOD = deployment();

  it.each([
    ["Kustomization", "kustomize.config.k8s.io/v1beta1", "kubectl kustomize"],
    ["Component", "kustomize.config.k8s.io/v1alpha1", "kubectl kustomize"],
    ["HelmRelease", "helm.toolkit.fluxcd.io/v2", "helm template"],
    ["Application", "argoproj.io/v1alpha1", "argocd app manifests"],
  ])("a %s is not applied here: render it first", (kind, api, tool) => {
    const override = `apiVersion: ${api}\nkind: ${kind}\nmetadata: { name: o }\nreplicas: [{ name: orders, count: 50 }]\n`;
    const { said, problems } = check([GOOD, override], FACTS, { maxDbConnections: 100 });
    expect(said).toEqual(["unverified overrides-not-applied"]);
    expect(problems[0]?.message).toContain(tool);
  });

  it("nor is a document that names no kind, a patch list, or a kind that is not known and names the workload", () => {
    for (const text of [
      "resources: [0.yaml]\nreplicas: [{ name: orders, count: 50 }]\n",
      "- { op: replace, path: /spec/replicas, value: 50 }\n",
      "apiVersion: example.com/v1\nkind: ReplicaBooster\nspec: { of: { kind: Deployment, name: orders }, replicas: 50 }\n",
    ])
      expect(check([GOOD, text]).said).toEqual(["unverified workload-not-checked"]);
  });

  it("a kind known to change nothing is silent", () => {
    for (const kind of ["ConfigMap", "Service", "PersistentVolumeClaim", "PodDisruptionBudget"])
      expect(check([GOOD, `apiVersion: v1\nkind: ${kind}\nmetadata: { name: x }\n`]).said).toEqual(
        [],
      );
  });

  it("a KEDA ScaledJob runs containers under its jobTargetRef", () => {
    const scaled =
      "kind: ScaledJob\nmetadata: { name: w }\nspec: { jobTargetRef: { template: { spec: { containers: [{ name: a, image: orders:1 }] } } } }\n";
    expect(check([GOOD, scaled]).problems[0]).toMatchObject({
      severity: "unverified",
      message: expect.stringContaining("ScaledJob w runs containers that may be the application's"),
    });
  });

  it("a container beside the application: of another image a warning, of its image or with a role unverified", () => {
    const beside = (one: string): string => `${GOOD}        - ${one}\n`;
    const warned = ["warning container-not-checked"];
    const unverified = ["unverified workload-not-checked"];
    expect(check(beside("{ name: proxy, image: gcr.io:443/sql-proxy:2 }")).said).toEqual(warned);
    expect(check(beside("{ name: twin, image: orders:2 }")).said).toEqual(unverified);
    expect(check(beside("{ name: twin, image: orders@sha256:ab }")).said).toEqual(unverified);
    expect(check(beside("{ name: twin }")).said).toEqual(unverified);
    expect(check(beside("{ name: twin, image: y, args: [--role, worker] }")).said).toEqual(
      unverified,
    );
  });

  it("a native sidecar is a container beside it; an init container that ends is not", () => {
    const init = (restart: string) =>
      deployment({
        pod: `initContainers: [{ name: w2, image: orders:1${restart}, command: [node, main.js, --role, worker] }]`,
      });
    expect(check(init(", restartPolicy: Always")).said).toEqual([
      "unverified workload-not-checked",
    ]);
    expect(check(init("")).said).toEqual([]);
  });
});

describe("#1617: replicas, grace and probes that are not established", () => {
  it("a Deployment that says no replicas, unless an autoscaler names it", () => {
    const open = deployment({ replicas: "minReadySeconds: 0" });
    // no rule counts them: nothing is left open
    expect(check(open).said).toEqual([]);
    const { said, problems } = check(open, FACTS, { maxDbConnections: 100 });
    expect(said).toEqual(["unverified replicas-not-verified"]);
    expect(problems[0]).toMatchObject({ file: "0.yaml" });
    const scaler =
      "kind: HorizontalPodAutoscaler\nmetadata: { name: h }\nspec: { scaleTargetRef: { kind: Deployment, name: orders }, maxReplicas: 3 }\n";
    expect(check([open, scaler]).said).toEqual([]);
  });

  it("KEDA's idleReplicaCount is where the workload rests: zero, whatever the minimum", () => {
    const scaled =
      "kind: ScaledObject\nmetadata: { name: s }\nspec: { scaleTargetRef: { name: orders }, idleReplicaCount: 0, minReplicaCount: 1, maxReplicaCount: 2 }\n";
    expect(check([deployment(), scaled])).toMatchObject({
      units: [{ minReplicas: 0, maxReplicas: 2 }],
      said: ["error scale-to-zero-without-app-flag", "error scale-to-zero-missing-store-trigger"],
    });
  });

  it("a liveness probe's own grace is the grace of its restart", () => {
    const probes = GOOD_PROBES.replace(
      "failureThreshold: 9",
      "failureThreshold: 9, terminationGracePeriodSeconds: 1",
    );
    const { said, problems } = check(deployment({ probes }));
    expect(said).toEqual(["error grace-period-too-short"]);
    expect(problems[0]?.message).toContain("gives 1 s to stop when its liveness probe fails");
  });

  it.each([
    ["a port the container does not name", GOOD_PROBES.replaceAll("8080", "9999"), 2],
    ["another host", GOOD_PROBES.replace("port: 8080 }, f", "port: 8080, host: x }, f"), 1],
  ])("a probe that asks %s is not verified", (_name, probes, count) => {
    expect(check(deployment({ probes })).said).toEqual(
      Array.from({ length: count }, () => "unverified probe-not-checked"),
    );
  });

  it("a port the container names, by number or by name, is its own", () => {
    for (const [port, ports] of [
      ["9000", "{ containerPort: 9000 }"],
      ["http", "{ name: http, containerPort: 9000 }"],
    ] as const)
      expect(
        check(
          deployment({
            container: `image: x\n          ports: [${ports}]`,
            probes: GOOD_PROBES.replaceAll("8080", port),
          }),
        ).said,
      ).toEqual([]);
  });

  it("a startup probe asks a path the adapter answers, liveness or readiness", () => {
    const startup = (path: string) =>
      check(
        deployment({
          probes: `${GOOD_PROBES}\n          startupProbe: { httpGet: { path: ${path}, port: 8080 } }`,
        }),
      ).said;
    expect(startup("/readyz")).toEqual([]);
    expect(startup("/health/live")).toEqual([]);
    expect(startup("/nope")).toEqual(["error probe-path-mismatch"]);
  });
});

describe("#1617: the instances of a Cloud Run resource", () => {
  const resource = (kind: string, notes: string, revision = "", args = "--role, worker") =>
    `apiVersion: ${kind === "Service" ? "serving.knative.dev" : "run.googleapis.com"}/v1
kind: ${kind}
metadata: { name: w, labels: { agboss-role: worker }, annotations: { ${notes} } }
spec:
  template:
    metadata: { annotations: { run.googleapis.com/cpu-throttling: "false"${revision} } }
    spec: { containers: [{ image: x, args: [${args}], startupProbe: { httpGet: { path: /readyz } }, livenessProbe: { httpGet: { path: /livez }, failureThreshold: 9 } }] }
`;
  const MANUAL =
    'run.googleapis.com/scalingMode: manual, run.googleapis.com/manualInstanceCount: "3"';

  it("a WorkerPool runs its manual count, and passes", () => {
    expect(check(resource("WorkerPool", MANUAL), QUICK, { maxDbConnections: 31 })).toMatchObject({
      units: [{ role: "worker", minReplicas: 3, maxReplicas: 3 }],
      said: [],
    });
    expect(check(resource("WorkerPool", MANUAL), QUICK, { maxDbConnections: 30 }).said).toEqual([
      "error connection-budget-exceeded",
    ]);
  });

  it("one that does not say its count is not verified, and is not said to be at zero", () => {
    const budget = { maxDbConnections: 2000 };
    expect(check(resource("WorkerPool", ""), QUICK).said).toEqual([]);
    expect(check(resource("WorkerPool", ""), QUICK, budget).said).toEqual([
      "unverified replicas-not-verified",
    ]);
    const mode = "run.googleapis.com/scalingMode: manual";
    expect(check(resource("Service", mode), QUICK, budget).said).toEqual([
      "unverified replicas-not-verified",
    ]);
  });

  it("a Service's minimum is the higher one of the service's and the revision's", () => {
    const own = 'run.googleapis.com/minScale: "2"';
    const revision =
      ', autoscaling.knative.dev/minScale: "1", autoscaling.knative.dev/maxScale: "5"';
    expect(check(resource("Service", own), QUICK).said).toEqual([]);
    expect(check(resource("Service", own, revision), QUICK).units[0]).toMatchObject({
      minReplicas: 2,
      maxReplicas: 5,
    });
    expect(check(resource("Service", "", revision), QUICK).units[0]?.minReplicas).toBe(1);
  });

  it("its label is a second statement of the role as well", () => {
    expect(
      check(resource("Service", 'run.googleapis.com/minScale: "1"', "", "serve"), QUICK).said,
    ).toEqual(["unverified role-not-verified"]);
  });
});

describe("#1617: the pods of an update count in the connection budget", () => {
  it.each([
    ["maxSurge of 100 %", "strategy: { rollingUpdate: { maxSurge: 100% } }", 8],
    ["maxSurge of 2 pods", "strategy: { rollingUpdate: { maxSurge: 2 } }", 6],
    ["the platform's 25 %", "strategy: { type: RollingUpdate }", 5],
    ["none for Recreate", "strategy: { type: Recreate }", 4],
  ])("%s", (_name, spec, pods) => {
    const text = deployment({ replicas: "replicas: 4", spec });
    const said = (limit: number) => check(text, FACTS, { maxDbConnections: limit }).said;
    expect(said(pods * 10 + 1)).toEqual([]);
    expect(said(pods * 10)).toEqual(["error connection-budget-exceeded"]);
  });

  it("a probe path may carry a query, which the adapter does not route on", () => {
    expect(
      check(deployment({ probes: GOOD_PROBES.replace("/livez", '"/livez?from=k8s"') })).said,
    ).toEqual([]);
  });
});

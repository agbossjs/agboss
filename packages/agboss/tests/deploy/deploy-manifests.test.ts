/**
 * #1617: what `agboss deploy check` makes of manifests written by hand — every workload, container and autoscaler of them is read
 * or said to be unread, and a value that cannot be interpreted is a problem, never a default that passes.
 */
import { describe, expect, it } from "vitest";
import {
  checkDeployment,
  readDeployment,
  type DeployCheckOptions,
  type DeployFacts,
} from "../../src/deploy/index.js";
import { FACTS, SQLITE } from "./facts.js";

const PROBES = `          livenessProbe: { httpGet: { path: /livez, port: 8080 }, failureThreshold: 9 }
          readinessProbe: { httpGet: { path: /readyz, port: 8080 } }
`;

interface Hand {
  readonly kind?: string;
  readonly name?: string;
  readonly spec?: string;
  readonly pod?: string;
  readonly container?: string;
  readonly containers?: string;
}

/** `line`, unless the text of the case has its own `word`. */
const unless = (text: string, word: string, line: string): string =>
  text.includes(word) ? "" : line;

/** A workload of one good container, with lines added to its spec, its pod and its container. */
const workload = ({
  kind = "Deployment",
  name = "orders",
  spec = "",
  pod = "",
  container = "",
  containers = "",
}: Hand = {}): string => `apiVersion: apps/v1
kind: ${kind}
metadata:
  name: ${name}
spec:
${unless(spec, "replicas", "  replicas: 1\n")}${spec}  template:
    spec:
${unless(pod, "terminationGrace", "      terminationGracePeriodSeconds: 60\n")}${pod}      containers:
${containers}        - name: app
          image: orders:1
${container}${unless(container, "Probe", PROBES)}`;

function check(text: string, facts: DeployFacts = FACTS, options: DeployCheckOptions = {}) {
  const read = readDeployment([{ path: "x.yaml", text }]);
  const problems = [...read.problems, ...checkDeployment(read.units, facts, options)];
  return { units: read.units, problems, codes: problems.map(({ code }) => code) };
}
const severities = (problems: readonly { code: string; severity: string }[]): string[] =>
  problems.map(({ code, severity }) => `${severity} ${code}`);

it("a good manifest written by hand has no problem", () => {
  expect(check(workload()).problems).toEqual([]);
});

describe("#1617: autoscalers", () => {
  const scaler = (kind: string, spec: string, target = "{ kind: Deployment, name: orders }") =>
    `---\nkind: ${kind}\nmetadata: { name: scaler }\nspec:\n  scaleTargetRef: ${target}\n${spec}`;

  it("a HorizontalPodAutoscaler's maximum counts: its connections, and a SQLite file it would share", () => {
    const text = `${workload()}${scaler("HorizontalPodAutoscaler", "  maxReplicas: 50\n")}`;

    expect(check(text).units[0]).toMatchObject({ minReplicas: 1, maxReplicas: 50 });
    const { problems, codes } = check(text, FACTS, { maxDbConnections: 100 });
    expect(codes).toEqual(["deploy.connection-budget-exceeded"]);
    expect(problems[0]?.message).toContain("630 connections");
    expect(check(text, SQLITE).codes).toContain("deploy.sqlite-shared-across-pods");
  });

  it("its own minimum wins, and of two autoscalers the widest bounds", () => {
    const text = [
      workload(),
      scaler("HorizontalPodAutoscaler", "  minReplicas: 3\n  maxReplicas: 6\n"),
      scaler("ScaledObject", "  minReplicaCount: 2\n  maxReplicaCount: 9\n", "{ name: orders }"),
    ].join("");

    expect(check(text).units[0]).toMatchObject({ minReplicas: 2, maxReplicas: 9 });
  });

  it("a ScaledObject that names no bound is 0 to 100, and may be in a file of its own", () => {
    const read = readDeployment([
      { path: "scaled.yaml", text: scaler("ScaledObject", "") },
      { path: "orders.yaml", text: workload() },
    ]);

    expect(read.problems).toEqual([]);
    expect(read.units[0]).toMatchObject({ minReplicas: 0, maxReplicas: 100 });
    expect(checkDeployment(read.units, FACTS).map(({ code }) => code)).toEqual([
      "deploy.scale-to-zero-without-app-flag",
      "deploy.scale-to-zero-missing-store-trigger",
    ]);
  });

  it("one that scales what the manifests do not hold is said, by kind and name", () => {
    const text = `${workload()}${scaler("HorizontalPodAutoscaler", "  maxReplicas: 9\n", "{ kind: StatefulSet, name: orders }")}`;

    const { units, problems } = check(text);

    expect(units[0]?.maxReplicas).toBe(1);
    expect(severities(problems)).toEqual(["unverified deploy.workload-not-checked"]);
    expect(problems[0]?.message).toContain("StatefulSet/orders");
    expect(problems[0]?.file).toBe("x.yaml");
  });

  it.each([
    ["no maximum", "  minReplicas: 1\n", "{ kind: Deployment, name: orders }"],
    ["no target", "  maxReplicas: 5\n", "{ kind: Deployment }"],
    [
      "a maximum that is no number",
      "  maxReplicas: ${MAX}\n",
      "{ kind: Deployment, name: orders }",
    ],
  ])("one with %s is a problem", (_name, spec, target) => {
    const { codes } = check(`${workload()}${scaler("HorizontalPodAutoscaler", spec, target)}`);

    expect(new Set(codes)).toEqual(new Set(["deploy.field-unreadable"]));
  });
});

describe("#1617: the time before the signal", () => {
  const withHook = (hook: string, grace = 60) =>
    check(
      workload({
        pod: `      terminationGracePeriodSeconds: ${String(grace)}\n`,
        container: `          lifecycle: { preStop: ${hook} }\n${PROBES}`,
      }),
    );

  it.each([
    ["the native sleep", "{ sleep: { seconds: 30 } }", 30],
    ["sleep in seconds", "{ exec: { command: [sleep, '30'] } }", 30],
    ["sleep with a unit", "{ exec: { command: [/bin/sleep, 30s] } }", 30],
    ["sleep in minutes", "{ exec: { command: [sleep, 1m] } }", 60],
    ["sleep in hours", "{ exec: { command: [sleep, 1h] } }", 3600],
    ["sleep in days", "{ exec: { command: [sleep, 1d] } }", 86_400],
    ["sleep in a shell", "{ exec: { command: [/bin/sh, -c, sleep 12.5] } }", 13],
    ["sleep in bash", "{ exec: { command: [bash, -c, sleep 7] } }", 7],
  ])("%s is timed", (_name, hook, seconds) => {
    const { units, codes } = withHook(hook, seconds + 45);
    expect(units[0]?.preStopSeconds).toBe(seconds);
    expect(codes).toEqual([]);
    expect(withHook(hook, seconds + 44).codes).toEqual(["deploy.grace-period-too-short"]);
  });

  it.each([
    ["an httpGet", "{ httpGet: { path: /drain, port: 8080 } }"],
    ["a script", "{ exec: { command: [/drain.sh] } }"],
    ["a sleep and something else", "{ exec: { command: [sh, -c, sleep 5 && nginx -s quit] } }"],
    ["something else and a sleep", "{ exec: { command: [sh, -c, echo bye; sleep 5] } }"],
  ])("%s cannot be timed, and is said", (_name, hook) => {
    const { units, problems } = withHook(hook);
    expect(units[0]?.preStopSeconds).toBe(0);
    expect(severities(problems)).toEqual(["unverified deploy.pre-stop-not-timed"]);
  });

  it("a native sleep that is no number is a problem", () => {
    expect(withHook("{ sleep: { seconds: soon } }").codes).toEqual(["deploy.field-unreadable"]);
  });
});

describe("#1617: values by their type", () => {
  it("a field with a space before its colon is the field", () => {
    const { units, codes } = check(
      workload({ spec: "  replicas : 5\n", pod: "      terminationGracePeriodSeconds : 5\n" }),
    );
    expect(units[0]).toMatchObject({ minReplicas: 5, maxReplicas: 5, graceSeconds: 5 });
    expect(codes).toEqual(["deploy.grace-period-too-short"]);
  });

  it.each([
    ["a quoted number", 'replicas: "5"', 'spec.replicas is "5", not a whole number'],
    ["a placeholder", "replicas: ${REPLICAS}", 'spec.replicas is "${REPLICAS}"'],
    ["a fraction", "replicas: 1.5", "spec.replicas is 1.5"],
    ["a negative number", "replicas: -1", "spec.replicas is -1"],
  ])("%s for a count is a problem that names it", (_name, line, text) => {
    const { problems } = check(workload({ spec: `  ${line}\n` }));
    expect(severities(problems)).toEqual(["error deploy.field-unreadable"]);
    expect(problems[0]?.message).toContain(text);
  });

  it("a key with nothing after it is one not given, as the platform reads it; zero is zero", () => {
    expect(check(workload({ spec: "  replicas:\n" }))).toMatchObject({
      units: [{ minReplicas: 1, replicasUnknown: expect.stringContaining("says no replicas") }],
      codes: [],
    });
    expect(check(workload({ spec: "  replicas: 0\n" })).units[0]?.minReplicas).toBe(0);
  });

  const service = (notes: string): string => `apiVersion: serving.knative.dev/v1
kind: Service
metadata: { name: run }
spec:
  template:
    metadata: { annotations: { ${notes} } }
    spec:
      containers:
        - image: x
          livenessProbe: { httpGet: { path: /livez }, failureThreshold: 9 }
          startupProbe: { httpGet: { path: /readyz } }
`;
  const quick = { ...FACTS, drainTimeoutMs: 3_000, shutdownTimeoutMs: 5_000, scaleToZero: true };

  it("an annotation is a text: a bare number or boolean there is a problem, as the platform refuses it", () => {
    const ok =
      '"run.googleapis.com/cpu-throttling": "false", "autoscaling.knative.dev/minScale": "2", "autoscaling.knative.dev/maxScale": "7"';
    expect(check(service(ok), quick)).toMatchObject({
      codes: [],
      units: [{ minReplicas: 2, maxReplicas: 7, cpuAlwaysAllocated: true }],
    });
    for (const [from, to] of [
      ['"7"', "7"],
      ['"7"', '"many"'],
      ['"false"', "false"],
    ] as const)
      expect(check(service(ok.replace(from, to)), quick).codes).toContain(
        "deploy.field-unreadable",
      );
  });

  it("a Cloud Run Service that names no scale is 0 to 100, billed by request", () => {
    const { units, codes } = check(service(""), quick);
    expect(units[0]).toMatchObject({ minReplicas: 0, maxReplicas: 100, cpuAlwaysAllocated: false });
    expect(codes).toEqual([
      "deploy.request-billing-on-worker",
      "deploy.scale-to-zero-missing-store-trigger",
    ]);
  });

  it("a list and a command that are none are problems", () => {
    expect(check(workload({ container: "          args: worker\n" })).codes).toEqual([
      "deploy.field-unreadable",
    ]);
    const { problems } = check(workload({ container: "          args: [--role, 5]\n" }));
    expect(problems[0]?.message).toContain("args holds 5, not a text");
  });
});

describe("#1617: every workload and container", () => {
  it("a StatefulSet is a workload, and is held to the rules", () => {
    const text = `${workload()}---\n${workload({ kind: "StatefulSet", name: "more", spec: "  replicas: 3\n" })}`;
    expect(check(text).units.map(({ name, maxReplicas }) => [name, maxReplicas])).toEqual([
      ["orders", 1],
      ["more", 3],
    ]);
    expect(check(text, SQLITE).codes).toContain("deploy.sqlite-shared-across-pods");
  });

  it("the items of a List are read, a List in a List too", () => {
    const item = JSON.stringify({
      kind: "List",
      items: [
        {
          kind: "Deployment",
          metadata: { name: "in" },
          spec: { template: { spec: { containers: [{ name: "app" }] } } },
        },
      ],
    });
    const { units, codes } = check(`${workload()}---\nkind: List\nitems: [${item}]\n`);
    expect(units.map(({ name }) => name)).toEqual(["orders", "in"]);
    expect(codes).toContain("deploy.grace-period-too-short");
  });

  const SIDECAR = "        - { name: proxy, image: envoy, ports: [{ containerPort: 9901 }] }\n";
  const badProbe =
    "          livenessProbe: { httpGet: { path: /healthz }, failureThreshold: 1 }\n          readinessProbe: { httpGet: { path: /readyz } }\n";

  it.each([
    ["by its name", "", "app"],
    ["by the adapter's port", "          ports: [{ containerPort: 8080 }]\n", "orders-api"],
    ["by its probes", "", "orders-api"],
  ])(
    "the application behind a sidecar is found %s, and the sidecar said to be unchecked",
    (_how, port, name) => {
      const text = workload({ containers: SIDECAR, container: `${port}${badProbe}` }).replace(
        "- name: app",
        `- name: ${name}`,
      );
      const { problems, codes } = check(text);
      expect(codes).toEqual([
        "deploy.container-not-checked",
        "deploy.liveness-shorter-than-takeover",
        "deploy.probe-path-mismatch",
      ]);
      expect(problems[0]?.message).toBe(`orders: ${name} is checked as the application, proxy not`);
      expect(problems[0]?.severity).toBe("warning");
    },
  );

  it("containers that do not say which is the application are a problem", () => {
    const text = workload({ containers: SIDECAR.replace("proxy", "a") })
      .replace("- name: app", "- name: b")
      .replace("image: envoy", "image: envoy, livenessProbe: { exec: { command: [x] } }");
    const { problems } = check(text);
    expect(problems[0]).toMatchObject({ code: "deploy.field-unreadable", severity: "error" });
    expect(problems[0]?.message).toContain("(a, b) do not say which is the application");
  });

  it("a workload with no container is a problem", () => {
    const { codes, units } = check("kind: Deployment\nmetadata: { name: x }\n");
    expect(units).toEqual([]);
    expect(codes).toEqual(["deploy.field-unreadable"]);
  });

  it("so is a Cloud Run Service with none, and one ECS container is the application's by its port", () => {
    const none = "apiVersion: serving.knative.dev/v1\nkind: Service\nmetadata: { name: x }\n";
    expect(check(none)).toMatchObject({ units: [], codes: ["deploy.field-unreadable"] });
    const task = JSON.stringify({
      family: "t",
      containerDefinitions: [
        { name: "logs", stopTimeout: 1 },
        { name: "orders", stopTimeout: 77, portMappings: [{ containerPort: 8080 }] },
      ],
    });
    expect(check(task).units[0]?.graceSeconds).toBe(77);
  });

  const job = (command: string, labels = "") =>
    `apiVersion: batch/v1\nkind: Job\nmetadata: { name: j${labels} }\nspec: { template: { spec: { containers: [{ command: [${command}] }] } } }\n`;

  it("a Job alone is no deployment: the migration's, and any other", () => {
    expect(check(job("agboss, db, migrate")).codes).toEqual(["deploy.no-workload"]);
    expect(check(job("report")).codes).toEqual([
      "deploy.workload-not-checked",
      "deploy.no-workload",
    ]);
  });

  it("the migration is a Job that runs migrate or is labelled so; its pool counts, another Job's does not", () => {
    const total = (text: string) =>
      check(`${workload({ spec: "  strategy: { type: Recreate }\n" })}---\n${text}`, FACTS, {
        maxDbConnections: 20,
      }).codes;
    expect(total(job("agboss, db, migrate"))).toEqual(["deploy.connection-budget-exceeded"]);
    expect(total(job("./up.sh", ", labels: { agboss.dev/role: migrate }"))).toEqual([
      "deploy.connection-budget-exceeded",
    ]);
    expect(total(job("report"))).toEqual(["deploy.workload-not-checked"]);
  });

  it.each([
    ["DaemonSet", "{ template: { spec: { containers: [{ name: a }] } } }"],
    ["CronJob", "{ jobTemplate: { spec: { template: { spec: { containers: [{ name: a }] } } } } }"],
    ["Pod", "{ containers: [{ name: a }] }"],
    ["Rollout", "{ template: { spec: { containers: [{ name: a }] } } }"],
  ])("a %s runs containers nobody checks: the deployment is not verified", (kind, spec) => {
    const { problems } = check(
      `${workload()}---\nkind: ${kind}\nmetadata: { name: other }\nspec: ${spec}\n`,
    );
    expect(severities(problems)).toEqual(["unverified deploy.workload-not-checked"]);
    expect(problems[0]?.message).toContain(`${kind} other runs containers that may be`);
  });

  it("a kind that runs nothing is silent, and a document with no kind is said", () => {
    expect(check(`${workload()}---\nkind: ConfigMap\ndata: { a: b }\n`).codes).toEqual([]);
    const budget = "kind: PodDisruptionBudget\nspec: { maxUnavailable: 1 }\n";
    expect(check(`${workload()}---\n${budget}`).codes).toEqual([]);
    const { problems } = check(`${workload()}---\nreplicaCount: 3\n`);
    expect(severities(problems)).toEqual(["unverified deploy.workload-not-checked"]);
    expect(problems[0]?.message).toContain("has no kind");
  });

  it("[deploy.manifest-unreadable] names the file and hides no other; [deploy.no-workload] when nothing serves", () => {
    const bad = readDeployment([
      { path: "x.yaml", text: "a: [\n" },
      { path: "y.yaml", text: workload() },
    ]);
    expect(bad.problems).toHaveLength(1);
    expect(bad.problems[0]).toMatchObject({ code: "deploy.manifest-unreadable", file: "x.yaml" });
    expect(bad.problems[0]?.message).toContain("x.yaml is not a manifest agboss reads: ");
    expect(bad.units).toHaveLength(1);
    const none = readDeployment([{ path: "svc.yaml", text: "kind: Service\napiVersion: v1\n" }]);
    expect(none.problems[0]).toMatchObject({ code: "deploy.no-workload", file: "svc.yaml" });
    expect(readDeployment([]).problems[0]?.file).toBe("");
  });
});

describe("#1617: the role", () => {
  const roleOf = (args: string, label?: string) => {
    const text = workload({ container: `          args: ${args}\n${PROBES}` });
    const { units, codes } = check(
      label === undefined
        ? text
        : text.replace("  name: orders", `  name: orders\n  labels: { agboss.dev/role: ${label} }`),
    );
    return [units[0]?.role, ...codes];
  };

  it("is --role's in either spelling, else every duty; a label may say the same", () => {
    expect(roleOf("[serve, --role, worker]")).toEqual(["worker"]);
    expect(roleOf("[--role=worker]")).toEqual(["worker"]);
    expect(roleOf("[worker]")).toEqual(["all"]);
    expect(roleOf("[--role, worker]", "worker")).toEqual(["worker"]);
  });

  it("a role that is none, and a label that says another than the command, are problems held to every rule", () => {
    for (const [args, label] of [
      ["[]", "migrate"],
      ["[]", "nonsense"],
      ["[--role, nonsense]", undefined],
      ["[--role, worker]", "ingress"],
    ] as const)
      expect(roleOf(args, label)).toEqual(["all", "deploy.field-unreadable"]);
  });

  it("an ECS task is the migration's by its command, never by its tag alone", () => {
    const task = (command: string): string =>
      `{"family":"t","tags":[{"key":"agboss.dev/role","value":"migrate"}],"containerDefinitions":[{"name":"app","stopTimeout":5,"command":${command}}]}`;
    expect(check(task('["agboss","db","migrate"]')).units[0]?.role).toBe("migrate");
    const { units, codes } = check(task('["serve","--migrate"]'));
    expect(units[0]?.role).toBe("all");
    expect(codes).toContain("deploy.field-unreadable");
    expect(codes).toContain("deploy.grace-period-too-short");
  });
});

describe("#1617: probes", () => {
  const probed = (lines: string, role = "all") =>
    severities(
      check(
        workload({
          container: `          args: [--role, ${role}]\n          # Probe\n${lines}`,
        }),
      ).problems,
    );
  const LIVE = "          livenessProbe: { httpGet: { path: /livez }, failureThreshold: 9 }\n";
  const READY = "          readinessProbe: { httpGet: { path: /readyz } }\n";

  it("[deploy.probe-missing] is an error for a role callers reach, a warning for a worker", () => {
    for (const role of ["all", "ingress", "api"]) {
      expect(probed(READY, role)).toEqual(["error deploy.probe-missing"]);
      expect(probed(LIVE, role)).toEqual(["error deploy.probe-missing"]);
    }
    expect(probed("", "worker")).toEqual([
      "warning deploy.probe-missing",
      "warning deploy.probe-missing",
    ]);
  });

  it("[deploy.probe-not-checked]: a probe that is no httpGet is said", () => {
    const tcp = "          livenessProbe: { tcpSocket: { port: 8080 }, failureThreshold: 9 }\n";
    expect(probed(`${tcp}${READY}`)).toEqual(["unverified deploy.probe-not-checked"]);
  });

  it("an ECS task has no readiness probe to miss, and a health check it can", () => {
    const { problems } = check(
      '{"family":"t","tags":[{"key":"agboss.dev/min-replicas","value":"1"},{"key":"agboss.dev/max-replicas","value":"1"}],"containerDefinitions":[{"name":"app","stopTimeout":60}]}',
    );
    expect(problems.map(({ message }) => message)).toEqual([
      "t has no liveness probe: an instance that hangs is never restarted",
    ]);
  });
});

describe("#1617: SQLite and its volume", () => {
  const MOUNT = "          volumeMounts: [{ name: db, mountPath: /var/lib/orders/ }]\n";
  const CLAIM = "      volumes: [{ name: db, persistentVolumeClaim: { claimName: db } }]\n";
  const RECREATE = "  strategy: { type: Recreate }\n";
  const found = (hand: Hand, facts: DeployFacts = SQLITE) =>
    severities(
      check(workload({ ...hand, container: `${hand.container ?? ""}${PROBES}` }), facts).problems,
    );

  it("a claim mounted over the file, with Recreate, passes", () => {
    expect(found({ spec: RECREATE, pod: CLAIM, container: MOUNT })).toEqual([]);
  });

  it("[deploy.sqlite-rolling-update]: a Deployment that does not say Recreate; a StatefulSet replaces its pod", () => {
    const rolling = ["error deploy.sqlite-rolling-update"];
    expect(found({ pod: CLAIM, container: MOUNT })).toEqual(rolling);
    const explicit = "  strategy: { type: RollingUpdate }\n";
    expect(found({ spec: explicit, pod: CLAIM, container: MOUNT })).toEqual(rolling);
    const own = "  volumeClaimTemplates: [{ metadata: { name: db } }]\n";
    expect(found({ kind: "StatefulSet", spec: own, container: MOUNT })).toEqual([]);
  });

  it.each([
    ["no volume", "", ""],
    ["a volume that dies with the pod", "      volumes: [{ name: db, emptyDir: {} }]\n", MOUNT],
    ["a claim that is not mounted", CLAIM, ""],
    ["a mount of another volume", CLAIM, MOUNT.replace("name: db", "name: tmp")],
    ["a mount that only reads", CLAIM, MOUNT.replace("mountPath", "readOnly: true, mountPath")],
    ["a mount beside the file", CLAIM, MOUNT.replace("/orders/", "/order")],
  ])("[deploy.sqlite-without-volume]: %s", (_name, pod, container) => {
    expect(found({ spec: RECREATE, pod, container })).toEqual([
      "error deploy.sqlite-without-volume",
    ]);
  });

  it("a file a variable names is the manifest's; one it does not give is not checked, and said", () => {
    const facts = { ...SQLITE, sqliteFile: { variable: "ORDERS_DB" } };
    const env = (value: string) => ({
      spec: RECREATE,
      pod: CLAIM,
      container: `          env: [{ name: ORDERS_DB, ${value} }]\n${MOUNT}`,
    });
    expect(found(env("value: /var/lib/orders/a.db"), facts)).toEqual([]);
    expect(found(env("value: /tmp/a.db"), facts)).toEqual(["error deploy.sqlite-without-volume"]);
    expect(found(env("value: /var/lib/orders/../a.db"), facts)).toEqual([
      "error deploy.sqlite-without-volume",
    ]);
    for (const value of [
      "valueFrom: { secretKeyRef: { name: s, key: k } }",
      'value: "$(FOLDER)/a.db"',
    ]) {
      const { problems } = check(workload(env(value)), facts);
      expect(severities(problems)).toEqual(["unverified deploy.sqlite-path-unknown"]);
      expect(problems[0]?.message).toContain("gives no value of ORDERS_DB");
    }
    expect(
      found({ spec: RECREATE, pod: CLAIM, container: MOUNT }, { ...SQLITE, sqliteFile: undefined }),
    ).toEqual(["unverified deploy.sqlite-path-unknown"]);
  });

  it("a shared database needs no volume", () => {
    expect(found({}, FACTS)).toEqual([]);
  });
});

/**
 * #1617: eighteen ordinary, correct sets of manifests, and the answer each must get (the third review of the checker). "Not verified" is for what
 * could change the verdict: every such answer names the file, the reason, and what settles it.
 */
import { describe, expect, it } from "vitest";
import { DeploySeverity } from "../../src/deploy/deploy-model.js";
import {
  checkDeployment,
  readDeployment,
  type DeployCheckOptions,
  type DeployFacts,
} from "../../src/deploy/index.js";
import { FACTS } from "./facts.js";

const PROBES = `
          livenessProbe: { httpGet: { path: /livez, port: 8080 }, periodSeconds: 10, failureThreshold: 9 }
          readinessProbe: { httpGet: { path: /readyz, port: 8080 } }`;

interface Own {
  readonly replicas?: string;
  readonly pod?: string;
  readonly container?: string;
  readonly probes?: string;
  readonly metadata?: string;
}
const own = ({
  replicas = "replicas: 1",
  pod = "restartPolicy: Always",
  container = "",
  probes = PROBES,
  metadata = "",
}: Own = {}): string => `apiVersion: apps/v1
kind: Deployment
metadata: { name: orders${metadata} }
spec:
  ${replicas}
  template:
    spec:
      terminationGracePeriodSeconds: 60
      ${pod}
      containers:
        - name: app
          image: x${container}${probes}
`;
const running = (command: readonly string[], more: Own = {}): string =>
  own({ container: `\n          command: ${JSON.stringify(command)}`, ...more });
const other = (kind: string, api = "v1", spec = "spec: { a: 1 }"): string =>
  `apiVersion: ${api}\nkind: ${kind}\nmetadata: { name: x }\n${spec}\n`;
const scaler = (max: number, metadata = ""): string =>
  `apiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata: { name: h${metadata} }\nspec: { scaleTargetRef: { kind: Deployment, name: orders }, maxReplicas: ${String(max)} }\n`;
const BASE = [
  other("Service"),
  other("ConfigMap", "v1", "data: { a: b }"),
  other("ServiceAccount"),
];
const REDIS =
  'apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: redis }\nspec: { replicas: 1, template: { spec: { containers: [{ name: redis, image: "redis:7", ports: [{ containerPort: 6379 }] }] } } }\n';
const BACKUP =
  'apiVersion: batch/v1\nkind: CronJob\nmetadata: { name: backup }\nspec: { schedule: "0 3 * * *", jobTemplate: { spec: { template: { spec: { containers: [{ name: pg, image: "postgres:17", command: [pg_dump] }] } } } } }\n';
const NO_REPLICAS = { replicas: "minReadySeconds: 5" };
const TASK = JSON.stringify({
  family: "w",
  requiresCompatibilities: ["FARGATE"],
  containerDefinitions: [
    {
      name: "app",
      image: "x",
      stopTimeout: 45,
      healthCheck: {
        command: ["CMD-SHELL", "curl -f http://localhost:8080/livez || exit 1"],
        retries: 9,
        interval: 10,
      },
    },
  ],
});

function check(
  texts: readonly string[],
  {
    facts = FACTS,
    ...options
  }: DeployCheckOptions & { facts?: DeployFacts; workloads?: readonly string[] } = {},
) {
  const files = texts.map((text, at) => ({ path: `f${String(at)}.yaml`, text }));
  const read = readDeployment(files, options);
  const problems = [...read.problems, ...checkDeployment(read.units, facts, options)];
  return {
    units: read.units,
    problems,
    said: problems.map(({ code, severity }) => `${severity} ${code.replace("deploy.", "")}`),
  };
}

const KIND = ["warning kind-not-known"];
const LEFT_OUT = ["warning workload-left-out"];
const UNSURE = ["unverified workload-left-out"];

describe("#1617: ordinary, correct manifests", () => {
  it.each<[string, readonly string[], readonly string[]]>([
    ["1 a Deployment, a Service, a ConfigMap", [own(), ...BASE], []],
    ["2 with an autoscaler and no replicas", [own(NO_REPLICAS), scaler(3), ...BASE], []],
    ["3 replicas left out, applied by kubectl scale", [own(NO_REPLICAS), ...BASE], []],
    [
      "4 an Ingress, a Certificate, a ClusterIssuer",
      [own(), other("Ingress"), other("Certificate"), other("ClusterIssuer", "cert-manager.io/v1")],
      KIND,
    ],
    [
      "5 a VirtualService and a DestinationRule of Istio",
      [own(), other("VirtualService"), other("DestinationRule")],
      KIND,
    ],
    ["6 a backup CronJob of another image", [own(), BACKUP], LEFT_OUT],
    ["7 a shell with $PORT", [running(["sh", "-c", "exec node dist/main.js --port $PORT"])], []],
    [
      "8 a shell that migrates and then serves",
      [running(["sh", "-c", "agboss db migrate --online-only && exec node dist/main.js"])],
      [],
    ],
    ["9 npm start", [running(["npm", "start"])], []],
    [
      "10 a preStop that sleeps and does something more",
      [
        own({
          container:
            '\n          lifecycle: { preStop: { exec: { command: [sh, -c, "sleep 5; kill -QUIT 1"] } } }',
        }),
      ],
      ["unverified pre-stop-not-timed"],
    ],
    [
      "11 sidecars of other images",
      [
        `${own()}        - { name: datadog, image: "datadog/agent:7" }\n        - { name: istio-proxy, image: istio/proxyv2 }\n`,
      ],
      ["warning container-not-checked", "warning container-not-checked"],
    ],
    [
      "12 an init container that waits for the database",
      [
        own({
          pod: 'initContainers: [{ name: wait, image: busybox, command: [sh, -c, "until nc -z db 5432; do sleep 1; done"] }]',
        }),
      ],
      [],
    ],
    [
      "13 a kustomization that only lists its resources",
      [own(), other("Kustomization", "kustomize.config.k8s.io/v1beta1", "resources: [f0.yaml]")],
      [],
    ],
    [
      "14 a budget of disruption, a policy, a recommender",
      [
        own(),
        other("PodDisruptionBudget"),
        other("NetworkPolicy"),
        other(
          "VerticalPodAutoscaler",
          "autoscaling.k8s.io/v1",
          'spec: { targetRef: { kind: Deployment, name: orders }, updatePolicy: { updateMode: "Off" } }',
        ),
      ],
      [],
    ],
    [
      "15 a Deployment that says nothing beside another's",
      [own(), REDIS],
      ["unverified workload-not-recognised", "warning workload-left-out"],
    ],
    ["16 an ECS definition with none of our tags", [TASK], []],
    ["17 an IngressRoute of Traefik", [own(), other("IngressRoute", "traefik.io/v1alpha1")], KIND],
    [
      "18 a worker whose liveness probe is a command",
      [
        running(["node", "main.js", "--role", "worker"], {
          probes:
            "\n          livenessProbe: { exec: { command: [node, live.js] }, periodSeconds: 10, failureThreshold: 9 }",
        }),
      ],
      ["unverified probe-not-checked", "warning probe-missing"],
    ],
  ])("%s", (_name, texts, expected) => {
    const { said, problems } = check(texts);
    expect(said).toEqual(expected);
    for (const { severity, file, message } of problems)
      if (severity === DeploySeverity.Unverified) {
        expect(file).toMatch(/^f\d\.yaml$/);
        expect(message).toMatch(/Use |Ask |Label |Give |[Cc]heck what /);
      }
  });

  it.each<[string, readonly string[], readonly string[]]>([
    [
      "set 3, whose replicas a budget counts",
      [own(NO_REPLICAS)],
      ["unverified replicas-not-verified"],
    ],
    ["set 16, the same", [TASK], ["unverified replicas-not-verified"]],
    ["set 6: the backup's connections do not count", [own(), BACKUP], LEFT_OUT],
  ])("with a budget: %s", (_name, texts, expected) => {
    expect(check(texts, { maxDbConnections: 100 }).said).toEqual(expected);
  });
});

describe("#1617: the rules are held to the application's workloads and to no other's", () => {
  const labelled = own({ metadata: ', labels: { "agboss.dev/role": all }' });

  it.each([
    ["the role label", labelled, {}],
    [
      "another label of ours",
      own({ metadata: ', annotations: { "agboss.dev/max-replicas": "1" }' }),
      {},
    ],
    ["--role in its command", running(["node", "main.js", "--role", "all"]), {}],
    ["a migration in its command", running(["sh", "-c", "agboss db migrate && node main.js"]), {}],
    ["its name, given to the command", own(), { workloads: ["orders"] }],
    [
      "its name and namespace",
      own({ metadata: ", namespace: prod" }),
      { workloads: ["prod/orders"] },
    ],
  ])("known by %s: the others are left out, and their connections too", (_how, text, given) => {
    const { units, said, problems } = check([text, REDIS, BACKUP], {
      ...given,
      maxDbConnections: 21,
    });
    expect(units.map(({ name }) => name)).toEqual(["orders"]);
    const isListed = "workloads" in given;
    // the list says which are the application's; else a Deployment nobody spoke of may be one
    expect(said).toEqual(isListed ? LEFT_OUT : [...UNSURE, ...LEFT_OUT]);
    expect(problems[0]?.message).toContain("Deployment/redis");
    expect(problems.at(-1)?.message).toContain("CronJob/backup");
    if (!isListed)
      expect(problems[0]?.message).toContain("agboss.dev/role: none to its metadata.labels");
  });

  it("by the image of one that is known: the second workload, and the migration's", () => {
    const second = own().replace("name: orders", "name: more").replace("image: x", "image: x:2");
    expect(check([labelled, second, REDIS]).units.map(({ name }) => name)).toEqual([
      "orders",
      "more",
    ]);
    const job =
      "apiVersion: batch/v1\nkind: Job\nmetadata: { name: j }\nspec: { template: { spec: { containers: [{ image: x, command: [agboss, db, migrate] }] } } }\n";
    const { units, said } = check([own(), job, REDIS]);
    expect(units.map(({ name }) => name)).toEqual(["orders", "j"]);
    expect(said).toEqual(UNSURE);
  });

  it("a name that no workload has is no pass", () => {
    const { said, problems } = check([own(), REDIS], { workloads: ["order"] });
    expect(said[0]).toBe("unverified workload-not-recognised");
    expect(problems[0]?.message).toContain("none is called order");
  });

  it("what is wrong with another's workload is not said, and its autoscaler is its own", () => {
    const odd = REDIS.replace("replicas: 1", 'replicas: "1"');
    const its = scaler(50).replace("name: orders", "name: redis");
    expect(check([labelled, odd, its], { maxDbConnections: 21 }).said).toEqual(UNSURE);
  });

  it("agboss.dev/role: none leaves out one of the same image; a --role in its command says the contrary", () => {
    const none = { metadata: ', labels: { "agboss.dev/role": none }' };
    const report = own(none).replace("name: orders", "name: report");
    expect(check([labelled, report])).toMatchObject({
      units: [{ name: "orders" }],
      said: LEFT_OUT,
    });
    const cron = BACKUP.replace("postgres:17", "x").replace(
      "name: backup",
      'name: backup, labels: { "agboss.dev/role": none }',
    );
    expect(check([labelled, cron]).said).toEqual(LEFT_OUT);
    expect(check([running(["node", "main.js", "--role", "worker"], none)]).said).toEqual([
      "error field-unreadable",
    ]);
  });

  it.each([
    ["two words", '"--role", "reader"'],
    ["one word", '"--role=reader"'],
  ])("a role that is none of ours, in %s, is another program's: it marks nothing", (_how, role) => {
    const reader = REDIS.replace("replicas: 1", 'replicas: "1"').replace(
      "containers: [{ ",
      `containers: [{ command: [vault, agent, ${role}], `,
    );
    expect(reader).toContain("vault");
    const { units, said } = check([labelled, reader], { maxDbConnections: 21 });
    expect(units.map(({ name }) => name)).toEqual(["orders"]);
    expect(said).toEqual(UNSURE);
    // of the application's image it is ours, and its role is a mistake
    const mistaken = running(["node", "main.js", "--role", "wroker"]);
    expect(check([labelled, mistaken.replace("name: orders", "name: more")]).said).toEqual([
      "error field-unreadable",
    ]);
  });

  it("another image whose role a variable gives is not known to be ours, and is never passed over", () => {
    const filled = ["sh", "-c", "node main.js --role $ROLE"];
    const deployment = running(filled)
      .replace("image: x", "image: y")
      .replace("name: orders", "name: more");
    expect(check([labelled, deployment]).said).toEqual(UNSURE);
    // a role of ours in a script marks as one in the words of the command does
    const said = ["sh", "-c", "exec node main.js --role worker"];
    const scripted = running(said)
      .replace("image: x", "image: y")
      .replace("name: orders", "name: more");
    expect(check([labelled, scripted]).units.map(({ role }) => role)).toEqual(["all", "worker"]);
    const cron = BACKUP.replace("command: [pg_dump]", `command: ${JSON.stringify(filled)}`);
    expect(check([labelled, cron]).said).toEqual(["unverified workload-not-checked"]);
  });

  it("a workload nobody spoke of is said with the line that settles it, on each platform", () => {
    const none = REDIS.replace(
      "name: redis }",
      'name: redis, labels: { "agboss.dev/role": none } }',
    );
    expect(check([labelled, none]).said).toEqual(LEFT_OUT);
    const run = `apiVersion: serving.knative.dev/v1\nkind: Service\nmetadata: { name: r }\nspec: { template: { spec: { containers: [{ image: r }] } } }\n`;
    const task = JSON.stringify({ family: "t", containerDefinitions: [{ name: "t", image: "t" }] });
    const { problems } = check([labelled, run, task]);
    const said = problems.filter(({ code }) => code === "deploy.workload-left-out");
    expect(said.map(({ message }) => /add (.*?)\. The/.exec(message)?.[1])).toEqual([
      "agboss-role: none to its metadata.labels",
      '{ "key": "agboss.dev/role", "value": "none" } to its tags',
    ]);
  });

  it("a name in the list that no workload has, beside one that has, is not verified", () => {
    const { said, problems } = check([own(), REDIS], { workloads: ["orders", "wroker"] });
    expect(said).toEqual(["unverified workload-not-recognised", ...LEFT_OUT]);
    expect(problems[0]?.message).toContain("called wroker");
  });

  it("a CronJob of the application's image, or with a role, may be an instance: not verified", () => {
    for (const container of ["image: x:9", "image: y, command: [node, main.js, --role, worker]"])
      expect(
        check([labelled, BACKUP.replace(/image: "postgres:17", command: \[pg_dump\]/, container)])
          .said,
      ).toEqual(["unverified workload-not-checked"]);
  });
});

describe("#1617: an autoscaler scales the workload of its own namespace", () => {
  const PROD = ", namespace: prod";
  const STAGING = ", namespace: staging";
  const wide = { replicas: "replicas: 50" };
  const limit = { maxDbConnections: 100 };

  it("fifty replicas in prod are not the two of staging's autoscaler", () => {
    const { units, said } = check(
      [own({ ...wide, metadata: PROD }), own({ metadata: STAGING }), scaler(2, STAGING)],
      limit,
    );
    expect(units.map(({ maxReplicas }) => maxReplicas)).toEqual([50, 2]);
    expect(said).toEqual(["error connection-budget-exceeded"]);
    // with none of staging's workloads in the manifests it scales nothing that is here
    expect(check([own({ metadata: PROD }), scaler(2, STAGING)]).said).toEqual([
      "unverified workload-not-checked",
    ]);
  });

  it.each([
    ["the workload", PROD, ""],
    ["the autoscaler", "", PROD],
  ])(
    "only %s names a namespace: not verified, and the bounds are not applied",
    (_which, one, two) => {
      const { units, said, problems } = check([own({ ...wide, metadata: one }), scaler(2, two)]);
      expect(units[0]?.maxReplicas).toBe(50);
      expect(said).toEqual(["unverified scale-target-not-verified"]);
      expect(problems[0]?.message).toContain("metadata.namespace");
    },
  );

  const kustomization = (resources: string, more = "") =>
    `apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: [${resources}]\n${more}`;

  it("a kustomization gives its namespace to the files it lists, over their own", () => {
    const { units, said } = check([
      own({ ...wide, metadata: PROD }),
      own({ metadata: STAGING }),
      scaler(2),
      kustomization("f1.yaml, ./f2.yaml", "namespace: test\n"),
    ]);
    expect(units.map((unit) => [unit.namespace, unit.maxReplicas])).toEqual([
      ["prod", 50],
      ["test", 2],
    ]);
    expect(said).toEqual([]);
  });

  it("two kustomizations that list one file apply it twice: not verified", () => {
    const { said, problems } = check([
      own(),
      kustomization("f0.yaml", "namespace: prod\n"),
      kustomization("f0.yaml", "namespace: staging\n"),
    ]);
    expect(said).toEqual(["unverified overrides-not-applied"]);
    expect(problems[0]?.message).toContain("prod and staging");
  });

  it("a name that is there twice, in no namespace that tells the two apart, is not verified", () => {
    const { said, problems } = check([own(wide), own()]);
    expect(said).toEqual(["unverified workload-repeated"]);
    expect(problems[0]).toMatchObject({ file: "f1.yaml" });
    expect(problems[0]?.message).toContain("f0.yaml and in f1.yaml");
    expect(check([own({ metadata: PROD }), own({ metadata: STAGING })]).said).toEqual([]);
  });

  it("a kustomization that takes a folder or an address, or changes something, is not verified; a file that is not there is said", () => {
    const beside = (text: string) => check([own(), text]).said;
    const unverified = ["unverified overrides-not-applied"];
    expect(beside(kustomization("f0.yaml, ../base"))).toEqual(unverified);
    expect(beside(kustomization('"https://example.com/a.yaml"'))).toEqual(unverified);
    for (const change of [
      "replicas: [{ name: orders, count: 9 }]",
      "images: [{ name: x }]",
      "patches: [{ path: p.yaml }]",
      "components: [../c]",
      "helmCharts: [{ name: a }]",
      "transformers: [t.yaml]",
      "generators: [g.yaml]",
    ])
      expect(beside(kustomization("f0.yaml", `${change}\n`))).toEqual(unverified);
    expect(beside(kustomization("f0.yaml", "patches: []\ncommonLabels: { a: b }\n"))).toEqual([]);
    expect(beside(kustomization("gone.yaml"))).toEqual(["warning resource-not-given"]);
    const file = { path: "deploy/kustomization.yaml", text: "resources: [a.yaml]\n" };
    expect(readDeployment([{ path: "deploy/a.yaml", text: own() }, file]).problems).toEqual([]);
  });
});

describe("#1617: a kind that is not known", () => {
  const custom = (spec: string) =>
    `apiVersion: example.com/v1\nkind: Booster\nmetadata: { name: b }\nspec: ${spec}\n`;

  it.each([
    ["names the workload", "{ targetRef: { kind: Deployment, name: orders } }"],
    ["names one that is not here", "{ targetRef: { kind: StatefulSet, name: far } }"],
    ["names every Deployment", "{ match: { kinds: [apps/v1/Deployment] } }"],
    ["runs containers", "{ pod: { deep: { containers: [{ image: x }] } } }"],
  ])("and %s is not verified", (_name, spec) => {
    expect(check([own(), custom(spec)]).said).toEqual(["unverified workload-not-checked"]);
  });

  it("and names another's workload, or none, is one line", () => {
    const named = { workloads: ["orders"] };
    const { said, problems } = check(
      [
        own(),
        REDIS,
        custom("{ targetRef: { kind: Deployment, name: redis } }"),
        other("ClusterIssuer"),
      ],
      named,
    );
    expect(said).toEqual([...LEFT_OUT, ...KIND]);
    expect(problems[1]?.message).toContain("Booster/b, ClusterIssuer/x");
  });
});

describe("#1617: the autoscaler of a workload that is said to be another's", () => {
  const REDIS_NONE = REDIS.replace(
    "name: redis }",
    'name: redis, labels: { "agboss.dev/role": none } }',
  );
  const hpa = (name: string, metadata = "name: h") =>
    `apiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata: { ${metadata} }\nspec: { scaleTargetRef: { kind: Deployment, name: ${name} }, minReplicas: 1, maxReplicas: 3 }\n`;

  it("scales nothing of the application: the label settles both", () => {
    expect(check([own(), REDIS_NONE, hpa("redis")]).said).toEqual(LEFT_OUT);
  });

  it("one of a name that is not here, or of another namespace, is still told", () => {
    expect(check([own(), REDIS_NONE, hpa("far")]).said).toContain(
      "unverified workload-not-checked",
    );
    expect(check([own(), REDIS_NONE, hpa("redis", "name: h, namespace: prod")]).said).toContain(
      "unverified scale-target-not-verified",
    );
  });
});

describe("#1617: a variable in a shell script", () => {
  const roleOf = (script: string) => {
    const { units, said } = check([running(["sh", "-c", script])]);
    return [units[0]?.role, ...said];
  };
  it("is read as a word of its own, and never as a role, a program or a part of a word", () => {
    for (const word of ["$PORT", "${PORT}", '"$PORT"', '"${PORT}"'])
      expect(roleOf(`exec node main.js --role worker --port ${word}`)).toEqual(["worker"]);
    const open = ["all", "unverified role-not-verified"];
    for (const script of [
      "node main.js --role $ROLE",
      'node main.js --role "${ROLE}"',
      "node main.js --role=$ROLE",
      "exec $PROGRAM --role worker",
      "node main.js --role worker --file $DIR/a",
      "node main.js --role worker $(cat args)",
    ])
      expect(roleOf(script)).toEqual(open);
    // one that may hold a role is held to every rule
    expect(roleOf("node main.js $ARGS")).toEqual(["all"]);
  });
});

describe("#1617: the migrations of an ECS rollout", () => {
  const SERVICE = TASK.replace(
    '"family":"w"',
    '"family":"w","tags":[{"key":"agboss.dev/role","value":"all"}]',
  );
  const task = (command: readonly string[], tags: readonly object[] = []): string =>
    JSON.stringify({
      family: "m",
      requiresCompatibilities: ["FARGATE"],
      tags,
      containerDefinitions: [{ name: "app", image: "x", command }],
    });
  it.each([
    [["npx", "@agboss/cli", "db", "migrate"]],
    [["npx", "-y", "@agboss/cli@0.1.4", "db", "migrate", "--online-only"]],
    [["npx", "-p", "@agboss/cli", "agboss", "db", "migrate"]],
    [["npx", "--package=@agboss/cli", "agboss", "db", "migrate"]],
    [["pnpm", "exec", "agboss", "db", "migrate"]],
    [["yarn", "dlx", "@agboss/cli", "db", "migrate"]],
    [["npm", "exec", "--", "agboss", "db", "migrate"]],
    [["npm", "run", "migrate"]],
    [["yarn", "db:migrate"]],
    [["sh", "-c", "agboss db migrate --online-only 2>&1"]],
  ])("%j is one, and no server's rule is held to it", (command) => {
    const { units, said } = check([SERVICE, task(command)]);
    expect([units[1]?.role, said]).toEqual(["migrate", []]);
  });

  it("the tag names one its command does not show; it makes none of a service", () => {
    const tags = [{ key: "agboss.dev/role", value: "migrate" }];
    expect(check([SERVICE, task(["make", "migrate"], tags)]).units[1]?.role).toBe("migrate");
    expect(check([SERVICE, task(["make", "migrate"])]).units[1]?.role).toBe("all");
    for (const command of [
      ["serve", "--migrate"],
      ["sh", "-c", "agboss db migrate && node main.js"],
      ["node", "migrate.js", "--role", "worker"],
      ["npm", "run", "start"],
    ])
      expect(check([SERVICE, task(command, tags)]).units[1]?.role).not.toBe("migrate");
  });
});

it("#1617: of the two maximums of a Cloud Run service the lower applies", () => {
  const most = (ofService: string, ofRevision: string) =>
    check([
      `apiVersion: serving.knative.dev/v1\nkind: Service\nmetadata: { name: s, annotations: { ${ofService} } }\nspec: { template: { metadata: { annotations: { ${ofRevision} } }, spec: { containers: [{ image: x }] } } }\n`,
    ]).units[0]?.maxReplicas;
  const service = (n: string) => `run.googleapis.com/maxScale: "${n}"`;
  const revision = (n: string) => `autoscaling.knative.dev/maxScale: "${n}"`;
  expect(most(service("3"), "")).toBe(3);
  expect(most(service("3"), revision("7"))).toBe(3);
  expect(most(service("9"), revision("7"))).toBe(7);
  expect(most("", "")).toBe(100);
  expect(most(service("900"), "")).toBe(100);
  expect(most("", revision("900"))).toBe(900);
});

/** What each option of an operator command becomes in the call of the application (#1626): the table `option-reach.test.ts` runs. */
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One option: the words after its flag, and the `key=value` (or `call=<method>`) the application must then see. */
interface Reached {
  readonly given: readonly string[];
  readonly pair: string;
  /** The words that go before it where the command's own (`base`) contradict it. */
  readonly instead?: readonly string[];
}

export interface Reach {
  /** What the command cannot be called without. */
  readonly base: readonly string[];
  readonly reaches: Readonly<Record<string, Reached>>;
  /** The options that end in the CLI, each with what it does there. */
  readonly stays: Readonly<Record<string, string>>;
}

const text = (given: string, field: string, instead?: readonly string[]): Reached => ({
  given: [given],
  pair: `${field}=${given}`,
  ...(instead === undefined ? {} : { instead }),
});
const flag = (pair: string, instead?: readonly string[]): Reached => ({
  given: [],
  pair,
  ...(instead === undefined ? {} : { instead }),
});

const PROFILE = { profile: text("ci", "profile") };
const TENANT = { tenant: text("acme", "tenantId") };
const SCOPE = { ...TENANT, "all-tenants": flag("allTenants=true") };
const PAGE = { limit: text("7", "limit"), cursor: text("c-1", "cursor") };
const EPHEMERAL = { ephemeral: "keeps the CLI's own state file out of the call" };
const CONSENT = { yes: "the consent the CLI asks for" };

const SELECTION = {
  execution: text("e-1", "executionId"),
  thread: text("t-1", "threadId"),
  reason: text("required-input-missing", "reason"),
  build: text("b-1", "heldByBuildId"),
  ...SCOPE,
  ...PROFILE,
};
const HELD_CHANGE: Reach = {
  base: ["--yes"],
  reaches: {
    ...SELECTION,
    limit: PAGE.limit,
    note: text("wrong build", "operatorReason"),
    actor: text("sre", "id"),
    org: text("ops", "orgId", ["--yes", "--actor", "sre"]),
    "dry-run": flag("dryRun=true"),
  },
  stays: CONSENT,
};

export const HOLDS: Readonly<Record<string, Reach>> = {
  "holds list": { base: [], reaches: { ...SELECTION, ...PAGE }, stays: {} },
  "holds lift": HELD_CHANGE,
  "holds cancel": HELD_CHANGE,
};

/** A schedule is looked up in the tenant before anything is asked: `schedules.test.ts` and `remote-schedules.test.ts` hold it. */
const IN_ITS_TENANT = {
  ...CONSENT,
  tenant: "picks the schedule out of the application's",
  "dry-run": "asks for the list alone",
};
const scheduleChange = (reaches: Reach["reaches"]): Reach => ({
  base: ["s-1", "--yes"],
  reaches: {
    ...reaches,
    ...PROFILE,
    actor: text("sre", "id"),
    org: text("ops", "orgId", ["s-1", "--yes", "--actor", "sre"]),
  },
  stays: IN_ITS_TENANT,
});

export const SCHEDULES: Readonly<Record<string, Reach>> = {
  "schedules list": {
    base: [],
    reaches: PROFILE,
    stays: {
      tenant: IN_ITS_TENANT.tenant,
      "all-tenants": "leaves the application's list as it is",
    },
  },
  "schedules pause": scheduleChange({ reason: text("stock take", "reason") }),
  "schedules resume": scheduleChange({ "catch-up": flag("catchUp=true") }),
  "schedules trigger": scheduleChange({ "idempotency-key": text("january", "idempotencyKey") }),
};

/** Who answers a pause: its owner, or an actor of its channel. */
const answeredBy = (base: readonly string[]) => ({
  owner: text("u-1", "ownerId"),
  "answered-by": text("sre", "id"),
  org: text("ops", "orgId", [...base, "--answered-by", "sre"]),
  "any-assignee": flag("anyAssignee=true", [...base, "--answered-by", "sre"]),
  ...TENANT,
  ...PROFILE,
});
const REASSIGN = ["p-1", "--yes", "--target", "desk"];
const DEADLINE = ["p-1", "--yes", "--timeout", "2h"];

export const PAUSES: Readonly<Record<string, Reach>> = {
  "pauses list": {
    base: [],
    reaches: {
      status: text("resolved", "status"),
      target: text("desk", "target"),
      channel: text("mail", "channel"),
      assignee: text("emp-7", "assignee"),
      "external-ref": text("r-1", "externalRef"),
      "expiring-before": text("2026-12-24T00:00:00Z", "expiringBefore"),
      "include-pause-ids": flag("includePauseIds=true"),
      ...SCOPE,
      ...PAGE,
      ...PROFILE,
    },
    stays: EPHEMERAL,
  },
  "pauses answer": {
    base: ["p-1", "--reply", "yes please"],
    reaches: {
      reply: text("yes please", "reply"),
      decision: { given: ['{"sum":42}'], pair: "sum=42", instead: ["p-1"] },
      ...answeredBy(["p-1", "--reply", "yes please"]),
    },
    stays: EPHEMERAL,
  },
  "pauses reassign": {
    base: REASSIGN,
    reaches: {
      target: text("desk", "target"),
      channel: text("mail", "channel"),
      assignee: text("emp-7", "assignees"),
      "assignee-group": text("C-1", "group"),
      "any-org": flag("anyOrg=true"),
      timeout: { given: ["2h"], pair: "timeout=7200000" },
      reason: text("on leave", "reason"),
      "dry-run": flag("call=listPauses"),
      ...answeredBy(REASSIGN),
    },
    stays: {
      ...EPHEMERAL,
      ...CONSENT,
      release: "an empty list of assignees: `pauses-verbs.test.ts` holds it",
    },
  },
  "pauses timeout": {
    base: DEADLINE,
    reaches: {
      timeout: { given: ["2h"], pair: "timeout=7200000" },
      clear: flag("timeout=none", ["p-1", "--yes"]),
      reason: text("on leave", "reason"),
      "dry-run": flag("call=listPauses"),
      ...answeredBy(DEADLINE),
    },
    stays: { ...EPHEMERAL, ...CONSENT },
  },
};

const BY = {
  owner: text("u-1", "ownerId"),
  reason: text("runaway", "reason"),
  ...TENANT,
  ...PROFILE,
};
const operator = (base: readonly string[]) => ({
  actor: text("sre", "id"),
  org: text("ops", "orgId", [...base, "--actor", "sre"]),
  "any-owner": flag("anyOwner=true", [...base, "--actor", "sre"]),
});
const MODE = { mode: text("immediate", "mode") };
const INTERRUPT = ["t-1", "--yes"];
const DRY = { "dry-run": flag("call=getStatusHistory") };

export const THREADS: Readonly<Record<string, Reach>> = {
  "threads cancel": {
    base: INTERRUPT,
    reaches: { ...BY, ...operator(INTERRUPT), ...DRY },
    stays: { ...EPHEMERAL, ...CONSENT },
  },
  "threads stop": {
    base: INTERRUPT,
    reaches: { ...BY, ...operator(INTERRUPT), ...MODE, ...DRY },
    stays: { ...EPHEMERAL, ...CONSENT },
  },
  "threads pause": {
    base: ["t-1"],
    reaches: { ...BY, ...operator(["t-1"]), ...MODE },
    stays: EPHEMERAL,
  },
  "threads unpause": {
    base: ["t-1"],
    reaches: { ...BY, ...operator(["t-1"]) },
    stays: EPHEMERAL,
  },
  "threads history": { base: ["t-1"], reaches: { ...TENANT, ...PROFILE }, stays: EPHEMERAL },
};

const TREE: Reach = { base: ["e-1"], reaches: { ...TENANT, ...PROFILE }, stays: EPHEMERAL };
const EXPORT = ["--tenant", "acme", "--out", "records.jsonl"];
const FORK_BASE = ["e-1", "--from-step", "writer-agent"];
const PROMPT_FILE = join(tmpdir(), "agboss-option-reach-prompt.txt");
writeFileSync(PROMPT_FILE, "from file", "utf8");
const mock = (name: string): Reach["reaches"] => ({
  [`mock-${name}`]: { given: [`${name}-k={"ok":true}`], pair: "ok=true" },
});

export const EXECUTIONS: Readonly<Record<string, Reach>> = {
  "executions list": {
    base: [],
    reaches: {
      workflow: text("w", "workflow"),
      status: text("paused", "status"),
      "started-after": text("2026-12-01", "startedAfter"),
      "started-before": text("2026-12-02", "startedBefore"),
      ...SCOPE,
      ...PAGE,
      ...PROFILE,
    },
    stays: { ...EPHEMERAL, full: "the whole records in the result instead of the compact ones" },
  },
  "executions get": { ...TREE, stays: { ...EPHEMERAL, output: "the file the record goes to" } },
  "executions audit": TREE,
  "executions outbound": TREE,
  "executions watch": {
    base: ["e-1"],
    reaches: {
      after: text("4", "afterSequence"),
      "no-follow": flag("follow=false"),
      ...TENANT,
      ...PROFILE,
    },
    stays: {},
  },
  "executions pending-outbound": {
    base: [],
    reaches: { limit: PAGE.limit, after: text("k-1", "after"), ...TENANT, ...PROFILE },
    stays: EPHEMERAL,
  },
  "executions feedback": {
    base: ["e-1", "--score", "1", "--kind", "thumbs"],
    reaches: {
      score: text("1", "score"),
      kind: text("thumbs", "kind"),
      comment: text("clean", "comment"),
      tag: text("t", "tags"),
      outcome: text("kept", "outcome"),
      ...TENANT,
      ...PROFILE,
    },
    stays: EPHEMERAL,
  },
  "executions settle-outbound": {
    base: ["k-1", "--outcome", "executed", "--reason", "booked", "--actor", "ada", "--yes"],
    reaches: {
      outcome: text("executed", "outcome"),
      reason: text("booked", "reason"),
      result: { given: ['{"ref":"b-7"}'], pair: "ref=b-7" },
      actor: text("ada", "id"),
      org: text("ops", "orgId"),
      ...TENANT,
      ...PROFILE,
    },
    stays: { ...EPHEMERAL, ...CONSENT },
  },
  "executions export": {
    base: EXPORT,
    reaches: {
      tenant: text("acme", "tenantId"),
      "all-tenants": flag("tenantId=undefined", ["--out", "records.jsonl"]),
      since: { given: ["2026-12-01"], pair: "from=2026-12-01T00:00:00.000Z" },
      until: { given: ["2026-12-02"], pair: "to=2026-12-02T00:00:00.000Z" },
      "include-running": flag("includeRunning=true"),
      ...PROFILE,
    },
    stays: { out: "the file the records go to" },
  },
  "executions stats": {
    base: ["--tenant", "acme"],
    reaches: {
      tenant: text("acme", "tenantId"),
      "all-tenants": flag("tenantId=undefined", []),
      window: { given: ["2d"], pair: "windowMs=172800000" },
      "max-samples": text("9", "maxSamples"),
      build: text("b-1", "build"),
      ...PROFILE,
    },
    stays: { output: "the file the figures go to" },
  },
  "executions fork": {
    base: FORK_BASE,
    reaches: {
      "from-step": text("writer-agent", "fromStep"),
      prompt: { given: ["writer-agent=hello"], pair: "writer-agent=hello" },
      "prompt-file": { given: [`writer-agent=${PROMPT_FILE}`], pair: "writer-agent=from file" },
      model: { given: ["writer-agent=openai:gpt-4o"], pair: "writer-agent=openai:gpt-4o" },
      ...mock("tool"),
      ...mock("action"),
      ...mock("a2a"),
      ...mock("mcp"),
      "replay-reads": flag("boundaryMode=replay-then-live"),
      "freeze-boundaries": flag("boundaryMode=frozen"),
      "auto-approve": flag("pausePolicy=auto-approve"),
      "strict-dry-run": flag("onUnstubbedWrite=fail"),
      "live-effects": flag("dryRun=false", [...FORK_BASE, "--ack-effects", "none"]),
      "confirm-surrogate-live": flag("allowSurrogateLiveEffects=true", [
        ...FORK_BASE,
        "--live-effects",
        "--ack-effects",
        "none",
      ]),
      "surrogate-pii": flag("surrogatePii=true"),
      "ack-effects": {
        given: ["a-1"],
        pair: "acknowledgeNonIdempotentEffects=a-1",
        instead: [...FORK_BASE, "--live-effects"],
      },
      "max-spend": { given: ["0.5"], pair: "maxSpendUsd=0.5" },
      "max-tokens": text("100", "maxTokens"),
      tenant: text("acme", "tenantId"),
      execution: { given: ['{"requestId":"r-1"}'], pair: "requestId=r-1" },
      owner: text("u-1", "ownerId"),
      actor: text("sre", "id"),
      org: text("ops", "orgId", [...FORK_BASE, "--actor", "sre"]),
      "any-owner": flag("anyOwner=true", [...FORK_BASE, "--actor", "sre"]),
      ...PROFILE,
    },
    stays: {
      ...EPHEMERAL,
      records:
        "reads the export file before calling the application: executions-fork.test.ts holds it",
      report: "the file the result goes to",
    },
  },
};

const erasure = (base: readonly string[], reaches: Reach["reaches"]): Reach => ({
  base: [...base, "--yes"],
  reaches: { ...reaches, ...TENANT, ...PROFILE, "dry-run": flag("dryRun=true") },
  stays: { ...CONSENT, confirm: "the consent, by the selector's own words" },
});
const DATA = {
  "provenance-manifest-out": {
    given: [join(tmpdir(), "manifest.jsonl")],
    pair: "provenanceManifest=function",
  },
  "abandon-undo": flag("abandonUndo=true"),
  "undo-drain-timeout": { given: ["5"], pair: "undoDrainTimeout=5000" },
};

export const ERASE: Readonly<Record<string, Reach>> = {
  "erase tenant": erasure(["--tenant", "acme"], DATA),
  "erase owner": erasure(["--owner", "u-1"], { owner: text("u-1", "ownerId"), ...DATA }),
  "erase thread": erasure(["--thread", "t-1"], { thread: text("t-1", "threadId"), ...DATA }),
  "erase actor": erasure(["--actor", "emp-7"], {
    actor: text("emp-7", "actorId"),
    "anonymise-org-id": flag("anonymiseOrgId=true"),
    "reassign-open-pauses-to": text("emp-8", "reassignOpenPausesTo"),
  }),
  "erase status": { base: ["job-1"], reaches: PROFILE, stays: {} },
  "erase cancel": {
    base: ["job-1", "--yes"],
    reaches: PROFILE,
    stays: { ...CONSENT, "dry-run": "the request is only read: `erase.test.ts` holds it" },
  },
};

const STEER = ["t-1", "be brief", "--actor", "sre"];

export const REST: Readonly<Record<string, Reach>> = {
  "snapshots export": { base: [], reaches: PROFILE, stays: {} },
  "snapshots activate": {
    base: ["--build", "b-1", "--yes"],
    reaches: { build: text("b-1", "buildId"), "dry-run": flag("dryRun=true"), ...PROFILE },
    stays: CONSENT,
  },
  steer: {
    base: STEER,
    reaches: {
      actor: text("sre", "id"),
      org: text("ops", "orgId"),
      agent: text("writer", "agent"),
      owner: text("u-1", "ownerId"),
      unpause: flag("unpause=true"),
      ...TENANT,
      ...PROFILE,
    },
    stays: {},
  },
};

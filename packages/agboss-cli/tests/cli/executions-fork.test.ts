/**
 * #1621 AC3 — `agboss executions fork`: a dry run unless `--live-effects`, refused with the list of what it could do again
 * until `--ack-effects` names exactly that; the thread's owner checked whatever the record says; the exit codes of its refusals;
 * and no masked value of the source in the output, the errors or the report. Against a real store and a model server.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  chunk,
  plainOf,
  sseEvents,
  sseServer,
  streamOf,
} from "../../../agboss/tests/models/streaming/sse-server.js";
import { filed } from "../fixtures/cli/fork-desk.application.js";
import { agboss, envelope, fixture, type AgbossCall } from "./agboss.js";

const CWD = mkdtempSync(join(tmpdir(), "agboss-1621-fork-"));
const EMAIL = "ann.smith@example.com";
const HOLDER = "Ann Margaret Smith";
const TICKET = { note: `the parcel is late, write to ${EMAIL}`, holder: HOLDER };
const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 };
const ANSWER = "It is on its way.";

let server: Awaited<ReturnType<typeof sseServer>>;
let source = "";
let owned = "";
let plain = "";
let plainPaused = "";
let paused = "";

interface ForkResult {
  readonly executionId: string;
  readonly status: string;
  readonly output?: { readonly text: string };
  readonly fork: Record<string, unknown>;
  readonly simulation?: {
    readonly dryRun: true;
    readonly effects: readonly Record<string, unknown>[];
  };
}

const call = (argv: readonly string[]): Promise<AgbossCall> =>
  agboss([...argv, "--application", fixture("cli/fork-desk.application.ts"), "--json"], CWD, {
    AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "fork-test-idempotency-secret-0123456789",
    AGBOSS_FORK_TEST_PII: "fork-test-pii-secret-0123456789-0123456789",
    OPENROUTER_API_KEY: "key",
    OPENROUTER_BASE_URL: `${server.url}/v1`,
  });
const fork = (executionId: string, ...rest: readonly string[]): Promise<AgbossCall> =>
  call(["executions", "fork", executionId, ...rest]);
const resultOf = (one: AgbossCall): ForkResult => {
  expect(one.code, one.stderr + one.stdout).toBe(0);
  return envelope(one).result as ForkResult;
};
const errorOf = (one: AgbossCall) => ({
  exit: one.code,
  ...(envelope(one).error as { readonly code: string; readonly message: string }),
});

/** Runs a ticket as a user does; its execution id. */
async function ran(start: string, ...rest: readonly string[]): Promise<string> {
  return ranOn(TICKET, start, ...rest);
}
async function ranOn(ticket: object, start: string, ...rest: readonly string[]): Promise<string> {
  const input = JSON.stringify(ticket);
  const one = await call(["run", "--start", start, "--input", input, ...rest]);
  expect(one.code, one.stderr + one.stdout).toBe(0);
  return (envelope(one).result as { readonly executionId: string }).executionId;
}

beforeAll(async () => {
  server = await sseServer([streamOf([ANSWER], USAGE)], plainOf(ANSWER, USAGE));
  source = await ran("ticket-workflow-start");
  owned = await ran("ticket-workflow-start", "--owner", "ann");
  paused = await ran("guarded-workflow-start");
  // nothing a mask hides: a live fork needs the real values
  plain = await ranOn({ note: "ring twice" }, "ticket-workflow-start");
  plainPaused = await ranOn({ note: "ring twice" }, "guarded-workflow-start");
});

afterAll(async () => {
  await server.close();
  rmSync(CWD, { recursive: true, force: true });
});

const listed = async (): Promise<readonly unknown[]> =>
  (
    envelope(await call(["executions", "list", "--tenant", "default"])).result as {
      readonly items: readonly unknown[];
    }
  ).items;

describe("AC3: a dry run", () => {
  it("runs from the step with another prompt, files nothing and keeps nothing", async () => {
    const before = { filed: filed.length, kept: await listed() };
    const asked = server.requests.length;

    const one = await fork(
      source,
      ...["--from-step", "file-ticket-action", "--prompt", "writer-agent=Answer in one word."],
      ...["--mock-action", 'file-ticket-action={"number":"T-0"}'],
    );

    const result = resultOf(one);
    expect(result).toMatchObject({
      status: "finished",
      output: { text: "It is on its way." },
      fork: {
        sourceExecutionId: source,
        appliedOverrides: { prompts: ["writer-agent"], mocks: ["actions.file-ticket-action"] },
      },
    });
    expect(result.executionId).not.toBe(source);
    expect(result.simulation?.effects).toHaveLength(1);
    expect(one.stderr).toContain(`fork of ${source} (finished, `);
    expect(one.stderr).toContain("; dry run");
    expect(result.simulation?.dryRun).toBe(true);
    expect(JSON.stringify(server.requests.slice(asked).map((request) => request.body))).toContain(
      "Answer in one word.",
    );
    expect(filed).toHaveLength(before.filed);
    expect(await listed()).toEqual(before.kept);
  });

  it("goes on from a paused execution, whose pause is left open and gets no other beside it", async () => {
    const open = async (): Promise<unknown> =>
      (envelope(await call(["pauses", "list", "--tenant", "default"])).result as { items: unknown })
        .items;
    const before = await open();
    const one = await fork(paused, "--from-step", "consent-external-task");

    expect(resultOf(one)).toMatchObject({ status: "paused", fork: { sourceStatus: "paused" } });
    expect(await open()).toEqual(before);
  });

  it("writes the result to --report too", async () => {
    const one = await fork(source, "--from-step", "writer-agent", "--report", "out/fork.json");

    expect(envelope(one)).toMatchObject({ created: ["out/fork.json"] });
    expect(one.stderr).toContain("report: out/fork.json");
    expect(JSON.parse(readFileSync(join(CWD, "out/fork.json"), "utf8"))).toEqual(resultOf(one));
  });
});

describe("AC3: a live fork", () => {
  const FROM = ["--from-step", "file-ticket-action", "--live-effects"] as const;
  const ACK = ["--ack-effects", "file-ticket-action"] as const;
  const state = () => ({ filed: filed.length, asked: server.requests.length });

  it("is refused until its effects are named, with the list of them and what the source did; nothing is run", async () => {
    const before = state();

    const one = await fork(plain, ...FROM);

    expect(errorOf(one)).toMatchObject({ exit: 2, code: "fork.unacknowledged-effects" });
    expect(errorOf(one).message).toContain("; file-ticket-action  action, at-least-once; ");
    expect(errorOf(one).message).toContain(
      "; file-ticket-action:1  action file-ticket-action  MAY BE DONE AGAIN; nothing was run",
    );
    expect(errorOf(one).message).not.toContain(";   ");
    expect(JSON.stringify(envelope(one).error)).toContain("--ack-effects file-ticket-action");
    expect(envelope(one).error).toMatchObject({
      details: {
        effects: [{ id: "file-ticket-action" }],
        sourceEffects: [{ component: "file-ticket-action" }],
      },
    });
    expect(state()).toEqual(before);
  });

  it("whose list is not exactly theirs is refused, naming the difference", async () => {
    const before = state();

    const other = await fork(plain, ...FROM, "--ack-effects", "file-ticket-action,ship-action");
    const none = await fork(plain, ...FROM, "--ack-effects", "none");

    expect(errorOf(other)).toMatchObject({ exit: 2, code: "fork.unacknowledged-effects" });
    expect(errorOf(other).message).toContain("unknown: ship-action");
    expect(errorOf(none).message).toContain("effects: file-ticket-action");
    expect(state()).toEqual(before);
  });

  it("with its effects named says so first, files the ticket again, is kept as a replay and leaves its audit row", async () => {
    const before = filed.length;

    const one = await fork(plain, ...FROM, ...ACK, "--actor", "op-1");
    const result = resultOf(one);
    const kept = await call(["executions", "get", result.executionId, "--tenant", "default"]);
    const audit = await call(["executions", "audit", plain, "--tenant", "default"]);

    expect(one.stderr).toContain("; LIVE");
    expect(one.stderr).toContain("MAY BE DONE AGAIN");
    expect(filed).toHaveLength(before + 1);
    expect(filed.at(-1)).toBe("ring twice");
    expect(JSON.stringify(envelope(kept).result)).toContain(plain);
    const row = JSON.stringify(envelope(audit).result);
    for (const said of ['"forked"', result.executionId, '"actor":{"id":"anon:', '"live"'])
      expect(row).toContain(said);
    expect(row).not.toContain("op-1");
  });

  it("that reaches no effect still wants that said: --ack-effects none", async () => {
    const step = ["--from-step", "consent-external-task", "--live-effects"] as const;
    const refused = await fork(plainPaused, ...step);
    const one = await fork(plainPaused, ...step, "--ack-effects", "none");

    expect(errorOf(refused)).toMatchObject({ exit: 2, code: "fork.unacknowledged-effects" });
    expect(JSON.stringify(envelope(refused).error)).toContain("--ack-effects none");
    expect(resultOf(one)).toMatchObject({
      status: "paused",
      fork: { sourceKind: "live-checkpoint" },
    });
    expect(one.stderr + one.stdout).toContain(
      "it waits for an answer: agboss pauses list shows its pauses",
    );
  });

  it("on masked values, a paused execution's too, is refused without --confirm-surrogate-live and runs with it", async () => {
    const before = state();

    for (const [id, step] of [
      [source, "file-ticket-action"],
      [paused, "consent-external-task"],
    ] as const) {
      const one = await fork(id, "--from-step", step, "--live-effects");
      expect(errorOf(one)).toMatchObject({ exit: 2, code: "fork.surrogate-live-refused" });
      expect(errorOf(one).message).toContain("fields: ");
      expect(one.stdout + one.stderr).not.toContain(EMAIL);
    }
    const explicit = await fork(
      paused,
      "--from-step",
      "consent-external-task",
      "--live-effects",
      "--surrogate-pii",
    );
    expect(errorOf(explicit)).toMatchObject({ exit: 2, code: "fork.surrogate-live-refused" });
    expect(state()).toEqual(before);

    const confirmed = await fork(
      source,
      "--from-step",
      "file-ticket-action",
      "--live-effects",
      "--confirm-surrogate-live",
      "--ack-effects",
      "file-ticket-action",
    );
    expect(resultOf(confirmed).fork).toMatchObject({
      sourceExecutionId: source,
      isSurrogated: true,
    });
    expect(filed).toHaveLength(before.filed + 1);
    expect(filed.at(-1)).not.toContain(EMAIL);
  });

  it("refuses --confirm-surrogate-live without --live-effects", async () => {
    expect(
      errorOf(await fork(source, "--from-step", "writer-agent", "--confirm-surrogate-live")),
    ).toMatchObject({ exit: 2, code: "usage.option-conflict" });
  });

  it("exits 8 (eval.budget-exceeded) when --max-tokens stops the fork", async () => {
    const toolCallScript = {
      steps: [
        sseEvents(
          chunk({
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "tc-1",
                type: "function",
                function: {
                  name: "answer-fork-filed-dto",
                  arguments: JSON.stringify({ number: "D-1" }),
                },
              },
            ],
          }),
          {
            ...chunk({}),
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
          { id: "c", model: "m", provider: "Acme", choices: [], usage: USAGE },
          "[DONE]",
        ),
      ],
    };
    const draftServer = await sseServer([toolCallScript, streamOf([ANSWER], USAGE)], {
      id: "c",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "tc-1",
                type: "function",
                function: {
                  name: "answer-fork-filed-dto",
                  arguments: JSON.stringify({ number: "D-1" }),
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: USAGE,
    });
    try {
      const callDraft = (argv: readonly string[]) =>
        agboss([...argv, "--application", fixture("cli/fork-desk.application.ts"), "--json"], CWD, {
          AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
          AGBOSS_SQLITE_TEST_IDEMPOTENCY: "fork-test-idempotency-secret-0123456789",
          AGBOSS_FORK_TEST_PII: "fork-test-pii-secret-0123456789-0123456789",
          OPENROUTER_API_KEY: "key",
          OPENROUTER_BASE_URL: `${draftServer.url}/v1`,
        });
      const started = await callDraft([
        "run",
        "--start",
        "budget-workflow-start",
        "--input",
        JSON.stringify({ note: "draft twice" }),
      ]);
      expect(started.code, started.stderr + started.stdout).toBe(0);
      const twoStep = (envelope(started).result as { readonly executionId: string }).executionId;
      const one = await callDraft([
        "executions",
        "fork",
        twoStep,
        "--from-step",
        "first-draft-agent",
        "--max-tokens",
        "1",
      ]);

      expect(errorOf(one)).toMatchObject({ exit: 8, code: "eval.budget-exceeded" });
    } finally {
      await draftServer.close();
    }
  });

  it("accepts --surrogate-pii on a dry-run fork of a paused execution", async () => {
    const one = await fork(paused, "--from-step", "consent-external-task", "--surrogate-pii");

    expect(resultOf(one).fork).toMatchObject({
      sourceStatus: "paused",
      isSurrogated: true,
    });
  });

  it.each([
    [["--replay-reads"]],
    [["--freeze-boundaries"]],
    [["--auto-approve"]],
    [["--strict-dry-run"]],
    [["--mock-tool", "a={}"]],
    [["--prompt", "writer-agent=Answer."]],
    [["--prompt-file", "writer-agent=p.md"]],
    [["--model", "writer-agent=m"]],
  ])("refuses %j, a dry run's own", async (flags) => {
    expect(errorOf(await fork(plain, ...FROM, ...ACK, ...flags))).toMatchObject({
      exit: 2,
      code: "usage.option-conflict",
    });
  });
});

describe("AC3: whose execution it is", () => {
  const FROM = ["--from-step", "writer-agent"] as const;

  it("another owner's is refused before any call; its owner's and an audited operator's run", async () => {
    const asked = server.requests.length;
    const nobody = await fork(owned, ...FROM);
    const other = await fork(owned, ...FROM, "--owner", "bob");
    expect(server.requests).toHaveLength(asked);
    const own = await fork(owned, ...FROM, "--owner", "ann");
    const operator = await fork(owned, ...FROM, "--actor", "op-1", "--any-owner");

    for (const one of [nobody, other])
      expect(errorOf(one)).toMatchObject({ exit: 3, code: "records.not-found" });
    expect(nobody.stdout + nobody.stderr).not.toContain('"ann"');
    expect(resultOf(own).status).toBe("finished");
    expect(resultOf(operator).status).toBe("finished");
  });

  it("another tenant's is not found, and --any-owner needs a named operator", async () => {
    const other = await fork(source, ...FROM, "--tenant", "globex");
    const nameless = await fork(owned, ...FROM, "--any-owner");

    expect(errorOf(other)).toMatchObject({ exit: 3, code: "records.not-found" });
    expect(errorOf(nameless)).toMatchObject({ exit: 2, code: "usage.option-value" });
  });
});

describe("AC3: --records", () => {
  const FROM = ["--from-step", "writer-agent", "--records", "kept.jsonl"] as const;

  it("forks an export offline, and refuses one that is not in it, is there twice, or has no file", async () => {
    await call(["executions", "export", "--tenant", "default", "--out", "kept.jsonl"]);
    const text = readFileSync(join(CWD, "kept.jsonl"), "utf8");
    writeFileSync(join(CWD, "twice.jsonl"), text + text);

    const one = await fork(source, ...FROM, "--freeze-boundaries");
    const absent = await fork("no-such-execution", ...FROM);
    const twice = await fork(source, "--from-step", "writer-agent", "--records", "twice.jsonl");
    const none = await fork(source, "--from-step", "writer-agent", "--records", "none.jsonl");

    expect(resultOf(one)).toMatchObject({ status: "finished", fork: { boundaryMode: "frozen" } });
    expect(errorOf(absent)).toMatchObject({ exit: 3, code: "records.not-found" });
    expect(errorOf(twice)).toMatchObject({ exit: 2, code: "records.ambiguous-execution" });
    expect(errorOf(none)).toMatchObject({ exit: 2, code: "input.file-not-found" });
  });
});

describe("AC3: an export of an execution the application no longer keeps", () => {
  it("forks live under the application's seal only; changed, it is a dry run's", async () => {
    const gone = await ranOn({ note: "call back" }, "ticket-workflow-start");
    await call(["executions", "export", "--tenant", "default", "--out", "gone.jsonl"]);
    const text = readFileSync(join(CWD, "gone.jsonl"), "utf8");
    writeFileSync(join(CWD, "edited.jsonl"), text.replaceAll("call back", "pay me"));
    const store = new DatabaseSync(join(CWD, "app.db"));
    store.prepare("DELETE FROM execution_history WHERE execution_id = ?").run(gone);
    store.close();
    const from = ["--from-step", "file-ticket-action"] as const;
    const live = [...from, "--live-effects", "--ack-effects", "file-ticket-action"] as const;
    const before = filed.length;

    const edited = await fork(gone, ...live, "--records", "edited.jsonl");
    const dry = await fork(gone, ...from, "--records", "edited.jsonl");
    expect(filed).toHaveLength(before);
    const sealed = await fork(gone, ...live, "--records", "gone.jsonl");

    expect(errorOf(edited)).toMatchObject({ exit: 2, code: "fork.untrusted-source" });
    expect(resultOf(dry).fork).toMatchObject({ sourceKind: "exported-record", isVouched: false });
    expect(resultOf(sealed).fork).toMatchObject({ sourceKind: "exported-record", isVouched: true });
    expect(filed.slice(before)).toEqual(["call back"]);
  });
});

describe("AC3: what is refused", () => {
  it.each([
    [["--from-step", "no-such-step"], 2, "fork.unknown-step"],
    [
      ["--from-step", "writer-agent", "--model", "nobody-agent=m"],
      2,
      "fork.unknown-override-target",
    ],
    [
      ["--from-step", "writer-agent", "--mock-tool", "no-tool={}"],
      2,
      "fork.unknown-override-target",
    ],
    [
      ["--from-step", "writer-agent", "--prompt", "writer-agent={{input}}"],
      2,
      "fork.prompt-invalid",
    ],
    [
      ["--from-step", "file-ticket-action", "--mock-action", 'file-ticket-action={"no":1}'],
      2,
      "fork.simulation-refused",
    ],
    [["--from-step", "file-ticket-action", "--strict-dry-run"], 2, "fork.simulation-refused"],
    [
      ["--from-step", "writer-agent", "--replay-reads", "--freeze-boundaries"],
      2,
      "usage.option-conflict",
    ],
    [["--from-step", "writer-agent", "--ack-effects", "none"], 2, "usage.option-conflict"],
    [["--from-step", "writer-agent", "--prompt", "writer-agent"], 2, "usage.option-value"],
    [
      ["--from-step", "writer-agent", "--prompt", "writer-agent=a", "--prompt", "writer-agent=b"],
      2,
      "usage.option-conflict",
    ],
    [
      ["--from-step", "writer-agent", "--prompt-file", "writer-agent=no.md"],
      2,
      "input.file-not-found",
    ],
    [
      ["--from-step", "writer-agent", "--live-effects", "--ack-effects", "a,,b"],
      2,
      "usage.option-value",
    ],
    [
      ["--from-step", "writer-agent", "--live-effects", "--ack-effects", "a", "--ack-effects", "a"],
      2,
      "usage.option-conflict",
    ],
    [
      ["--from-step", "writer-agent", "--live-effects", "--ack-effects", "a,none"],
      2,
      "usage.option-conflict",
    ],
    [["--from-step", "writer-agent", "--execution", "[1]"], 2, "usage.option-value"],
    [["--from-step", "writer-agent", "--max-spend", "0"], 2, "usage.option-value"],
    [["--from-step", "writer-agent", "--max-tokens", "1.5"], 2, "usage.option-value"],
    [[], 2, "usage.missing-option"],
  ] as const)("%j is exit %d, %s", async (flags, exit, code) => {
    expect(errorOf(await fork(source, ...flags))).toMatchObject({ exit, code });
  });
});

describe("personal data", () => {
  it("no value the source keeps masked is in the output, an error or the report", async () => {
    const calls = [
      await fork(source, "--from-step", "file-ticket-action", "--report", "pii.json"),
      await fork(paused, "--from-step", "consent-external-task", "--auto-approve"),
      await fork(source, "--from-step", "file-ticket-action", "--live-effects"),
      await fork(paused, "--from-step", "closer-agent"),
      await fork(owned, "--from-step", "writer-agent"),
    ];

    expect(existsSync(join(CWD, "pii.json"))).toBe(true);
    const said = [
      ...calls.map((one) => one.stdout + one.stderr),
      readFileSync(join(CWD, "pii.json"), "utf8"),
    ].join("\n");
    expect(said).not.toContain(EMAIL);
    expect(said).not.toContain(HOLDER);
  });
});

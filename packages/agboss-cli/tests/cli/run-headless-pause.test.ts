/**
 * #998 PR 2 AC2, Decisions 53, 112 & 147:
 * 1. Non-TTY / headless safety (`exit 2`, `usage.tty-required`) on `create` without `--yes`, `chat`
 *    without TTY or with `--json` (while interactive TTY `chat` exits 0 cleanly on stdin EOF), and
 *    `eval ui`, `studio`, `dev`, `hub ui` without `--headless`.
 * 2. `.agboss/cli.sqlite` zero-config persistence across CLI invocations for default in-memory apps,
 *    `--ephemeral` override, zero collision with an app's own `@DatabaseStorage`, and symlink refusal.
 * 3. `--tenant <id|json>`, `--execution <json>`, `--owner <ownerId>` on `run` and `chat`, plus
 *    fail-closed validation and key-text sanitization (never echoing control/surrogate characters).
 * 4. Headless / `--json` / `--non-interactive` `agboss run` returning `exit 0` with structured
 *    `paused` output (including local channel pause IDs while library `createApp` preserves channel
 *    pause ID secrecy) and resuming via `agboss run --pause <pauseId> (--decision <json> | --reply <text>)`
 *    with `--answered-by <actor>` or `--owner <ownerId>` without requiring `--start`.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, ExecutionStatus } from "@agboss/core";
import {
  DelegateLimitWorkflowStart,
  HeadlessPauseApplication,
} from "../fixtures/cli/headless-pause/headless-pause.workflow.js";
import { REFUNDS_ARTIFACT } from "../eval-html/artifacts.js";
import { hubFolder } from "../hub/hub-files.js";
import { agboss, envelope, fixture } from "./agboss.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const HEADLESS_APP = fixture("cli/headless-pause/headless-pause.workflow.ts");
const CONTEXT_APP = fixture("cli/headless-pause/context-pause.workflow.ts");
const OWN_STORAGE_APP = fixture("cli/headless-pause/own-storage.workflow.ts");
const SINGLE_START_APP = fixture("test-workflow/test.workflow.ts");

const folders: string[] = [];
function tempProject(prefix = "agboss-998-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface PausedItem {
  readonly pauseId: string;
  readonly kind: string;
  readonly respondent: string;
  readonly step: string;
  readonly target: string;
  readonly channel?: string;
  readonly input: unknown;
  readonly assignees?: readonly string[];
  readonly externalRef?: string;
  readonly resumeCommand?: string;
}

interface PausedResult {
  readonly status: string;
  readonly thread: string;
  readonly executionId: string;
  readonly tenantId: string;
  readonly pending: readonly PausedItem[];
}

describe("#998 PR 2 AC2: non-TTY fail-fast guards (exit 2, usage.tty-required)", () => {
  it("agboss create <name> without --yes fails fast in non-TTY and under --json", async () => {
    const cwd = tempProject();
    const nonTty = await agboss(["create", "demo", "--skip-install"], cwd, {}, false);
    const jsonTty = await agboss(["create", "demo", "--skip-install", "--json"], cwd, {}, true);

    expect(nonTty.code).toBe(2);
    expect(nonTty.stderr).toContain("--yes");
    expect(existsSync(join(cwd, "demo"))).toBe(false);

    expect(jsonTty.code).toBe(2);
    expect(envelope(jsonTty)).toMatchObject({
      ok: false,
      error: {
        code: "usage.tty-required",
        exitCode: 2,
        nextCommand: expect.stringContaining("--yes") as string,
      },
    });
  });

  it("agboss chat fails fast without a TTY or with --json, directing scripts to agboss run --json", async () => {
    const cwd = tempProject();
    const nonTty = await agboss(["chat", "--application", SINGLE_START_APP], cwd, {}, false);
    const jsonOnTty = await agboss(
      ["chat", "--application", SINGLE_START_APP, "--json"],
      cwd,
      {},
      true,
    );

    expect(nonTty.code).toBe(2);
    expect(nonTty.stderr).toContain("agboss run");
    expect(jsonOnTty.code).toBe(2);
    expect(envelope(jsonOnTty)).toMatchObject({
      ok: false,
      error: {
        code: "usage.tty-required",
        exitCode: 2,
        nextCommand: expect.stringContaining("agboss run") as string,
      },
    });
  });

  it("interactive TTY agboss chat exits 0 cleanly on stdin EOF without hanging or looping", async () => {
    const cwd = tempProject();
    const descriptor = Object.getOwnPropertyDescriptor(process, "stdin");
    Object.defineProperty(process, "stdin", {
      value: Readable.from([]),
      configurable: true,
    });
    try {
      const call = await agboss(
        [
          "chat",
          "--application",
          HEADLESS_APP,
          "--start",
          "echo-turn-workflow-start",
          "--ephemeral",
        ],
        cwd,
        { OPENROUTER_API_KEY: "unused" },
        true,
      );

      expect(call.code, call.stderr).toBe(0);
    } finally {
      if (descriptor !== undefined) Object.defineProperty(process, "stdin", descriptor);
    }
  });

  it("eval ui, studio, dev and hub ui fail fast with usage.tty-required in non-TTY unless --headless is passed", async () => {
    const evalDir = tempProject("agboss-998-eval-");
    writeFileSync(join(evalDir, "run.json"), JSON.stringify(REFUNDS_ARTIFACT));
    const hubDir = await hubFolder();
    folders.push(hubDir);

    const evalUi = await agboss(["eval", "ui", "--dir", ".", "--json"], evalDir, {}, false);
    const studio = await agboss(
      ["studio", "--application", SINGLE_START_APP, "--json"],
      evalDir,
      {},
      false,
    );
    const dev = await agboss(
      ["dev", "--application", SINGLE_START_APP, "--json"],
      evalDir,
      {},
      false,
    );
    const hubUi = await agboss(["hub", "ui", "hub", "--json"], hubDir, {}, false);

    for (const call of [evalUi, studio, dev, hubUi]) {
      expect(call.code).toBe(2);
      expect(envelope(call)).toMatchObject({
        ok: false,
        error: {
          code: "usage.tty-required",
          exitCode: 2,
          nextCommand: expect.stringContaining("--headless") as string,
        },
      });
    }
  });
});

describe("#998 PR 2 AC2: .agboss/cli.sqlite persistence, --ephemeral, own storage & symlink defense", () => {
  it("persists threads and owner bindings across separate CLI invocations via .agboss/cli.sqlite", async () => {
    const cwd = tempProject();

    const first = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "echo-turn-workflow-start",
        "--thread",
        "thread-1",
        "--owner",
        "alice",
        "hello",
        "--json",
      ],
      cwd,
    );

    expect(first.code, first.stderr).toBe(0);
    expect(existsSync(join(cwd, ".agboss", "cli.sqlite"))).toBe(true);
    expect(envelope(first).result).toMatchObject({
      thread: "thread-1",
      tenantId: "default",
      status: "finished",
      text: "default:alice:hello",
    });

    // A different owner on the persisted thread is refused across processes
    const intruder = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "echo-turn-workflow-start",
        "--thread",
        "thread-1",
        "--owner",
        "mallory",
        "hijack",
        "--json",
      ],
      cwd,
    );
    expect(intruder.code).toBe(2);
    expect(envelope(intruder)).toMatchObject({
      ok: false,
      error: { code: "run.pause-permission-denied", exitCode: 2 },
    });

    // The real owner continues the same thread in a later invocation
    const second = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "echo-turn-workflow-start",
        "--thread",
        "thread-1",
        "--owner",
        "alice",
        "follow-up",
        "--json",
      ],
      cwd,
    );
    expect(second.code, second.stderr).toBe(0);
    expect(envelope(second).result).toMatchObject({
      thread: "thread-1",
      text: "default:alice:follow-up",
    });
  });

  it("--ephemeral keeps state in memory for the single invocation and writes no .agboss/cli.sqlite", async () => {
    const cwd = tempProject();

    const paused = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "owner-limit-workflow-start",
        "--input",
        '{"item":"ephemeral-item"}',
        "--ephemeral",
        "--json",
      ],
      cwd,
    );

    expect(paused.code, paused.stderr).toBe(0);
    expect(existsSync(join(cwd, ".agboss", "cli.sqlite"))).toBe(false);
    const result = envelope(paused).result as PausedResult;
    const pauseId = result.pending[0]?.pauseId ?? "";
    expect(pauseId).not.toBe("");

    // Because --ephemeral kept the pause in-memory, a second invocation finds nothing
    const resume = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        pauseId,
        "--decision",
        '{"approved":true,"limitUsd":100}',
        "--json",
      ],
      cwd,
    );
    expect(resume.code).toBe(2);
    expect(envelope(resume)).toMatchObject({
      ok: false,
      error: { code: "run.pause-unknown", exitCode: 2 },
    });
  });

  it("never collides with an application's own @DatabaseStorage", async () => {
    const cwd = tempProject();
    const ownDb = join(cwd, "data", "custom-app.sqlite");
    const env = { OWN_APP_SQLITE_PATH: ownDb };

    const paused = await agboss(
      ["run", "--application", OWN_STORAGE_APP, "--input", '{"note":"custom-db"}', "--json"],
      cwd,
      env,
    );

    expect(paused.code, paused.stderr).toBe(0);
    expect(existsSync(ownDb)).toBe(true);
    expect(existsSync(join(cwd, ".agboss", "cli.sqlite"))).toBe(false);

    const pauseId = (envelope(paused).result as PausedResult).pending[0]?.pauseId ?? "";
    const resumed = await agboss(
      [
        "run",
        "--application",
        OWN_STORAGE_APP,
        "--pause",
        pauseId,
        "--decision",
        '{"ok":true}',
        "--json",
      ],
      cwd,
      env,
    );

    expect(resumed.code, resumed.stderr).toBe(0);
    expect(existsSync(join(cwd, ".agboss", "cli.sqlite"))).toBe(false);
    expect(envelope(resumed).result).toMatchObject({
      status: "finished",
      output: { note: "custom-db:true" },
    });
  });

  it("refuses symbolic links at .agboss or .agboss/cli.sqlite instead of writing outside the project", async () => {
    const outside = tempProject("agboss-998-outside-");
    const cwd1 = tempProject("agboss-998-linkdir-");
    symlinkSync(outside, join(cwd1, ".agboss"));

    const dirLink = await agboss(
      ["run", "--application", HEADLESS_APP, "--start", "echo-turn-workflow-start", "hi", "--json"],
      cwd1,
    );
    expect(dirLink.code).toBe(2);
    expect(envelope(dirLink)).toMatchObject({
      ok: false,
      error: { code: "run.state-link", exitCode: 2 },
    });
    expect(existsSync(join(outside, "cli.sqlite"))).toBe(false);

    const cwd2 = tempProject("agboss-998-linkfile-");
    mkdirSync(join(cwd2, ".agboss"));
    const targetFile = join(outside, "victim.sqlite");
    writeFileSync(targetFile, "");
    symlinkSync(targetFile, join(cwd2, ".agboss", "cli.sqlite"));

    const fileLink = await agboss(
      ["run", "--application", HEADLESS_APP, "--start", "echo-turn-workflow-start", "hi", "--json"],
      cwd2,
    );
    expect(fileLink.code).toBe(2);
    expect(envelope(fileLink)).toMatchObject({
      ok: false,
      error: { code: "run.state-link", exitCode: 2 },
    });
  });
});

describe("#998 PR 2 AC2: --tenant, --execution, --owner and attack/refusal cases", () => {
  it("supports plain --tenant <id> and JSON --tenant / --execution / --owner across pause and resume", async () => {
    const cwd = tempProject();

    // Plain --tenant <id> on default TenantContext
    const plainTenant = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "echo-turn-workflow-start",
        "--tenant",
        "acme",
        "--owner",
        "user-7",
        "ping",
        "--json",
      ],
      cwd,
    );
    expect(plainTenant.code, plainTenant.stderr).toBe(0);
    expect(envelope(plainTenant).result).toMatchObject({
      tenantId: "acme",
      text: "acme:user-7:ping",
    });

    // Custom TenantContext & ExecutionContext DTOs across pause -> resume
    const paused = await agboss(
      [
        "run",
        "--application",
        CONTEXT_APP,
        "--start",
        "context-pause-workflow-start",
        "--input",
        '{"item":"workstation"}',
        "--tenant",
        '{"tenantId":"acme","tier":"enterprise"}',
        "--execution",
        '{"requestId":"req-99"}',
        "--owner",
        "buyer-1",
        "--json",
      ],
      cwd,
    );
    expect(paused.code, paused.stderr).toBe(0);
    const pausedResult = envelope(paused).result as PausedResult;
    expect(pausedResult).toMatchObject({
      status: "paused",
      tenantId: "acme",
    });
    const pauseId = pausedResult.pending[0]?.pauseId ?? "";

    // Wrong tenant cannot see or resume the pause
    const wrongTenant = await agboss(
      [
        "run",
        "--application",
        CONTEXT_APP,
        "--pause",
        pauseId,
        "--decision",
        '{"approved":true,"limitUsd":2500}',
        "--tenant",
        '{"tenantId":"other-tenant","tier":"free"}',
        "--owner",
        "buyer-1",
        "--json",
      ],
      cwd,
    );
    expect(wrongTenant.code).toBe(2);
    expect(envelope(wrongTenant)).toMatchObject({
      ok: false,
      error: { code: "run.pause-unknown", exitCode: 2 },
    });

    // Resuming with matching tenant (either JSON or plain id) and owner preserves initial contexts
    const resumed = await agboss(
      [
        "run",
        "--application",
        CONTEXT_APP,
        "--pause",
        pauseId,
        "--decision",
        '{"approved":true,"limitUsd":2500}',
        "--tenant",
        '{"tenantId":"acme","tier":"enterprise"}',
        "--execution",
        '{"requestId":"req-99"}',
        "--owner",
        "buyer-1",
        "--json",
      ],
      cwd,
    );
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(envelope(resumed).result).toMatchObject({
      status: "finished",
      tenantId: "acme",
      output: {
        item: "workstation",
        approved: true,
        limitUsd: 2500,
        tenantId: "acme",
        tier: "enterprise",
        requestId: "req-99",
        owner: "buyer-1",
      },
    });
  });

  it("refuses missing or invalid --tenant / --execution DTOs and never echoes control or surrogate chars", async () => {
    const cwd = tempProject();

    const missingTenant = await agboss(
      [
        "run",
        "--application",
        CONTEXT_APP,
        "--start",
        "context-echo-workflow-start",
        "--execution",
        '{"requestId":"r1"}',
        "hi",
        "--json",
      ],
      cwd,
    );
    expect(missingTenant.code).toBe(2);
    expect(envelope(missingTenant)).toMatchObject({
      ok: false,
      error: { code: "run.tenant-required", exitCode: 2 },
    });

    const invalidContextDto = await agboss(
      [
        "run",
        "--application",
        CONTEXT_APP,
        "--start",
        "context-echo-workflow-start",
        "--tenant",
        '{"tenantId":"acme"}',
        "--execution",
        '{"requestId":"r1"}',
        "hi",
        "--json",
      ],
      cwd,
    );
    expect(invalidContextDto.code).toBe(2);
    expect(envelope(invalidContextDto)).toMatchObject({
      ok: false,
      error: { code: "run.context-invalid", exitCode: 2 },
    });

    // Malformed JSON and non-object JSON
    for (const argv of [
      ["--tenant", "{bad"],
      ["--tenant", '["array"]'],
      ["--execution", "{bad"],
      ["--execution", "[1,2]"],
    ]) {
      const bad = await agboss(
        [
          "run",
          "--application",
          HEADLESS_APP,
          "--start",
          "echo-turn-workflow-start",
          ...argv,
          "hi",
          "--json",
        ],
        cwd,
      );
      expect(bad.code).toBe(2);
      expect(envelope(bad)).toMatchObject({
        ok: false,
        error: { code: "usage.option-value", exitCode: 2 },
      });
    }

    // Attack: control character / lone surrogate in --tenant, --owner, --pause, --answered-by must never be echoed
    const poison = "secret\u0007bell";
    for (const argv of [
      ["--start", "echo-turn-workflow-start", "--tenant", poison, "hi"],
      ["--start", "echo-turn-workflow-start", "--owner", poison, "hi"],
      ["--pause", poison, "--decision", "{}"],
      ["--pause", "p-1", "--decision", "{}", "--answered-by", poison],
      ["--pause", "p-1", "--decision", "{}", "--answered-by", JSON.stringify({ id: poison })],
    ]) {
      const call = await agboss(["run", "--application", HEADLESS_APP, ...argv, "--json"], cwd);
      expect(call.code).toBe(2);
      expect(call.stdout).not.toContain(poison);
      expect(call.stderr).not.toContain(poison);
      expect(envelope(call)).toMatchObject({
        ok: false,
        error: { code: "usage.option-value", exitCode: 2 },
      });
    }
  });
});

describe("#998 PR 2 AC2: structured paused output and agboss run --pause resume", () => {
  it("exits 0 immediately without reading stdin in non-TTY, --json (even on TTY), and --non-interactive", async () => {
    const cwd = tempProject();

    // 1. --json on a TTY still returns structured paused JSON without prompting
    const jsonOnTty = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "owner-limit-workflow-start",
        "--input",
        '{"item":"chair"}',
        "--json",
      ],
      cwd,
      {},
      true,
    );
    expect(jsonOnTty.code, jsonOnTty.stderr).toBe(0);
    const pausedJson = envelope(jsonOnTty).result as PausedResult;
    expect(pausedJson.status).toBe("paused");
    expect(pausedJson.pending).toHaveLength(1);
    expect(pausedJson.pending[0]).toMatchObject({
      kind: "external-task",
      respondent: "owner",
      step: "owner-limit-external-task",
      target: "owner-limit-external-task",
      input: { item: "chair" },
    });
    expect(pausedJson.pending[0]?.pauseId).toEqual(expect.any(String));

    // 2. Non-TTY without --json exits 0 immediately and prints the resume command
    const nonTtyPlain = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "owner-limit-workflow-start",
        "--input",
        '{"item":"desk"}',
      ],
      cwd,
      {},
      false,
    );
    expect(nonTtyPlain.code, nonTtyPlain.stderr).toBe(0);
    expect(nonTtyPlain.stdout + nonTtyPlain.stderr).toContain("agboss run --pause");

    // 3. TTY with --non-interactive exits 0 immediately without prompting
    const nonInteractiveTty = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "owner-limit-workflow-start",
        "--input",
        '{"item":"lamp"}',
        "--non-interactive",
      ],
      cwd,
      {},
      true,
    );
    expect(nonInteractiveTty.code, nonInteractiveTty.stderr).toBe(0);
    expect(nonInteractiveTty.stdout + nonInteractiveTty.stderr).toContain("agboss run --pause");
  });

  it("resumes Owner pauses via --reply (code @ChannelInterpreter) and --decision without --start, and rejects re-answering", async () => {
    const cwd = tempProject();

    const paused = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "owner-limit-workflow-start",
        "--input",
        '{"item":"monitor"}',
        "--json",
      ],
      cwd,
    );
    const pauseId = (envelope(paused).result as PausedResult).pending[0]?.pauseId ?? "";

    // Uninterpretable --reply fails with exit 2 and leaves the pause pending
    const badReply = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        pauseId,
        "--reply",
        "maybe later",
        "--json",
      ],
      cwd,
    );
    expect(badReply.code).toBe(2);
    expect(envelope(badReply)).toMatchObject({
      ok: false,
      error: { code: "run.reply-uninterpretable", exitCode: 2 },
    });

    // Valid --reply interprets and finishes without --start even though the app has 4 starts
    const resumed = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        pauseId,
        "--reply",
        "approve 750",
        "--json",
      ],
      cwd,
    );
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(envelope(resumed).result).toMatchObject({
      status: "finished",
      finish: "limit-receipt-workflow-finish",
      output: {
        item: "monitor",
        approved: true,
        limitUsd: 750,
        tenantId: "default",
        owner: "anon",
      },
    });

    // Re-answering the closed pause fails with exit 4 (conflict)
    const duplicate = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        pauseId,
        "--decision",
        '{"approved":true,"limitUsd":750}',
        "--json",
      ],
      cwd,
    );
    expect(duplicate.code).toBe(4);
    expect(envelope(duplicate)).toMatchObject({
      ok: false,
      error: { code: "run.pause-closed", exitCode: 4 },
    });
  });

  it("exposes local channel (Delegate) pauseId in CLI mode while preserving library secrecy, and resumes with --answered-by", async () => {
    // 1. Library API secrecy check: app.execute STILL omits pauseId for PauseRespondent.Delegate
    const libraryApp = await createApp(HeadlessPauseApplication, {
      processEnv: { OPENROUTER_API_KEY: "unused" },
    });
    try {
      const libOut = await libraryApp.execute(
        DelegateLimitWorkflowStart,
        asFixture<never>({ item: "rack" }),
      );
      expect(libOut.status).toBe(ExecutionStatus.Paused);
      expect(libOut.pending[0]?.respondent).toBe("delegate");
      expect(libOut.pending[0]?.pauseId).toBeUndefined();
    } finally {
      await libraryApp.close();
    }

    // 2. Local CLI mode exposes pauseId for the Delegate pause and resumes via --answered-by
    const cwd = tempProject();
    const paused = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "delegate-limit-workflow-start",
        "--input",
        '{"item":"server-rack"}',
        "--json",
      ],
      cwd,
    );
    expect(paused.code, paused.stderr).toBe(0);
    const pausedResult = envelope(paused).result as PausedResult;
    expect(pausedResult.status).toBe("paused");
    expect(pausedResult.pending[0]).toMatchObject({
      respondent: "delegate",
      target: "delegate-limit-external-task",
      channel: "delegate-limit-channel",
      assignees: ["ops-queue"],
      externalRef: "ticket-9",
    });
    const pauseId = pausedResult.pending[0]?.pauseId ?? "";
    expect(pauseId).not.toBe("");

    // Missing --answered-by on a Delegate pause is refused (exit 2)
    const noActor = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        pauseId,
        "--decision",
        '{"approved":true,"limitUsd":5000}',
        "--json",
      ],
      cwd,
    );
    expect(noActor.code).toBe(2);
    expect(envelope(noActor)).toMatchObject({
      ok: false,
      error: { code: "run.pause-permission-denied", exitCode: 2 },
    });

    // Resuming with --answered-by JSON actor { id, orgId } succeeds
    const resumed = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        pauseId,
        "--decision",
        '{"approved":true,"limitUsd":5000}',
        "--answered-by",
        '{"id":"manager-17","orgId":"holding-hq"}',
        "--json",
      ],
      cwd,
    );
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(envelope(resumed).result).toMatchObject({
      status: "finished",
      output: {
        item: "server-rack",
        approved: true,
        limitUsd: 5000,
      },
    });
  });

  it("handles multi-step parallel pauses: first --pause returns remaining paused branch, second finishes", async () => {
    const cwd = tempProject();

    const initial = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--start",
        "parallel-limit-workflow-start",
        "--input",
        '{"item":"cluster"}',
        "--json",
      ],
      cwd,
    );
    expect(initial.code, initial.stderr).toBe(0);
    const firstPaused = envelope(initial).result as PausedResult;
    expect(firstPaused.status).toBe("paused");
    expect(firstPaused.pending).toHaveLength(2);

    const branch1 = firstPaused.pending.find((p) => p.target === "first-branch-external-task");
    const branch2 = firstPaused.pending.find((p) => p.target === "second-branch-external-task");
    expect(branch1?.pauseId).toBeTruthy();
    expect(branch2?.pauseId).toBeTruthy();

    // Resume branch 1 -> exits 0 with status: "paused" and branch 2 remaining
    const afterFirst = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        branch1?.pauseId ?? "",
        "--decision",
        '{"firstLimitUsd":120}',
        "--json",
      ],
      cwd,
    );
    expect(afterFirst.code, afterFirst.stderr).toBe(0);
    const midPaused = envelope(afterFirst).result as PausedResult;
    expect(midPaused.status).toBe("paused");
    expect(midPaused.pending).toHaveLength(1);
    expect(midPaused.pending[0]?.pauseId).toBe(branch2?.pauseId);

    // Resume branch 2 -> exits 0 with status: "finished"
    const finished = await agboss(
      [
        "run",
        "--application",
        HEADLESS_APP,
        "--pause",
        branch2?.pauseId ?? "",
        "--decision",
        '{"secondLimitUsd":340}',
        "--json",
      ],
      cwd,
    );
    expect(finished.code, finished.stderr).toBe(0);
    expect(envelope(finished).result).toMatchObject({
      status: "finished",
      finish: "parallel-limit-workflow-finish",
      output: {
        item: "cluster",
        firstLimitUsd: 120,
        secondLimitUsd: 340,
      },
    });
  });

  it("refuses invalid --pause flag combinations fail-closed with exit 2", async () => {
    const cwd = tempProject();

    const cases: readonly (readonly string[])[] = [
      ["--pause", "p-1"],
      ["--pause", "p-1", "--decision", "{}", "--reply", "ok"],
      ["--pause", "p-1", "--decision", "{not-json"],
      ["--pause", "p-1", "--reply", "   "],
      ["--pause", "p-1", "--decision", "{}", "extra-task"],
      ["--pause", "p-1", "--decision", "{}", "--input", "{}"],
      ["--pause", "p-1", "--decision", "{}", "--start", "echo-turn-workflow-start"],
      ["--pause", "p-1", "--decision", "{}", "--thread", "t-1"],
      ["--pause", "p-1", "--decision", "{}", "--answered-by", "mgr", "--owner", "alice"],
      ["--pause", "p-1", "--decision", "{}", "--answered-by", '{"id":"mgr","extra":1}'],
      ["--start", "echo-turn-workflow-start", "--decision", "{}", "hi"],
      ["--start", "echo-turn-workflow-start", "--reply", "ok", "hi"],
      ["--start", "echo-turn-workflow-start", "--answered-by", "mgr", "hi"],
    ];

    for (const argv of cases) {
      const call = await agboss(["run", "--application", HEADLESS_APP, ...argv, "--json"], cwd);
      expect(call.code, argv.join(" ")).toBe(2);
      expect(envelope(call).ok, argv.join(" ")).toBe(false);
    }
  });
});

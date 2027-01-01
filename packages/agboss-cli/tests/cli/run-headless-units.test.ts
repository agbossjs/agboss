/**
 * #998 PR 2 AC2: unit-level branch and mutant killers for `tty-guard.ts`, `cli-sqlite.ts`,
 * `run-context.ts`, and `run-pause.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExecutionError,
  ExecutionStatus,
  KeyTextRule,
  PauseClosedReason,
  PauseError,
  PauseKind,
  PauseRespondent,
  PauseStatus,
  ValidationError,
  type ExecutionOutput,
  type ListedPause,
  type Page,
} from "@agboss/core";
import { usd } from "@agboss/core/units";
import {
  CLI_SQLITE_FILENAME,
  CLI_STATE_FOLDER,
  cliSqlitePathOf,
  cliStateRootOf,
  hasAgbossField,
} from "../../src/cli/cli-sqlite.js";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { CliError } from "../../src/cli/errors.js";
import {
  actorFromOption,
  checkedKeyOption,
  executionFromOption,
  mapRunError,
  runContextOf,
  tenantFromOption,
} from "../../src/cli/run-context.js";
import {
  cliPendingPausesOf,
  pauseResumeCallOf,
  resumeCommandFor,
} from "../../src/cli/run-pause.js";
import {
  assertChatTty,
  assertCreateTty,
  assertServerTty,
  isInteractiveRun,
} from "../../src/cli/tty-guard.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agboss-998-unit-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ctxOf(
  command: string,
  values: OptionValues = {},
  {
    positionals = [],
    json = false,
    stdinIsTTY = false,
    cwd = "/tmp",
  }: {
    readonly positionals?: readonly string[];
    readonly json?: boolean;
    readonly stdinIsTTY?: boolean;
    readonly cwd?: string;
  } = {},
): CommandContext {
  return {
    command,
    values,
    positionals,
    json,
    io: {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      env: {},
      cwd,
      stdinIsTTY,
    },
    say: () => undefined,
    warn: () => undefined,
  };
}

function catchCliError(fn: () => unknown): CliError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected CliError");
}

describe("tty-guard unit branches", () => {
  it("assertCreateTty allows --yes or interactive non-JSON TTY, and builds exact nextCommand flags", () => {
    expect(() => {
      assertCreateTty(ctxOf("create", {}, { stdinIsTTY: false, json: true }), "desk", true);
    }).not.toThrow();
    expect(() => {
      assertCreateTty(ctxOf("create", {}, { stdinIsTTY: true, json: false }), "desk", false);
    }).not.toThrow();

    const plain = catchCliError(() => {
      assertCreateTty(ctxOf("create", {}, { stdinIsTTY: false, json: false }), "desk", false);
    });
    expect(plain.code).toBe("usage.tty-required");
    expect(plain.message).toContain(
      "agboss create asks questions on a terminal: without one, a coding agent first asks the person (retention, budgets, personal data, where it runs); --yes takes the defaults for what nobody answered",
    );
    expect(plain.advice).toEqual({
      hint: "working for a person: ask them first what the project does, how long data is kept, what a run may cost, which data is personal and where it runs; then pass --yes with --agents / --tools / --mcp / --rag. In CI pass --yes",
      nextCommand: "agboss create desk --yes",
    });

    const withFlags = catchCliError(() => {
      assertCreateTty(
        ctxOf(
          "create",
          { "skip-install": true, "dry-run": true },
          { stdinIsTTY: true, json: true },
        ),
        "desk",
        false,
      );
    });
    expect(withFlags.advice.nextCommand).toBe(
      "agboss create desk --yes --skip-install --dry-run --json",
    );
  });

  it("assertChatTty allows only interactive non-JSON TTY and preserves --start in nextCommand", () => {
    expect(() => {
      assertChatTty(ctxOf("chat", {}, { stdinIsTTY: true, json: false }));
    }).not.toThrow();

    const withoutStart = catchCliError(() => {
      assertChatTty(ctxOf("chat", {}, { stdinIsTTY: false, json: false }));
    });
    expect(withoutStart.code).toBe("usage.tty-required");
    expect(withoutStart.message).toContain(
      'agboss chat is an interactive terminal REPL: use agboss run "<task>" --json for a script or an agent',
    );
    expect(withoutStart.advice).toEqual({
      hint: "use agboss run with --json for non-interactive runs (and --thread <id> or --pause <pauseId> across turns)",
      nextCommand: 'agboss run "<task>" --json',
    });

    const withStart = catchCliError(() => {
      assertChatTty(
        ctxOf("chat", { start: "inbox-workflow-start" }, { stdinIsTTY: true, json: true }),
      );
    });
    expect(withStart.advice.nextCommand).toBe(
      'agboss run --start inbox-workflow-start "<task>" --json',
    );
  });

  it("assertServerTty allows TTY or --headless, and formats extraArgs only when non-empty", () => {
    expect(() => {
      assertServerTty(ctxOf("dev", {}, { stdinIsTTY: true }), "dev");
    }).not.toThrow();
    expect(() => {
      assertServerTty(ctxOf("dev", { headless: true }, { stdinIsTTY: false }), "dev");
    }).not.toThrow();

    const noExtra = catchCliError(() => {
      assertServerTty(ctxOf("dev", {}, { stdinIsTTY: false }), "dev");
    });
    expect(noExtra.code).toBe("usage.tty-required");
    expect(noExtra.message).toContain(
      "agboss dev runs until interrupted on a terminal: pass --headless to run without a TTY",
    );
    expect(noExtra.advice).toEqual({
      hint: "pass --headless when running the server in a background process or non-TTY shell",
      nextCommand: "agboss dev --headless",
    });

    const withExtra = catchCliError(() => {
      assertServerTty(ctxOf("studio", {}, { stdinIsTTY: false }), "studio", [["port", "2024"]]);
    });
    expect(withExtra.advice.nextCommand).toBe("agboss studio --port 2024 --headless");
  });

  it("isInteractiveRun requires stdinIsTTY=true, json=false, and non-interactive=false", () => {
    expect(isInteractiveRun(ctxOf("run", {}, { stdinIsTTY: true, json: false }))).toBe(true);
    expect(isInteractiveRun(ctxOf("run", {}, { stdinIsTTY: false, json: false }))).toBe(false);
    expect(isInteractiveRun(ctxOf("run", {}, { stdinIsTTY: true, json: true }))).toBe(false);
    expect(
      isInteractiveRun(
        ctxOf("run", { "non-interactive": true }, { stdinIsTTY: true, json: false }),
      ),
    ).toBe(false);
  });
});

describe("cli-sqlite unit branches", () => {
  it("cliStateRootOf finds the nearest ancestor package.json with an agboss field, ignoring plain or invalid ones", () => {
    const outer = tempDir();
    // Broken JSON package.json above should not crash cliStateRootOf
    writeFileSync(join(outer, "package.json"), "{broken");
    const nonAgboss = join(outer, "plain");
    mkdirSync(nonAgboss);
    writeFileSync(join(nonAgboss, "package.json"), JSON.stringify({ name: "plain" }));
    expect(cliStateRootOf(nonAgboss)).toBe(nonAgboss);
    expect(cliStateRootOf(`${nonAgboss}/.`)).toBe(nonAgboss);

    // Array or null package.json is also ignored
    const nullPkg = join(outer, "nullpkg");
    mkdirSync(nullPkg);
    writeFileSync(join(nullPkg, "package.json"), "null");
    expect(cliStateRootOf(nullPkg)).toBe(nullPkg);

    // Real AGBoss project resolves from nested subdirectories
    const project = join(outer, "app");
    const nested = join(project, "src", "workflows");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", agboss: {} }));
    expect(cliStateRootOf(nested, outer)).toBe(project);
  });

  it("cliSqlitePathOf respects --ephemeral and rejects non-directory .agboss and symlink/directory side files", () => {
    const root = tempDir();
    symlinkSync(tempDir(), join(root, CLI_STATE_FOLDER));
    // With --ephemeral, nothing under .agboss is touched or checked
    expect(cliSqlitePathOf(ctxOf("run", { ephemeral: true }, { cwd: root }))).toBeUndefined();

    const dirLinkErr = catchCliError(() => cliSqlitePathOf(ctxOf("run", {}, { cwd: root })));
    expect(dirLinkErr.code).toBe("run.state-link");
    expect(dirLinkErr.message).toContain(
      ".agboss is a symbolic link: refusing to open local CLI state",
    );
    expect(dirLinkErr.advice.hint).toBe(
      "remove the symbolic link (or non-regular path) under .agboss/, or pass --ephemeral",
    );

    // .agboss as a regular file instead of a directory
    const fileDirRoot = tempDir();
    writeFileSync(join(fileDirRoot, CLI_STATE_FOLDER), "not-a-dir");
    const notDirErr = catchCliError(() => cliSqlitePathOf(ctxOf("run", {}, { cwd: fileDirRoot })));
    expect(notDirErr.message).toContain(".agboss is not a directory");

    // Side file (-wal, -shm, -journal) as a symlink or directory
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const sideLinkRoot = tempDir();
      const agbossDir = join(sideLinkRoot, CLI_STATE_FOLDER);
      mkdirSync(agbossDir);
      const target = join(sideLinkRoot, "outside");
      writeFileSync(target, "");
      symlinkSync(target, join(agbossDir, `${CLI_SQLITE_FILENAME}${suffix}`));
      const err = catchCliError(() => cliSqlitePathOf(ctxOf("run", {}, { cwd: sideLinkRoot })));
      expect(err.message).toContain(
        `.agboss/cli.sqlite${suffix} is a symbolic link: refusing to open local CLI state`,
      );

      const sideDirRoot = tempDir();
      const agbossDir2 = join(sideDirRoot, CLI_STATE_FOLDER);
      mkdirSync(join(agbossDir2, `${CLI_SQLITE_FILENAME}${suffix}`), { recursive: true });
      const err2 = catchCliError(() => cliSqlitePathOf(ctxOf("run", {}, { cwd: sideDirRoot })));
      expect(err2.message).toContain(
        `.agboss/cli.sqlite${suffix} is not a regular file: refusing to open local CLI state`,
      );
    }

    // Fresh directory without .agboss passes
    const freshRoot = tempDir();
    expect(cliSqlitePathOf(ctxOf("run", {}, { cwd: freshRoot }))).toBe(
      join(freshRoot, CLI_STATE_FOLDER, CLI_SQLITE_FILENAME),
    );

    // Valid existing regular files pass
    const cleanRoot = tempDir();
    mkdirSync(join(cleanRoot, CLI_STATE_FOLDER));
    const dbPath = join(cleanRoot, CLI_STATE_FOLDER, CLI_SQLITE_FILENAME);
    writeFileSync(dbPath, "");
    writeFileSync(`${dbPath}-wal`, "");
    expect(cliSqlitePathOf(ctxOf("run", {}, { cwd: cleanRoot }))).toBe(dbPath);
  });
});

describe("run-context unit branches", () => {
  it("checkedKeyOption, tenantFromOption, executionFromOption, actorFromOption and runContextOf cover all shapes", () => {
    expect(checkedKeyOption("run", "owner", "alice")).toBe("alice");
    const badKey = catchCliError(() => checkedKeyOption("run", "owner", "bad\u0000key"));
    expect(badKey.message).toContain(
      "option --owner must be a key's text: breaks control-character",
    );
    expect(badKey.message).not.toContain("bad");

    expect(tenantFromOption("run", undefined)).toStrictEqual({});
    expect(tenantFromOption("run", "acme")).toStrictEqual({
      tenant: { tenantId: "acme" },
      tenantId: "acme",
    });
    expect(tenantFromOption("run", '  {"tier":"gold"}')).toStrictEqual({
      tenant: { tier: "gold" },
    });
    expect(tenantFromOption("run", '{"tenantId":"acme","tier":"gold"}')).toStrictEqual({
      tenant: { tenantId: "acme", tier: "gold" },
      tenantId: "acme",
    });
    expect(catchCliError(() => tenantFromOption("run", " [1]")).message).toContain("not an array");
    expect(catchCliError(() => tenantFromOption("run", "{bad")).message).toContain(
      "option --tenant is not valid JSON",
    );
    expect(catchCliError(() => tenantFromOption("run", '{"tenantId":42}')).message).toContain(
      "option --tenant field tenantId must be a string",
    );
    expect(catchCliError(() => tenantFromOption("run", '{"tenantId":""}')).message).toContain(
      "breaks length",
    );

    expect(executionFromOption("run", undefined)).toBeUndefined();
    expect(executionFromOption("run", '{"requestId":"r1"}')).toStrictEqual({ requestId: "r1" });
    expect(catchCliError(() => executionFromOption("run", "null")).message).toContain(
      "option --execution must be a JSON object",
    );
    expect(catchCliError(() => executionFromOption("run", "42")).message).toContain(
      "option --execution must be a JSON object",
    );
    expect(catchCliError(() => executionFromOption("run", "[1]")).message).toContain(
      "option --execution must be a JSON object",
    );

    expect(actorFromOption("run", undefined)).toBeUndefined();
    expect(actorFromOption("run", "mgr-1")).toStrictEqual({ id: "mgr-1" });
    expect(actorFromOption("run", ' {"id":"mgr-1"}')).toStrictEqual({ id: "mgr-1" });
    expect(actorFromOption("run", '{"id":"mgr-1","orgId":"hq"}')).toStrictEqual({
      id: "mgr-1",
      orgId: "hq",
    });
    expect(catchCliError(() => actorFromOption("run", " [1]")).message).toContain(
      'option --answered-by takes an actor id or {"id":"…","orgId":"…"} JSON',
    );
    expect(catchCliError(() => actorFromOption("run", "{bad")).message).toContain(
      "option --answered-by is not valid JSON",
    );
    expect(catchCliError(() => actorFromOption("run", '{"id":1}')).message).toContain(
      "option --answered-by requires a string id",
    );
    expect(catchCliError(() => actorFromOption("run", '{"id":"m","orgId":2}')).message).toContain(
      "option --answered-by field orgId must be a string",
    );
    expect(catchCliError(() => actorFromOption("run", '{"id":"m","orgId":""}')).message).toContain(
      "breaks length",
    );
    expect(catchCliError(() => actorFromOption("run", '{"id":"m","a":1,"b":2}')).message).toContain(
      "unknown: a, b",
    );

    expect(runContextOf(ctxOf("run", {}))).toStrictEqual({});
    expect(
      runContextOf(
        ctxOf("run", {
          tenant: "acme",
          execution: '{"k":"v"}',
          owner: "alice",
        }),
      ),
    ).toStrictEqual({
      tenant: { tenantId: "acme" },
      tenantId: "acme",
      execution: { k: "v" },
      ownerId: "alice",
    });
  });

  it("mapRunError maps every caller refusal code and passes unrelated errors through untouched", () => {
    const plain = new Error("network");
    expect(mapRunError(plain, false)).toBe(plain);
    expect(mapRunError("raw-string", true)).toBe("raw-string");

    class ForeignWithCode extends Error {
      static readonly code = "pause.unknown-pause";
    }
    const foreign = new ForeignWithCode("foreign");
    expect(mapRunError(foreign, true)).toBe(foreign);

    const unrelated = new ExecutionError.AlreadyTerminal({});
    expect(mapRunError(unrelated, false)).toBe(unrelated);

    const tenantReqErr = new ValidationError.TenantRequired({ operation: "execute" });
    const tenantReq = mapRunError(tenantReqErr, false) as CliError;
    expect(tenantReq.code).toBe("run.tenant-required");
    expect(tenantReq.message).toBe(
      `${tenantReqErr.message} (pass --tenant <id> or --tenant '<json>') — see agboss help run`,
    );
    expect(tenantReq.advice.hint).toBe(
      "pass --tenant <id> or --tenant '<json>' for this multi-tenant application",
    );

    const dtoCtxErr = new ValidationError.DtoInvalid({ dto: "T", issues: [] });
    const dtoCtx = mapRunError(dtoCtxErr, false) as CliError;
    expect(dtoCtx.code).toBe("run.context-invalid");
    expect(dtoCtx.message).toBe(`${dtoCtxErr.message} — see agboss help run`);

    const dtoDecErr = new ValidationError.DtoInvalid({ dto: "D", issues: [] });
    const dtoDec = mapRunError(dtoDecErr, true) as CliError;
    expect(dtoDec.code).toBe("run.decision-invalid");
    expect(dtoDec.message).toBe(`${dtoDecErr.message} — see agboss help run`);

    const badThreadErr = new ExecutionError.InvalidThreadId({ rule: KeyTextRule.Length });
    const badThread = mapRunError(badThreadErr, false) as CliError;
    expect(badThread.code).toBe("usage.option-value");
    expect(badThread.message).toBe(`${badThreadErr.message} — see agboss help run`);

    for (const err of [
      new ExecutionError.ThreadOwnerMismatch({}),
      new PauseError.PermissionDenied({}),
      new PauseError.WrongRespondent({}),
    ]) {
      const mapped = mapRunError(err, true) as CliError;
      expect(mapped.code).toBe("run.pause-permission-denied");
      expect(mapped.message).toBe(`${err.message} — see agboss help run`);
      expect(mapped.advice.hint).toBe(
        "pass matching --owner <ownerId> for an owned thread, or --answered-by <actor> for a channel pause",
      );
    }

    const unknownPauseErr = new PauseError.UnknownPause({});
    const unknownPause = mapRunError(unknownPauseErr, true) as CliError;
    expect(unknownPause.code).toBe("run.pause-unknown");
    expect(unknownPause.message).toBe(`${unknownPauseErr.message} — see agboss help run`);
    expect(unknownPause.advice.hint).toBe(
      "check the pauseId and --tenant (and omit --ephemeral when resuming across invocations)",
    );

    for (const err of [
      new PauseError.NotPaused({}),
      new PauseError.Closed({
        pauseId: "p1",
        tenantId: "default",
        reason: PauseClosedReason.Answered,
      }),
    ]) {
      const mapped = mapRunError(err, true) as CliError;
      expect(mapped.kind).toBe("conflict");
      expect(mapped.code).toBe("run.pause-closed");
      expect(mapped.message).toBe(err.message);
    }

    for (const err of [
      new PauseError.ChannelInterpreterMissing({}),
      new PauseError.UninterpretableReply({}),
    ]) {
      const mapped = mapRunError(err, true) as CliError;
      expect(mapped.code).toBe("run.reply-uninterpretable");
      expect(mapped.message).toBe(`${err.message} — see agboss help run`);
      expect(mapped.advice.hint).toBe(
        "pass a typed JSON answer with --decision '<json>', or a reply matching the target's @ChannelInterpreter",
      );
    }
  });
});

describe("run-pause unit branches", () => {
  it("pauseResumeCallOf validates every flag combination and builds decision/reply requests", () => {
    expect(pauseResumeCallOf(ctxOf("run", {}), {})).toBeUndefined();

    for (const flag of ["decision", "reply", "answered-by"] as const) {
      const err = catchCliError(() => pauseResumeCallOf(ctxOf("run", { [flag]: "x" }), {}));
      expect(err.code).toBe("usage.option-value");
      expect(err.message).toContain(`option --${flag} requires --pause <pauseId>`);
    }

    expect(
      catchCliError(() => pauseResumeCallOf(ctxOf("run", { pause: "bad\u0000id" }), {})).message,
    ).toContain("option --pause must be a key's text");

    for (const ctx of [
      ctxOf("run", { pause: "p1", decision: "{}" }, { positionals: ["  ", "task"] }),
      ctxOf("run", { pause: "p1", decision: "{}", input: "{}" }),
      ctxOf("run", { pause: "p1", decision: "{}", "input-file": "a.json" }),
    ]) {
      expect(catchCliError(() => pauseResumeCallOf(ctx, {})).message).toContain(
        "--pause resumes a pending pause and takes no task, --input or --input-file",
      );
    }

    expect(
      catchCliError(() =>
        pauseResumeCallOf(ctxOf("run", { pause: "p1", decision: "{}", start: "s" }), {}),
      ).message,
    ).toContain("--pause finds the workflow from the pause id and does not take --start");

    expect(
      catchCliError(() =>
        pauseResumeCallOf(ctxOf("run", { pause: "p1", decision: "{}", thread: "t1" }), {}),
      ).message,
    ).toContain("--pause resumes the pause's own thread and does not take --thread");

    expect(
      catchCliError(() =>
        pauseResumeCallOf(ctxOf("run", { pause: "p1", decision: "{}", "answered-by": "mgr" }), {
          ownerId: "alice",
        }),
      ).message,
    ).toContain("not both");

    expect(
      catchCliError(() =>
        pauseResumeCallOf(ctxOf("run", { pause: "p1", decision: "{}", reply: "yes" }), {}),
      ).message,
    ).toContain("pass --decision <json> or --reply <text> with --pause, not both");

    const missingOpt = catchCliError(() => pauseResumeCallOf(ctxOf("run", { pause: "p1" }), {}));
    expect(missingOpt.code).toBe("usage.missing-option");
    expect(missingOpt.message).toContain(
      "agboss run --pause <pauseId> needs --decision <json> or --reply <text>",
    );

    const notJson = catchCliError(() =>
      pauseResumeCallOf(ctxOf("run", { pause: "p1", decision: "{bad" }), {}),
    );
    expect(notJson.code).toBe("input.not-json");
    expect(notJson.message).toContain("option --decision is not valid JSON");

    expect(
      catchCliError(() => pauseResumeCallOf(ctxOf("run", { pause: "p1", reply: "  \t " }), {}))
        .message,
    ).toContain("option --reply needs non-empty text");

    expect(
      pauseResumeCallOf(
        ctxOf("run", { pause: "p1", decision: '{"ok":true}' }, { positionals: ["   "] }),
        {},
      ),
    ).toStrictEqual({
      request: { pauseId: "p1", decision: { ok: true } },
    });
    expect(
      pauseResumeCallOf(
        ctxOf("run", { pause: "p1", decision: '{"ok":true}', "answered-by": "mgr-1" }),
        {},
      ),
    ).toStrictEqual({
      request: { pauseId: "p1", decision: { ok: true } },
      actor: { id: "mgr-1" },
    });

    expect(pauseResumeCallOf(ctxOf("run", { pause: "p1", reply: "approve 50" }), {})).toStrictEqual(
      {
        request: { pauseId: "p1", reply: "approve 50" },
      },
    );
    expect(
      pauseResumeCallOf(
        ctxOf("run", { pause: "p1", reply: "approve 50", "answered-by": "mgr-1" }),
        {},
      ),
    ).toStrictEqual({
      request: { pauseId: "p1", reply: "approve 50" },
      actor: { id: "mgr-1" },
    });
  });

  it("resumeCommandFor and cliPendingPausesOf handle multi-page listings, optional fields and empty-listing fallback", async () => {
    expect(resumeCommandFor("p1", PauseRespondent.Owner, "default", undefined)).toBe(
      "agboss run --pause p1 --decision '<json>' --json",
    );
    expect(resumeCommandFor("p1", PauseRespondent.Owner, "acme", "alice")).toBe(
      "agboss run --pause p1 --decision '<json>' --tenant acme --owner alice --json",
    );
    expect(resumeCommandFor("p2", PauseRespondent.Delegate, "acme", "ignored-owner")).toBe(
      "agboss run --pause p2 --decision '<json>' --tenant acme --answered-by <actor> --json",
    );

    const askedAt = new Date("2026-12-07T00:00:00.000Z");
    const expiresAt = new Date("2026-12-08T00:00:00.000Z");
    const baseOutput = asFixture<ExecutionOutput>({
      status: ExecutionStatus.Paused,
      isExternallyPaused: false,
      threadId: "t-1",
      executionId: "ex-1",
      tenantId: "acme",
      path: [],
      pending: [
        {
          pauseId: "fallback-1",
          kind: PauseKind.Approval,
          respondent: PauseRespondent.Owner,
          step: "agent-1",
          target: "refund-tool-approval",
          channel: "slack-channel",
          childExecutionId: "child-1",
          itemIndex: 2,
          input: { amount: 10 },
          toolCall: { tool: "refund-tool", callId: "c1" },
          assignees: ["lead"],
          externalRef: "ref-1",
          expiresAt,
        },
        {
          kind: PauseKind.ExternalTask,
          respondent: PauseRespondent.Delegate,
          step: "task-1",
          target: "task-target",
          input: { q: 1 },
        },
      ],
      spend: {
        costUsd: usd(0),
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        calls: [],
      },
    });

    // Multi-page listing with an unrelated execution filtered out and all optional fields covered
    const pages = asFixture<readonly Page<ListedPause>[]>([
      {
        items: [
          {
            pauseId: "other-ex-pause",
            pauseKey: "acme:other",
            tenantId: "acme",
            respondent: PauseRespondent.Owner,
            step: "s",
            target: "t",
            kind: PauseKind.ExternalTask,
            input: {},
            trail: [],
            status: PauseStatus.Pending,
            rootExecutionId: "ex-other",
            threadId: "t-other",
            askedAt,
          },
          {
            pauseId: "listed-full",
            pauseKey: "acme:listed-full",
            tenantId: "acme",
            respondent: PauseRespondent.Delegate,
            step: "step-a",
            target: "target-a",
            channel: "chan-a",
            childExecutionId: "child-a",
            itemIndex: 0,
            kind: PauseKind.Approval,
            input: { k: 1 },
            toolCall: { tool: "t", callId: "c" },
            assignees: ["ops"],
            externalRef: "ext-1",
            trail: [],
            status: PauseStatus.Pending,
            rootExecutionId: "ex-1",
            threadId: "t-1",
            askedAt,
            expiresAt,
          },
        ],
        nextCursor: "cursor-2",
      },
      {
        items: [
          {
            pauseKey: "acme:minimal",
            tenantId: "acme",
            respondent: PauseRespondent.Owner,
            step: "step-b",
            target: "target-b",
            kind: PauseKind.ExternalTask,
            input: { k: 2 },
            trail: [],
            status: PauseStatus.Pending,
            rootExecutionId: "ex-1",
            threadId: "t-1",
            askedAt,
          },
        ],
      },
    ]);
    const seenQueries: unknown[] = [];
    let callIdx = 0;
    const listedItems = await cliPendingPausesOf(
      {
        listPauses: (query) => {
          seenQueries.push(query);
          const page = pages[callIdx] ?? { items: [] };
          callIdx += 1;
          return Promise.resolve(page);
        },
      },
      baseOutput,
      "alice",
    );

    expect(seenQueries).toStrictEqual([
      {
        tenantId: "acme",
        status: PauseStatus.Pending,
        includePauseIds: true,
        limit: 1000,
      },
      {
        tenantId: "acme",
        status: PauseStatus.Pending,
        includePauseIds: true,
        limit: 1000,
        cursor: "cursor-2",
      },
    ]);
    expect(listedItems).toStrictEqual([
      {
        pauseId: "listed-full",
        pauseKey: "acme:listed-full",
        kind: PauseKind.Approval,
        respondent: PauseRespondent.Delegate,
        step: "step-a",
        target: "target-a",
        channel: "chan-a",
        childExecutionId: "child-a",
        itemIndex: 0,
        input: { k: 1 },
        toolCall: { tool: "t", callId: "c" },
        assignees: ["ops"],
        externalRef: "ext-1",
        expiresAt: "2026-12-08T00:00:00.000Z",
        resumeCommand:
          "agboss run --pause listed-full --decision '<json>' --tenant acme --answered-by <actor> --json",
      },
      {
        pauseId: "",
        pauseKey: "acme:minimal",
        kind: PauseKind.ExternalTask,
        respondent: PauseRespondent.Owner,
        step: "step-b",
        target: "target-b",
        input: { k: 2 },
        resumeCommand:
          "agboss run --pause '' --decision '<json>' --tenant acme --owner alice --json",
      },
    ]);

    // Empty listing fallback to result.pending
    const fallbackItems = await cliPendingPausesOf(
      { listPauses: () => Promise.resolve({ items: [] }) },
      baseOutput,
      undefined,
    );
    expect(fallbackItems).toStrictEqual([
      {
        pauseId: "fallback-1",
        kind: PauseKind.Approval,
        respondent: PauseRespondent.Owner,
        step: "agent-1",
        target: "refund-tool-approval",
        channel: "slack-channel",
        childExecutionId: "child-1",
        itemIndex: 2,
        input: { amount: 10 },
        toolCall: { tool: "refund-tool", callId: "c1" },
        assignees: ["lead"],
        externalRef: "ref-1",
        expiresAt: "2026-12-08T00:00:00.000Z",
        resumeCommand: "agboss run --pause fallback-1 --decision '<json>' --tenant acme --json",
      },
      {
        pauseId: "",
        kind: PauseKind.ExternalTask,
        respondent: PauseRespondent.Delegate,
        step: "task-1",
        target: "task-target",
        input: { q: 1 },
        resumeCommand:
          "agboss run --pause '' --decision '<json>' --tenant acme --answered-by <actor> --json",
      },
    ]);
  });
});

describe("hasAgbossField", () => {
  it("is exactly false for a missing, non-JSON or agboss-less package.json and true for one with the field", () => {
    const root = tempDir();
    const file = join(root, "package.json");
    expect(hasAgbossField(file)).toBe(false);
    writeFileSync(file, "{ not json");
    expect(hasAgbossField(file)).toBe(false);
    writeFileSync(file, "{}");
    expect(hasAgbossField(file)).toBe(false);
    writeFileSync(file, '{"agboss":{}}');
    expect(hasAgbossField(file)).toBe(true);
  });
});

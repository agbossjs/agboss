/**
 * #589, #1609 — an id from a JS caller may be no text at all. Every entry looks for the thread's workflow, its queued root
 * and its record by the ids it is given, so each refuses such an id by its rule (`length`) before any of that: never a
 * `TypeError` from the check itself, never a read under it.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { KeyTextRule, ValidationError } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  echoSeen,
  KeyEchoApplication,
  KeyedEffectStart,
  resetEchoSeen,
} from "./fixtures/key-echo.application.js";

const echo = testWith(KeyEchoApplication);
beforeEach(resetEchoSeen);

const NOT_TEXTS: readonly (readonly [string, unknown])[] = [
  ["null", null],
  ["a number", 42],
  ["an object", { id: "bob" }],
  ["an array of one text", ["bob"]],
  ["true", true],
];

const failureOf = (work: () => Promise<unknown>): Promise<unknown> =>
  Promise.resolve()
    .then(work)
    .then(
      () => "nothing",
      (error: unknown) => error,
    );

interface Ids {
  readonly tenantId?: string;
  readonly ownerId?: string;
}

/** Every entry that finds a thread by its id. */
const byThread = (
  app: TestApp,
  thread: string,
  ids: Ids,
): Record<string, () => Promise<unknown>> => ({
  cancel: () => app.cancel(thread, ids),
  stop: () => app.stop(thread, ids),
  pause: () => app.pause(thread, { ...ids, reason: "a look" }),
  unpause: () => app.unpause(thread, ids),
  steer: () => app.steer(thread, { ...ids, actor: { id: "op" }, instruction: "go on" }),
});

describe("#589: an id that is no text", () => {
  echo.for(NOT_TEXTS)("as a thread's: %s is refused by each entry", async ([, given], { app }) => {
    const threadId = given as string;
    const entries = {
      ...byThread(app, threadId, {}),
      execute: () => execute(app, KeyedEffectStart, { text: "order:1" }, { threadId }),
    };

    for (const [entry, call] of Object.entries(entries)) {
      const failure = await failureOf(call);
      expect(failure, entry).toBeInstanceOf(ExecutionError.InvalidThreadId);
      expect(String(failure), entry).toContain(KeyTextRule.Length);
    }
    expect(echoSeen.ran).toBe(0);
  });

  echo.for(NOT_TEXTS)("as an owner's: %s is refused by each entry", async ([, given], { app }) => {
    const ownerId = given as string;

    for (const [entry, call] of Object.entries(byThread(app, "thread-1", { ownerId }))) {
      const failure = await failureOf(call);
      expect(failure, entry).toBeInstanceOf(ValidationError.DtoInvalid);
      expect(String(failure), entry).toContain("ownerId");
    }
  });

  echo.for(NOT_TEXTS)("as a tenant's: %s is refused by each entry", async ([, given], { app }) => {
    const tenantId = given as string;
    const call = { tenantId, ownerId: "bob" };
    const entries = {
      ...byThread(app, "thread-1", { tenantId }),
      execute: () => execute(app, KeyedEffectStart, { text: "order:1" }, { tenant: { tenantId } }),
      resume: () => app.resume({ pauseId: "p-1", decision: { approved: true } }, call),
      setPauseTimeout: () => app.setPauseTimeout({ pauseId: "p-1", timeout: hours(1) }, call),
      reassignPause: () => app.reassignPause({ pauseId: "p-1", reason: "away" }, call),
    };

    for (const [entry, ask] of Object.entries(entries)) {
      const failure = await failureOf(ask);
      expect(failure, entry).toBeInstanceOf(ValidationError.DtoInvalid);
      expect(String(failure), entry).toContain("tenantId");
    }
  });
});

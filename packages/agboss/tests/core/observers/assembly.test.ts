import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { describe, expect, it } from "vitest";
import { Injectable, Observer } from "../../../src/index.js";
import { closestHook } from "../../../src/components/observer-checks.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { createSqliteTurnStore } from "../../../src/turns/index.js";
import { applicationWith } from "./fixture.js";

/** A typo next to a real hook: compiles, rejected at assembly with the hook it meant. */
@Observer()
class TypoObserver {
  onAgentStart(): void {
    /* real hook */
  }
  onAgentStarted(): void {
    /* never a hook */
  }
}

/** No hook at all. */
@Observer()
class EmptyObserver {}

/** Only a misspelled hook: rejected by `tsc` already (at its decorator), and at assembly. */
// @ts-expect-error — OnlyTypo shares no hook with ExecutionObserver
@Observer()
class OnlyTypo {
  onToolFinish(): void {
    /* never a hook */
  }
}

/** Lifecycle hooks are not observer hooks, and not typos either. */
@Observer()
class LifecycleObserver {
  onInit(): void {
    /* lifecycle */
  }
  onStart(): void {
    /* lifecycle */
  }
  onReady(): void {
    /* lifecycle */
  }
  onStop(): void {
    /* lifecycle */
  }
  onBeforeDestroy(): void {
    /* lifecycle */
  }
  onDestroy(): void {
    /* lifecycle */
  }
  onAgentStart(): void {
    /* real hook */
  }
}

/** Only the pause / resume hooks (#244): a valid observer. */
@Observer()
class PauseObserver {
  onExecutionPause(): void {
    /* real hook */
  }
  onExecutionResume(): void {
    /* real hook */
  }
}

/** A typo of the pause hook next to the real one. */
@Observer()
class PausedTypo {
  onExecutionPause(): void {
    /* real hook */
  }
  onWorkflowPaused(): void {
    /* never a hook */
  }
}

/** Only the refused-request hook (#246): a valid observer. */
@Observer()
class RejectedObserver {
  onExecutionRejected(): void {
    /* real hook */
  }
}

/** The PII policy hooks removed in #120 PR 1: never emitted, so an observer with them fails. */
@Observer()
class PiiPolicyObserver {
  onExecutionRejected(): void {
    /* real hook */
  }
  onPiiPolicyStart(): void {
    /* removed hook */
  }
}

/** A typo of the refused-request hook next to the real one. */
@Observer()
class RejectedTypo {
  onExecutionRejected(): void {
    /* real hook */
  }
  onExecutionRejection(): void {
    /* never a hook */
  }
}

const assemblyError = async (observers: Parameters<typeof applicationWith>[1]): Promise<string> =>
  createTestAppWith(applicationWith("checked-workflow", observers), {
    processEnv: {},
    gateway: createScriptedGateway(new ScriptBook()),
  }).then(
    async (app) => {
      await app.close();
      return "assembled";
    },
    (error: unknown) => (error instanceof ConfigError.Component ? error.message : String(error)),
  );

describe("@Application observers are checked at assembly", () => {
  it("rejects a misspelled hook with a did-you-mean", async () => {
    expect(await assemblyError([TypoObserver])).toBe(
      "[observer.unknown-hook] TypoObserver.onAgentStarted is not an observer hook — did you mean onAgentStart?",
    );
  });

  it("rejects an observer that implements no hook", async () => {
    expect(await assemblyError([EmptyObserver])).toMatch(
      /^\[observer\.no-hooks\] EmptyObserver is listed in @Application observers but implements no hook/,
    );
  });

  it("rejects a class with only a misspelled hook, at tsc and at assembly", async () => {
    // @ts-expect-error — and listing it is refused by its type as well
    expect(await assemblyError([OnlyTypo])).toContain("did you mean onToolEnd?");
  });

  it("accepts lifecycle hooks next to observer hooks", async () => {
    expect(await assemblyError([LifecycleObserver])).toBe("assembled");
  });

  it("#244: knows onExecutionPause / onExecutionResume — accepted, and suggested for a typo", async () => {
    expect(await assemblyError([PauseObserver])).toBe("assembled");
    expect(await assemblyError([PausedTypo])).toBe(
      "[observer.unknown-hook] PausedTypo.onWorkflowPaused is not an observer hook — did you mean onExecutionPause?",
    );
    expect(closestHook("onWorkflowResumed")).toBe("onExecutionResume");
  });

  it("#246: knows onExecutionRejected — accepted, and suggested for a typo", async () => {
    expect(await assemblyError([RejectedObserver])).toBe("assembled");
    expect(await assemblyError([RejectedTypo])).toBe(
      "[observer.unknown-hook] RejectedTypo.onExecutionRejection is not an observer hook — did you mean onExecutionRejected?",
    );
  });

  it("#120: onPiiPolicyStart / onPiiPolicyEnd are removed — an observer with one fails", async () => {
    expect(await assemblyError([PiiPolicyObserver])).toMatch(
      /^\[observer\.unknown-hook\] PiiPolicyObserver\.onPiiPolicyStart is not an observer hook/,
    );
  });

  it("suggests the closest hook", () => {
    expect(closestHook("onExecutionStarted")).toBe("onExecutionStart");
    expect(closestHook("onExecutionEror")).toBe("onExecutionError");
    expect(closestHook("onToolFinish")).toBe("onToolEnd");
  });
});

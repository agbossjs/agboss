import { describe, expectTypeOf, it } from "vitest";
import type {
  CancelledExecutionOutput,
  ChildExecutionRecord,
  EndedChildRecord,
  ExecutionOutput,
  FinishedExecutionOutput,
  MissingGeneratedTypes,
  PausedExecutionOutput,
  StoppedExecutionOutput,
  WorkflowExecutionOutput,
  WorkflowFinishedExecutionOutput,
} from "../../src/index.js";
import { ChildExecutionStatus, ExecutionStatus, isFinish } from "../../src/index.js";
import type { ErrorRecord } from "../../src/core/error-record.js";
import type { ComponentRecord } from "../../src/flow/runtime/records.js";
import type { PendingPause } from "../../src/pause/types.js";
import {
  ManualQuoteWorkflowFinish,
  QuoteRefusedWorkflowFinish,
  QuoteWorkflowFinish,
  type QuoteDto,
  type QuoteRefusedDto,
  type QuoteRequestDto,
  type QuoteWorkflowStart,
} from "../flow/fixtures/units.fixture.js";

/** Unbranded classes representing a start and a finish before `agboss check` has generated types. */
class UnbrandedStart {
  readonly kind = "start";
}
class UnbrandedFinish {
  readonly kind = "finish";
}

/** #1341: an execution's outcome is a union on `status`: a cancel and a stop are outcomes, not errors. */
describe("#1341: ExecutionOutput is a union on status", () => {
  it("the four statuses are the four members", () => {
    expectTypeOf<ExecutionOutput["status"]>().toEqualTypeOf<
      | ExecutionStatus.Finished
      | ExecutionStatus.Paused
      | ExecutionStatus.Stopped
      | ExecutionStatus.Cancelled
    >();
    expectTypeOf<ExecutionOutput>().toEqualTypeOf<
      | FinishedExecutionOutput
      | PausedExecutionOutput
      | StoppedExecutionOutput
      | CancelledExecutionOutput
    >();
  });

  it("narrowing on status gives `finish` and `output` only to Finished, `pending` to Paused", () => {
    const narrowed = (result: ExecutionOutput<{ id: string }>): string => {
      switch (result.status) {
        case ExecutionStatus.Finished:
          expectTypeOf(result.output).toEqualTypeOf<{ id: string }>();
          expectTypeOf(result.finish).toEqualTypeOf<ComponentRecord>();
          expectTypeOf(result.pending).toEqualTypeOf<readonly []>();
          return result.output.id;
        case ExecutionStatus.Paused:
          expectTypeOf(result.pending).toEqualTypeOf<readonly PendingPause[]>();
          expectTypeOf(result.output).toEqualTypeOf<undefined>();
          return "paused";
        case ExecutionStatus.Stopped:
        case ExecutionStatus.Cancelled:
          expectTypeOf(result.reason).toEqualTypeOf<string | undefined>();
          expectTypeOf(result.pending).toEqualTypeOf<readonly []>();
          expectTypeOf(result.finish).toEqualTypeOf<undefined>();
          return result.status;
      }
    };

    expectTypeOf(narrowed).returns.toBeString();
  });

  it("before narrowing, `output` and `finish` read through optional chaining", () => {
    const early = (result: ExecutionOutput<{ id: string }>) => result.output?.id;

    expectTypeOf(early).returns.toEqualTypeOf<string | undefined>();
  });

  it("a cancel and a stop carry the base of every outcome", () => {
    expectTypeOf<CancelledExecutionOutput>().toHaveProperty("compensations");
    expectTypeOf<StoppedExecutionOutput>().toHaveProperty("spend");
    expectTypeOf<CancelledExecutionOutput["status"]>().toEqualTypeOf<ExecutionStatus.Cancelled>();
    expectTypeOf<StoppedExecutionOutput["status"]>().toEqualTypeOf<ExecutionStatus.Stopped>();
  });
});

describe("#1341: ComponentRecord, WorkflowExecutionOutput, and isFinish", () => {
  it("ComponentRecord defaults name to string and preserves a literal name", () => {
    expectTypeOf<ComponentRecord["name"]>().toEqualTypeOf<string>();
    expectTypeOf<ComponentRecord<"approved-finish">["name"]>().toEqualTypeOf<"approved-finish">();
  });

  it("before codegen, WorkflowExecutionOutput keeps Finished with MissingGeneratedTypes", () => {
    expectTypeOf<WorkflowFinishedExecutionOutput<typeof UnbrandedStart>>().toEqualTypeOf<
      FinishedExecutionOutput<MissingGeneratedTypes>
    >();
    const handle = (result: WorkflowExecutionOutput<typeof UnbrandedStart>) => {
      if (result.status === ExecutionStatus.Finished) {
        expectTypeOf(result.output).toEqualTypeOf<MissingGeneratedTypes>();
        expectTypeOf(result.finish).toEqualTypeOf<ComponentRecord>();
        return result.output;
      }
      return undefined;
    };
    expectTypeOf(handle).returns.toEqualTypeOf<MissingGeneratedTypes | undefined>();
  });

  it("post-codegen, WorkflowExecutionOutput distributes finishes and isFinish narrows output", () => {
    const handle = (result: WorkflowExecutionOutput<typeof QuoteWorkflowStart>) => {
      if (isFinish(result, QuoteWorkflowFinish)) {
        expectTypeOf(result.status).toEqualTypeOf<ExecutionStatus.Finished>();
        expectTypeOf(result.finish).toEqualTypeOf<ComponentRecord<"quote-workflow-finish">>();
        expectTypeOf(result.output).toEqualTypeOf<QuoteDto>();
        return result.output;
      }
      if (isFinish(result, QuoteRefusedWorkflowFinish)) {
        expectTypeOf(result.status).toEqualTypeOf<ExecutionStatus.Finished>();
        expectTypeOf(result.finish).toEqualTypeOf<
          ComponentRecord<"quote-refused-workflow-finish">
        >();
        expectTypeOf(result.output).toEqualTypeOf<QuoteRefusedDto>();
        return result.output;
      }
      if (isFinish(result, ManualQuoteWorkflowFinish)) {
        expectTypeOf(result.status).toEqualTypeOf<ExecutionStatus.Finished>();
        expectTypeOf(result.finish).toEqualTypeOf<
          ComponentRecord<"manual-quote-workflow-finish">
        >();
        expectTypeOf(result.output).toEqualTypeOf<QuoteRequestDto>();
        return result.output;
      }
      return result.status;
    };
    expectTypeOf(handle).returns.toEqualTypeOf<
      | QuoteDto
      | QuoteRefusedDto
      | QuoteRequestDto
      | ExecutionStatus.Paused
      | ExecutionStatus.Stopped
      | ExecutionStatus.Cancelled
    >();
  });

  it("isFinish on an unbranded finish narrows status without collapsing output", () => {
    const handle = (result: ExecutionOutput<{ id: string }>) => {
      if (isFinish(result, UnbrandedFinish)) {
        expectTypeOf(result.status).toEqualTypeOf<ExecutionStatus.Finished>();
        expectTypeOf(result.output).toEqualTypeOf<{ id: string }>();
        return result.output.id;
      }
      return undefined;
    };
    expectTypeOf(handle).returns.toEqualTypeOf<string | undefined>();
  });
});

describe("#1341: EndedChildRecord and ChildExecutionRecord are unions on status", () => {
  it("narrowing EndedChildRecord guarantees finish/output on Finished and error on Failed", () => {
    const handle = (child: EndedChildRecord): string => {
      switch (child.status) {
        case ChildExecutionStatus.Finished:
          expectTypeOf(child.finish).toEqualTypeOf<ComponentRecord>();
          expectTypeOf(child.output).toEqualTypeOf<unknown>();
          expectTypeOf(child.error).toEqualTypeOf<undefined>();
          return child.finish.name;
        case ChildExecutionStatus.Failed:
          expectTypeOf(child.error).toEqualTypeOf<ErrorRecord>();
          expectTypeOf(child.finish).toEqualTypeOf<undefined>();
          expectTypeOf(child.output).toEqualTypeOf<undefined>();
          return child.error.code;
        case ChildExecutionStatus.Stopped:
        case ChildExecutionStatus.Cancelled:
          expectTypeOf(child.reason).toEqualTypeOf<string | undefined>();
          expectTypeOf(child.error).toEqualTypeOf<ErrorRecord | undefined>();
          expectTypeOf(child.finish).toEqualTypeOf<undefined>();
          return child.status;
      }
    };
    expectTypeOf(handle).returns.toBeString();
  });

  it("narrowing ChildExecutionRecord guarantees the same fields plus pauses", () => {
    const handle = (child: ChildExecutionRecord): number => {
      switch (child.status) {
        case ChildExecutionStatus.Finished:
          expectTypeOf(child.finish).toEqualTypeOf<ComponentRecord>();
          expectTypeOf(child.error).toEqualTypeOf<undefined>();
          return child.pauses.length;
        case ChildExecutionStatus.Failed:
          expectTypeOf(child.error).toEqualTypeOf<ErrorRecord>();
          expectTypeOf(child.finish).toEqualTypeOf<undefined>();
          return child.pauses.length;
        case ChildExecutionStatus.Stopped:
        case ChildExecutionStatus.Cancelled:
          expectTypeOf(child.reason).toEqualTypeOf<string | undefined>();
          expectTypeOf(child.error).toEqualTypeOf<ErrorRecord | undefined>();
          return child.pauses.length;
      }
    };
    expectTypeOf(handle).returns.toBeNumber();
  });
});

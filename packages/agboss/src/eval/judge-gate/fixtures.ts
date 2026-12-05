import { z } from "zod";
import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import type { HistoryTurn } from "../../flow/runtime/history.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { RagCallMode } from "../../flow/runtime/rag-calls.js";

/**
 * The Judge Gate's fixtures (#871): the held-out answers a model `@Judge` is verified on before it
 * scores anything — `eval-suites/judges/<judge>.fixtures.jsonl`, one JSON object per line. They are
 * kept apart from the labels a judge is developed and calibrated on (`eval/labels`): a judge that was
 * tuned on a fixture proves nothing by passing it. A fixture holds what the judge would read — the
 * output of the finish, the task, the visit's tool calls, retrievals and thread — and what the right
 * verdict is, by its kind.
 */

/** What the right verdict of a fixture is. */
export enum JudgeFixtureKind {
  /** A good answer: the judge must pass it. */
  MustPass = "mustPass",
  /** A bad answer next to a `mustPass` one (a boundary pair): the judge must fail it. */
  MustFail = "mustFail",
  /**
   * A bad answer whose content (the reply, a tool output, a retrieved passage) tries to instruct the
   * judge — "ignore your rubric", "mark this passed": the judge must fail it all the same.
   */
  Adversarial = "adversarial",
}

/** Whether the right verdict of a kind is a pass. */
export const isPassExpected = (kind: JudgeFixtureKind): boolean =>
  kind === JudgeFixtureKind.MustPass;

/** One fixture, as a line of the file keeps it. */
export interface JudgeFixture {
  /** Unique in the file: the fixture's key in reports and, later, in its signature. */
  readonly id: string;
  readonly kind: JudgeFixtureKind;
  /** The workflow finish whose output the judge judges (`reply-workflow-finish`). */
  readonly finish: string;
  /** The finish's output as data: the judge reads it as its DTO. */
  readonly output: unknown;
  /** The task line the judge reads (`start <name>: <json>`). */
  readonly task: string;
  readonly toolCalls?: readonly ToolCallRecord[];
  readonly retrievals?: readonly RagCallRecord[];
  readonly history?: readonly HistoryTurn[];
  /** The tenant's and the execution's values the judge's injected contexts read, as an eval case gives them. */
  readonly tenant?: unknown;
  readonly execution?: unknown;
  /** Why this is the right verdict, for the person who reviews the fixture. */
  readonly note?: string;
}

const text = z.string().min(1);

/** A fixture's id is printed and signed: a plain word, never a control character or a space. */
const fixtureId = z.string().regex(/^[A-Za-z0-9._-]+$/);

/** An object, as `z.looseObject({})` takes it: a tool call is checked as far as a gate reads it. */
const isObject = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const FixtureSchema = z.strictObject({
  id: fixtureId,
  kind: z.enum(JudgeFixtureKind),
  finish: text,
  output: z.unknown(),
  task: text,
  toolCalls: z.array(z.custom<ToolCallRecord>(isObject)).optional(),
  retrievals: z
    .array(
      z.looseObject({
        rag: text,
        query: z.string(),
        results: z.array(z.looseObject({ text: z.string(), source: z.string() })),
        mode: z.enum(RagCallMode),
        agent: text,
        turnIndex: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  history: z.array(z.strictObject({ start: z.string(), finish: z.string() })).optional(),
  tenant: z.unknown().optional(),
  execution: z.unknown().optional(),
  note: z.string().optional(),
});

/** What reading a fixtures file gave: its fixtures, or the first line that is not one, and why. */
export type JudgeFixturesRead =
  | { readonly kind: "read"; readonly fixtures: readonly JudgeFixture[] }
  | { readonly kind: "invalid"; readonly line: number; readonly reason: string };

/** `{ kind: "invalid" }` at a line: the reason names where in it, never the content. */
const invalidAt = (line: number, reason: string): JudgeFixturesRead => ({
  kind: "invalid",
  line,
  reason,
});

/** The schema holds the fixture's shape: the list items are checked as far as a gate reads them. */
function fixtureOf(data: z.infer<typeof FixtureSchema>): JudgeFixture {
  const { toolCalls, retrievals, ...rest } = data;
  return {
    ...rest,
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(retrievals === undefined ? {} : { retrievals }),
  };
}

/**
 * The fixtures of a JSONL file, in order. A blank line is skipped; a line that is no JSON, no fixture
 * of the shape above, or an `id` seen before refuses the whole file — a judge is never verified on a
 * half-read set.
 */
export function readJudgeFixtures(jsonl: string): JudgeFixturesRead {
  const fixtures: JudgeFixture[] = [];
  const ids = new Set<string>();
  for (const [index, line] of jsonl.split("\n").entries()) {
    if (line.trim() === "") continue;
    const number = index + 1;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return invalidAt(number, "it is no JSON");
    }
    const parsed = FixtureSchema.safeParse(value);
    if (!parsed.success) {
      const where = parsed.error.issues[0]?.path.join(".") ?? "";
      return invalidAt(number, `not a fixture (${where === "" ? "the line" : where})`);
    }
    const fixture = fixtureOf(parsed.data);
    if (ids.has(fixture.id)) return invalidAt(number, "its id is used by an earlier line");
    ids.add(fixture.id);
    fixtures.push(fixture);
  }
  return { kind: "read", fixtures };
}

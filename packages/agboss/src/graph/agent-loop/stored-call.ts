import { meshLimitBodyOf } from "../../mesh/mesh-wire.js";
import type { ToolOutput } from "../../tools/index.js";
import type { StoredToolCall, StoredToolFiles, ToolTask } from "./state.js";
import type { CallReminders } from "./call-reminders.js";
import type { ToolCallStop } from "./tool-stops.js";
import type { RagCallBody } from "../../flow/runtime/rag-calls.js";

/** How a guarded call ended, as far as the stored call needs it. */
export interface EndedToolCall {
  /** What the tool gave; none when it was refused, answered by an interceptor or stopped. */
  readonly output?: ToolOutput<unknown>;
  /** How an interceptor stopped it (#384). */
  readonly stop?: ToolCallStop;
  /** The files of its result its model reads (#899). */
  readonly files?: StoredToolFiles;
  /** The searches of knowledge bases it made (#887). */
  readonly searches?: readonly RagCallBody[];
  /** Its trusted guides and its data's frame (#1527). */
  readonly reminders?: CallReminders;
  /** The tool ran, and its answer is withheld (#1763). */
  readonly isAnswerWithheld?: true | undefined;
  /** The call left an outbound call of unknown outcome (#1843). */
  readonly unknownCall?: { readonly callId?: string } | undefined;
}

/**
 * A finished call as the loop stores it, with the stop of an interceptor that stopped it (#384) and
 * the mesh limit its tool met (#398) — plain data, so a restart fails the step the same way.
 */
export function storedCallOf(
  task: ToolTask,
  content: string,
  ended: EndedToolCall,
): StoredToolCall {
  const { stop, output } = ended;
  const meshLimit = meshLimitBodyOf(output?.kind === "error" ? output.cause : undefined);
  return {
    callId: task.callId,
    tool: task.tool,
    content,
    ...(stop === undefined ? {} : { stop }),
    ...(meshLimit === undefined ? {} : { meshLimit }),
    ...(ended.isAnswerWithheld === undefined ? {} : { isAnswerWithheld: true }),
    ...(ended.unknownCall === undefined ? {} : { unknownCall: ended.unknownCall }),
    ...(ended.files === undefined ? {} : { files: ended.files }),
    ...(ended.searches === undefined || ended.searches.length === 0
      ? {}
      : { searches: ended.searches }),
    ...remindersOf(ended.reminders),
  };
}

/** A call's guides and its data's frame as stored (#1527): only what it has. */
const remindersOf = (
  reminders: CallReminders | undefined,
): Pick<StoredToolCall, "reminders" | "data"> =>
  reminders === undefined
    ? {}
    : {
        data: reminders.data,
        ...(reminders.reminders === undefined ? {} : { reminders: reminders.reminders }),
      };

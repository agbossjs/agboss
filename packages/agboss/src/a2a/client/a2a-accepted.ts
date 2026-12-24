import { Message, type Task } from "@a2a-js/sdk";
import { z } from "zod";
import { parsedStoredJson } from "../../infrastructure/stored-step.js";
import type { Accepted, AcceptFacts, AcceptResult } from "./a2a-message.js";

/** The reply message a store kept as JSON text. */
const replyOf = (text: string): Message =>
  Message.fromJSON(
    parsedStoredJson({ what: "a2a call reply message", text, schema: z.looseObject({}) }),
  );

/** An accepted answer from what was stored. */
export function acceptedOf(
  result: AcceptResult,
  answer: Task | Message | undefined,
  isNew: boolean,
  messageId: string,
): Accepted {
  if (result.kind === "message") {
    const message =
      answer !== undefined && "messageId" in answer ? answer : replyOf(result.message);
    return {
      taskId: undefined,
      contextId: message.contextId,
      task: undefined,
      message,
      isNew,
      messageId,
      isMeshed: result.mesh,
      isRefused: false,
      ...factsOf(result),
    };
  }
  const task = answer !== undefined && !("messageId" in answer) ? answer : undefined;
  return {
    taskId: result.taskId,
    contextId: result.contextId,
    task,
    message: undefined,
    isNew,
    messageId,
    isMeshed: result.mesh,
    isRefused: result.refused === true,
    ...factsOf(result),
  };
}

/** The facts an accept stored (#810), as an accepted answer carries them. */
const factsOf = (result: AcceptResult): AcceptFacts => ({
  ...(result.bodyHash === undefined ? {} : { bodyHash: result.bodyHash }),
  ...(result.acceptedAt === undefined ? {} : { acceptedAt: result.acceptedAt }),
});

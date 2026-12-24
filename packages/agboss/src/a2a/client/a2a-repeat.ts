import { isCallToAGBoss } from "../../mesh/remote-answer-watch.js";
import { isRecord, parsedJson } from "../../models/calls/event-stream.js";

/** The methods that hand an agent a message, by JSON-RPC (A2A v1.0, v0.3) and by HTTP+JSON. */
const SEND_METHOD = /^(?:Send(?:Streaming)?Message|message\/(?:send|stream))$/u;
const SEND_PATH = /\/message:(?:send|stream)$/u;

/** Whether a request hands the agent a message, which may make it work; any other reads, or asks for a cancel again. */
function isSend(url: string, body: unknown): boolean {
  if (SEND_PATH.test(new URL(url).pathname)) return true;
  const message = typeof body === "string" ? parsedJson(body) : undefined;
  return (
    isRecord(message) && typeof message.method === "string" && SEND_METHOD.test(message.method)
  );
}

/**
 * Whether a request the agent refused with a `401` may go out again with a renewed secret (#1619). A `401` does not prove that
 * nothing ran (`remote-answer.ts`), so a message is sent again only to an agent the caller declares an AGBoss application, which
 * knows it by its `messageId` (`callPeerOf`); to any other its outcome stays unknown.
 */
export const mayRepeatA2A = (url: string, body: unknown): boolean =>
  !isSend(url, body) || isCallToAGBoss();

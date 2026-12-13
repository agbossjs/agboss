import { EventReader } from "../event-stream-lines.js";

/**
 * The events of an answer's body: each `data:` payload that is JSON, in order, as the body brings them
 * (one reader of events for the guard and for this: #1329). A line that is no JSON says nothing.
 */
export async function* eventsOf(response: Response): AsyncGenerator<unknown, void> {
  const body = response.body;
  if (body === null) return;
  const reader = new EventReader();
  const decoder = new TextDecoder();
  // an event with no data line has no JSON: `String(undefined)` is none, as a line that is no JSON is
  const parse = (data: string | undefined): unknown[] => {
    try {
      return [JSON.parse(String(data))];
    } catch {
      return [];
    }
  };
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    for (const event of reader.push(decoder.decode(chunk, { stream: true })))
      yield* parse(event.data);
  }
  for (const event of reader.push(decoder.decode())) yield* parse(event.data);
  yield* parse(reader.finish()?.data);
}

/** A helper that posts with `fetch`: the service that calls it does I/O, though its own file shows none. */
export function post(text: string): Promise<unknown> {
  return fetch("https://notify.example", { method: "POST", body: text });
}

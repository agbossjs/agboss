import type { ServerResponse } from "node:http";

/**
 * What the control plane answers (#1626): `{ ok: true, data }`, or `{ ok: false, error: { code, message } }` — the
 * message a fixed text of the plane's own, never a value of the request, a token or a store's error.
 */

/** A request the plane refuses, with the status, code and text it answers. */
export class ControlPlaneRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ControlPlaneRefusal";
  }
}

/** One JSON answer; no cache keeps it: it holds what only this caller may read. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  res
    .writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...headers,
    })
    .end(JSON.stringify(body));
}

/** The answer of a read or a change that went through. */
export const sendData = (res: ServerResponse, data: unknown): void => {
  sendJson(res, 200, { ok: true, data });
};

/** The answer that refuses: its code and text only. */
export const sendError = (
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): void => {
  sendJson(res, status, { ok: false, error: { code, message } }, headers);
};

import type { App } from "../app/types.js";
import { createAppHttpHandler } from "./app-http-handler.js";
import type { AppHttpOptions } from "./app-http-types.js";

/**
 * `createAppHttpHandler(app, options).fetch`: the adapter as `(request: Request) => Promise<Response>`, for a runtime that
 * speaks the Web Fetch API (a serverless function, a worker) — every mount of the options, every probe.
 */
export function createAppFetchHandler<TApp>(
  app: App<TApp>,
  options: AppHttpOptions = {},
): (request: Request) => Promise<Response> {
  return createAppHttpHandler(app, options).fetch;
}

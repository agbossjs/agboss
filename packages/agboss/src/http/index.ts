/**
 * `@agboss/core/http` — the cloud HTTP runtime of an application with no dependency beyond `node:http` and the Web Fetch
 * API (#1617): `/livez` and `/readyz` of its health, its A2A and MCP endpoints, the webhooks of its channels, a control
 * plane and any route, and the drain on `SIGTERM`. `createAppHttpHandler` is the node listener and a fetch function,
 * `createAppFetchHandler` the fetch one alone, `serveAppHttp` a server with the drain wired.
 */
import "../polyfills/symbol-metadata.js";

export { createAppHttpHandler } from "./app-http-handler.js";
export { createAppFetchHandler } from "./app-fetch-handler.js";
export { serveAppHttp } from "./app-http-server.js";
export type {
  AppHttpHandler,
  AppHttpOptions,
  ControlPlaneHttpMount,
  HttpEndpointMount,
  HttpRouteMount,
  HttpWebhookListener,
  HttpWebhookMount,
  NodeHttpWebhookListener,
  RawBodyWebhookListener,
  NodeHttpHandler,
  RawBodyWebhookRequest,
  RawBodyWebhookResponse,
  RunningAppHttpServer,
  ServeAppHttpOptions,
} from "./app-http-types.js";

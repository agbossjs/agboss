import { lazyLoad } from "../infrastructure/clock.js";

/**
 * Vitest, when this process runs in it. It is an optional peer: `agboss eval run` and `agboss test <workflow> --fuzz |
 * --chaos` (#1625) load these modules in a process of their own, in a project with another test runner or in a
 * production image without one — where importing `vitest` fails. So its absence is told by the one thing that needs it
 * (a `mockService`), never by an import.
 */
export const vitest: typeof import("vitest") | undefined = await lazyLoad(import("vitest")).catch(
  () => undefined,
);

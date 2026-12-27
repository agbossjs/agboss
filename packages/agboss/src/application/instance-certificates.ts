import type { BuildOptions } from "../app/app-deps.js";
import { lazyLoad, systemClock } from "../infrastructure/clock.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * The start's look at the live judges' certificates (#1664), before anything starts. Loaded only when the application ships one: every
 * other application starts as it did, and a judge without a certificate is refused when it is to score.
 */
export async function checkCertificates(
  assembled: AssembledApplication,
  options: BuildOptions,
): Promise<void> {
  // Stryker disable next-line ArrayDeclaration: "Stryker was here".certificate is undefined, so every() still returns true and exits early
  const judges = assembled.reflection?.scoring?.judges ?? [];
  if (judges.every((one) => one.certificate === undefined)) return;
  const { assertCertificates } = await lazyLoad(import("../reflection/certificate-check.js"));
  await assertCertificates(assembled, options, systemClock.now());
}

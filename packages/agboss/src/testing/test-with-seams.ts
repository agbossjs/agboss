import type { TracerProvider } from "@opentelemetry/api";
import type { Class } from "../components/injection.js";
import type { ApplicationAssembly } from "../application/assembly-options.js";
import { TEST_DEFAULT_PROFILE, type ProfileSelection } from "../config/profile-names.js";
import type { EnvironmentHooks } from "./environment-hooks.js";
import { TestSetupError } from "./errors.js";
import type { TracingAdapter } from "../tracing/index.js";

/** What `testWith` replaces of the application's own settings (#1328). */
export interface TestWithSeams {
  /** Replaces the application's `modelProvider` (#1328), as a profile's would: no implicit free provider — a test names its own. */
  readonly modelProvider?: Class | undefined;
  /** The `@Channel`s of the test, replacing the application's own `channels` (#1307, #1328). */
  readonly channels?: readonly Class[] | undefined;
  /** When the test's clock starts (#1328): a `Date` or an ISO 8601 text; default 2026-01-05 09:00 UTC. */
  readonly startAt?: Date | string | undefined;
  /** Where the application's spans go (#1328): tracing is on only with a `tracerProvider`. */
  readonly tracerProvider?: TracerProvider | TracingAdapter | undefined;
}

/** The variable `agboss test --profile <list>` sets (#1625): the profiles of the tests that name none. */
export const TEST_PROFILE_VARIABLE = "AGBOSS_TEST_PROFILE";

/** The profiles `agboss test --profile` names for the whole run; none when the variable is empty. */
function profileOfRun(): string | undefined {
  const named = process.env[TEST_PROFILE_VARIABLE]?.trim();
  return named === "" ? undefined : named;
}

/** What a test says of its profile and its stores. */
interface ProfiledTest {
  readonly profile?: ProfileSelection | undefined;
  readonly storage?: "listed" | undefined;
}

/**
 * The profile of a test: its own, else the run's. A test on the listed stores takes none from the run: a profile names a
 * database, or sets the variable its path is read from, and only the test itself says which one it opens.
 */
function profileOf({ profile, storage }: ProfiledTest): ProfileSelection | undefined {
  const named = profile ?? profileOfRun();
  if (profile === undefined && named !== undefined && storage === "listed")
    throw new TestSetupError({
      message: `${TEST_PROFILE_VARIABLE} (agboss test --profile) names a profile for the tests that name none, and this one runs on the stores the application lists (storage: "listed"): a run does not choose the database a test opens — name the test's profile beside it, profile: "test" for the one it has without the option`,
    });
  return named;
}

/** How a test's application is assembled: its profile (default the run's, else `test`), no idempotency keys, its replacements. */
export const assemblyOf = (
  options: TestWithSeams & ProfiledTest,
  { isModule = false }: Pick<EnvironmentHooks, "isModule"> = {},
): ApplicationAssembly => ({
  profile: isModule ? options.profile : profileOf(options),
  defaultProfile: TEST_DEFAULT_PROFILE,
  withoutIdempotencyKeys: true,
  replacements: { modelProvider: options.modelProvider, channels: options.channels },
});

/** The build option of the test's spans: none without a `tracerProvider`. */
export const tracingOf = ({
  tracerProvider,
}: TestWithSeams): { readonly tracerProvider?: TracerProvider | TracingAdapter } =>
  tracerProvider === undefined ? {} : { tracerProvider };

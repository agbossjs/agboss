import type { BuiltApplication } from "../application/create-app.js";
import type { ReflectionReads } from "../reflection/service.js";
import type { TestEnvironment } from "./environment.js";
import { checked } from "./test-app-parts.js";

/** `app.reflection` of a test app (#1664): the built application's own reads, through the test's environment. */
export function reflectionOf(
  environment: TestEnvironment,
  probed: () => Promise<BuiltApplication>,
): ReflectionReads {
  const read = <T>(work: (reads: ReflectionReads) => Promise<T>): Promise<T> =>
    checked(environment, async () => work((await probed()).app.reflection));
  return {
    summarize: (request) => read((reads) => reads.summarize(request)),
    detectHotspots: (request, thresholds) =>
      read((reads) => reads.detectHotspots(request, thresholds)),
    listAnomalies: (request) => read((reads) => reads.listAnomalies(request)),
    getSample: (request) => read((reads) => reads.getSample(request)),
  };
}

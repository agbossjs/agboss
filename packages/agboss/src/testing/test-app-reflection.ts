import type { BuiltApplication } from "../application/create-app.js";
import type { ReflectionReads } from "../reflection/service.js";
import type { TestEnvironment } from "./environment.js";
import { checked } from "./test-app-parts.js";

/** `app.reflection` of a test app (#1664): the built application's own reads, through the test's environment, once the rollups of the runs before it are written. */
export function reflectionOf(
  environment: TestEnvironment,
  probed: () => Promise<BuiltApplication>,
): ReflectionReads {
  const read = <T>(work: (reads: ReflectionReads) => Promise<T>): Promise<T> =>
    checked(environment, async () => {
      const { app, workflows } = await probed();
      // a run's rollup is written after its caller was answered: a test reads what its runs left, all of it
      await workflows[0]?.deps.reflection?.flush();
      return work(app.reflection);
    });
  return {
    summarize: (request) => read((reads) => reads.summarize(request)),
    detectHotspots: (request, thresholds) =>
      read((reads) => reads.detectHotspots(request, thresholds)),
    listAnomalies: (request) => read((reads) => reads.listAnomalies(request)),
    scoreSample: (request) => read((reads) => reads.scoreSample(request)),
    getSample: (request) => read((reads) => reads.getSample(request)),
  };
}

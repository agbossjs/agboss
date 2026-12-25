import type { ExperimentRecord } from "../experiments/record.js";
import { ExperimentDoc } from "../experiments/record-schema.js";
import { parsedStoredJson } from "./stored-step.js";

/** The experiment a stored document holds (#1665): `JSON.stringify` of the record, read back with its instants and durations; one rule for every store. */
export const experimentRecordOfText = (text: string): ExperimentRecord =>
  parsedStoredJson({ what: "experiment", text, schema: ExperimentDoc });

import type { Counter, Histogram, Meter } from "@opentelemetry/api";
import type { FrameworkLog } from "../infrastructure/logger.js";
import {
  PauseClosedReason,
  PauseResolution,
  type PauseRecord,
} from "../infrastructure/pause-record.js";
import { closedReasonOf } from "../infrastructure/pause-closing.js";
import type { PauseTally } from "../pause/pause-tally.js";
import { counterOf } from "./metrics-observer.js";
import { histogramOf } from "./model-metrics.js";
import { METRICS } from "./metric-catalog.js";

/**
 * The instance's pause counters (#943): told by the sites that apply a change, once each, on the
 * instance that applied it. Labels are the pause's workflow, its target and its channel (bounded by the
 * code) and a close's reason — never an id, a tenant, a thread or anything of the question. A
 * counter that throws is a warning (`metrics.pause-uncounted`), never the pause's failure.
 */

/** The histogram of `time_to_answer`, with its bucket bounds. */
function timeToAnswerOf(meter: Meter): Histogram {
  const { name, unit, description, buckets } = METRICS.pausesTimeToAnswer;
  return meter.createHistogram(name, {
    unit,
    description,
    ...(buckets === undefined ? {} : { advice: { explicitBucketBoundaries: [...buckets] } }),
  });
}

/** Seconds from asked to resolved; `undefined` when the pause has no resolution time. */
function secondsToAnswer(pause: PauseRecord): number | undefined {
  if (pause.resolvedAt === undefined) return undefined;
  const seconds = (pause.resolvedAt.getTime() - pause.askedAt.getTime()) / 1000;
  return Math.max(0, seconds);
}

/** A pause's labels: its workflow, its target and its channel (empty for a channel-less target). */
const labelsOf = (pause: PauseRecord) => ({
  workflow: pause.workflow,
  target: pause.target,
  channel: pause.channel ?? "",
});

/** What counts a pause's change on a counter: a counter that throws is a warning, never the pause's failure. */
function countingOf(log: FrameworkLog) {
  const guarded = (count: () => void): void => {
    try {
      count();
    } catch (error) {
      log.warn("metrics.pause-uncounted", `a pause count was not added: ${String(error)}`);
    }
  };
  const add = (counter: Counter, pause: PauseRecord, extra: Record<string, string> = {}): void => {
    guarded(() => {
      counter.add(1, { ...labelsOf(pause), ...extra });
    });
  };
  return { guarded, add };
}

/** The tally on `meter`. */
export function pauseTallyOn(meter: Meter, log: FrameworkLog): PauseTally {
  const opened = counterOf(meter, METRICS.pausesOpened);
  const closed = counterOf(meter, METRICS.pausesClosed);
  const timeoutChanged = counterOf(meter, METRICS.pausesTimeoutChanged);
  const reassigned = counterOf(meter, METRICS.pausesReassigned);
  const notTaken = counterOf(meter, METRICS.pausesAnswersNotTaken);
  const pollFailed = counterOf(meter, METRICS.pausesPollFailed);
  const timeToAnswer = timeToAnswerOf(meter);
  const deliveries = counterOf(meter, METRICS.channelDeliveries);
  const deliveryDuration = histogramOf(meter, METRICS.channelDeliveryDuration);
  const { guarded, add } = countingOf(log);
  return {
    delivered: (report) => {
      guarded(() => {
        const { channel, kind, outcome } = report;
        deliveries.add(1, { channel, kind, outcome });
        deliveryDuration.record(report.seconds, { channel, kind });
      });
    },
    opened: (pause) => {
      add(opened, pause);
    },
    closed: (pause) => {
      const reason = closedReasonOf(pause);
      add(closed, pause, { reason });
      const seconds = secondsToAnswer(pause);
      // a human's answer only: an expiry's decision, a cancel or a channel's own decision are not
      if (reason === PauseClosedReason.Answered && pause.resolution === PauseResolution.Replied)
        guarded(() => {
          if (seconds !== undefined) timeToAnswer.record(seconds, labelsOf(pause));
        });
    },
    timeoutChanged: (pause) => {
      add(timeoutChanged, pause);
    },
    reassigned: (pause) => {
      add(reassigned, pause);
    },
    pollFailed: (pause) => {
      add(pollFailed, pause);
    },
    answerNotTaken: (pause) => {
      const reason =
        pause.resolution === PauseResolution.TreeEnded
          ? PauseClosedReason.TreeEnded
          : PauseClosedReason.Cancelled;
      add(notTaken, pause, { reason });
    },
  };
}

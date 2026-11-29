/**
 * #1356 (files-pii mutation shard): the problems a `@FilePolicy` reports, word for word, the ttl rules, the
 * pool a child may have, how a profile's overlay merges, and what the rules say of a class that is no policy.
 */
import { describe, expect, it } from "vitest";
import { recordedOptionsOf } from "../../src/components/option-keys.js";
import { FileError } from "../../src/core/error-families/remote-errors.js";
import { fileConflict, fileRefused, FileRefusal } from "../../src/files/file-errors.js";
import {
  FilePolicy,
  filePolicyExcesses,
  filePolicyMetaOf,
  filePolicyViolations,
  fileLimitsUnder,
  overlaidFilePolicyMeta,
} from "../../src/files/file-policy.js";
import { filePolicyProblemsOf } from "../../src/files/file-policy-problems.js";
import { poolExcessOf } from "../../src/files/file-pool-excess.js";
import { ttlExcessOf, ttlProblemsOf } from "../../src/files/file-ttl.js";
import { MAX_TIMEOUT, timerProblemOf } from "../../src/units/timer-limits.js";
import { bytes, hours, kilobytes, Ttl } from "../../src/units/index.js";

const as = (value: unknown): never => value as never;

describe("#1356: the problems of a policy's sizes, count and timeout", () => {
  it("a policy that sets nothing, or sets what is whole, has none", () => {
    expect(filePolicyProblemsOf({})).toEqual([]);
    expect(
      filePolicyProblemsOf({
        maxFileSize: bytes(1),
        maxTotalFileSize: bytes(1),
        maxFiles: 1,
        fetchTimeout: as(1),
        ttl: as(1),
      }),
    ).toEqual([]);
  });

  it.each([0, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", null])(
    "%s is no size, no count",
    (bad) => {
      expect(filePolicyProblemsOf({ maxFileSize: as(bad) })).toContain(
        "maxFileSize is not a whole number of bytes from 1",
      );
      expect(filePolicyProblemsOf({ maxTotalFileSize: as(bad) })).toEqual([
        "maxTotalFileSize is not a whole number of bytes from 1",
      ]);
      expect(filePolicyProblemsOf({ maxFiles: as(bad) })).toEqual([
        "maxFiles is not a whole number from 1",
      ]);
    },
  );

  it("each wrong size is told in order, before the count, the timeout and the ttl", () => {
    expect(
      filePolicyProblemsOf({
        maxFileSize: as(0),
        maxTotalFileSize: as(0.5),
        maxFiles: 0,
        fetchTimeout: as(0),
        ttl: as(0),
      }),
    ).toEqual([
      "maxFileSize is not a whole number of bytes from 1",
      "maxTotalFileSize is not a whole number of bytes from 1",
      "maxFiles is not a whole number from 1",
      "fetchTimeout is not a whole number of milliseconds from 1",
      "ttl is not a whole number of milliseconds from 1, or Ttl.Forever",
    ]);
  });

  it("the timeout: whole from 1, within the longest timer, else told as the timer's own words", () => {
    const over = MAX_TIMEOUT + 1;

    expect(filePolicyProblemsOf({ fetchTimeout: as(MAX_TIMEOUT) })).toEqual([]);
    expect(filePolicyProblemsOf({ fetchTimeout: as(over) })).toEqual([
      timerProblemOf("fetchTimeout", over, MAX_TIMEOUT),
    ]);
    expect(filePolicyProblemsOf({ fetchTimeout: as(1.5) })).toEqual([
      "fetchTimeout is not a whole number of milliseconds from 1",
    ]);
    expect(filePolicyProblemsOf({ fetchTimeout: as("soon") })).toEqual([
      timerProblemOf("fetchTimeout", as("soon"), MAX_TIMEOUT),
    ]);
  });

  it("a file is never larger than the total, equal is fine, and one limit alone is never compared", () => {
    expect(
      filePolicyProblemsOf({ maxFileSize: kilobytes(2), maxTotalFileSize: kilobytes(1) }),
    ).toEqual(["maxFileSize is larger than maxTotalFileSize"]);
    expect(
      filePolicyProblemsOf({ maxFileSize: kilobytes(1), maxTotalFileSize: kilobytes(1) }),
    ).toEqual([]);
    expect(
      filePolicyProblemsOf({ maxFileSize: kilobytes(1), maxTotalFileSize: kilobytes(2) }),
    ).toEqual([]);
    expect(filePolicyProblemsOf({ maxFileSize: kilobytes(9) })).toEqual([]);
    expect(filePolicyProblemsOf({ maxTotalFileSize: kilobytes(1) })).toEqual([]);
  });
});

describe("#1356: the problems of the media types, the origins and the pool", () => {
  it("a media type is lower-case type/subtype, nothing else", () => {
    expect(filePolicyProblemsOf({ allowedMediaTypes: ["image/png", "text/plain"] })).toEqual([]);
    expect(
      filePolicyProblemsOf({ allowedMediaTypes: ["image/PNG", "image", "image/png; charset=x"] }),
    ).toEqual([
      'allowedMediaTypes entry "image/PNG" is not a lower-case type/subtype',
      'allowedMediaTypes entry "image" is not a lower-case type/subtype',
      'allowedMediaTypes entry "image/png; charset=x" is not a lower-case type/subtype',
    ]);
  });

  it("an origin is an https origin as `URL` writes it, with no path", () => {
    expect(filePolicyProblemsOf({ allowedOrigins: ["https://files.example"] })).toEqual([]);
    expect(
      filePolicyProblemsOf({
        allowedOrigins: [
          "http://files.example",
          "https://files.example/path",
          "not a url",
          "https://Files.example",
          "ftp://files.example",
        ],
      }),
    ).toEqual([
      'allowedOrigins entry "http://files.example" is not an https: origin (no path)',
      'allowedOrigins entry "https://files.example/path" is not an https: origin (no path)',
      'allowedOrigins entry "not a url" is not an https: origin (no path)',
      'allowedOrigins entry "https://Files.example" is not an https: origin (no path)',
      'allowedOrigins entry "ftp://files.example" is not an https: origin (no path)',
    ]);
  });

  it("each pool field is whole from 1 when it is set", () => {
    expect(filePolicyProblemsOf({ fetchPool: {} })).toEqual([]);
    expect(
      filePolicyProblemsOf({
        fetchPool: {
          maxConcurrent: 1,
          maxConcurrentPerTenant: 2,
          maxConcurrentPerOwner: 3,
          maxQueuedPerOwner: 4,
        },
      }),
    ).toEqual([]);
    expect(
      filePolicyProblemsOf({
        fetchPool: {
          maxConcurrent: 0,
          maxConcurrentPerTenant: 1.5,
          maxConcurrentPerOwner: as("2"),
          maxQueuedPerOwner: -1,
        },
      }),
    ).toEqual([
      "fetchPool.maxConcurrent is not a whole number from 1",
      "fetchPool.maxConcurrentPerTenant is not a whole number from 1",
      "fetchPool.maxConcurrentPerOwner is not a whole number from 1",
      "fetchPool.maxQueuedPerOwner is not a whole number from 1",
    ]);
  });
});

describe("#1356: the ttl rules", () => {
  it("a ttl is whole from 1 or for ever", () => {
    expect(ttlProblemsOf(undefined)).toEqual([]);
    expect(ttlProblemsOf(Ttl.Forever)).toEqual([]);
    expect(ttlProblemsOf(as(1))).toEqual([]);
    for (const bad of [0, 0.5, 1.5, -5, Number.NaN, "1", null])
      expect(ttlProblemsOf(as(bad))).toEqual([
        "ttl is not a whole number of milliseconds from 1, or Ttl.Forever",
      ]);
  });

  it("a child's ttl is above its parent's only when it is longer; for ever is longer than any", () => {
    expect(ttlExcessOf(hours(2), hours(3))).toEqual([
      `ttl ${String(hours(3))} is above ${String(hours(2))}`,
    ]);
    expect(ttlExcessOf(hours(3), hours(3))).toEqual([]);
    expect(ttlExcessOf(hours(3), hours(2))).toEqual([]);
    expect(ttlExcessOf(hours(3), Ttl.Forever)).toEqual([
      `ttl ${Ttl.Forever} is above ${String(hours(3))}`,
    ]);
    expect(ttlExcessOf(Ttl.Forever, hours(3))).toEqual([]);
    expect(ttlExcessOf(Ttl.Forever, Ttl.Forever)).toEqual([]);
  });
});

describe("#1356: a child's own pool", () => {
  it("is held to the numbers its parent really runs with, field by field", () => {
    expect(poolExcessOf({ maxConcurrent: 8 }, { maxConcurrent: 9 })).toEqual([
      "fetchPool.maxConcurrent 9 is above 8",
    ]);
    expect(poolExcessOf({ maxConcurrent: 8 }, { maxConcurrent: 8 })).toEqual([]);
    expect(poolExcessOf({ maxConcurrent: 8 }, undefined)).toEqual([]);
    expect(poolExcessOf(undefined, undefined)).toEqual([]);
  });

  it("beside the application's shared pool, it must be strictly smaller", () => {
    const second =
      "fetchPool is a second pool beside the application's shared one: make it smaller, or leave it out";

    expect(poolExcessOf(undefined, {})).toEqual([second]);
    expect(poolExcessOf(undefined, { maxConcurrent: 16 })).toEqual([second]);
    expect(poolExcessOf(undefined, { maxConcurrent: 2 })).toEqual([]);
    const wide = poolExcessOf(undefined, { maxConcurrent: 99 });
    expect(wide[0]).toBe("fetchPool.maxConcurrent 99 is above 16");
    expect(wide).not.toContain(second);
  });
});

describe("#1356: a profile's overlay on a policy", () => {
  const meta = { name: "p", maxFiles: 3, fetchPool: { maxConcurrent: 4 } };

  it("none leaves the policy; a pool merges field by field; no pool in the overlay keeps the policy's", () => {
    expect(overlaidFilePolicyMeta(meta, undefined)).toBe(meta);
    expect(overlaidFilePolicyMeta(meta, { fetchPool: { maxQueuedPerOwner: 3 } })).toEqual({
      name: "p",
      maxFiles: 3,
      fetchPool: { maxConcurrent: 4, maxQueuedPerOwner: 3 },
    });
    expect(overlaidFilePolicyMeta(meta, { maxFiles: 2 })).toEqual({
      name: "p",
      maxFiles: 2,
      fetchPool: { maxConcurrent: 4 },
    });
  });

  it("a policy with no pool and an overlay with none has none, not an empty one", () => {
    const merged = overlaidFilePolicyMeta({ name: "q" }, { maxFiles: 2 });

    expect("fetchPool" in merged).toBe(false);
    expect(
      overlaidFilePolicyMeta({ name: "q" }, { fetchPool: { maxConcurrent: 1 } }).fetchPool,
    ).toEqual({
      maxConcurrent: 1,
    });
  });
});

describe("#1356: a policy is recorded with its decorator's name and file", () => {
  @FilePolicy({ maxFiles: 2 })
  class Recorded {}

  it("the options are recorded as a FilePolicy's, the file is the caller's", () => {
    expect(recordedOptionsOf(Recorded).map((one) => one.decorator)).toEqual(["FilePolicy"]);
    expect(filePolicyMetaOf(Recorded)?.source).toMatch(/mutation-1356-file-policy\.test\.ts$/u);
    expect(filePolicyMetaOf(Recorded)?.name).toBe("recorded");
  });
});

describe("#1356: the rules of a class that is a policy or is none", () => {
  @FilePolicy({ maxFiles: 0, name: "broken-policy" })
  class Broken {}
  @FilePolicy({ maxFiles: 9 })
  class Wide {}
  @FilePolicy({ maxFiles: 2 })
  class Narrow {}
  class NoPolicy {
    readonly none = true;
  }

  it("no policy named, no violation; a class that is none is told by name", () => {
    expect(filePolicyViolations("workflow w", undefined, ["w"])).toEqual([]);
    expect(filePolicyViolations("workflow w", NoPolicy, ["w"])).toEqual([
      {
        code: "file-policy.not-a-file-policy",
        message: "workflow w: NoPolicy is not a @FilePolicy class — decorate it with @FilePolicy()",
        nodes: ["w"],
      },
    ]);
  });

  it("each problem of a policy is a violation naming where and which", () => {
    expect(filePolicyViolations("workflow w", Broken, ["w", "x"])).toEqual([
      {
        code: "file-policy.invalid",
        message: "workflow w: broken-policy: maxFiles is not a whole number from 1",
        nodes: ["w", "x"],
      },
    ]);
    expect(filePolicyViolations("workflow w", Narrow, ["w"])).toEqual([]);
  });

  it("a class that is no policy exceeds nothing; a narrower one exceeds what it widens", () => {
    expect(filePolicyExcesses(Narrow, NoPolicy)).toEqual([]);
    expect(filePolicyExcesses(undefined, NoPolicy)).toEqual([]);
    expect(filePolicyExcesses(Narrow, Wide)).toEqual(["maxFiles 9 is above 2"]);
    expect(filePolicyExcesses(Wide, Narrow)).toEqual([]);
  });

  it("a chain that holds no class sets nothing, and asks nobody about it", () => {
    const asked: unknown[] = [];

    const limits = fileLimitsUnder(
      (policy) => {
        asked.push(policy);
        return undefined;
      },
      undefined,
      undefined,
    );

    expect(asked).toEqual([]);
    expect(limits.maxFiles).toBe(5);
  });
});

describe("#1356: file errors", () => {
  it("a refusal tells its refusal, and the media type and size only when it has them", () => {
    const bare = fileRefused({ refusal: FileRefusal.InlineTooLarge });
    const full = fileRefused({
      refusal: FileRefusal.InlineTooLarge,
      mediaType: "image/png",
      sizeBytes: 12,
    });

    expect(bare).toBeInstanceOf(FileError.Refused);
    expect("mediaType" in bare).toBe(false);
    expect("sizeBytes" in bare).toBe(false);
    expect(full.mediaType).toBe("image/png");
    expect(full.sizeBytes).toBe(12);
  });

  it("a conflict names the id and says a file is saved once", () => {
    const conflict = fileConflict({ fileId: "f-1" });

    expect(conflict).toBeInstanceOf(FileError.Conflict);
    expect(conflict.fileId).toBe("f-1");
    expect(conflict.message).toBe("a file is saved once: another file is kept under this id");
  });
});

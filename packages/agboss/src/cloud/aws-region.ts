/**
 * An AWS region's name (#1618): `us-east-1`, `eu-central-2`, `cn-north-1`, `eusc-de-east-1` — its form, no list of them — put in a
 * host name, so nothing else.
 */
const REGION = /^[a-z]{2,4}(?:-[a-z]+)+-\d$/;

/** Whether `value` is a region's name (an unset one is not). */
export const isRegionName = (value: string | undefined): value is string =>
  REGION.test(String(value));

/** The domains of the partitions that have one of their own, by the first word of their regions' names. */
const DOMAINS: Readonly<Record<string, string>> = {
  cn: "amazonaws.com.cn",
  eusc: "amazonaws.eu",
};

/** The public host of an AWS service in `region`. */
export const awsHostOf = (service: string, region: string): string =>
  `${service}.${region}.${DOMAINS[region.split("-")[0] ?? ""] ?? "amazonaws.com"}`;

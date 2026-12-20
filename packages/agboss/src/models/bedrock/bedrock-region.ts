/** An AWS region's name (#1618): `us-east-1`, `eu-central-2`, `cn-north-1` — put in a host name, so nothing else. */
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

/** Whether `value` is a region's name (an unset one is not). */
export const isRegionName = (value: string | undefined): value is string =>
  REGION.test(String(value));

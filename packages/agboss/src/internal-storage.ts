/**
 * The core's own storage calls the CLI reads through `@agboss/core/internal` (#726): the period spend ledger of `gate run`
 * keeps its records in a bucket through the S3 calls the file store makes — conditional creates, listings, reads.
 */
export {
  S3Client,
  S3RequestError,
  type S3Credentials,
  type S3Location,
} from "./infrastructure/s3/s3-client.js";

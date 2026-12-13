/**
 * The core's own storage and indexing calls the CLI reads through `@agboss/core/internal`: the period spend ledger of
 * `gate run` keeps its records in a bucket through the S3 calls the file store makes — conditional creates, listings,
 * reads (#726) —, and `agboss rag index` reaches the application's embeddings services (#1519).
 */
export {
  S3Client,
  isS3RequestError,
  type S3Credentials,
  type S3Location,
} from "./infrastructure/s3/s3-client.js";
export { indexEmbeddingServicesOf } from "./components/index-embeddings.js";

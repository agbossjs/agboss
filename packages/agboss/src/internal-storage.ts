/**
 * The core's own storage and indexing calls the CLI reads through `@agboss/core/internal`: the period spend ledger of
 * `gate run` keeps its records in a bucket through the S3 calls the file store makes — conditional creates, listings,
 * reads (#726) —, and `agboss rag index` reaches the application's embeddings services (#1519).
 */
export { S3Client, type S3Location } from "./infrastructure/s3/s3-client.js";
export { isS3RequestError } from "./infrastructure/s3/s3-answers.js";
// what the S3 calls are signed on, for a caller with no application (#1400)
export { SystemClock } from "./infrastructure/clock.js";
export { indexEmbeddingServicesOf } from "./components/index-embeddings.js";
// the schema a database driver reports and the migration it is gated by (#1624, #1617): `agboss db status | check | migrate`
export {
  inspectedDatabaseOf,
  refusalOfMigration,
  uninspectableDatabaseOf,
} from "./storage/storage-migrate.js";
export { MigrationRefusal, MigrationRefusedError } from "./storage/migration-refused.js";
// a process that answers an operator's question changes no storage (#1849): `agboss mcp-cli --read-only`
export { areStoragesRead, openStoragesForReading } from "./storage/settings.js";
// the policies `agboss doctor` names when the storage has no PII secret (#1774)
export { policiesWithoutSecretOf } from "./application/application-pii.js";
export { migratedDatabaseOf, type DatabaseMigrationRun } from "./storage/storage-migrate.js";

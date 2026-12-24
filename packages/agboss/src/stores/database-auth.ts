/**
 * The cloud logins of a database for `@agboss/core/stores` (#1619): the tokens and keys of an IAM login, signed with no SDK,
 * which a store package (`@agboss/postgres`, `@agboss/mysql`, `@agboss/redis`, `@agboss/mongodb`) puts where the password goes.
 */
export {
  CloudSqlIamAuth,
  RdsIamAuth,
  RedisIamAuth,
  type DatabaseAuthContext,
  type DatabaseAuthProvider,
  type DatabaseTokenProvider,
  type DatabaseAuthSource,
  type RdsIamOptions,
  type RedisIamOptions,
} from "../cloud/db-iam-auth.js";
export {
  MongoIamAuth,
  type MongoAwsAuth,
  type MongoAwsCredentials,
  type MongoAwsSource,
  type MongoIamOptions,
  type MongoOidcAuth,
} from "../cloud/db-mongo-auth.js";

---
section: Fixed
issue: 1400
---

**File stores: a file saved with a `ttl` after its owner completed expires, and an erasure leaves nothing in the bucket** (#1400): in `S3FileRepository`, a file with its own `ttl` saved once `markOwnerCompleted` had run was never indexed by when it is up, so under `Ttl.Forever` nothing swept it; it is now indexed at `completedAt + ttl` from the owner's first end, as on the in-memory and local-disk stores. `eraseData`, `deleteByOwner`, the orphan sweep and a workflow's sweep removed the files but left the owner's `completed/<workflow>/…`, `completion/…` and `expires/…` objects — names of the erased in the bucket, and for a tenant's erasure the marks of an owner that had completed with no file at all; one purge now removes every key of the owner. `InMemoryFileRepository.eraseData` reads the roots the erasure names, as the other file stores do, and clears the completion marks of the erased owners or tenant.

**`S3Driver({ auth })` signs with `AwsAuth`** (#1400, #1618): `AwsAuth.iam()` (EKS Pod Identity, IRSA, the ECS task role, the EC2 instance profile, the keys of the process's variables) needs no `AWS_ACCESS_KEY_ID` secret; temporary keys carry `x-amz-security-token`; `S3Driver` also takes `sessionToken`; keys the bucket refuses as `ExpiredToken` are renewed and the request goes once more. Without `auth` nothing changes: the keys are `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

**Store contracts for the database file stores** (#1400): `StorageDriver.needsDatabaseBackend` names the backend of the database whose pool an object driver shares, and `[storage.object-driver-needs-database]` refuses it beside another; `fileContract` gains the case of a file with a `ttl` saved after the owner completed; `ErasureContractTarget.fencesLateFiles` adds the frozen writer of `a2aFiles.save` to the erasure contract for a file store that keeps its rows in a database.

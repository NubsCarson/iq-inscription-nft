# Resumable operator uploads

The existing deployment CLI can stage numbered image/JSON files using a private checkpoint directory:

```sh
bun --env-file backend/.env.devnet backend/scripts/deploy-collection.ts \
  --dir ./collection --slug collection-test --name "Collection Test" \
  --symbol TEST --creator ./creator.json \
  --checkpoint ./private-staging/collection-test --stage-only
```

This command pays for uploads from the configured `ARWEAVE_KEYPAIR`. `--stage-only` stops before IQ inscriptions or collection deployment; it is **not a dry run**. Check `CLUSTER`, the configured RPC and the payer first. The first intended rehearsal should use devnet and synthetic images.

Reuse the exact source folder and checkpoint to resume. The checkpoint pins the collection identity, cluster/gateway/payer, image and metadata hashes, signed storage IDs, verification status and shuffle seed. It will not resend an ambiguous upload until that exact ID is readable and matches the source bytes. Verified items avoid repeat upload/readback. Keep the checkpoint private and backed up; losing it loses reliable recovery and the saved shuffle seed.

The CLI uploads at most four images concurrently and verifies at most sixteen. Bulk mode reads images on demand. It accepts the existing zero- or one-based numbered filenames, normalizes them to 1..N, and rejects duplicate/missing numbers or oversized metadata.

An exclusive adjacent `.lock` file prevents concurrent staging commands for the same checkpoint. A normal exit releases it. After a crash, confirm no staging process is running before manually removing the stale lock; leave the checkpoint itself intact.

Remove `--stage-only` only when ready to continue the existing inscription and collection deployment flow. The checkpoint resumes **storage staging**, not an ambiguous on-chain collection deployment. If a deploy transaction or DB write is interrupted, inspect chain and database state before retrying. The existing public creator endpoint and browser form are unchanged.

Tests:

```sh
bun test backend/src/bulk-stage.test.ts backend/src/collection-files.test.ts \
  backend/src/creator.test.ts backend/scripts/deploy-collection.test.ts
```

The CLI test uses generated keys, synthetic local storage, an unreachable loopback RPC and blocked network fetches. It does not upload images or spend funds.

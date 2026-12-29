<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Verify the v8.0.0 candidate

Use a clean checkout with Git, Node 22.19 or later, Python 3.10 or later and Chromium, Chrome or Edge. Install dependencies and build before going offline. The non-code evaluator itself needs no repository, wallet, paid service or training consent.

```sh
npm ci
npx tsc -b
npm run build-workbench-ui
npm run verify-phase55
```

## What each run establishes

| Command | Expected observation |
| --- | --- |
| `npm run verify-phase55-noncode-and-dogfood` | A disposable local Git worktree starts with a failing check. An interrupted reader hands off to an editor with a fresh lease. A separate scripted checker drops a hunk. Publishing is refused until the exact selection passes again. A signed draft intent ends the exercise. No remote repository is configured. |
| `npm run verify-phase55-trials-and-upgrade` | Both version labels exercise representative desktop and SQLite layouts. A failed version transition keeps the retry barrier. Restoring the original backup into a new location reapplies the barrier. Fixture observations exercise conflict and replay refusals. |
| `npm run verify-phase55-proof-pack-and-ui` | The public key and file pins match, the template and report agree with source, and TypeScript, Python and the browser distinguish intact, incomplete and altered records. Desktop and hosted requests check authorization. |

The matched suite uses fixed inputs. Both the baseline and candidate record some reconstruction time for every accepted case. Their primary measure is therefore 0/20 each. Raw acceptance is 13/20 and 16/20 respectively. Median rescue interventions among accepted cases are 4 and 1. The report includes every job, the four original cohorts and independent domain and billing totals. Sum only one partition at a time. No live performance claim follows from this data.

## Verify a record offline

For the six published examples only, verify the public key against the reviewed, independently obtained source in `packages/protocol-core/src/v8-proof-catalog.ts`. The SHA-256 of the sample SPKI in DER is `e884913b0731fae3e053d380976c3602abd7f0b2e9585cfb10b9d5091be65f8d`. Retire the former seed-derived example key. Never use either example key as a production trust anchor.

Run the following from the checkout root in a POSIX shell. The fixed time replays a fixture. For current decisions remove the clock override and check the signer, current revision, permissions, cost and live CI separately.

```sh
dir=apps/website/proof-pack
key="$dir/v8-proof-pack-witness-key.pub.pem"
record="$dir/v8-supplier-comparison-delivery-record-v1.json"
clock=2026-12-29T09:00:00.000Z
openssl pkey -pubin -in "$key" -outform DER | openssl dgst -sha256
node --import tsx agent-os/scripts/verify-delivery-cli.ts "$record" --trusted-key "$key" --now "$clock" --json
PYTHONPATH=sdks/python/agent_os_bridge python3 -m agent_os_bridge.delivery_record "$record" --trusted-key "$key" --now "$clock" --json
```

Repeat with the software and redacted records. The redacted record must report verified integrity, incomplete coverage and a nonzero exit. An unknown key must stay untrusted. In the offline verifier paste the envelope and independently checked key. Review integrity, coverage, freshness and reproduction separately. An old sample may show stale freshness. A reproducible specification alone does not establish that you reran it.

`node --import tsx agent-os/scripts/generate-proof-pack-v2.ts` creates local examples with a fresh temporary keypair and fresh run IDs. The private key stays in memory. Only public material is written into a new temporary directory. The generator leaves the committed samples and pins untouched.

## Try the business task

Open the public comparison template. Review its three sample inputs and explicitly approve each one. The evaluator accepts the bounded quote format shown in the template, with matching supplier, revision, equal quantities, USD prices in cents, freight, delivery and warranty. Extraction from arbitrary PDFs or free-form text needs independent validation before use.

Use the paired desktop endpoint `POST /api/workbench/phase55/supplier-comparison/evaluate` or the authenticated hosted endpoint `POST /api/v1/agent-lobby/lobbies/{lobbyId}/supplier-comparison/evaluate`. Send a JSON object with a `sources` array. The server binds scope and approver. The response is a pending preview. The endpoints do not accept a caller's review, create orders or sign deliveries.

For the full in-process review flow follow `generate-proof-pack-v2.ts`. The trusted application supplies authenticated identities, retains the current immutable comparison, and presents the exact revision, digest and affected claim IDs for independent approval. A changed quote invalidates the matching supplier claim and both rankings. Further changes accumulate until review. Rebuild and review after a restart. Never import client JSON as a review grant. Check recipient fields and free-text reasons for private data before authorizing an export.

## Recover from an interrupted upgrade

1. Stop writers and dispatchers. Record the source version and preserve a private, offline copy outside the checkout. Use a local filesystem with exclusive creation, atomic rename and hard-link support. Keep the backup digest in a separate trusted migration log.
2. For the actual stores use `upgradeDesktopProjectStoreToV8(path, sourceVersion)` or `upgradeHostedSqliteToV8(path, { sourceVersion })` from protocol core. Pass an absolute path and the actual source release, either `7.0.0` or `7.7.0`. The desktop file keeps numeric schema 3 with an additive marker. Hosted schema advances from 3 to 4. The portable profile helper and seeded SQLite layout are test adapters.
3. For recovery call `restoreV8ProjectBackup(kind, sourceVersion, backupPath, expectedSha256, newPath)` with `desktop` or `hosted`. The destination must be unused. The helper checks the original bytes, stages recovery and publishes the fenced copy exclusively. Never point a dispatcher at the unguarded backup. A restore cannot reverse an external action.
4. Compare projects, decisions, receipts and work against the original. Check GitHub, including closed PRs, and the provider ledger by operation, attempt and reservation. Preserve the evidence. Keep ambiguous results blocked. A provider timeout is not evidence of absence.
5. Only the trusted offline operator may call `reconcileV8ProjectStore(kind, path, observation)`. It requires exact scope, revision, idempotency key and the digest of the operator's external evidence. It records the observation without contacting the provider. Only local free work without existing PR, charge, reservation or approval can return to paused status. Resume separately through normal controls. Resolve metered work, signed publish intents and one-sided outcomes through the provider and publication workflows before any new authorization.

## Release boundary

The fixed trials, local rehearsals and browser checks do not supply a live cross-provider run, a merged and deployed project improvement or owner hardware results. Keep these evidence classes separate. Obtain the owner's approval before publishing any real work example or cutting, tagging or announcing v8.0.0. Verify all three live origins after publication.

# Phase 62 independent review

The review covers #960 through #963 at `2609dc49`. The cumulative fix targets main. Package versions and the download channel stay at 8.6.0 until the owner authorizes a separate release.

## Recovery findings

The original profile test accepted an actor whose project was absent. Repeating a restore over an existing copy lowered epoch 6 to 5 and restored a revoked member. A mismatched observation assigned USD 0.45 to a different zero-dollar reservation. A later denial of external activity moved a completed operation back to ready. All reproductions used disposable data without any network publication or billing.

The fixes validate references, amounts and receipt keys, share the Desktop writer lock, compare staged and original bytes, publish only to fresh restore destinations and fence ambiguous or stale effects. The native reader preserves migration metadata across subsequent writes. The [runbook](operator-setup.md) describes the external authority required for a cold restore.

| Source | Release commit | Native store source blob | Fixture |
| --- | --- | --- | --- |
| v8.0.0 | `782de63b` | `420a99ff` | [Schema 3](../../spec/conformance/v9-desktop-v8.0.0.json) |
| v8.6.0 | `a611579b` | `ddacb5e6` | [Schema 3](../../spec/conformance/v9-desktop-v8.6.0.json) |

Each tagged DesktopProjectStore and ThreadWorkbenchManager created two disposable projects and dispatched one repair under `/example/phase62`. The checked-in fixtures replace the disposable lease with a fixed value. The tests normalize line endings and adapt the workspace scope on Windows. They exercise both direct paths and an intermediate 8.6.0 transition, fault injection, a current reader write, and two reopens. The portable profile separately exercises balances, reservations, actor references and decisions. The Hosted rehearsal runs real SQLite WAL and periodic bucket recovery. No production data was migrated.

## Proof review

The original demo retained worker 1's checkout and verified it before trimming. Its record asserted a successful cleanup without exercising the slot scrub. The new sequence uses two local slots. It scrubs the first slot, checks for a planted canary, drops the node, removes its checkout, refuses a premature wake, verifies the permission receipt and wakes on the other slot. It rejects the old lease and a changed artifact of identical size. The selected patch comes from the restored bytes and passes a fresh test.

Both scripted runs omitted model execution. The new signed examples omit model enrollment claims. The supplier run changes only freight and publishes no synthetic approval receipt. The example public key fingerprint is `940f7848e8c7a957f21cd87768cb99189419363d5dc3d960e79cca0790f4b954`. The private example key was ephemeral. The frozen 20-trial arithmetic and nine replay asset pins are unchanged.

## Verification and release

Run `npm run verify-phase62` and `npm run verify-phase47-carry-forward` following the [setup steps](operator-setup.md). The PR records final CI, deployed revisions and public browser checks. Scripted votes, two slots on one host, and simulated trial inputs establish no live provider, physical fleet, hardware speed, or human usability result. V9-24 and O1 through O8 retain their separate status. A release requires the owner's explicit approval and Neon's release and distribution checks.

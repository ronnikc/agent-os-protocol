<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Operating One Paired Execution Node (`v7.4.0`)

## 1. Choose Your Transport (Private-First)
Agent OS Protocol supports three explicit transports in **Machines & Environments**:
1. **Direct LAN (`direct_lan`):** Local RFC1918 or loopback link (`http://192.168.x.x:<port>` or `https://...`) on a trusted private network with Ed25519 request/response signing.
2. **Private WireGuard Mesh (`wireguard_mesh`):** Owner-controlled WireGuard / Tailscale / Headscale mesh interface (`100.64.0.0/10` or `fd7a::/48`) with Ed25519 request/response signing — zero third-party relay required.
3. **Opt-In Hosted Relay (`hosted_relay`):** Authenticated Swarm Lobby Workstation Bridge relay (`https://lobby.agent-os-protocol.com`) when direct LAN/mesh reachability is unavailable.

## 2. Guided 60-Second Owner-Approved Ed25519 Pairing
1. Provision an operator-owned private state directory outside any Git checkout (mode `0700` on Linux/macOS, private ACL on Windows).
2. Configure the paired Linux node with at least one **digest-pinned** runner image (`ghcr.io/ronnikc/agent-os-runner@sha256:<64-lowercase-hex>`). Mutable tags (`:latest`, `:v7.4`) are refused fail-closed (`400 UNPINNED_RUNNER_IMAGE`).
3. Start a 60-second pairing challenge in **Settings → Machines & Environments** (`POST /api/workbench/machines-environments/pair-challenge`).
4. Sign the challenge nonce on the Linux node using its local Ed25519 keypair and submit the signed proof (`POST /api/workbench/machines-environments/pair-complete`).
5. Review the displayed Ed25519 key fingerprint, transport, pinned runner digest(s), and CPU/RAM/disk/time ceilings before confirming pairing.

## 3. Credential, Diff & `local_only` Guardrails
- **Never** mount GitHub tokens, wallet keys, provider API keys, or `.env` files on the paired execution node (`403 REMOTE_NODE_SECRET_FORBIDDEN`).
- Projects with `local_only: true` — or Projects without explicit owner-approved remote offload policy — refuse remote offload fail-closed (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`) before transferring any bytes.
- Uncommitted workspace diffs require an explicit human-reviewed `reviewedDiffDigest` matching the exact SHA-256 of the clean diff and pass a fail-closed secret & symlink scan prior to transfer (`403 UNREVIEWED_OR_SECRET_DIFF_BLOCKED`).

## 4. Revocation, Reassignment & Orphan Cleanup
- Clicking **Revoke Node** (`POST /api/workbench/machines-environments/nodes/:nodeId/revoke`) immediately invalidates the node's keypin and bumps the active project assignment revision/lease.
- Any late completion payload sent after disconnect, revocation, or reassignment is rejected with **`409 WORK_UNIT_FENCED`** without mutating the active outbox attempt, and triggers orphan fork cleanup on the node.
- Heartbeats prove liveness only; absent local baselines or host telemetry are displayed honestly as `unavailable`.

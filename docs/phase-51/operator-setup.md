<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Run a reviewed verifier on a paired Linux machine

## 1. Prepare the worker

Use a dedicated Linux account, a private directory outside every checkout and a local Docker engine at `/usr/bin/docker`. An account with access to that engine is privileged. Keep it separate from personal or production data. Preload an audited image containing Node on PATH, the required dependencies and no credentials, secrets in image layers or declared volumes. Use a distribution digest such as `registry.example/team/runner@sha256:<64 lowercase hex digits>`. For disconnected builds the reserved `local/agent-os-runner@sha256:<Docker image config ID hex>` selects that exact local image ID. The worker never pulls a tag.

Open **Machines & Environments** on Desktop and copy **Operator public key for worker setup** over a trusted channel. On Linux create an empty directory with mode `0700` and a `worker.json` file inside with mode `0600`. Replace the placeholders before starting.

```json
{
  "nodeId": "linux-build-01",
  "displayName": "Linux build node",
  "port": 4781,
  "transport": "direct_lan",
  "operatorPublicKeyPem": "-----BEGIN PUBLIC KEY-----\n<Desktop public key>\n-----END PUBLIC KEY-----\n",
  "pinnedRunnerImages": ["registry.example/team/runner@sha256:<digest>"],
  "resourceCeilings": {
    "maxCpuCores": 2,
    "maxRamMb": 2048,
    "maxDiskMb": 1024,
    "maxWallTimeMs": 120000,
    "egressPolicy": "none"
  }
}
```

From the built source checkout run `npm run paired-node-worker -- /absolute/private/worker-directory`. Keep the worker terminal open. Never paste either private key into a browser, repository or GitHub secret. Use a separate pool per worker. The first start generates the persistent worker signing key. To remove a Desktop's access at the machine itself, stop the worker and remove or replace its trusted operator public key.

## 2. Choose a connection and pair

The listener binds to `127.0.0.1` only. An authenticated tunnel to that port can use a matching local port. For direct LAN or WireGuard, terminate TLS on the owner-controlled private interface, forward to the loopback port and set `advertisedOrigin` in the worker file to the exact HTTPS origin. Examples are `https://192.168.1.10:8443` and `https://100.75.0.4:8443`. Trust the issuer on Desktop, disable proxy request/response buffering for streaming and set timeouts above the job limit. Keep private ingress restricted to the operator. Do not disable certificate checks. Only numeric loopback permits HTTP.

1. Choose the transport on Desktop and start the 60-second challenge.
2. Paste the challenge JSON line into the worker terminal. Copy its signed response into Desktop.
3. Compare the full fingerprint with the Linux terminal, confirm the endpoint, digest and ceilings, then approve. **Check connection** verifies a signed response. Pairing by itself supplies no heartbeat.
4. To change keys, endpoint, limits or image pins, revoke the old pairing and repeat. Old approval does not follow the new generation.

## 3. Review, run and recover

Choose an active assignment owned by the current operator. Desktop resolves project, worktree, revision, lease and `local_only` from its outbox. Local-only, blocked, unknown and ineligible assignments cannot authorize transfer. Approve one project, node and immutable image together.

Choose one Node verifier entry such as `tests/build.mjs` and explicitly list every tracked input, including that entry. Use an image with preinstalled toolchains for heavier tests. The workspace is read-only. Write build output to `/tmp`. The worker runs as UID 65534 without external networking or host credentials. This profile accepts up to 256 tracked UTF-8 files, 1 MiB each, 8 MiB serialized base, and a 512 KiB default dirty overlay. Links, binary files, untracked additions, deletions and sensitive inputs are refused. Secret detection is a backstop. Review the full preview for private data and omitted dependencies.

Preview the exact base and overlay, then approve the transfer. Changing an input or assignment invalidates the review. Warm runs transfer only the overlay when the worker confirms the identical base. The final verdict authenticates the reviewed selection and the bounded, redacted log digest. A verifier result supplies evidence for the assignment. Independent project review and publication still follow the existing workflow.

**Stop and fence**, **Disable access** or **Revoke Node** invalidate running work. Closing the stream cancels the container. **Return to Desktop with a fresh lease** rotates the real assignment revision and lease for recovery. A late result receives `409 WORK_UNIT_FENCED`. If a disconnection prevents confirmation, cleanup remains unconfirmed until acknowledged. Inspect the dedicated worker after a crash. The private pool retains the latest approved base for reuse. Stop the worker and clear its dedicated pool when retiring it.

## 4. Optional Hosted controls

Hosted lobby managers can inspect, pair and revoke from **Projects → Work units → Manage paired machines**. This registry is distinct from Desktop trust. For persistent pins set `AGENT_OS_PAIRED_STATE_DIR` on the lobby server to a private, writable absolute directory outside the checkout. Without it pairings expire on server restart. Lobby permissions are resolved for each request. Only active members can see redacted status. The Hosted browser cannot read a Desktop checkout or initiate a transfer.

For `hosted_relay` keep the worker behind an operator-approved HTTPS origin or a loopback tunnel. The existing Workstation Bridge carries approved proposal outcomes. Keep its HTTPS `baseUrl`, `lobbyId`, `workstationId`, `ownerRef` and short-lived `bearerToken` in a private `bridge.json` next to the Desktop signing key in the owner and workspace-specific `paired-execution/<scope>` subdirectory. Never provision these credentials on the execution node. After a verified run use **Share verified summary with Hosted** and select the corresponding owner-approved proposal. Only the verdict, machine and attempt identifiers, timings and digests are reported. A failed delivery does not rerun a verifier.

## 5. Interpret the evidence

**Measure locally in Linux Docker** is optional and executes the identical reviewed selection locally. Its result is scoped to the current review. Desktop measures end-to-end wall time. Transfer covers request and reply overhead outside the worker interval from receipt through cleanup. Queue time includes worker validation, snapshot staging and image inspection. Execution covers container creation through confirmed exit. Teardown includes container removal and fork cleanup. The optional CPU and RAM estimates compare Linux cgroup v2 samples for that local container with Desktop process CPU and incremental RSS sampled during the remote call. CPU differences are percentage points of one core. They can be negative. These are workload estimates, never a whole-laptop guarantee. Missing baselines and inaccessible cgroups leave measurements unavailable.

`npm run verify-phase51` covers hostile input refusal, signed loopback transport, project fencing, actual Linux container execution on Ubuntu CI, index reuse, a child-process/WASM experiment and Desktop CDP checks. The experiment records its actual driver and includes launch and exit in the cold child measurement. It grants no isolation parity. Physical network paths, a live Hosted proposal and owner hardware require separate acceptance evidence.

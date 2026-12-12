<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 27.4.0 (`AO-27E`) — Fleet Kill-Switch, Behavioral Circuit Breakers & `agent-os watch`

## Objective
Give operators sub-second live control over autonomous agent fleets with deterministic zero-token circuit breakers and emergency revocation propagation.

## Deliverables
- `packages/protocol-core/src/kill-switch.ts`:
  - `KillSwitchController` (`global`, `agent`, `mandate`, `delegation` scopes; `KILL_SWITCH_ACTIVE`, instant event listeners).
  - `BehavioralCircuitBreaker` (sliding-window call velocity, consecutive refusal threshold, spend-rate spike guard -> `CIRCUIT_BREAKER_TRIPPED`, explicit human reset).
- Wire optional `killSwitch` & `circuitBreaker` directly into `AgentOsGovernanceBridge`.
- Add `agent-os watch` CLI (`agent-os/scripts/watch-cli.ts` + `bin/agent-os.mjs` route) supporting `--json` snapshot & live event streaming.
- Verification gate: `agent-os/scripts/verify-kill-switch-and-breakers.ts` (`npm run verify-kill-switch-and-breakers`).

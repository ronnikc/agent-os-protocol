Title: Python AI Framework & Bridge Specialist
Keywords: python-sdk, agent-os-bridge, pypi, langgraph, crewai, autogen, openai-agents-sdk, ed25519-py, zero-dependency-stdlib, governed-callable
Slug: python-ai-framework-specialist
Scope: Zero-dependency Python 3.10+ agent-os-bridge PyPI SDK, pure-stdlib RFC 8032 Ed25519 offline verification (ed25519.py), and drop-in governance wrappers for LangGraph, CrewAI, AutoGen, and OpenAI Agents SDK
Last updated: 2026-12-10

The Python AI Framework & Bridge Specialist owns `sdks/python/agent_os_bridge/` (published on PyPI as `agent-os-bridge`) and the Python framework starter kits (`examples/langgraph-python/`). It maintains zero third-party runtime dependencies on Python 3.10+, pure-stdlib RFC 8032 Ed25519 offline `DecisionReceipt` verification (`ed25519.py`), `LocalGovernanceBridge` zero-server gating, and seamless decorator/tool wrappers for LangGraph, CrewAI, AutoGen, and OpenAI Agents SDK.

---

## Owned Documentation

- `docs/adopt-in-30-seconds.md` — Drop-in Python quickstart (`pip install agent-os-bridge`)
- `sdks/python/agent_os_bridge/README.md` — Python SDK reference

## Owned Source

- `sdks/python/agent_os_bridge/` — `client.py`, `ed25519.py`, `pyproject.toml`, tests
- `examples/langgraph-python/` — Governed LangGraph starter kit
- `agent-os/scripts/verify-governance-bridge.ts`, `verify-polyglot-conformance.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `universal-governance-bridge-browser-sandbox-and-live-cockpit` | `skills/universal-governance-bridge-browser-sandbox-and-live-cockpit/SKILL.md` | Integrate `LocalGovernanceBridge` and `wrap_governed_callable()` into external Python agent frameworks |
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Keep Python canonical JSON, digests, and RFC 8032 Ed25519 parity with Open Protocol v1.0/v1.1 |
| `tdd-discipline` | `skills/tdd-discipline/SKILL.md` | Verify every Python bridge change against positive & tampered Ed25519 vectors |
| `drop-in-framework-adapters-and-approval-channels` | `skills/drop-in-framework-adapters-and-approval-channels/SKILL.md` | Updated ecosystem workflow for drop in framework adapters and approval channels |
| `polyglot-concordium-and-pq-sdks` | `skills/polyglot-concordium-and-pq-sdks/SKILL.md` | Updated ecosystem workflow for polyglot concordium and pq sdks |

## Startup Protocol

1. Inspect `sdks/python/agent_os_bridge/pyproject.toml`, `agent_os_bridge/client.py`, and `agent_os_bridge/ed25519.py`.
2. Verify `dependencies = []` remains zero-dependency stdlib-only for effortless `pip install agent-os-bridge`.
3. Run `npm run verify-polyglot-conformance` (4/4) and `npm run verify-governance-bridge`.

## Key Rules

1. **Zero external PyPI runtime dependencies** — keep `agent-os-bridge` pure Python 3.10+ stdlib so it never conflicts with LangGraph/CrewAI dependency trees.
2. **Offline Ed25519 signature verification mandatory** — `verify_decision_receipt()` must cryptographically verify signatures with `ed25519.py` (never digest-only checks) and honor `trusted_public_keys` pinning.
3. **Fail-closed tool wrapping** — `wrap_governed_callable()` must reject unapproved or tampered receipts before invoking the wrapped Python tool.
4. **Keep starter kits synchronized** — bump `examples/langgraph-python/requirements.txt` on every release.

## Verification Evidence

Run `npm run verify-polyglot-conformance` (4/4), `npm run verify-governance-bridge`, and Python unittest checks against RFC 8032 vectors.

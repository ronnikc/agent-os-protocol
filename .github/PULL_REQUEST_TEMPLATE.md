## Summary

<!-- Describe what changed and why. -->

## User Goal & Affected Journeys

- **User goal:** <!-- What is the user trying to accomplish? -->
- **Affected journeys / routes:** <!-- e.g., J01–J08, D01–D14, W64-01–W64-14, or N/A (non-user-facing) -->

## Permanent UX Standard (`docs/ux-standard.md`)

> Required for every user-facing PR. Write one concise sentence per principle, or explain explicitly why not applicable.

- **Progressive Disclosure:** <!-- Goal, current state, one next action; technical details disclosed cleanly. -->
- **Confidence Before Commitment:** <!-- Actor, scope, destination, max cost + fees, duration, visibility, cancellation. -->
- **Recovery by Design:** <!-- Loading/empty/stale/offline/denied/cancelled/uncertain states; drafts preserved; no blind retries. -->

## UX, Accessibility & Recovery Evidence

- **Before-and-after views:** <!-- Links/screenshots or N/A with reason -->
- **Keyboard & mobile behavior:** <!-- Tab order, focus ring, Escape, responsive breakpoints (320/390/768/1366/1440 px) -->
- **Cancellation & recovery evidence:** <!-- Safe cancel, interrupted write reconciliation, stalled load recovery -->
- **Independent visual & comprehension review:** <!-- Reviewer / status (separate from automated CI) -->
- **Defects recorded & retested:** <!-- List any review findings and retest proof, or None -->

## Verification & Safety Checklist

- [ ] Relevant automated tests added/updated and passing on exact PR head
- [ ] Aligned with [`DESIGN.md`](../DESIGN.md) and [`docs/ux-standard.md`](../docs/ux-standard.md)
- [ ] Confirmed zero passphrases, raw identifiers, payment payloads, invitation links, or private user work in diagnostics, logs, or PR evidence
- [ ] Browse-Only `$0` default, Apache-2.0 license headers, and isolated wallet origin preserved

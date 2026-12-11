Title: Claim Evidence
Keywords: evidence, research, fact check, release claims, independent review, interface copy
Agents: research, product, documentation, code-review, ux
When to use: Verify factual claims against primary code, logs, or command outputs before publishing documentation, handoffs, or release announcements.
Version: 1.0.0
Last updated: 2026-11-28

## Input Schema

```yaml
task: work item or draft to assess
audience: operator, reviewer, or external reader
sources: source links or artifact references
revision: optional immutable Git commit
environment: optional workspace, CI, or deployment evidence
```

## Workflow

1. Identify the decision the evidence supports. List each material factual claim and locate the source that directly supports it.
2. Record the observed fact, source, and verification date. Attach the exact revision and environment for execution claims. Record a missing source or a moved PR head explicitly.
3. Write inferences in their own field with a confidence judgment and the observations that support it. Assign an owner and a corrective action when a claim remains unresolved.
4. For a rewrite, compare the draft and final text against the same ledger. Preserve units, dates, names, and supported limits. For operational copy, state the current status and the action the operator can take.
5. Give the reviewer the claim ledger and references to the checks and change. Keep private evidence in the owning workspace or Lobby and share scoped references.

## Output Schema

```yaml
claims:
  - claim: plain factual statement
    observation: what the linked evidence shows
    source: reference to the evidence
    verified_on: YYYY-MM-DD
    revision: optional immutable commit
    environment: optional execution environment
    inference: optional interpretation
    confidence: high, medium, or low
    decision: action the evidence informs
    owner: follow-up owner when unresolved
```

## Quality Gate

- Every material claim has supporting evidence or an explicit unresolved status.
- The final copy preserves the verified facts and their scope.
- Passing checks are associated with the commit and environment that produced them.
- Audience and access permissions match the shared evidence.

## Chain Metadata

Slug: claim-evidence. Stage: S3. Suggested next skills: code-review-and-quality, documentation-and-adrs.

## Error Handling

Record inaccessible, expired, conflicting, or incomplete evidence and the step needed to verify it. Suspend any approval that relies on that evidence.

# Deterministic verification

## Trust and coverage

Use the repository's existing tests, lint, type checks, build, dependency checks, and secret scanning. Prefer commands from approved project documentation and trusted CI. Inspect untrusted scripts and workflow changes before running them, particularly on machines or runners with credentials. Never expose secrets to logs, prompts, or third-party tools.

For a bug fix, reproduce the original failure when feasible, then add a regression test that distinguishes the old and fixed behavior. For normal or high-risk changes, capture a targeted baseline where pre-existing failures might mask regressions. Run targeted checks early and required broader checks before delivery. Do not rerun every expensive check merely to have a baseline. For public contracts add compatibility/conformance coverage; for security boundaries test rejected access as well as allowed access; for concurrency test contention, retry and cancellation; for migration verify rollback or document irreversibility.

Protect review and testing configuration from unrelated changes. Legitimate governance changes need justification and appropriate owner review. Test and lockfile edits are advisory review signals by default: inspect test assertions and dependency diffs rather than blocking valid development. Never modify a policy solely to suppress a failure.

## Checker

The Node.js CLI requires Git and emits versioned JSON. Run from the target repo or use `--repo /path/to/repo`.

- Local: `fleet verify --base <trusted-ancestor> --worktree`
- CI: `node /path/to/trusted/coding-fleet/bin/fleet.ts verify --base <trusted-merge-base> --head HEAD`

Select the base independently of the candidate (usually the merge base with the intended target). Do not silently use HEAD or let an agent choose an arbitrary baseline to suppress changes. Non-ancestor comparisons fail.

Worktree mode unions base-to-HEAD, HEAD-to-index, index-to-worktree, and non-ignored untracked paths; a later reversal cannot hide a staged change. It reports assume-unchanged and skip-worktree flags for review, including legitimate sparse checkouts. Committed mode inspects only the explicit commit pair. Unmerged index entries fail verification.

The checker fixes the basic Git whitespace configuration for tracked diffs, but Git attributes may still affect diagnostics. Attribute changes are protected. It does not inspect untracked file contents, ignored files, or submodule internals. It is not a scanner for secrets, dependency vulnerabilities, semantic bugs, duplication, or test completeness.

### Repository policy (optional)

Commit a root-level `.coding-fleet.json` with `version: 1` and optional `protected_paths`, `review_paths`, and `required_checks` arrays of strings. Protected paths add to defaults, advisory review paths add to defaults, and each required name must bind to an argv array in the base `checks` object for Fleet delivery. An optional `setup` object, shaped like `checks`, names commands that prepare a fresh checkout, such as installing dependencies. A plan cannot change a setup command the base policy names. A Fleet older than this key rejects a policy that has it, so update Fleet before committing one. Fleet audit runs the setup and then the pinned checks in an isolated checkout, without the Run's agent identity, and removes the checkout when the code in it is unchanged. Basename-only globs match at any depth; globs with slashes match root-relative paths (* and ? may cross separators). The checker loads the policy only from the chosen base commit; a proposed policy takes effect only once trusted. Use repeatable `--protect` for additional paths. Standalone verify only reports the policy.

Verification exit codes include 0 built-in checks pass; 1 tracked diff or unmerged-index failure; 2 invalid input/Git/policy error; 3 protected paths or index visibility require review (may coexist with other failure). Advisory changes alone do not change the exit code. Reported required checks are explicitly `not_run` until separately executed.

## Delivery evidence

For a normal or high-risk change, summarize evidence in the PR description or final response. Use this minimal shape as structured JSON when a consumer needs it:

```json
{
  "risk": "normal",
  "base": "<trusted-base>",
  "candidate": "<commit-or-worktree>",
  "checks": [
    {"name": "unit-tests", "status": "passed", "evidence": "command and exit code"},
    {"name": "lint", "status": "not_run", "reason": "tool unavailable"}
  ],
  "baseline": "targeted failure reproduced or not run with reason",
  "review": "self-reviewed / independent review / pending",
  "remaining_risks": []
}
```

Report failed checks as failed even if pre-existing; distinguish newly introduced regressions explicitly. A checker pass says nothing about the success of listed external checks. Prefer actual CI run evidence over agent-produced statements. Do not claim approval based on JSON.

## Enforce outside the agent

An agent-invoked script or local hook is advisory if the agent can bypass it. For actual enforcement use required server-side checks, trusted/pinned checker code and policy base, protected branches or rulesets, least-privilege CI credentials, owner review for protected files, and native secret/security scanning. Do not execute candidate-branch governance code with privileged credentials. A repository can legitimately approve a protected path change through its own owner-review process; do not add a local bypass flag to pretend approval occurred.

Do not enable gates or change repository settings without authorization. A skill cannot guarantee compliance or replace a full security scanner, static analyzer, or policy engine.

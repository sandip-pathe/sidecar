# Sidecar PR Verification Plan

Status: draft, not implemented. This is the next product increment after the
overnight issue-fix loop. The hero workflow is:

> A maintainer runs one local command, Sidecar pulls open PRs one by one,
> verifies each against the same five deterministic oracles, and writes a
> merge-decision report for the morning review.

Sidecar recommends; the maintainer decides. Auto-merge stays disabled.

## Goals

- Review open GitHub PRs locally, one at a time, without touching the
  maintainer's dirty working tree.
- Produce a merge-decision verdict for each PR: `merge`, `request changes`,
  `needs human`, or `conflict`.
- Reuse the existing deterministic proof layer: blast radius, lint, typecheck,
  tests, and AST slop, plus policy and risk checks.
- Persist a PR ledger so reruns skip unchanged head SHAs and survive crashes.
- Expose the workflow through CLI, GitHub Action, and MCP, matching the
  existing interfaces.

## Non-goals

- No auto-merge, no pushing fixes to contributor branches, and no silent
  approvals.
- No best-of-N model sampling for every PR. Model review is optional and
  advisory; deterministic gates decide the verdict.
- No GitHub-only state. The local ledger and reports are the source of truth.

## Workflow

1. **Intake**
   - `sidecar pr list --repo <path> [--limit N]` reads open PRs through `gh`
     (`gh pr list --json ...`) and stores them in the local ledger.
   - Local diff mode uses `git diff` against the default branch and feeds the
     same PR model.
   - A PR record stores: number, title, author, head SHA, base SHA, draft flag,
     changed files, additions/deletions, mergeability, CI status, and labels.

2. **Isolation**
   - For each PR, create a temporary git worktree or detached checkout at the
     PR head SHA. Never switch or reset the maintainer's current branch.
   - Refuse to run if the worktree cannot be created cleanly; quarantine the
     PR with the exact reason.
   - Apply the existing dirty-tree and protected-path guardrails.

3. **Verification**
   - Reuse the five deterministic oracles from `src/oracles/` and the policy
     loader from `src/policy.ts`.
   - Check merge conflicts first with a read-only merge-tree probe.
   - Run blast radius, lint, typecheck, tests, and slop on the PR diff against
     the merge-base, not on the maintainer's working tree.
   - Record existing GitHub checks as context, but never treat green CI as a
     substitute for local proof.
   - Optional model pass: reuse `src/prReview.ts` risk/summary/review prompts
     behind a flag. It can add findings, never override a failed deterministic
     gate.

4. **Decision**
   - `conflict`: cannot merge cleanly.
   - `request changes`: a deterministic gate failed, protected paths changed
     without policy allowance, or high-risk findings exist.
   - `needs human`: gates passed but risk is high, the PR is draft, CI is
     failing, or policy requires manual approval.
   - `merge`: all deterministic gates passed, no conflicts, no blocking
     findings, and policy allows a merge recommendation.
   - Every verdict includes the evidence that produced it.

5. **Output**
   - Per-PR report under `.sidecar/pr-reviews/<number>/`: `REPORT.md`,
     `report.html`, and `verdict.json`.
   - Queue summary under `.sidecar/pr-reviews/index.md` and `index.html`,
     grouped by verdict with one-line reasons and links.
   - Optional `--comment` posts the verdict as a PR comment; optional
     `--status` emits a status check. Both are opt-in.
   - Existing report style and "Needs You" framing stay consistent with the
     morning report.

6. **Memory**
   - `.sidecar/pr-ledger.json` keyed by PR number, storing head SHA, base SHA,
     last verdict, evidence fingerprint, timestamps, and review status.
   - Skip a PR only when head SHA, base SHA, policy, and Sidecar version match.
     Any change re-runs verification.
   - Ledger writes are atomic and crash-safe, following
     `src/omega/checkpoint.ts`.

## CLI and interfaces

- `sidecar pr list [--limit N] [--json]`
- `sidecar pr review <number> [--json] [--comment] [--status]`
- `sidecar pr review --all [--limit N] [--until-complete] [--budget-usd X]`
- `sidecar pr report [--open]` opens the queue summary.
- GitHub Action: add a `pr-review` mode that runs the same engine on
  `pull_request` events and uploads artifacts.
- MCP: add `sidecar_list_prs` and `sidecar_review_pr` tools with the same
  policy and worktree isolation.

## Implementation slices

1. **Ledger and intake** — PR types, `gh` adapter with injectable runner,
   ledger persistence, `pr list`. Tests with fake `gh` output and Windows-safe
   command invocation.
2. **Isolated PR checkout** — worktree helper, conflict probe, cleanup on
   failure. Tests for dirty trees, missing PRs, and Windows paths.
3. **Deterministic verdict engine** — map existing oracles to a
   `MergeDecision` model and verdict rules. Pure functions with table tests.
4. **Local report** — Markdown/HTML/JSON renderers for one PR and the queue.
   Snapshot-style tests, no browser dependency for generation.
5. **CLI** — `pr list`, `pr review`, `pr review --all`, `pr report`; budget and
   deadline-aware ordering; JSON output for automation.
6. **Optional GitHub surfaces** — comment/status posting behind flags, Action
   mode, MCP tools. Keep all write actions opt-in.
7. **Demo hardening** — run against a real active browser-based OSS repo
   (candidate: `docsifyjs/docsify`) and document one PR review end to end.

## Verification plan for this increment

- Unit tests for ledger, verdict rules, report renderers, and command building.
- Integration tests with a temporary git repo and fake PR branch:
  - clean PR -> `merge`
  - failing test PR -> `request changes`
  - conflict PR -> `conflict`
  - dirty maintainer worktree -> PR still isolated and original tree untouched
  - unchanged head SHA -> skipped on rerun; new SHA -> re-reviewed
- Windows coverage: all subprocess calls go through the existing command
  helpers and never use POSIX-only shell syntax.
- No network in unit tests; GitHub and model clients are injected fakes.

## Demo target

`docsifyjs/docsify` is the current best candidate: MIT-licensed, browser-based
documentation generator, active daily, ~31k stars, 92 open issues, 31 open PRs,
and Windows-friendly local checks. Local validation on Windows passed
`npm run build`, `npm run test:unit` (55 tests), and
`npm run test:integration` (79 tests).

## Acceptance

- A maintainer can review an open PR with one command and get a readable
  merge-decision report without leaving the current branch dirty.
- Every verdict is backed by deterministic evidence and can be reproduced.
- Reruns are cheap, crash-safe, and never silently skip changed PRs.

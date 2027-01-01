# Sidecar Stage 1 PRD — Gap Review

**Reviewed:** 2026-12-19  
**Scope:** Stage 1 PRD after adding `slopDetector.ts` and Founder Truth Morning Report framing.  
**Status:** Wave 1 decisions locked; first vertical slice implemented and tested.

## Locked Wave 1 Decisions

- **Baseline-dirty tests:** snapshot baseline failing test IDs on `HEAD` before the shift; pass = zero new failures + target test passes.
- **Safe Git rollback:** never run `git checkout -- .` or `git clean -fd`; abort on a dirty tree by default; isolate each attempt on `sidecar/<issue-id>` (or worktree); delete only untracked files created by that attempt.
- **QuarantineEntry:** replace `failedGate` with `failedGates: GateName[]` and record every failed oracle.
- **Oracle commands/timeouts:** auto-detect test/typecheck/lint scripts from target `package.json`; allow CLI overrides; enforce a 60s `execa` timeout per oracle; missing test script = `skipped_no_runner` (not pass).
- **Slop baseline:** pre-existing slop is baseline-only; only new findings introduced by the diff block.
- **Slop v1 additions:** `@ts-nocheck`, `@ts-expect-error`, `<any>`, `.only`, and `.todo`.
- **Wave 1 delivery:** local branches only; no GitHub PR creation.
- **Memory:** single `runs/<shiftId>/memory.json` + append-only `events.jsonl`; do not duplicate memory in `ShiftState`.
- **Secret redaction:** redact `fw_`, `sk-`, and `Bearer ` patterns from logs and LLM prompts.

## Critical Gaps

| ID | Gap | Why It Matters | Status / Proposed Resolution |
| :--- | :--- | :--- | :--- |
| G-01 | **Baseline-dirty typecheck.** Original PRD required `tsc --noEmit` to exit `0`, but the scanner also queues typecheck issues. A repo with pre-existing errors could never pass any fix. | Every typecheck fix would be quarantined. | **Resolved in `docs/PRD.md`:** require zero new diagnostics and resolution of the target diagnostic; clean repos still require exit `0`. Implementation must compare normalized diagnostic sets. |
| G-02 | **Baseline-dirty test suite.** The scanner queues test failures, but the test gate only says "zero regressions." A repo with a failing test needs a baseline failure set and proof the target test is fixed. | The test gate is undefined for the exact repos Sidecar is meant to harden. | **Locked:** snapshot baseline failing test IDs on `HEAD`; pass requires zero new failures and target test resolution. |
| G-03 | **Git safety with a dirty working tree.** The PRD says to revert with `git checkout -- .`, which can destroy pre-existing user edits; it also does not handle untracked files created by the model. | Data loss risk and unreliable quarantine. | **Locked:** abort on dirty tree by default; isolate on `sidecar/<issue-id>`; never run `git checkout -- .` or `git clean -fd`; delete only attempt-created untracked files. |
| G-04 | **Command discovery for lint/tests.** PRD says `eslint` and `vitest run` / `npm test`, but target repos may use Jest, `node:test`, custom ESLint configs, or no test script. | Oracle results become repo-dependent and hard to reproduce. | **Locked:** auto-detect from target `package.json`, allow CLI overrides, 60s `execa` timeout per oracle; missing test script = `skipped_no_runner` (not pass). |
| G-05 | **Timeout and cancellation behavior.** `execa` timeouts are in the stack, but the PRD does not say what happens to a timed-out gate, child processes, or partial edits on Windows. | Hung checks can stall the shift or leave the repo dirty. | **Resolved:** per-gate 60s timeout, timeout reported as FAIL, explicit process-tree termination (`taskkill /T /F` on Windows, process-group SIGKILL on POSIX), and timeout → rollback → clean tree covered by `tests/testsOracle.test.ts`. |
| G-06 | **Multiple failed gates.** `QuarantineEntry.failedGate` is singular, but a proposal can fail blast radius, lint, typecheck, tests, and slop detection at once. | The Quarantine Autopsy cannot state the full deterministic reason. | **Locked:** replace with `failedGates: GateName[]` and record all failed oracles. |

## High-Priority Gaps

| ID | Gap | Why It Matters | Status / Proposed Resolution |
| :--- | :--- | :--- | :--- |
| G-07 | **Slop Detector rule ambiguity.** "Hardcoded mock/placeholder returns" and "untested exported functions" can mean many things. | False positives would block valid fixes; false negatives would weaken Founder Truth. | **Partially resolved:** `docs/slop-detector-spec.md` defines conservative v1 triggers and static test-reference semantics. Needs fixture validation before coding. |
| G-08 | **Slop Detector scope gaps.** `@ts-nocheck`, `@ts-expect-error`, `<any>` assertions, `.only`, `.todo`, exported class methods, partial stubs, and runtime coverage are not covered by v1. | Users may expect "AI slop" to include these shortcuts. | **Locked v1 additions:** `@ts-nocheck`, `@ts-expect-error`, `<any>`, `.only`, `.todo`. Class methods, partial stubs, and runtime coverage remain out of scope for v1. |
| G-09 | **Pre-existing slop policy.** Should pre-existing `TODO`s, `any` casts, and empty catches be queued as issues, only recorded as baseline, or ignored? | Full-repo slop scanning could flood the queue; ignoring it could hide real debt. | **Locked:** baseline-only; only new slop findings introduced by the diff block. Do not auto-queue pre-existing slop in Wave 1. |
| G-10 | **State durability and concurrency.** Atomic `.tmp` + rename and JSONL logs are specified, but there is no lock file, corruption recovery, or concurrent-run policy. | Crash-resume can duplicate work or corrupt state if two runs share a shift directory. | **Resolved:** atomic write/rename + JSONL replay plus `shift.lock` (`acquireShiftLock`/`releaseShiftLock`) with dead-pid and age-based stale-lock recovery; covered by `tests/gapClosures.test.ts`. |
| G-11 | **Memory source of truth.** PRD mentions both `ShiftState.memory` and `runs/<shiftId>/memory.json`. | Two stores can drift; Memory Hits may be double-counted. | **Locked:** single `runs/<shiftId>/memory.json` + append-only `events.jsonl`; do not duplicate memory in `ShiftState`. |
| G-12 | **Fireworks model IDs and structured output.** The PRD lists one router path and `glm-5.3-flash` without a full path; model availability and JSON-schema support may change. | The proposer can fail before any oracle runs. | **Resolved:** env-driven model resolution (`SIDECAR_FAST_MODEL`, `SIDECAR_STRONG_MODEL`, `FIREWORKS_MODEL`), fail-fast `validateStartupModelConfig` at CLI startup, optional `SIDECAR_KNOWN_MODELS` allowlist, Zod response validation with bounded retry, and exact model recorded in state. |
| G-13 | **Cost calculation.** Token counts do not equal USD without a per-model price table; the PRD asks for Fireworks token cost. | Benchmark cost comparisons can be wrong or misleading. | **Resolved:** exact tokens always reported; `costUsdLabel`/`costUsdNote` label USD as estimated from configured rates or "USD rate not configured" when `FIREWORKS_*_USD_PER_MILLION` is unset. |
| G-14 | **Benchmark methodology.** Single-run results, temperature/seed, prompts, fixture isolation, and scoring rules are unspecified. "Quarantine precision" with one trap is statistically weak. | The ablation table may not be reproducible or honest. | **Resolved:** benchmark pins temperature 0, max tokens 2048, prompt version `sidecar-proposer-v1` (same prompts for both arms), per-mode temp fixture copies, run count 1, scoring rules, and an explicit small-sample limitation in `summary.json`, `summary.md`, and README. |
| G-15 | **PR creation vs local branches.** The PRD says "atomic branch/PR" but does not specify GitHub API or `gh` integration. | Demo expectations may exceed what Wave 1 actually delivers. | **Locked:** local branches only; no GitHub PR creation in Wave 1. |
| G-16 | **Prompt injection and secret redaction.** Repo files are untrusted model input; logs and reports may capture secrets, tokens, or sensitive paths. | A malicious repo could steer the proposer; reports could leak credentials. | **Locked redaction rule:** redact `fw_`, `sk-`, and `Bearer ` patterns from logs and LLM prompts. Prompt-injection boundaries remain an implementation concern. |

## Medium-Priority Gaps

| ID | Gap | Why It Matters | Status / Proposed Resolution |
| :--- | :--- | :--- | :--- |
| G-17 | **Issue ID stability and deduplication.** Branch names and resume depend on stable issue IDs, but the PRD does not define how IDs are generated. | Restarts can duplicate issues or collide branches. | **Resolved:** `stableIssueId` hashes category + normalized file path + line + ruleId (with source discriminator for non-local sources) to 10 hex chars; `ensureUniqueIssueIds` adds a deterministic shift-scoped suffix for any remaining collisions. |
| G-18 | **Branch naming collisions.** `sidecar/<issue-id>` can collide across shifts or repeated runs. | Existing branches may be overwritten or commits mixed. | **Locked naming:** `sidecar/<issue-id>`; abort if the branch already exists rather than overwriting it. |
| G-19 | **Protected path and diff-stat semantics.** `.env*`, CI workflows, lockfiles, generated/binary files, and whether `maxLinesChanged` means added+deleted or max of either are not fully defined. | Blast-radius gate can be inconsistent. | **Resolved:** `DEFAULT_PROTECTED_PATTERNS` and `DEFAULT_GENERATED_PATTERNS` globs; binary and generated files fail the gate; `maxLinesChanged` uses `linesAdded + linesDeleted`; covered by `tests/blastRadius.test.ts` and `tests/gapClosures.test.ts`. |
| G-20 | **CLI command mismatch.** Original PRD used `scan`, `run`, `bench`; the selected stack uses `run`, `resume`, `report`, `benchmark`. | README, demo, and CLI help can drift. | **Resolved in `docs/PRD.md` copy and scaffold:** use `run`, `resume`, `report`, `benchmark`; scanner is an internal step. Implementation pending. |
| G-21 | **Report provenance and escaping.** Founder Truth requires evidence, but HTML escaping, deterministic ordering, and self-contained asset rules need tests. | Report could be non-deterministic, unsafe, or unsupported by screenshots. | **Resolved in `docs/founder-truth-report-spec.md`:** implementation and golden tests pending. |
| G-22 | **Scanner integration for slop.** It is not stated whether slop findings become queued issues, gate failures, benchmark evidence, or all three. | The same finding could be counted or retried inconsistently. | **Locked:** baseline slop is report/benchmark context only; new diff findings fail the gate. Do not auto-queue baseline slop in Wave 1. |

## Resolved Environment / Stack Gaps

| ID | Gap | Resolution |
| :--- | :--- | :--- |
| E-01 | Original one-line install omitted `eslint`, `@eslint/js`, `typescript-eslint`, and `globals` even though ESLint is an oracle. | Installed ESLint 10 + `typescript-eslint` 8 + `@eslint/js` + `globals`; flat config added at `eslint.config.js`. |
| E-02 | Latest npm `typescript` is 6.x, while the locked stack says TypeScript 5. | Pinned `typescript@5.9.3`; strict config at `tsconfig.json`. |
| E-03 | `@types/node` latest is 26.x, while the runtime is Node 24.16.0. | Pinned `@types/node@^24`; package engine is `>=22`. |
| E-04 | Model credentials were treated as mandatory for all commands. | Keyless `verify` and `demo` run locally. Model-backed repair/review default to `gpt-6-luna` through the existing OpenAI SDK and `OPENAI_API_KEY`; Fireworks remains an explicit alternate when both its key and model are set. |
| E-05 | No frontend build, Docker, Postgres, LangGraph, or native SQLite should be introduced. | Explicitly skipped; state uses atomic JSON + append-only JSONL; report uses self-contained HTML. |

## Recommended Order Before Coding

1. Decide G-03 (dirty-tree safety), G-02 (baseline test policy), and G-06 (multiple failed gates).
2. Lock G-07/G-08 slop rules and fixture expectations.
3. Lock G-12 Fireworks model config and G-14 benchmark protocol.
4. Then implement `src/state.ts`, `src/git.ts`, and the five oracles in that order.

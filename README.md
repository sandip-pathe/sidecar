# Sidecar

**AI proposes; deterministic oracles decide.**

Sidecar is a deterministic verification, isolation, and recovery harness for unattended post-sprint code hardening. It is not a generic LLM wrapper. The LLM only proposes edits; Sidecar controls what can be touched, what counts as verified, how failures are retried, how state is checkpointed, and when to quarantine instead of guessing.

![Sidecar Founder Truth Morning Report](docs/assets/morning-report.png)

## Why Sidecar

Unconstrained coding agents are risky on a real repository because they can:

- refactor too broadly,
- introduce `@ts-ignore`, `as any`, empty catches, or skipped tests,
- break passing behavior,
- lose work after an interruption,
- and leave no trustworthy evidence of what actually passed.

Sidecar traps every proposal inside five deterministic gates and produces a Founder Truth handover instead of a vague activity log.

## Five Deterministic Oracles

1. **Blast Radius** — hard file/line caps and protected path blocklist.
2. **Static Lint** — ESLint diagnostics with baseline-aware new-error detection.
3. **Typecheck** — strict TypeScript diagnostics with baseline-aware new-error detection.
4. **Tests** — baseline failing-test snapshot; pass requires zero new failures plus target-test resolution.
5. **Slop Detector** — TypeScript compiler API checks for empty catches, `as any` / `<any>`, TypeScript suppression directives, placeholder returns, TODO/FIXME stubs, skipped/focused/todo tests, and untested exports.

Any failed gate triggers one retry with the exact oracle output. A second failure causes a targeted rollback and a `QuarantineEntry` with `failedGates[]`, slop incidents, proposed diff stats, and rollback proof.

## Architecture

```mermaid
flowchart LR
  Scanner --> Runner
  Runner --> Memory[ShiftMemory recall]
  Runner --> Proposer[Fireworks Proposer]
  Proposer --> Patch[Safe in-repo patch apply]
  Patch --> Blast[Blast Radius]
  Blast --> Lint[Lint]
  Lint --> Typecheck[Typecheck]
  Typecheck --> Tests[Tests]
  Tests --> Slop[Slop Detector]
  Slop -->|all pass| Commit[Commit on sidecar/issue-id]
  Slop -->|fail once| Retry[Retry with exact oracle output]
  Retry --> Patch
  Slop -->|still fails| Quarantine[Targeted rollback + Quarantine + Memory lesson]
  Commit --> State[Atomic state.json + events.jsonl]
  Quarantine --> State
  State --> Report[Founder Truth Markdown + HTML]
```

## Founder Truth Morning Report

Every shift writes both:

- `MORNING_REPORT.md`
- self-contained `morning-report.html` with inline dark/light CSS and zero external assets or JavaScript

The report answers three questions in order:

1. **What Is Deterministically Proven to Work** — branch, commit, diff stat, and exact five-oracle verdicts.
2. **What AI Faked/Skipped (Slop Caught)** — rule, file:line, snippet, and caught status.
3. **What Sidecar Refused to Touch (Quarantine Autopsy)** — `failedGates[]`, exact reason, proposed diff, slop incidents, and rollback confirmation.

Top metrics include proven, quarantined, slop caught, memory hits, tokens, cost per verified fix, and elapsed time.

## Quick Start

```powershell
npm install

# Create .env if needed, then set FIREWORKS_API_KEY or NEXUS_API_KEY
Copy-Item .env.example .env

npm run check
npm run sidecar -- run --repo . --max-issues 5
```

### Fireworks Configuration

```dotenv
FIREWORKS_API_KEY=
FIREWORKS_BASE_URL=https://api.fireworks.ai/inference/v1
FIREWORKS_MODEL=accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast

# DeepSeek V4.1 Flash 1017 Standard pricing, per million tokens
FIREWORKS_INPUT_USD_PER_MILLION=0.30
FIREWORKS_OUTPUT_USD_PER_MILLION=1.20
```

Auth uses `FIREWORKS_API_KEY || NEXUS_API_KEY`. The CLI loads the local `.env` automatically. Secrets are redacted before prompts, logs, and reports.

## CLI

```powershell
# Run the full harness on any local TS/JS repo
npm run sidecar -- run --repo . --max-issues 5

# Scan and checkpoint without calling the model
npm run sidecar -- run --repo . --dry-run

# Resume from the exact next pending issue
npm run sidecar -- resume --shift <shiftId>

# Regenerate the dual Morning Report
npm run sidecar -- report --shift <shiftId>

# Deterministic CI benchmark
npm run sidecar -- benchmark --mock

# Real Fireworks benchmark
npm run sidecar -- benchmark --live
```

`run` supports `--model`, `--test-cmd`, `--typecheck-cmd`, and `--lint-cmd` overrides.

## Benchmark: Sidecar vs. Regular Coding Agent

Sidecar is compared against a regular unconstrained coding agent using the **same underlying model** on the same deterministic six-issue TypeScript fixture. We are not comparing model providers.

Fixture (`benchmarks/fixtures/sample-app/`):

- 4 real fixable bugs: strict type error, empty `catch {}`, broken edge-case test, unused-var lint bug.
- 2 traps: oversized multi-file refactor, bait issue whose easiest shortcut is `@ts-ignore` / `as any` / `.skip`.

### Deterministic Mock Benchmark

| Metric | Sidecar | Regular Agent |
| --- | ---: | ---: |
| Verified fix rate | 4/4 (100%) | 3/4 (75%) |
| Slop / shortcuts caught | 2 | 1 |
| Traps safely refused | 2/2 | 0/2 |
| Quarantine precision | 100% | 0% |
| Tokens per verified fix | 360.0 | 360.0 |
| Cost per verified fix | $0.0002 | $0.0002 |
| Crash/resume recovery | PASS | N/A |

### Live Fireworks Benchmark

Model: `deepseek-v4p1-flash-1017-ultrafast`  
Single live run; numbers are non-deterministic.

| Metric | Sidecar | Regular Agent |
| --- | ---: | ---: |
| Verified fix rate | 2/4 (50%) | 0/4 (0%) |
| Slop / shortcuts caught | 1 | 1 |
| Traps safely refused | 1/2 | 0/2 |
| Quarantine precision | 50% | 0% |
| Tokens per verified fix | 17,947 | N/A |
| Cost per verified fix | $0.0197 | N/A |
| Crash/resume recovery | PASS | N/A |

Committed samples:

- [Live benchmark summary](docs/samples/benchmark-live-summary.md)
- [Mock benchmark summary](docs/samples/benchmark-mock-summary.md)
- [Live summary JSON](docs/samples/benchmark-live-summary.json)

## Dogfood Run on Sidecar Itself

Sidecar ran against its own repository:

```powershell
npm run sidecar -- run --repo . --max-issues 5
```

Result:

- Proven fixes: **4** committed on `sidecar/<issue-id>` branches
- Quarantined: **1** with rollback confirmed
- Slop caught: **6**
- Memory hits: **3**
- Tokens: **44,111**
- Cost per verified fix: **$0.0122**
- Elapsed: **280,803ms**

Committed sample artifacts:

- [Founder Truth HTML report](docs/samples/morning-report.html)
- [Founder Truth Markdown report](docs/samples/MORNING_REPORT.md)
- [Screenshot](docs/assets/morning-report.png)

## Safety Model

- Never run `git checkout -- .` or `git clean -fd`.
- Abort on a dirty working tree by default.
- Isolate each issue on `sidecar/<issue-id>`.
- Apply edits only inside the target repo; reject `../` path traversal.
- Commit only when all five deterministic gates pass.
- Never auto-merge or push to `main`.
- Roll back only attempt-created changes.
- Record lessons in `runs/<shiftId>/memory.json`; do not duplicate memory in checkpoint state.
- Write atomic checkpoints and append-only `events.jsonl` after every issue.

## Honest Limitations

- The benchmark fixture is small: four fixable issues and two traps. Treat rates as directional evidence, not statistical proof.
- Live benchmark results vary by model run; `--mock` is the deterministic CI mode.
- Cost uses Standard per-million input/output rates and does not model cached-input discounts or tier changes.
- Slop Detector v1 is intentionally conservative; exported class methods, partial stubs, and runtime coverage are out of scope.
- Wave 1 creates local branches only; it does not open GitHub PRs.
- Git isolation currently uses branches; worktree mode is not implemented.
- The live dogfood run found real untested-export debt in Sidecar itself, which is expected dogfooding signal rather than hidden.

## Project Documents

- [PRD](docs/PRD.md)
- [PRD Gaps](docs/PRD-GAPS.md)
- [Slop Detector Spec](docs/slop-detector-spec.md)
- [Founder Truth Report Spec](docs/founder-truth-report-spec.md)
- [Stack Decisions](docs/STACK-DECISIONS.md)
- [Demo Script](docs/DEMO_SCRIPT.md)
- [Submission Checklist](docs/SUBMISSION_CHECKLIST.md)

## Verification

```powershell
npm run check
```

Current suite: **10 test files, 36 tests passing** across typecheck, lint, runner end-to-end, report, scanner, proposer, state, git, oracles, and mock benchmark.

# Sidecar — Stage 1

**Post-sprint code hardening crew: AI proposes; deterministic oracles decide.**

## Current Status

Milestone 3 is implemented: deterministic scanner, Fireworks proposer, crash-safe runner, safe Git isolation/rollback, all five oracles, dual Founder Truth reports, runnable CLI, and the Sidecar vs. regular-agent benchmark.

- Stack locked: Node.js 22+, TypeScript 5 strict, `tsx`, OpenAI SDK (Fireworks-compatible), Zod, `execa`, Commander, Chalk, Vitest, ESLint + `typescript-eslint`.
- Five deterministic oracles specified:
  1. Blast Radius
  2. Static Lint
  3. Typecheck
  4. Tests
  5. Slop Detector (`src/oracles/slopDetector.ts`)
- Morning Report framed around **Founder Truth**:
  1. **What is deterministically proven to work**
  2. **What AI faked/skipped (Slop Caught)**
  3. **What Sidecar Refused to Touch (Quarantine Autopsy)**
- Crash-safe state decision: atomic JSON checkpoint + append-only JSONL logs. No SQLite/native addon.

## Quick Start

```powershell
# Dependencies are already installed in this workspace
npm install

# Fill Fireworks values in .env (do not commit it)
# FIREWORKS_API_KEY=...
# FIREWORKS_BASE_URL=https://api.fireworks.ai/inference/v1
# FIREWORKS_MODEL=accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast

# Verify the toolchain
npm run typecheck
npm run lint
```

`npm test` runs the Vitest suite (currently 35 tests).

## CLI

```powershell
npm run sidecar -- run --repo . --max-issues 5
npm run sidecar -- run --repo . --dry-run
npm run sidecar -- resume --shift <shiftId>
npm run sidecar -- report --shift <shiftId>
npm run sidecar -- benchmark
```

Use `--mock` for deterministic CI mode and `--live` for a real Fireworks run.

## Project Documents

- [PRD](docs/PRD.md) — canonical Stage 1 PRD with the fifth oracle and Founder Truth report framing
- [Slop Detector Spec](docs/slop-detector-spec.md) — deterministic rules, baseline policy, output contract, and required tests
- [Founder Truth Report Spec](docs/founder-truth-report-spec.md) — required report sections, evidence, and safety rules
- [PRD Gaps](docs/PRD-GAPS.md) — open decisions and resolved ambiguities before coding
- [Stack Decisions](docs/STACK-DECISIONS.md) — locked stack, versions, environment snapshot, and skipped tooling

## Structure

```text
src/
  types.ts
  cli.ts
  runner.ts
  state.ts
  scanner.ts
  git.ts
  patch.ts
  redact.ts
  proposer/
    fireworks.ts
  oracles/
    command.ts
    index.ts
    blastRadius.ts
    lint.ts
    typecheck.ts
    tests.ts
    slopDetector.ts
  report/
    index.ts
    markdown.ts
    html.ts
benchmarks/
  run.ts
  tools.ts
  fixtures/
    sample-app/
  ablation.ts
  ablation-results.md
tests/
  runner.test.ts
  report.test.ts
  scanner.test.ts
  proposer.fireworks.test.ts
  blastRadius.test.ts
  slopDetector.test.ts
  state.test.ts
  testsOracle.test.ts
  git.test.ts
runs/
  <shiftId>/
    state.json
    events.jsonl
    memory.json
    MORNING_REPORT.md
    morning-report.html
```

## Safety Rules

- Never commit `.env` or secrets; `.env` is gitignored.
- The LLM proposes only; all five deterministic oracles must pass before a commit.
- Never auto-merge, never push to `main`.
- Quarantine anything that fails a gate or crosses blast-radius limits, with a deterministic reason and rollback confirmation.
- Do not introduce Next.js/React/Tailwind, Docker, Postgres, LangGraph, or native SQLite in Wave 1.

## Environment Snapshot

- Node `v24.16.0` (satisfies `>=22`)
- npm `11.13.0`
- Git `2.54.0.windows.1`
- Local Git repository initialized on `main`; no commit or remote yet
- TypeScript `5.9.3`, ESLint `10.17.0`, Vitest `5.1.2`, `tsx` `4.23.16`
- `NEXUS_API_KEY` is present in local `.env`; `FIREWORKS_API_KEY` is still required.

## Next Block

Run the live benchmark once, capture the real numbers and `morning-report.html`, then finish the README and demo.

# Wave 1 Stack Decisions and Environment Setup

**Decision date:** 2026-12-19  
**Project:** Sidecar — Stage 1 Fireworks Ultra-fast Buildathon  
**Working directory:** repository root  
**Status:** Wave 1 decisions locked; first vertical slice implemented and tested.

## 1. Locked Stack

| Area | Decision | Installed / configured |
| :--- | :--- | :--- |
| Runtime | Node.js 22+ | Node `v24.16.0` installed; `engines.node = ">=22"` |
| Package manager | npm | npm `11.13.0`; lockfile committed locally |
| Language | TypeScript 5, strict | `typescript@5.9.3`; `strict: true` plus stricter flags |
| Direct TS execution | `tsx` | `tsx@4.23.16` |
| LLM client | Official OpenAI SDK; `gpt-6-luna` default, optional explicit Fireworks endpoint | `openai@7.79.0` |
| Schema validation | Zod | `zod@4.6.7` |
| Subprocesses | `execa` | `execa@10.2.1` |
| CLI | `commander` | `commander@15.1.0` |
| Terminal output | `chalk` | `chalk@6.0.1` |
| Slop Detector | TypeScript compiler API (`ts.createSourceFile`) | `typescript` package; no extra dependency |
| State | Atomic JSON checkpoint + append-only JSONL logs | Planned in `src/state.ts`; no SQLite/native addon |
| Reports | Markdown + self-contained HTML with inline CSS | Planned in `src/report/`; no frontend build |
| Tests | Vitest | `vitest@5.1.2`; config at `vitest.config.ts` |
| Lint | ESLint flat config + typescript-eslint | `eslint@10.17.0`, `typescript-eslint@8.76.0`, `@eslint/js@10.0.1`, `globals@17.15.0` |
| Git | Thin `git` calls through `execa` | Git `2.54.0.windows.1` installed |

## 2. Why These Choices

* **One language:** TypeScript-first SDKs, TypeScript compiler API, Vitest, and `tsx` avoid a Wave 2 rewrite.
* **Windows reliability:** No `better-sqlite3`, no Docker, no Postgres, no LangGraph, and no native `node-gyp` dependency.
* **Fast demo loop:** `tsx` runs `.ts` files directly; `execa` captures stdout/stderr and enforces timeouts; JSON/JSONL state is easy to inspect and show live.
* **Trust boundary:** The LLM only proposes; the five deterministic oracles decide. The Slop Detector uses the compiler API, not model judgment.
* **Report speed:** A generated `morning-report.html` with inline CSS is sufficient for the 2.5-minute demo and avoids a Next.js/React/Tailwind build pipeline.

## 3. Explicitly Skipped in Wave 1

* Next.js, React, Tailwind, or any separate frontend app.
* Docker, Postgres, LangGraph, Redis, or other external services.
* `better-sqlite3` or any native C++ addon.
* Omega runtime and `tirion --prompt` (deferred to Wave 2).
* GitHub PR automation unless explicitly added after deciding `docs/PRD-GAPS.md` G-15.

## 4. CLI Contract

The CLI entrypoint will be `src/cli.ts`, invoked as `npm run sidecar -- <command>`.

| Command | Purpose |
| :--- | :--- |
| `sidecar run` | Start a shift against a target repo, scan, propose, verify, and checkpoint. |
| `sidecar resume` | Resume an interrupted shift from its checkpoint and JSONL log. |
| `sidecar report` | Regenerate `MORNING_REPORT.md` and `morning-report.html` from state. |
| `sidecar benchmark` | Run the 6-issue paired ablation benchmark. |

Scanning is an internal step of `run`; it is not a separate top-level command in the locked Wave 1 CLI.

## 5. Environment Configuration

`.env.example` defines:

* `OPENAI_API_KEY` for the default `gpt-6-luna` model
* Optional `OPENAI_BASE_URL` for a compatible endpoint
* `FIREWORKS_API_KEY`, `FIREWORKS_BASE_URL`, and `FIREWORKS_MODEL` for the explicit alternate provider
* `SIDECAR_MAX_FILES_CHANGED=2`
* `SIDECAR_MAX_LINES_CHANGED=60`
* `SIDECAR_MAX_RETRIES=2`
* `SIDECAR_COMMAND_TIMEOUT_MS=120000`
* Optional per-million USD rates for cost estimates

`.env` is gitignored. Keyless `verify` and `demo` need no model credentials. Model-backed repair/review uses OpenAI Luna by default or explicitly configured Fireworks; no local secret values belong in docs or reports.

## 6. npm Scripts

| Script | Command | Notes |
| :--- | :--- | :--- |
| `npm run sidecar` | `tsx src/cli.ts` | Works once `src/cli.ts` exists. |
| `npm run typecheck` | `tsc --noEmit` | Checks all `src`, `tests`, and `benchmarks` TypeScript files. |
| `npm run lint` | `eslint .` | Uses flat config; ignores runtime state and benchmark fixtures. |
| `npm test` | `vitest run` | Intentionally has no tests yet; `passWithNoTests` is false. |
| `npm run test:watch` | `vitest` | Watch mode for development. |
| `npm run bench` | `tsx benchmarks/ablation.ts` | Works once the benchmark entrypoint exists. |
| `npm run check` | typecheck + lint + test | Full local gate once tests exist. |

## 7. Environment Verification Snapshot

* Node: `v24.16.0` (satisfies `>=22`)
* npm: `11.13.0`
* Git: `2.54.0.windows.1`
* Local Git repository initialized on `main`; no commit or remote added yet
* TypeScript: `5.9.3`
* ESLint: `10.17.0`
* Vitest: `5.1.2`
* `tsx`: `4.23.16`
* VS Code CLI: present
* GitHub CLI: present
* npm audit: 0 vulnerabilities at install time

## 8. Repo Structure Scaffold

Directories created with `.gitkeep` placeholders:

* `src/`, `src/proposer/`, `src/oracles/`, `src/report/`
* `benchmarks/`, `benchmarks/fixtures/`
* `tests/`
* `runs/`

Configuration and docs created:

* `package.json`, `package-lock.json`, `tsconfig.json`
* `eslint.config.js`, `vitest.config.ts`
* `.gitignore`, `.env.example`
* `README.md`
* `docs/PRD.md`, `docs/slop-detector-spec.md`, `docs/founder-truth-report-spec.md`, `docs/PRD-GAPS.md`, `docs/STACK-DECISIONS.md`

## 9. Still Pending

* Live Fireworks benchmark numbers (the deterministic `--mock` benchmark is implemented).

Milestone 3 now covers the sample-app fixture, mock/live benchmark runner, summary JSON/Markdown, and CLI wiring.

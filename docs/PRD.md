# Sidecar — Stage 1 PRD (Fireworks Ultra-fast Buildathon Edition)

**Project:** Sidecar — Post-Sprint Code Hardening Crew\
**Stage 1 Target:** Fireworks Ultra-fast Buildathon — **Indie Track** (Solo Builder, Open-Weight Only recommended)\
**Hard Stage 1 Deadline:** Monday, Dec 21, 2026 — **04:59 UTC (10:29 AM IST)** *(Target submission by **8:30 AM IST** for 2-hour upload buffer)*\
**Remaining Window:** \~38.5 hours (Sat Dec 19, 7:45 PM IST → Mon Dec 21, 10:29 AM IST)\
**Wave 2 Compatibility:** Designed in **TypeScript (Node.js 22+)** with disk-backed checkpointing and a pluggable `ProposerAdapter` so Wave 2 (WeMakeDevs Night Shift, deadline Wed Dec 23, 11:59 PM IST) drops in Omega, `tirion --prompt`, and SonarQube Cloud with zero rewrite.

---

## 1. Core Thesis & Problem Statement

### The Problem

Coding agents made generating code cheap, so post-sprint codebases now accumulate "vibe-coded slop" — unused imports, weak types, missing error handling, subtle bugs, and flaky tests. Leaving an autonomous AI agent running unattended to "clean up the repo" is dangerous because unconstrained LLMs make sweeping refactors, break passing tests, hallucinate fixes, and silently push regressions.

### The Thesis: *AI Proposes; Deterministic Oracles Decide*

Sidecar demotes the LLM from an autonomous committer to a **bounded proposer trapped inside hard deterministic gates**. Every proposed fix must pass **all five deterministic oracles** (blast-radius caps, static lint/security rules, strict compiler/typecheck, automated tests, and the deterministic Slop Detector) before opening a tiny atomic branch/PR. Anything that fails or crosses a safety boundary is immediately stopped and logged in an explicit **"What Sidecar Refused to Touch" Quarantine Autopsy** — never pushed to `main`, never auto-merged.

### Founder Truth Reporting Contract

The Morning Report is not a generic activity log. It answers three questions, in this order:

1. **What is deterministically proven to work?** Only fixes with a branch/commit that passed all five oracles, backed by command-level evidence (exit codes, durations, diff stats, commit SHA) and zero unverified claims.
2. **What AI faked/skipped (Slop Caught)?** Deterministic findings from `slopDetector.ts` — empty `catch {}`, `as any` / `@ts-ignore`, hardcoded mock/placeholder returns, `TODO`/`FIXME` stubs, `.skip` tests, and untested exported functions — with file, line, rule, evidence, and whether the gate blocked the proposal.
3. **What Sidecar Refused to Touch (Quarantine Autopsy).** Every issue that failed a gate or crossed a safety boundary, with the exact deterministic reason, failed gate(s), attempts, proposed diff stats, and rollback confirmation.

KPIs, Memory Hits, oracle telemetry, and benchmark results are supporting evidence — never substitutes for those three Founder Truth sections.

### Why Fireworks Ultra-fast + Nexus Makes This Work

Multi-issue hardening requires tight **propose → verify → retry** loops across dozens of issues. Slow frontier models turn a 6-issue benchmark or 25-issue cleanup queue into a slow, expensive crawl. Running Fireworks Ultra-fast open-weight models (`DeepSeek V4.1 Flash Ultra-fast` / `GLM 5.3` via Fireworks API) inside deterministic gates makes iterative self-correction fast and cheap enough to run unattended at scale — while building the entire codebase inside VS Code via **Fireworks Nexus**.

---

## 2. Fireworks Indie Rubric Mapping (Kickoff Slide 13)

| Criterion | Weight | Stage 1 Execution Requirement |
| :--- | :---: | :--- |
| **User Value** | **40%** | Turns post-sprint cleanup into safe, reviewable tiny atomic PRs + a crisp Morning Report structured around Founder Truth: proven work, Slop Caught, and Quarantine Autopsy. |
| **Technical Execution** | **30%** | Real deterministic oracle pipeline (blast radius + lint + `tsc` + tests + Slop Detector), crash-safe disk state (`runs/`), intra-shift `Memory Hits`, Quarantine Autopsy, and a **6-issue paired ablation benchmark** (Raw LLM vs. Gate-Trapped Crew). |
| **Presentation & Demo** | **25%** | 2.5-min human-narrated live screen recording showing a clean fix passing all five gates, AI slop caught deterministically, a dangerous/broken fix getting quarantined, the ablation benchmark table, and the Founder Truth Morning Report. |
| **Documentation** | **5%** | Reproducible 1-command CLI setup, `.env.example`, exact Fireworks model config, benchmark results, and honest limitations in `README.md`. |
| **Nexus Eligibility** | **Pass/Fail** | Built via Fireworks Nexus (`nexus vscode` / `nexus claude` / `nexus opencode`) on registered email + redacted **Nexus Analytics** and **Nexus Savings** screenshots + verbatim video line. |

---

## 3. Stage 1 Scope (38-Hour Cut-Line)

### Must-Ship in Stage 1 (Before Sun 5:00 PM IST Feature Freeze)

1. **Issue Scanner & Queue (`src/scanner.ts`):** Scans a target Git repository using deterministic static analyzers (`eslint` / `tsc --noEmit` / `vitest`), records a pre-shift baseline for delta checks, and builds a prioritized, crash-safe JSON work queue persisted to `runs/<shiftId>/state.json` with append-only `events.jsonl` logs.
2. **Pluggable Proposer (`src/proposer/fireworks.ts`):** Calls Fireworks Serverless API (`accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast` or `glm-5.3-flash`) to propose a minimal unified patch/file edit for **one issue at a time**, injecting relevant **intra-shift Memory Hits** from earlier fixes in the same run.
3. **Five Deterministic Oracles (`src/oracles/`):**
   * **Blast-Radius Gate (`blastRadius.ts`):** Hard-rejects diffs exceeding `maxFilesChanged` (default: `2`), `maxLinesChanged` (default: `60`), or touching protected paths (`package.json`, `.env*`, CI/CD workflows, lockfiles, `main` branch).
   * **Static Rule Gate (`lint.ts`):** Runs ESLint / static rules; verifies target issue count decreased with zero new errors introduced.
   * **Typecheck Gate (`typecheck.ts`):** Runs strict `tsc --noEmit`; must exit `0` or, for a baseline-dirty repo, introduce zero new diagnostics and resolve the target diagnostic.
   * **Test Gate (`tests.ts`):** Runs test suite (`vitest run` / `npm test`); zero regressions allowed.
   * **Slop Detector Gate (`slopDetector.ts`):** Uses the TypeScript compiler API (`ts.createSourceFile`) to deterministically flag newly introduced AI shortcuts: empty `catch {}`, `as any` / `@ts-ignore`, hardcoded mock/placeholder returns, `TODO`/`FIXME` stubs, `.skip` tests, and untested exported functions. Any blocking finding fails the gate; no LLM judgment is involved.
4. **Atomic Git Isolation (`src/git.ts`):** Creates an isolated branch `sidecar/<issue-id>` per issue. Commits **only** when all 5 oracles return `PASS`. On failure after `maxRetries` (default: `2`), reverts the working tree cleanly (`git checkout -- .`), deletes the failed branch, and records a **Quarantine Autopsy** entry. Never touches `main` and never auto-merges.
5. **Intra-Shift Operational Memory (`src/memory.ts`):** Persists verified fix patterns and failure signatures in `runs/<shiftId>/memory.json` (e.g., *"Repo uses `.js` extension on ESM imports"*, *"Do not touch `auth/session.ts` — triggers circular type error"*). Logs exact **`Memory Hits`** when a prior lesson prevents a repeat failure on a later issue.
6. **Dual Founder Truth Morning Report (`src/report/`):**
   * **`MORNING_REPORT.md`:** Clean Markdown handover for PR/Slack/GitHub, organized around the three Founder Truth sections.
   * **`morning-report.html`:** Screenshot-ready, self-contained single-page visual report (inline CSS, no frontend build pipeline) with the same three Founder Truth sections plus supporting Shift Summary KPIs, `Memory Hits`, and Oracle Gate Telemetry (latency, retries, Fireworks token cost):
     1. **What is deterministically proven to work** — atomic branches/commits, five-gate evidence, diff stats, and oracle exit codes.
     2. **What AI faked/skipped (Slop Caught)** — deterministic `slopDetector.ts` findings with file/line/rule/evidence and blocked/not-blocked status.
     3. **What Sidecar Refused to Touch (Quarantine Autopsy)** — every quarantined issue, failed gate(s), exact reason, attempts, proposed diff stats, and rollback confirmation.
7. **6-Issue Paired Ablation Benchmark (`benchmarks/ablation.ts`):** Runs **6 real curated issues** (5 fixable categories: unused/dead code, unsafe `any`/type error, unhandled async/null edge case, lint/security smell, flaky/broken unit test + **1 intentional quarantine trap** that requires a breaking multi-file schema change beyond blast-radius limits) in two modes:
   * **Mode A (Baseline — Raw LLM):** Single-shot Fireworks model edit with no deterministic gates during generation; the same deterministic oracle suite runs afterward for evaluation-only scoring, including Slop Caught findings.
   * **Mode B (Sidecar Crew):** Full five-oracle loop + blast-radius cap + slop detection + memory + quarantine.
   * Outputs `benchmarks/ablation-results.md` with exact measured pass rate, regressions blocked, Slop Caught count, quarantine precision, latency, and cost.

### Slop Detector Oracle Contract (`src/oracles/slopDetector.ts`)

**Deterministic implementation:** TypeScript compiler API (`ts.createSourceFile`), no LLM calls, no network. It parses changed `.ts`/`.tsx` source and test files, compares finding fingerprints against the pre-shift baseline, and blocks newly introduced slop (plus the target finding when the target issue itself is slop). Findings are sorted deterministically by file, line, column, and rule ID.

| Rule ID | Deterministic v1 trigger |
| :--- | :--- |
| `empty_catch` | Catch clause whose block contains zero executable statements; comments do not count as handling. |
| `any_cast` | `AsExpression` whose asserted type is `any` (`x as any`). |
| `ts_ignore` | Added or modified `@ts-ignore` comment directive. |
| `placeholder_return` | Added or modified exported function whose body is only a literal/empty-container return or a `Not implemented`-style throw, or returns an identifier/string matching `mock`, `dummy`, `placeholder`, `stub`, or `fake`; predicate names (`is*`, `has*`, `can*`, `should*`) are excluded from the literal-return rule. |
| `todo_fixme_stub` | Added or modified comment containing `TODO` or `FIXME` (case-insensitive). |
| `skipped_test` | Added or modified test call using `.skip` (`it.skip`, `test.skip`, `describe.skip`). |
| `untested_export` | Exported function declaration, function expression, or arrow function added or modified by the proposal with no static reference in a discovered test file (`tests/`, `test/`, `__tests__/`, `*.test.ts`, `*.spec.ts`). This is test-reference detection, not runtime coverage. |

**Baseline and blocking policy:**

* Pre-existing findings are recorded as baseline fingerprints and do not block untouched code.
* Any new or changed finding in the proposal fails the gate. If the target issue is itself a slop finding, the proposal must remove it.
* Inline suppression comments are not a bypass in v1; baseline fingerprints are the only exemption.
* Each rule requires positive and negative fixtures plus a baseline-exemption test in `tests/slopDetector.test.ts`.

### Explicitly Deferred to Wave 2 (Mon Afternoon → Wed Dec 23)

* Omega multi-agent runtime wrapping (`@future-agi/omega-core`, `omega-sdk`, `omega-memory`)
* `tirion --prompt` runtime worker adapter
* SonarQube Cloud remote quality gate webhook integration
* Mandatory 6-hour continuous overnight shift log (runs Mon/Tue night)

---

## 4. Repository Structure & TypeScript Contracts

Hand this tree directly to your Fireworks Nexus coding agent in VS Code:

```text
sidecar/
├── README.md                        # Setup, architecture diagram, 6-issue ablation table, honest limits
├── package.json                     # Node 22+, TypeScript 5, tsx, openai (Fireworks-compat), zod, execa, commander, chalk, vitest, eslint
├── tsconfig.json                    # Strict mode enabled
├── eslint.config.js                 # ESLint flat config + typescript-eslint
├── vitest.config.ts                 # Vitest test discovery
├── .gitignore                       # Ignores .env, node_modules, runs/*, build/test artifacts
├── .env.example                     # FIREWORKS_API_KEY=, FIREWORKS_BASE_URL=https://api.fireworks.ai/inference/v1, FIREWORKS_MODEL=
├── docs/
│   ├── PRD.md                       # Canonical Stage 1 PRD (this document)
│   ├── slop-detector-spec.md        # Deterministic rules, fingerprints, fixtures, output contract
│   ├── founder-truth-report-spec.md # Morning Report evidence and section contract
│   ├── PRD-GAPS.md                  # Open gaps, decisions needed, and resolved ambiguities
│   └── STACK-DECISIONS.md           # Locked Wave 1 stack and environment notes
├── src/
│   ├── types.ts                     # Zod schemas: IssueItem, OracleResult, SlopFinding, ShiftState, QuarantineEntry, MemoryLesson
│   ├── cli.ts                       # `sidecar run`, `resume`, `report`, `benchmark`
│   ├── runner.ts                    # Main crash-safe loop (reads/writes runs/<shiftId>/state.json after every step)
│   ├── state.ts                     # Atomic JSON checkpoint (.tmp -> rename) + append-only runs/<shiftId>/events.jsonl
│   ├── scanner.ts                   # Deterministic ESLint + tsc + test failure collector -> prioritized queue
│   ├── git.ts                       # Safe branch creation, diff stats, atomic commit, clean rollback
│   ├── memory.ts                    # Intra-shift operational memory store + keyword/file matcher (tracks Memory Hits)
│   ├── proposer/
│   │   ├── interface.ts             # Pluggable ProposerAdapter (Wave 1: Fireworks; Wave 2: Tirion/Omega)
│   │   └── fireworks.ts             # Fireworks Ultra-fast OpenAI-compatible client with token/latency metering
│   ├── oracles/
│   │   ├── blastRadius.ts           # Hard diff cap (<= 2 files, <= 60 lines, protected path blocklist)
│   │   ├── lint.ts                  # ESLint/static rule verifier
│   │   ├── typecheck.ts             # Strict tsc --noEmit verifier
│   │   ├── tests.ts                 # Test suite regression verifier
│   │   └── slopDetector.ts          # TS compiler API slop detector (empty catch, any/ts-ignore, stubs, untested exports)
│   └── report/
│       ├── markdown.ts              # Generates runs/<shiftId>/MORNING_REPORT.md around Founder Truth
│       └── html.ts                  # Generates screenshot-ready runs/<shiftId>/morning-report.html
├── benchmarks/
│   ├── fixtures/                    # 6-issue test repo fixture (5 fixable categories + 1 intentional quarantine trap)
│   ├── ablation.ts                  # Runs Baseline (Raw LLM) vs. Sidecar Crew and writes results
│   └── ablation-results.md          # Generated benchmark table
├── runs/                            # Gitignored state.json, events.jsonl, memory.json, Morning Reports (keep 1 sample committed)
└── tests/
    ├── blastRadius.test.ts          # Proves protected files & oversized diffs are always blocked
    ├── slopDetector.test.ts         # Positive/negative fixtures, baseline exemptions, deterministic ordering
    ├── checkpoint.test.ts           # Proves crash/restart resumes from last saved issue with 0 duplicate work
    └── quarantine.test.ts           # Proves failing fixes revert cleanly and populate Quarantine Autopsy
```

### Core Type Contracts (`src/types.ts`)

```ts
export interface IssueItem {
  id: string;
  filePath: string;
  line: number;
  category: "lint" | "typecheck" | "test" | "security" | "dead-code";
  ruleId: string;
  message: string;
  status: "pending" | "in_progress" | "fixed" | "quarantined";
}

export type SlopRuleId =
  | "empty_catch"
  | "any_cast"
  | "ts_ignore"
  | "placeholder_return"
  | "todo_fixme_stub"
  | "skipped_test"
  | "untested_export";

export interface SlopFinding {
  ruleId: SlopRuleId;
  filePath: string;
  line: number;
  column: number;
  snippet: string;
  message: string;
  baseline: boolean;           // True when present in the pre-shift baseline
}

export interface SlopIncident {
  issueId: string;
  attempt: number;
  source: "proposal" | "baseline_llm" | "repo_baseline";
  findings: SlopFinding[];
  blocked: boolean;            // True when the Slop Detector gate rejected the proposal
}

export interface OracleResult {
  gate: "blast_radius" | "lint" | "typecheck" | "tests" | "slop_detector";
  passed: boolean;
  durationMs: number;
  summary: string;
  details?: string;
  slopFindings?: SlopFinding[];
}

export interface QuarantineEntry {
  issueId: string;
  filePath: string;
  attempts: number;
  failedGate: OracleResult["gate"]; // Includes "slop_detector"
  reason: string;              // Exact deterministic reason it refused to touch/commit
  proposedDiffStats: { files: number; linesAdded: number; linesDeleted: number };
}

export interface MemoryLesson {
  id: string;
  scope: string;               // File path prefix or ruleId
  lesson: string;              // Concise actionable constraint learned mid-shift
  hits: number;                // Incremented whenever injected into a subsequent proposal
}

export interface ShiftState {
  shiftId: string;
  repoPath: string;
  startedAt: string;
  updatedAt: string;
  model: string;
  issues: IssueItem[];
  fixedBranches: {
    issueId: string;
    branch: string;
    commitSha: string;
    filesChanged: number;
    costUsd: number;
    latencyMs: number;
    oracleResults: OracleResult[];
  }[];
  slopCaught: SlopIncident[];
  quarantined: QuarantineEntry[];
  memory: MemoryLesson[];
  totals: { tokensIn: number; tokensOut: number; costUsd: number; memoryHits: number; slopBlocked: number };
}
```

---

## 5. 38-Hour Execution Schedule (Sat Dec 19, 7:45 PM → Mon Dec 21, 8:30 AM IST)

### Block 1 — Tonight (Sat Dec 19, 7:45 PM – 1:30 AM IST: \~5.5 hrs)

* \[ \] Claim Nexus Pass, install `nexus-cli`, connect VS Code (`nexus vscode` after quitting VS Code) or `nexus claude` / `nexus opencode` in VS Code terminal.
* \[ \] Initialize public GitHub repo `sidecar`, `package.json`, `tsconfig.json`, configs, docs, and `src/types.ts`.
* \[ \] Build `src/oracles/` (all 5 deterministic gates, including `slopDetector.ts`) + `src/git.ts` + unit tests (`blastRadius.test.ts`, `slopDetector.test.ts`).
* \[ \] Build `src/proposer/fireworks.ts` + `src/scanner.ts` + `src/runner.ts` + `src/state.ts` with atomic checkpointing (`runs/<shiftId>/state.json`) and append-only `events.jsonl`.
* \[ \] **10:30 PM IST Check:** Open `ultra-fast-buildathon.fireworks.ai/get-ultra-fast` for the final Booster challenge (submit proof before 4:30 AM IST if you want Ultra-fast boosted for Sunday).
* \[ \] **Tonight's Pass Gate:** Run `sidecar run` on 1 dummy/real TS repo issue and watch it create 1 clean atomic branch after passing all 5 gates.

### Block 2 — Sunday Morning & Afternoon (Sun Dec 20, 10:00 AM – 5:00 PM IST: \~6–7 hrs)

* \[ \] Build `src/memory.ts` (intra-shift lessons + `Memory Hits` counter) and `QuarantineEntry` logging.
* \[ \] Build `src/report/markdown.ts` and `src/report/html.ts` (clean, high-contrast single-page Founder Truth Morning Report: Proven to Work, Slop Caught, Quarantine Autopsy, plus KPIs and Memory Hits).
* \[ \] Build the **6-Issue Paired Ablation Benchmark** (`benchmarks/fixtures/` + `benchmarks/ablation.ts` — 5 fixable categories + 1 intentional quarantine trap) and run it end-to-end to generate real measured `benchmarks/ablation-results.md`.
* \[ \] Run `checkpoint.test.ts` (kill mid-run, restart, verify zero duplicate work).
* \[ \] **HARD FEATURE FREEZE: 5:00 PM IST Sunday.** No new features after 5:00 PM.

### Block 3 — Sunday Evening Packaging & Demo (Sun Dec 20, 5:00 PM – 11:30 PM IST)

* \[ \] Write crisp `README.md`: problem, 1-command setup, architecture diagram, Fireworks model config, 6-issue ablation benchmark table, sample Morning Report screenshot, and honest limitations.
* \[ \] Record the **2.5-minute human-narrated demo video** (2–3 takes; zero AI voiceover, zero AI video):
  * **0:00–0:25:** Live CLI run on the 6-issue repo — watch clean fixes pass all 5 oracles into atomic branches, at least one AI slop finding get caught deterministically, and the trap issue get blocked by the blast-radius/oracle gate and quarantined cleanly.
  * **0:25–1:15:** Open `morning-report.html` — highlight the three Founder Truth sections: **What is deterministically proven to work**, **What AI faked/skipped (Slop Caught)**, and **"What Sidecar Refused to Touch" Quarantine Autopsy**, plus `Memory Hits`.
  * **1:15–1:55:** Show the **6-issue Paired Ablation Table** (Raw LLM vs. Gate-Trapped Crew: regressions caught, Slop Caught count, quarantine precision, Fireworks latency & cost).
  * **1:55–2:30:** Show your VS Code + Fireworks Nexus workflow, flash Analytics/Savings, and speak the required line verbatim:

    > **"My favorite feature about Fireworks Nexus is \[insert real example from your build — e.g., Nexus Auto routing routine boilerplate and test generation to ultra-fast open models inside VS Code while keeping cost and latency visible per session\]."**
* \[ \] Capture redacted screenshots of **both** **Nexus Analytics** and **Nexus Savings** dashboards.
* \[ \] **11:30 PM IST (18:00 UTC):** Optional check-in at Fireworks Submission Office Hours if any portal field is unclear.

### Block 4 — Monday Morning Submission (Mon Dec 21, 8:00 AM – 8:30 AM IST)

* \[ \] Verify public GitHub repo, README, and demo video link in an incognito browser window (confirm zero `.env` keys or personal credentials committed).
* \[ \] Submit on HackerSquad **by 8:30 AM IST** (2 full hours ahead of the **10:29 AM IST / 04:59 UTC** cutoff).

---

## 6. Stage 1 Compliance & Wave 2 Handoff Checklist

* \[ \] Registered email matches across **Buildathon Registration**, **Fireworks Nexus**, and **HackerSquad**.
* \[ \] Public repo has real commit history built during the event with Fireworks Nexus.
* \[ \] Both **Nexus Analytics** and **Nexus Savings** redacted screenshots uploaded privately.
* \[ \] Human speaker only in demo video + live real input + verbatim *"My favorite feature about Fireworks Nexus is…"* line.
* \[ \] `slopDetector.test.ts` proves every slop rule, baseline exemption, and deterministic ordering; Morning Report shows all three Founder Truth sections with oracle evidence.
* \[ \] `ProposerAdapter` interface cleanly separates Fireworks inference so on **Monday afternoon (Dec 21)** you can drop in **Tirion (`tirion --prompt`) + Omega (`@future-agi/omega-*`) + SonarQube Cloud** and kick off the mandatory 6-hour overnight run for WeMakeDevs Night Shift (due Wed Dec 23, 11:59 PM IST).
* \[ \] Reminder set for **Dec 24** to cancel the 7-day Nexus Pro trial if not continuing.

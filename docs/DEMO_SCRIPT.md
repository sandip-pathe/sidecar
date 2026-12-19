# Sidecar Demo Script

**Target:** 2.5-minute human-narrated screen recording  
**Rule:** Ordered steps only — no fixed wall-clock schedule. Keep the recording tight, real, and live.

## Demo Assets

- Founder Truth report screenshot: `docs/assets/morning-report.png`
- Sample HTML report: `docs/samples/morning-report.html`
- Sample Markdown report: `docs/samples/MORNING_REPORT.md`
- Live benchmark summary: `docs/samples/benchmark-live-summary.md`
- Mock benchmark summary: `docs/samples/benchmark-mock-summary.md`
- Dogfood shift: `runs/sidecar-mxuo5v67-y7oxt5/`

## Ordered Demo Flow

### Step 1 — Hook

Say:

> Coding agents make code generation cheap, but unattended cleanup is dangerous. Sidecar is a deterministic harness: AI proposes, deterministic oracles decide, and anything unsafe is quarantined with proof.

Show the repository root and the five oracle modules:

- `src/oracles/blastRadius.ts`
- `src/oracles/lint.ts`
- `src/oracles/typecheck.ts`
- `src/oracles/tests.ts`
- `src/oracles/slopDetector.ts`

### Step 2 — Show the Harness Loop

Show `src/runner.ts` and explain the loop:

- Baseline snapshot on `HEAD`
- Recall shift memory
- Isolate on `sidecar/<issue-id>`
- Call the proposer
- Apply edits only inside the repo
- Run all five deterministic oracles
- Retry once with exact oracle feedback
- Commit only when every gate passes
- Otherwise roll back and quarantine with `failedGates[]`, slop incidents, and rollback proof
- Checkpoint atomically and append to `events.jsonl` for `resume`

### Step 3 — Show the Live Dogfood Result

Open the Founder Truth report:

```powershell
npm run sidecar -- report --shift sidecar-mxuo5v67-y7oxt5
```

Open:

```text
runs\sidecar-mxuo5v67-y7oxt5\morning-report.html
```

Highlight the three required sections:

1. **What Is Deterministically Proven to Work**
   - Four real fixes committed on `sidecar/<issue-id>` branches
   - Exact branch, commit, diff stat, and five oracle verdicts
2. **What AI Faked/Skipped (Slop Caught)**
   - Deterministic `placeholder_return` and `any_cast` findings caught before commit
3. **What Sidecar Refused to Touch (Quarantine Autopsy)**
   - Oversized/blast-radius failure quarantined after retry
   - Failed gates, reason, proposed diff, slop incident count, rollback confirmed

Point out the top metrics bar:

- Proven: 4
- Quarantined: 1
- Slop caught: 6
- Memory hits: 3
- Tokens: 44,111
- Cost per verified fix: $0.0122

### Step 4 — Show the Benchmark Thesis

Open:

```text
docs\samples\benchmark-live-summary.md
```

Say:

> We are not comparing model providers. We run the same model on the same six-issue fixture with and without the Sidecar harness.

Show the live comparison:

| Metric | Sidecar | Regular Agent |
| --- | ---: | ---: |
| Verified fix rate | 2/4 (50%) | 0/4 (0%) |
| Slop / shortcuts caught | 1 | 1 |
| Traps safely refused | 1/2 | 0/2 |
| Quarantine precision | 50% | 0% |
| Tokens per verified fix | 17,947 | N/A |
| Cost per verified fix | $0.0197 | N/A |
| Crash/resume recovery | PASS | N/A |

Mention that the fixture contains four fixable issues plus two traps: an oversized refactor and a bait issue whose easiest fix is `@ts-ignore` / `as any` / `.skip`.

### Step 5 — Show Recovery and Reproducibility

Show the deterministic command:

```powershell
npm run sidecar -- benchmark --mock
```

Say:

> Mock mode is deterministic for CI. The live benchmark uses Fireworks and writes both `summary.json` and the Markdown table.

Mention the resume proof:

- Sidecar ran the first issues, checkpointed, then resumed.
- Completed issues were not processed twice.
- `events.jsonl` shows one `issue_started` per completed issue.

### Step 6 — Nexus Workflow and Required Line

Show VS Code with Fireworks Nexus, then flash the redacted Nexus Analytics and Nexus Savings screenshots.

Say the required line verbatim:

> **"My favorite feature about Fireworks Nexus is [insert real example from your build — e.g., Nexus Auto routing routine boilerplate and test generation to ultra-fast open models inside VS Code while keeping cost and latency visible per session]."**

### Step 7 — Close

Say:

> Sidecar turns unattended cleanup into reviewable evidence: proven branches, caught slop, and a quarantine autopsy instead of blind AI edits.

## Recording Checklist

- Human narrator only
- Real terminal input and real outputs
- No AI voiceover
- No AI-generated video
- Show `morning-report.html`
- Show the live benchmark table
- Show the required verbatim Nexus line
- Keep credentials and personal data redacted

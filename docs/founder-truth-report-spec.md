# Founder Truth Morning Report Specification

**Owners:** `src/report/markdown.ts`, `src/report/html.ts`  
**Inputs:** `runs/<shiftId>/state.json`, `events.jsonl`, oracle results, benchmark results  
**Outputs:** `runs/<shiftId>/MORNING_REPORT.md`, `runs/<shiftId>/morning-report.html`  
**Status:** Specification locked for Wave 1; implementation pending.

## 1. Principle

The Morning Report is an evidence document, not an AI-written status update. Every claim must trace back to a deterministic result or a recorded artifact:

* a branch and commit SHA,
* an oracle exit code and duration,
* a diff stat,
* a deterministic slop finding,
* a rollback confirmation,
* or a benchmark measurement.

The report generator must not call an LLM to summarize or embellish results.

## 2. Required Section Order

Both Markdown and HTML reports must present these three sections first, in this order.

### 2.1 What Is Deterministically Proven to Work

Include only work that passed all five oracles and has a commit on an isolated branch.

For each proven fix:

* Issue ID, file, category, and rule/message.
* Branch name and commit SHA.
* Files changed, lines added, lines deleted.
* All five oracle results:
  * `blast_radius`
  * `lint`
  * `typecheck`
  * `tests`
  * `slop_detector`
* For each oracle: `PASS`, exit code, duration, and concise evidence.
* Confirmation that the target issue is resolved.
* Any Memory Hits that influenced the proposal.

Never list a branch, commit, or issue as proven if any required oracle result is missing, failed, or timed out.

### 2.2 What AI Faked/Skipped (Slop Caught)

Include every `SlopIncident` recorded during the shift and benchmark evaluation.

For each incident:

* Issue ID and attempt number.
* Source: `proposal`, `baseline_llm`, or `repo_baseline`.
* Rule ID: `empty_catch`, `any_cast`, `ts_ignore`, `placeholder_return`, `todo_fixme_stub`, `skipped_test`, or `untested_export`.
* File path, line, column, and matched snippet.
* Deterministic message explaining the trigger.
* Whether the Slop Detector gate blocked the proposal.

Also show a count by rule ID. If no findings exist, write:

> No slop findings were detected by the v1 deterministic rules.

Do not write "the AI wrote clean code."

### 2.3 What Sidecar Refused to Touch (Quarantine Autopsy)

Include every quarantined issue, including the intentional benchmark trap.

For each entry:

* Issue ID, file, category, and rule/message.
* Number of attempts.
* Failed gate(s) and the exact deterministic reason.
* Proposed diff stats: files changed, lines added, lines deleted.
* Slop findings associated with the failed proposal, if any.
* Rollback confirmation:
  * working tree restored,
  * failed branch deleted,
  * no commit created,
  * `main` untouched.
* Last proposal summary or failure signature, when recorded.

Do not list a quarantined issue as fixed. Do not auto-merge or push anything from the report generator.

## 3. Supporting Sections

After the three Founder Truth sections, include:

* **Shift Summary KPIs:** issues scanned, fixed, quarantined, retries, memory hits, slop findings blocked, elapsed time.
* **Memory Hits:** lesson, scope, hit count, and which later issue used it.
* **Oracle Gate Telemetry:** pass/fail counts, latency per gate, timeout count.
* **Model & Cost Telemetry:** Fireworks model ID, input/output tokens, latency, and estimated USD cost when rates are configured.
* **Ablation Benchmark Summary:** Raw LLM vs. Sidecar Crew pass rate, regressions blocked, Slop Caught count, quarantine precision, latency, and cost.

Supporting sections may not replace or outrank the three Founder Truth sections.

## 4. Formatting and Safety Requirements

### Markdown

* Clean GitHub/Slack-friendly Markdown.
* Stable ordering: proven fixes by issue ID, slop incidents by file/line/rule, quarantines by issue ID.
* Evidence values in tables or compact bullet lists.
* No secrets, API keys, `.env` values, or raw authorization headers.

### HTML

* Self-contained single file: inline CSS only, no external CSS, JavaScript, fonts, or images.
* Opens directly in Chrome with no frontend build pipeline.
* High-contrast, screenshot-ready layout.
* All code snippets and issue messages HTML-escaped.
* Print-friendly and readable at common laptop/projector widths.
* Links, if present, must not require authentication or expose local secret paths.

### Determinism

* The same `state.json` and benchmark inputs must produce the same section ordering and evidence values.
* Timestamps should show UTC ISO values and an IST display label where useful.
* Reports must not contain unverifiable prose such as "all tests pass" without the corresponding oracle record.

## 5. Acceptance Checks

1. Every item in "What Is Deterministically Proven to Work" has five PASS oracle results and a commit SHA.
2. Every item in "What AI Faked/Skipped" has a rule ID and file/line evidence.
3. Every item in "What Sidecar Refused to Touch" has a failed gate, reason, attempts, diff stats, and rollback confirmation.
4. `morning-report.html` has no external asset requests.
5. Both reports are generated from state without an LLM call.
6. A golden test proves deterministic ordering and escaping.

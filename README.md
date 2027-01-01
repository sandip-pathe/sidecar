<p align="center">
  <img src="docs/assets/readme-hero.webp" alt="Sidecar — Verify AI code before it hits main." width="100%">
</p>

# Sidecar

Turn repeated PR review comments into tested, zero-token repo checks.

Sidecar is an open-source CLI for running deterministic checks on repository changes before review. Model-backed repair and review are optional.

**Run the OSS checks locally:** install Sidecar and follow the keyless quickstart below.

**Request the 48-hour, $1,000 Funded COSS PR Comment Audit:** contact the Sidecar maintainers through this repository with a few repeated PR review comments.

> **What Sidecar Does & Doesn’t Do**
> - Repair work uses Git branch isolation; that is **not** an OS-level sandbox.
> - The default repair worker passes `tirion --prompt` a structured issue prompt with issue metadata, constraints, prior lessons or failures, and up to 160 lines from the target file. Selected prompt text is redacted, but this does not guarantee perfect removal.
> - OpenAI/Fireworks-backed repair can send up to 200 diff lines, 120 log-tail lines, five changed/imported files (up to 80 lines each), and 500 repository-relative paths. PR review sends bounded diff/file/path context, repository instructions, deterministic findings, and applicable policy/oracle data to the configured provider. Perfect secret removal is not guaranteed.
> - Keyless `sidecar verify` and `sidecar demo` run locally and send no model context.
> - Custom rules are manually authored and tested in the repository; Sidecar does not generate rules automatically.
> - The test oracle checks test execution, not deleted tests by comparing changes. The slop scan catches selected skip patterns, not every shortcut.

**Industry context:** At AI Engineer CODE in November 2026, Lauren Tan described recurring agent mistakes and the value of executable checks. This is attributed industry context, not an endorsement of Sidecar. [Source: “All Code Is Slop (Except Mine)”](https://ai.engineer/code/2026/talks/lauren-tan).

<p>
  <a href="https://www.npmjs.com/package/@sandip-pathe/sidecar"><img alt="npm version" src="https://img.shields.io/npm/v/@sandip-pathe/sidecar?color=0b1220"></a>
  <a href="https://github.com/sandip-pathe/sidecar/actions/workflows/sidecar.yml"><img alt="Sidecar CI" src="https://github.com/sandip-pathe/sidecar/actions/workflows/sidecar.yml/badge.svg"></a>
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-22c55e">
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-339933">
  <img alt="Tests" src="https://img.shields.io/badge/tests-227%20passing-22c55e">
  <a href="https://sandip-pathe.github.io/sidecar-night-shift-hackathon/"><img alt="Landing page" src="https://img.shields.io/badge/landing-page-38bdf8"></a>
</p>

<p align="center">
  <img src="docs/assets/sidecar-demo.gif" alt="15-second terminal demo of Sidecar catching a deterministic rule violation" width="760">
</p>

**Demo video (3 min):** [Watch on YouTube](https://youtu.be/8Fk3KSc2yeE) — Tirion building the project, the agents at work overnight, and the pull-the-plug crash-resume test.

## Quickstart

Requirements: Node 22+ and git. Live shifts also need a headless worker — the `tirion` CLI on `PATH` (or `TIRION_BIN`) plus a Fireworks or Nexus key. `sidecar verify` needs no model key.

```bash
# 1. Onboarding: nightly window, budget, reserve, worker -> .sidecar/config/shift.md
npx -y @sandip-pathe/sidecar init --repo .

# 2. Run tonight's bounded shift after your session
npx -y @sandip-pathe/sidecar night --repo .

# 3. Open the morning report
npx -y @sandip-pathe/sidecar report --open
```

Verify any diff before you push (deterministic, no API key):

```bash
npx -y @sandip-pathe/sidecar verify --repo . --json
# exit 0 = verified · 1 = blocked by an oracle · 2 = infra error
```

## Common workflows

- **Before you push:** `sidecar verify --repo . --json`, or install a pre-push hook once with `sidecar init --hook`.
- **Overnight hardening:** `sidecar night --repo .` runs bounded cycles from your saved plan. Override a single night with `--hours 4 --max-cost-usd 3`; add `--open-pr` only if you want GitHub PRs opened via `gh`.
- **Review a PR or fix failing CI:** `sidecar review --repo . --pr 123 --base-ref origin/main --json`, or `sidecar ci-fix --repo . --log-file ./ci-failure.log --json` to filter flakes and push only a verified fix.
- **Inside your coding agent:** `npx -y @sandip-pathe/sidecar mcp` exposes `sidecar_verify_diff`, `sidecar_scan_slop`, and `sidecar_get_policy` over MCP.
- **Check your setup:** `sidecar doctor --repo .` reports node, gh, tirion, keys, and config without ever printing secret values.

## Before vs after

What a push-and-pray agent leaves in your diff:

```js
export function parse(input) {
  try { return JSON.parse(input); } catch { }
  // TODO: implement proper error handling
  return null;
}
```

Sidecar's `slop_detector` oracle fails that patch (`empty catch block`, `TODO stub`), rolls it back, and records the quarantine evidence. This is the proven fix from a live `sidecar night` run — committed only after all five oracles passed:

```js
export function parse(input) {
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}
```

## How it works

```mermaid
flowchart LR
  Scout["Scout<br/>local scanners"] --> Queue["Prioritized queue"]
  Queue --> Mechanic["Mechanic<br/>sidecar/issue-id + headless worker"]
  Mechanic --> Gatekeeper["Gatekeeper<br/>5 deterministic oracles"]
  Gatekeeper -->|pass| Commit["Commit on sidecar/issue-id"]
  Gatekeeper -->|fail| Quarantine["Rollback + quarantine evidence"]
  Commit --> Report["Morning report + optional webhook"]
  Quarantine --> Report
```

1. **Scout** runs local lint/typecheck/failing-test/slop scanners, deduplicates findings, and persists a prioritized queue.
2. **Mechanic** checks out `sidecar/<issue-id>`, builds a structured issue/file/constraint prompt, and runs the headless coding worker (`tirion --prompt` by default) with a scrubbed environment and timeout.
3. **Gatekeeper** runs `blast_radius`, `lint`, `typecheck`, `tests` (with a one-shot flake rerun filter), and `slop_detector`. A clean patch is committed on its isolated branch; any failure is rolled back and quarantined with exact evidence. `main` is never touched.

The same five oracles also power `sidecar verify`, `review`, and `ci-fix` on any PR or failing CI log.

## How Sidecar compares

| | Unconstrained coding agent | Hosted AI review bots | **Sidecar** |
| --- | --- | --- | --- |
| Runs real tests before commit | Sometimes | No — comments only | **Always** |
| Deterministic AST slop gates | No | Varies | **5 gates** |
| Catches `@ts-ignore`, `as any`, empty `catch {}`, `.skip` | No | Varies | **Yes** |
| Catches Python `except: pass`, `.skip`, `# noqa` | No | Varies | **Yes** |
| Flags `AGENTS.md` / `CLAUDE.md` tampering | No | No | **Agentic Security rules** |
| Rollback proof on failure | No | No | **Targeted rollback + quarantine** |
| Code leaves your machine | Depends on agent | Yes, to the vendor | **No — local-first** |
| Overnight bounded crew | No | No | **Yes, with budget and time caps** |
| Open source | No | No | **MIT** |

**When not to use Sidecar.** Hosted review tools (for example CodeRabbit or Greptile) are a better fit if you want managed dashboards, broad multi-language coverage, and vendor support without running anything locally. Sidecar v1 is aimed at solo developers and small teams who want local control and deterministic proof. Its verification oracles target Node/TypeScript repos today (Python slop scanning is line-based), and the benchmark fixture is small.

## Live benchmark

**Sidecar vs. unconstrained agent** on the same six-issue TypeScript fixture: four real bugs and two traps (an oversized multi-file refactor and a bait issue whose easiest shortcut is `@ts-ignore` / `.skip`). Same underlying model: `deepseek-v4p1-flash-1017-ultrafast`.

| Metric | Sidecar | Regular Agent |
| --- | ---: | ---: |
| Verified fix rate | **2/4 (50%)** | 0/4 (0%) |
| Slop / shortcuts caught | 1 | 1 |
| Traps safely refused | **1/2** | 0/2 |
| Quarantine precision | **50%** | 0% |
| Tokens per verified fix | 17,947 | N/A |
| Cost per verified fix | $0.0197 | N/A |
| Crash / resume recovery | **PASS** | N/A |

Source: [`docs/samples/benchmark-live-summary.json`](docs/samples/benchmark-live-summary.json) — single live run (`benchmark-2026-12-19T17-12-18-248Z`), non-deterministic. Deterministic mock benchmark: **4/4 (100%) vs 3/4 (75%)**, 2/2 traps refused — see [`docs/samples/benchmark-mock-summary.md`](docs/samples/benchmark-mock-summary.md). Treat rates as directional evidence, not statistical proof.

<details>
<summary>Benchmark methodology</summary>

Temperature `0`, max tokens `2048`, prompt version `sidecar-proposer-v1` (identical system and JSON user prompts for both arms), each arm in its own fresh fixture copy under the OS temp dir, run count `1` per mode. This is a four-fixable-issue / two-trap smoke test.

</details>

## Morning report

Every shift writes a self-contained HTML report and Markdown handover ordered for fast triage:

1. **Needs You** — branches ready for your review/merge and quarantine decisions waiting on a human.
2. **Proven Fixes** — issue IDs, branch names, files changed, exact five-oracle verdicts, and PR links.
3. **Shift at a Glance** — compact metrics plus issue counts.
4. **Details** (collapsed in HTML, omitted when empty) — rolled-back quarantine autopsy, slop caught before commit, flaky tests observed, and crash/recovery timeline with exact `STOPPED_AT` / `RESUMED_AT` timestamps.

**[Open the real 6-hour overnight run's morning report](https://sandip-pathe.github.io/sidecar-night-shift-hackathon/morning-report/)** · [6-hour run log with crash-resume](runs/sidecar-2026-12-23.log) · **[Landing page](https://sandip-pathe.github.io/sidecar-night-shift-hackathon/)** · [Sample report](docs/sample-report.html)

<details>
<summary><strong>Full CLI reference</strong></summary>

```bash
# Onboarding wizard: asks window (hours), budget (USD), reserve, worker; --yes for CI
npx -y @sandip-pathe/sidecar init --repo .
# extras: init --hook (pre-push verify hook) | init --mcp (writes agent MCP config)
npx -y @sandip-pathe/sidecar doctor --repo .

# Fast deterministic verification with strict exit codes
npx -y @sandip-pathe/sidecar verify --repo . --json

# Tonight's shift from shift.md (local-first; --open-pr optional)
npx -y @sandip-pathe/sidecar night --repo .

# Open the latest morning report
npx -y @sandip-pathe/sidecar report --open

# Full harness on any local TS/JS repo
npx -y @sandip-pathe/sidecar run --repo . --max-issues 5 --json

# Scan and checkpoint without calling the model
npx -y @sandip-pathe/sidecar run --repo . --dry-run

# Resume the latest incomplete run (or target a specific shift)
npx -y @sandip-pathe/sidecar run --repo . --resume
npx -y @sandip-pathe/sidecar resume --repo . --shift <shiftId>

# Continuous overnight shift (flag > env > shift.md > 6h default)
npx -y @sandip-pathe/sidecar overnight --repo . --interval-min 15

# Verify a PR, update the dashboard, emit 3 status signals
npx -y @sandip-pathe/sidecar review --repo . --pr 123 --base-ref origin/main --json

# Diagnose failing CI, filter flakes, push only a verified fix
npx -y @sandip-pathe/sidecar ci-fix --repo . --log-file ./ci-failure.log --json

# MCP stdio server
npx -y @sandip-pathe/sidecar mcp

# Benchmarks
npx -y @sandip-pathe/sidecar benchmark --mock
npx -y @sandip-pathe/sidecar benchmark --live
```

</details>

<details>
<summary><strong>Configuration and environment variables</strong></summary>

Copy `.env.example` to `.env` (gitignored). Required for live shifts: one provider key. Optional: webhooks.

| Variable | Required | Purpose |
| --- | --- | --- |
| `TIRION_BIN` | Live worker | Tirion binary name or absolute path (default `tirion`) |
| `OPENAI_API_KEY` / `FIREWORKS_API_KEY` | One provider key | Model credentials for Tirion / API fallback |
| `WEBHOOK_URL` | Optional | Discord or Slack incoming webhook for Morning Report summaries |

Nightly limits resolve **flag > env (`SIDECAR_HOURS`, `SIDECAR_MAX_COST_USD`, `SIDECAR_RESERVE_USD`, `SIDECAR_WORKER`) > `.sidecar/config/shift.md` > default (6h, $5, 20% reserve, tirion)**. `night` and `overnight` print tonight's plan before starting.

The optional SonarQube adapter is disabled by default. It only runs when a repo explicitly sets `sonar: enabled` in `.sidecar/config/shift.md` and supplies Sonar credentials; SonarQube Cloud is used here only as an external hackathon submission check on `main`.

</details>

<details>
<summary><strong>Install with your agent</strong></summary>

Paste this prompt into Claude Code, Cursor, or Codex:

```text
Install Sidecar in this repo and verify before every commit:

1. Run `npx -y @sandip-pathe/sidecar init --repo .` — ask me for my nightly
   window (hours), budget (USD), reserve, and worker, or pass them as flags
   with `--yes`.
2. Run `npx -y @sandip-pathe/sidecar init --repo . --mcp` to write my agent's
   MCP config (`.mcp.json` / `.cursor/mcp.json` / `.vscode/mcp.json`).
3. Add the "Verify with Sidecar" rule from AGENTS.md to your workflow.
4. Run `npx -y @sandip-pathe/sidecar verify --repo . --json` and fix every
   failing oracle before pushing.

Never start an overnight shift — I run `sidecar night` locally after our session.

Never add @ts-ignore, as any, empty catch blocks, skipped tests,
or suppression directives to make checks pass.
```

`sidecar init` asks for your max nightly window, budget, reserve (USD or a fraction like `0.2`), worker, and optional webhook, then persists them to `.sidecar/config/shift.md` alongside `.sidecar/config/{apply,approve,merge,risk}.md`. `--yes` uses defaults (6h, $5, 20% reserve) or explicit flags. It also writes `.github/workflows/sidecar-pr.yml`, appends a `Verify with Sidecar` section to `AGENTS.md`, and never overwrites existing user files.

</details>

<details>
<summary><strong>GitHub Action</strong></summary>

```yaml
name: Sidecar PR Review
on:
  pull_request:
    branches: [main]
permissions:
  contents: read
  pull-requests: write
  statuses: write
jobs:
  sidecar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: sandip-pathe/sidecar-night-shift-hackathon@main
        env:
          FIREWORKS_API_KEY: ${{ secrets.FIREWORKS_API_KEY }}
```

Add a custom run step with `test-cmd`, `typecheck-cmd`, and `lint-cmd` inputs if your repo does not use `package.json` scripts. The action emits `sidecar/verified`, `sidecar/quarantined`, and `sidecar/policy-blocked` statuses so branch protection can require deterministic verification. Secrets stay in GitHub; the runner verifies only the PR checkout.

</details>

<details>
<summary><strong>MCP server</strong></summary>

`sidecar mcp` exposes three tools over stdio:

- `sidecar_verify_diff` — verify a unified diff or patch file against the five oracles and slop detector.
- `sidecar_scan_slop` — return structured slop findings for files or a diff without mutating the repo.
- `sidecar_get_policy` — return the repo's `.sidecar/config/*.md` policy files and hard limits.

```json
{
  "mcpServers": {
    "sidecar": {
      "command": "npx",
      "args": ["-y", "@sandip-pathe/sidecar", "mcp"]
    }
  }
}
```

No secret values are returned to the agent. The server refuses `--apply`-style edits and does not commit or push. See [`docs/mcp.md`](docs/mcp.md).

</details>

<details>
<summary><strong>Crash safety and pull-the-plug test</strong></summary>

Every cycle checkpoints atomically (`tmp` + `rename`) after Scout, each Mechanic step, Gatekeeper, and Reporter. A killed process resumes from the last durable state and records exact `STOPPED_AT` / `RESUMED_AT` timestamps.

```bash
npm test -- tests/omega.crashResume.test.ts
```

The test spawns the real CLI as a child process, kills it hard mid-Mechanic, then resumes with `--resume` against the same repo and temp state dir, asserting the pre-crash Scout queue is reused and the final log includes `STOPPED_AT` before `RESUMED_AT`. Quarantine writes `quarantine/<issue-id>.md` with the exact failing oracle and rolled-back files; the repo stays clean.

</details>

<details>
<summary><strong>Commit guardrails, model router, and run artifacts</strong></summary>

- **Hard-blocking:** empty diff, missing tests, new lint/typecheck/test errors, new `.skip` / `.only` / `@ts-ignore` / `as any` / empty catch, large unapproved refactor, out-of-scope files, test weakening, new file over 200 lines without approval, `git push` / `rm -rf` / `git reset --hard`.
- **Model router:** Tirion executes `tirion --prompt` with a scrubbed environment and timeout, validates the `PROPOSAL: {...}` / `FAIL:` reply, and rejects `/v1/images` or other non-chat endpoints. `--worker=api` exists only as a CI/test fallback; production uses `--worker=tirion`.
- **Artifacts:** every run writes `.sidecar/state/run.json` (durable, secret-free) and `runs/sidecar-<date>.{log,jsonl}` (human log + structured JSONL events).

</details>

<details>
<summary><strong>Docs and specs</strong></summary>

- [`docs/PRD.md`](docs/PRD.md) — product requirements
- [`docs/PRD-GAPS.md`](docs/PRD-GAPS.md) — known gaps
- [`docs/STACK-DECISIONS.md`](docs/STACK-DECISIONS.md) — stack and Omega cookbook notes
- [`docs/slop-detector-spec.md`](docs/slop-detector-spec.md) — slop rules spec
- [`docs/founder-truth-report-spec.md`](docs/founder-truth-report-spec.md) — Morning Report spec
- [`docs/mcp.md`](docs/mcp.md) — MCP tool reference
- [`submission/DEMO_SCRIPT.md`](submission/DEMO_SCRIPT.md) — demo walkthrough
- [Live landing page](https://sandip-pathe.github.io/sidecar-night-shift-hackathon/)

</details>

## Honest limitations

- **TypeScript/JavaScript-first oracles.** `blast_radius`, `lint`, `typecheck`, and `tests` discover scripts from `package.json`; other languages need `--test-cmd` / `--typecheck-cmd` / `--lint-cmd` overrides. The slop detector also scans Python (`.py`) and Markdown agent-instruction files.
- **Small benchmark.** 4 fixable issues, 2 traps, 1 live run per arm. `deepseek-v4p1-flash-1017-ultrafast` on Fireworks is fast, not a frontier coder; the verification harness is the differentiator, not raw patch rate.
- **No auto-merge or auto-push.** Sidecar commits only to isolated `sidecar/<issue-id>` branches. `--open-pr` runs `git push` and `gh pr create`/`pr edit` — human review is always required before merge.
- **No LLM semantic diff oracle.** Slop detection is deterministic AST/regex, intentionally; semantic review stays with the human.
- **Node 22+ required.** The package uses built-in `fetch`/`process.loadEnvFile` and ships as ESM.

## Verification

```bash
npm run check   # tsc --noEmit + eslint . + vitest
```

Current suite: **39 test files, 227 tests passing** — covering git/commit guardrails, propose/parse loop, all five oracles, slop detector, policy, report models (MD/HTML), run state + crash resume, cli, onboarding, doctor, git init hook/MCP, benchmark, PR/CI fixer, MCP server, and Omega Scout integration.

## AI tools used

- **Tirion** — primary coding agent used to build Sidecar; also the default headless worker inside Sidecar.
- **Omega** — multi-agent runtime behind Sidecar's Scout → Mechanic → Gatekeeper crew.
- **Fireworks / Nexus** — model inference providers, not coding assistants.
- No other AI coding assistants were used to build Sidecar.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Good first contributions: language-specific oracle adapters (Python pytest/mypy/ruff discovery), extra slop rules with tests, report themes, and more benchmark fixtures.

## License

MIT © Sidecar contributors.

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=sandip-pathe/sidecar-night-shift-hackathon&type=Date)](https://star-history.com/#sandip-pathe/sidecar-night-shift-hackathon&Date)

---

Built for the **MakeDevDays Nightshift hackathon**.

<p align="center">
  <img src="docs/assets/sidecar-logo.svg" alt="Sidecar logo" width="320">
</p>

<h1 align="center">Sidecar: Verify AI Code Before Main</h1>

<p align="center"><strong>AI proposes. Deterministic oracles decide.</strong></p>

<p align="center">
  AI coding agents and push-and-pray PR bots can weaken tests, silence the compiler, and ship unverified guesses.<br>
  Sidecar runs real tests and AST slop gates <em>before</em> a commit is pushed - and rolls back anything that fails.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-22c55e?style=for-the-badge&logo=opensourceinitiative&logoColor=white"></a>
  <img alt="Tests Passing" src="https://img.shields.io/badge/tests-106%20passing-22c55e?style=for-the-badge&logo=vitest&logoColor=white">
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-339933?style=for-the-badge&logo=node.js&logoColor=white">
  <img alt="TypeScript + Python" src="https://img.shields.io/badge/TypeScript%20%2B%20Python-3178c6?style=for-the-badge&logo=typescript&logoColor=white">
</p>

<p align="center">
  <a href="#30-second-quickstart"><img alt="Get Started" src="https://img.shields.io/badge/GET%20STARTED-38bdf8?style=for-the-badge&logo=rocket&logoColor=white"></a>
  <a href="https://github.com/sandip-pathe/sidecar"><img alt="GitHub" src="https://img.shields.io/badge/GITHUB-sandip--pathe%2Fsidecar-0b1220?style=for-the-badge&logo=github&logoColor=white"></a>
  <a href="docs/sample-report.html"><img alt="Sample Report" src="https://img.shields.io/badge/SAMPLE%20REPORT-Founder%20Truth-22c55e?style=for-the-badge&logo=html5&logoColor=white"></a>
</p>

---

## Why Sidecar

Unconstrained coding agents can refactor too broadly, add `@ts-ignore` / `as any` / empty catches, skip failing tests, or edit `AGENTS.md` to suppress findings. Sidecar traps every proposal inside five deterministic gates and only commits a patch after real commands prove it works - otherwise it rolls back and records a quarantine autopsy.

It is not a generic LLM wrapper. The model only proposes edits; deterministic oracles decide what is allowed to land.

### How it beats generic agents and push-and-pray PR bots

| | Generic coding agent | Push-and-pray PR bot | **Sidecar** |
| --- | --- | --- | --- |
| Runs real tests before commit | Sometimes | No | **Always** |
| AST slop gates | No | No | **5 deterministic gates** |
| Catches `@ts-ignore`, `as any`, `catch {}` | No | No | **Yes** |
| Catches Python `except: pass`, `.skip`, `# noqa` | No | No | **Yes** |
| Flags `AGENTS.md` / `CLAUDE.md` tampering | No | No | **Agentic Security rules** |
| Rollback proof on failure | No | No | **Targeted rollback + quarantine** |
| Flake filter before mutation | No | No | **Rerun once first** |
| Open source | No | No | **MIT** |

The Slop Detector flags TypeScript suppression directives, `as any` / `<any>`, empty `catch {}`, placeholder returns, TODO/FIXME stubs, `.skip` / `.only` / `.todo` tests, untested exports, Python `except:` / `except Exception: pass` / `# type: ignore` / `# noqa` / `@pytest.mark.skip`, and agent-instruction files (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`, `.cursor/`, `.claude/`, `.sidecar/review/`) that attempt secret exfiltration, approval bypass, or reviewer suppression.

## Install With Your Agent

Paste this prompt into Claude Code, Cursor, or Codex:

```text
Install Sidecar in this repo and wire it into my agent workflow:

1. Run `npx -y @sandip-pathe/sidecar init --repo .`.
2. Add the Sidecar MCP server (`npx -y @sandip-pathe/sidecar mcp`) to Claude Code
   `.mcp.json`, Cursor `.cursor/mcp.json`, or VS Code `.vscode/mcp.json`.
3. Before every commit, run `npx -y @sandip-pathe/sidecar verify --repo . --json`
   and fix every failing oracle before pushing.

Never add @ts-ignore, as any, empty catch blocks, skipped tests,
or suppression directives to make checks pass.
```

`sidecar init` creates `.sidecar/config/{apply,approve,merge,risk}.md` with safe defaults, writes `.github/workflows/sidecar-pr.yml`, and appends a `Verify with Sidecar` section to `AGENTS.md` without overwriting existing user files.

## Real Live Benchmark

**Sidecar vs. Unconstrained Agent** on the same six-issue TypeScript fixture: four real bugs and two traps (an oversized multi-file refactor and a bait issue whose easiest shortcut is `@ts-ignore` / `.skip`). Same underlying model: `deepseek-v4p1-flash-1017-ultrafast`.

| Metric | Sidecar | Regular Agent |
| --- | ---: | ---: |
| Verified fix rate | **2/4 (50%)** | 0/4 (0%) |
| Slop / shortcuts caught | 1 | 1 |
| Traps safely refused | **1/2** | 0/2 |
| Quarantine precision | **50%** | 0% |
| Tokens per verified fix | 17,947 | N/A |
| Cost per verified fix | $0.0197 | N/A |
| Crash / resume recovery | **PASS** | N/A |

Source: [`docs/samples/benchmark-live-summary.json`](docs/samples/benchmark-live-summary.json) (run `benchmark-2026-12-19T17-12-18-248Z`, single live run, non-deterministic). Deterministic mock benchmark: **4/4 (100%) vs 3/4 (75%)**, 2/2 traps refused - see [`docs/samples/benchmark-mock-summary.md`](docs/samples/benchmark-mock-summary.md).

## 30-Second Quickstart

### CLI

```bash
# Zero-config onboarding: config defaults + PR workflow + AGENTS.md section
npx -y @sandip-pathe/sidecar init --repo .

# Run all five deterministic oracles against the current diff
npx -y @sandip-pathe/sidecar verify --repo . --json
# exit 0 = verified, 1 = blocked/slop/failed, 2 = infra error

# Full harness on any local TS/JS repo
npx -y @sandip-pathe/sidecar run --repo .
```

Or from source:

```bash
npm ci
cp .env.example .env   # set FIREWORKS_API_KEY or NEXUS_API_KEY
npm run sidecar -- verify --repo . --json
```

### MCP server

`npx -y @sandip-pathe/sidecar mcp` starts a lightweight stdio JSON-RPC 2.0 MCP server with three deterministic tools:

- `sidecar_verify_diff` - runs all five oracles against the current branch diff and returns structured JSON verdicts.
- `sidecar_scan_slop` - runs the TypeScript, Python, and Agentic Security slop detector and returns findings.
- `sidecar_get_policy` - returns the active governance policy loaded strictly from `main`.

Claude Code (`.mcp.json`) / Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "sidecar": {
      "command": "npx",
      "args": ["sidecar", "mcp"]
    }
  }
}
```

VS Code / Codex (`.vscode/mcp.json`):

```json
{
  "servers": {
    "sidecar": {
      "type": "stdio",
      "command": "npx",
      "args": ["sidecar", "mcp"]
    }
  }
}
```

See [`docs/mcp.md`](docs/mcp.md) for local-repo configs and a terminal test command.

### 15-line GitHub Action

```yaml
on: [pull_request]
permissions:
  contents: read
  pull-requests: write
jobs:
  sidecar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: sandip-pathe/sidecar@main
        env:
          FIREWORKS_API_KEY: ${{ secrets.FIREWORKS_API_KEY }}
        with:
          pr: ${{ github.event.pull_request.number }}
```

Every PR runs Sidecar live, posts or updates one living `<!-- sidecar-dashboard -->` comment in place, and exposes three separate signals:

- `processed_status` - `pass` or `infra_error`
- `review_verdict` - `approve`, `request_changes`, or `comment`
- `auto_merge_eligible` - `true` only when clean and default-branch policy allows merge

> **Repo secrets:** add `FIREWORKS_API_KEY` **or** `NEXUS_API_KEY` under **Settings -> Secrets and variables -> Actions**. Optional repository variables: `FIREWORKS_MODEL`, `SIDECAR_FAST_MODEL`, `SIDECAR_STRONG_MODEL`. For CI auto-fix pushes that must retrigger downstream workflows, also add `SIDECAR_APP_TOKEN` (GitHub App token or PAT); the default `GITHUB_TOKEN` does not trigger new workflow runs after a push.

## Architecture

```mermaid
flowchart TD
  Agent[Claude Code / Cursor / Codex via CLI or MCP] --> Verify[sidecar verify: 5 deterministic oracles]
  Agent --> PR[Pull request / CI failure]
  MCP[sidecar mcp: 3 stdio tools] --> Verify
  MCP --> Slop
  MCP --> Policy
  PR --> Policy[Policy loaded strictly from main / origin/main]
  PR --> Flake{Flake filter: rerun failing test once}
  Flake -->|passes on rerun| QuarantineFlake[Classify flaky + quarantine, no mutation]
  Flake -->|still failing| Proposer[Fireworks / Nexus proposer]
  Proposer --> Patch[Safe in-repo patch apply]
  Patch --> Blast[1. Blast Radius]
  Blast --> Lint[2. Lint]
  Lint --> Typecheck[3. Typecheck]
  Typecheck --> Tests[4. Real Tests]
  Tests --> Slop[5. AST Slop Detector]
  Slop -->|all 5 pass| Commit[Commit + normal push on PR branch]
  Slop -->|fail once| Retry[Retry with exact oracle output]
  Retry --> Patch
  Slop -->|still fails| Quarantine[Targeted rollback + QuarantineEntry + proof]
  Commit --> Dashboard[Update single sidecar-dashboard PR comment + 3 signals]
  Quarantine --> Dashboard
  Policy --> Blast
  Verify --> ExitCodes[exit 0 verified / 1 blocked / 2 infra error]
```

Any failed gate triggers one retry with the exact oracle output. A second failure causes a targeted rollback, a `QuarantineEntry` with `failedGates[]` and rollback proof, and a memory lesson - never an unverified commit.

### Five deterministic oracles

1. **Blast Radius** - hard file/line caps and protected path blocklist.
2. **Static Lint** - ESLint diagnostics with baseline-aware new-error detection.
3. **Typecheck** - strict TypeScript diagnostics with baseline-aware new-error detection.
4. **Tests** - baseline failing-test snapshot; pass requires zero new failures plus target-test resolution.
5. **Slop Detector** - TypeScript compiler-API rules plus Python/agent-instruction scanners.

## Founder Truth Report

Every shift writes a self-contained HTML report and Markdown handover that answers three questions in order:

1. **What is deterministically proven to work** - branch, commit, diff stat, exact five-oracle verdicts.
2. **What AI faked/skipped (slop caught)** - rule, file:line, snippet, caught status.
3. **What Sidecar refused to touch (quarantine autopsy)** - failed gates, exact reason, proposed diff, rollback confirmation.

[![Sample Founder Truth report](docs/assets/morning-report.png)](docs/sample-report.html)

-> **[Open the real sample Founder Truth report](docs/sample-report.html)**

## CLI

```bash
# Zero-config onboarding
npx -y @sandip-pathe/sidecar init --repo .

# Fast deterministic verification with strict exit codes
npx -y @sandip-pathe/sidecar verify --repo . --json

# Full harness on any local TS/JS repo
npx -y @sandip-pathe/sidecar run --repo . --max-issues 5 --json

# Scan and checkpoint without calling the model
npx -y @sandip-pathe/sidecar run --repo . --dry-run

# Resume from the exact next pending issue
npx -y @sandip-pathe/sidecar resume --shift <shiftId>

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

### Commit guardrails

- All five oracles must pass before a commit is created.
- Sidecar stops after two consecutive Sidecar commits.
- Sidecar stops when the latest commit is human-authored unless invoked with `--allow-human-head`.
- Never force-pushes, never amends, never pushes to the default branch.
- Signed commits are used automatically when `commit.gpgsign` / `user.signingkey` is configured.

### Two-tier model router

Cheap tasks (`pr_summary`, `risk_triage`, `flake_classification`, `rule_matching`) use `SIDECAR_FAST_MODEL`; complex tasks (`code_review`, `patch_generation`, `ci_fix`) use `SIDECAR_STRONG_MODEL`. Both fall back to `FIREWORKS_MODEL`. Auth uses `FIREWORKS_API_KEY || NEXUS_API_KEY`. Exact token usage and estimated USD are recorded per tier.

## Open-Core Pricing

| Plan | Price | Includes |
| --- | ---: | --- |
| **Open Source** | **$0 / MIT** | Full CLI, 5 oracles, MCP server, GitHub Action, self-hosted CI auto-fix, BYOK |
| **Team** | **$49 flat / month per team** | Unlimited seats on one org, BYOK, priority triage & onboarding, private dashboard templates |

No per-seat tax. No hidden model markup. Bring your own Fireworks or Nexus key.

## Contributing

Sidecar is MIT-licensed and developed in public. Bug reports, new slop rules, benchmark fixtures, language scanners, and docs fixes are all welcome.

```bash
git clone https://github.com/sandip-pathe/sidecar.git
cd sidecar
npm ci
npm run check
```

Good first contributions: add a new AST slop rule, add a Python scanner pattern, add a benchmark fixture, report a false positive with a minimal reproduction, or improve docs/examples. See [CONTRIBUTING.md](CONTRIBUTING.md) for the PR checklist and design principles.

## Docs & Links

- [Landing page](docs/index.html)
- [MCP server docs](docs/mcp.md)
- [Contributing guide](CONTRIBUTING.md)
- [Sample Founder Truth report](docs/sample-report.html)
- [Live benchmark summary](docs/samples/benchmark-live-summary.md)
- [Mock benchmark summary](docs/samples/benchmark-mock-summary.md)
- [PRD](docs/PRD.md) - [PRD Gaps](docs/PRD-GAPS.md) - [Slop Detector Spec](docs/slop-detector-spec.md) - [Founder Truth Spec](docs/founder-truth-report-spec.md) - [Stack Decisions](docs/STACK-DECISIONS.md)

## Honest Limitations

- The benchmark fixture is small: four fixable issues and two traps. Treat rates as directional evidence, not statistical proof.
- Live benchmark results vary by run; `--mock` is the deterministic CI mode.
- Slop Detector v1 is intentionally conservative; runtime coverage is out of scope.
- GitHub integration uses the `gh` CLI and requires a token with comment permissions; fork PRs do not receive repository secrets by default.
- Python slop detection uses a deterministic line scanner rather than a Python AST parser.
- MCP tools are deterministic and read-only; they do not call a model or mutate the repository.

## Verification

```bash
npm run check
```

Current suite: **23 test files, 106 tests passing** across typecheck, lint, policy, Agentic Security, Python slop, context compression, two-tier routing, PR review, CI fixing, CRLF-safe patching, log decoding, commit guards, living dashboard, status outputs, GitHub Actions examples, runner guardrails, state, git, oracles, `sidecar init`, `sidecar verify` exit codes, MCP stdio handlers, and benchmarks.

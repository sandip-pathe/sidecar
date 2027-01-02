# Future Product Decisions

Parked questions from the local-first onboarding scope (post `664bfc1`). Nothing here is committed; each item lists the open question and the options seen so far. Decisions land in [STACK-DECISIONS.md](STACK-DECISIONS.md) once made.

## Night-shift triggers

How does `sidecar night` actually start each night?

- **Local OS scheduler** — Task Scheduler / launchd / cron entry installed by `sidecar init`; most local-first, but laptops sleep and schedules drift.
- **GitHub Actions cron** — reliable wake-up, but the shift runs on a runner, not the user's machine, and burns Actions minutes.
- **Agent session-end hooks** — the coding agent (Claude Code, Cursor, Codex) fires the shift when the user closes the session; zero new infra, but each agent needs its own hook adapter.
- **Idle detection** — Sidecar watches for "no human input for N minutes" and starts the shift; nicest UX, hardest to get right without becoming spyware.

## Knowing the user is done for the day

Even with a trigger, when is it *safe* to start? Options: explicit `sidecar night`, agent session-end signal, idle timeout, or a fixed clock time from `shift.md`.

## Daily-changing limits and budget reset

`shift.md` holds one window/budget. Should users set per-day overrides (Mon 4h/$3, Sat 8h/$10)? Does the budget reset at midnight, per calendar day, or per shift? Where is "spent so far this week" tracked?

## Worker key modes

Today the default worker uses the host Tirion subscription. Optional model-backed repair/review uses `OPENAI_API_KEY` for gpt-6-luna, or an explicitly configured `FIREWORKS_API_KEY` and `FIREWORKS_MODEL`. Parked modes:

- **Our key** — Sidecar ships metered credits.
- **BYOK** — current default, user's own provider key.
- **Agent credits** — bill through the host agent's (Claude/Codex/Tirion) credit balance.

## Morning delivery channels

Morning Report lives at `runs/<shift-id>/morning-report.html` plus optional Discord/Slack webhook. Parked: email, OS notification, a `sidecar report --open` dashboard tab, or a hosted read-only link.

## Role of pull requests

Current stance: PRs are an *optional showcase* (`--open-pr`), not the default home; proven branches stay local under `runs/`. Open: does the Team plan make PRs-first worth it, or does local-first stay the product?

## Whole-repo audit + quality skill

A `sidecar audit` that sweeps the whole repo (not just the diff/queue) and a reusable "quality skill" bundle. Explicitly parked; not in the night-shift loop yet.

## claude/codex worker adapters

The Mechanic currently drives the Tirion CLI (`tirion --prompt`). Adapters for `claude -p` and Codex headless modes would widen the worker pool; parked until the adapter contract is stable.

## MCP scope

Three read-only tools today (`sidecar_verify_diff`, `sidecar_scan_slop`, `sidecar_get_policy`). Parked: a read-only `sidecar_last_report` tool so an agent can cite last night's results without touching the filesystem; anything mutating stays out of scope.

## Multi-repo and non-GitHub

One repo, one `runs/` dir, GitHub-flavored PRs. Parked: multi-repo shifts, GitLab/Gitea PR handoff, and self-hosted-only workflows.

## Production hardening

Benchmarked but not production-hardened: rate limiting, retry backoff, model fallback chains, richer cost accounting, and multi-user isolation. Parked until the OSS core is stable.

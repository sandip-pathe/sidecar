# Sidecar Demo Script — Night Shift Submission

**Target:** 2:45–2:55 human-narrated screen recording  
**Hard cap:** 3:00  
**Rule:** Real terminal input, real outputs, real Tirion footage. No AI voiceover, no staged demo, no faked logs.

## Required beats

- [ ] Tirion building Sidecar (show real Tirion work in the repo)
- [ ] The Omega crew at work: Scout → Mechanic → Gatekeeper
- [ ] Five deterministic gates passing on the fixed branch
- [ ] Pull-the-plug test: kill the `sidecar night` shift mid-Mechanic, restart it, show `STOPPED_AT` / `RESUMED_AT` and the same run ID
- [ ] Morning report and 4-hour run log timestamps

## Assets

- Repo: `https://github.com/sandip-pathe/sidecar-night-shift-hackathon`
- Submission compliance (external, not part of the agent loop): `https://sonarcloud.io/project/overview?id=sandip-pathe_sidecar-night-shift-hackathon`
- Morning report: `runs/<shift-id>/morning-report.html`
- Run log: `runs/sidecar-<date>.log` and `runs/sidecar-<date>.jsonl`
- Demo video: upload and link in the submission form

## Timed outline

| Time | Shot | What must be on screen | Rubric purpose |
|---|---|---|---|
| 0:00–0:15 | Hook | Terminal at repo root, quick flash of `morning-report.html` | What it does + end artifact |
| 0:15–0:35 | Built with Tirion | Real Tirion session in the repo; `git log --oneline -5` | Built with Tirion |
| 0:35–1:15 | Agents at work | `sidecar night` plan + live log (`AGENT_HANDOFF`, `TIRION`, five-oracle verdicts) and a commit on a `sidecar/...` branch | Tirion + Omega crew |
| 1:15–2:05 | Pull-the-plug test | `sidecar night`; first issue commits; kill terminal during second; restart `sidecar night`; show `STOPPED_AT` / `RESUMED_AT`, `overnight_resumed`, and same run ID | Required pull-the-plug proof |
| 2:05–2:35 | Morning report + 4-hour proof | Report sections and first/last log timestamps ~4h apart | Morning report + unattended run |
| 2:35–2:55 | Close | Repo, README, and 4-hour log links | Clear wrap-up |

## Before you hit record (30 sec)

```powershell
git status --short
git log --oneline -5
Get-ChildItem .sidecar\state
git branch --list "sidecar/*"
```

- Working tree must be clean (`git status --short` empty).
- If `.sidecar\state` has an old incomplete `overnight-*.json`, `night` will auto-resume it on camera — finish or move it aside first.
- This script uses a **4-hour window**: `--hours 4 --interval-min 15 --max-issues 1`. Use the **same exact command** when you restart after the kill. Don't claim a longer window than the log actually shows.

## Full script

### 0:00–0:15 — Hook

**On screen:** terminal at the repo root, then a quick flash of the morning report.

**Say:**

> Hi, I'm Sandip. Coding agents can write code fast, but I don't trust them to grade their own homework. Sidecar is an overnight crew that fixes a repo while I sleep — and only commits what five deterministic checks can prove. This is the morning report it leaves me.

### 0:15–0:35 — Built with Tirion

**On screen:** a real Tirion session working in the repo — your actual build footage if you have it; otherwise record Tirion making a small real change in a temp branch. Then show `git log --oneline -5`.

**Say:**

> I built Sidecar with Tirion. Here's Tirion working in the repo. Tirion is also the headless worker inside Sidecar: Mechanic calls `tirion --prompt` in a scrubbed environment with a hard timeout, then validates its reply before accepting a patch.

### 0:35–1:15 — Agents at work

**On screen:** run:

```powershell
npm.cmd run sidecar -- night --repo . --hours 4 --interval-min 15 --max-issues 1
```

Show the printed plan and live events:

- `SHIFT_STARTED`
- `AGENT_HANDOFF Scout -> Mechanic`
- `TIRION issue=... worker=tirion`
- oracle verdict lines from the Gatekeeper

Briefly show a commit on a `sidecar/...` branch.

**Say:**

> Tonight's plan is bounded: a four-hour window, a spend guard for the API fallback, and Tirion as the worker. Scout runs local scanners and hands a prioritized queue to Mechanic. Mechanic checks out an isolated `sidecar/<issue>` branch and calls Tirion. Gatekeeper runs five deterministic oracles — blast radius, lint, typecheck, tests, and slop detector. Pass: commit on the branch. Fail: roll back and quarantine with the exact failing gate. `main` is never touched.

### 1:15–2:05 — Pull-the-plug test

**On screen:** one continuous take.

```powershell
npm.cmd run sidecar -- night --repo . --hours 4 --interval-min 15 --max-issues 1
```

Wait for issue 1 to finish and commit. Wait until issue 2 enters Mechanic / `TIRION issue=...` is running. Kill the terminal — close the window or press `Ctrl+C`.

Show the incomplete cycle checkpoint under `.sidecar/state/overnight-*-c*.json`.

Then start a new process with the same command:

```powershell
npm.cmd run sidecar -- night --repo . --hours 4 --interval-min 15 --max-issues 1
```

Show the log lines:

```powershell
Select-String -Path runs\sidecar-*.log -Pattern "STOPPED_AT|RESUMED_AT|overnight_resumed"
```

Point at the same run ID and show that issue 1 is not processed again — the interrupted cycle resumed instead of being skipped.

**Say:**

> Here's the crash test. I start the unattended night shift. The first issue finishes and commits. While the second is in Mechanic, I kill the terminal — no graceful shutdown. Now the shift starts again. It finds the incomplete overnight checkpoint, logs `STOPPED_AT` and `RESUMED_AT`, and picks up at the interrupted step with the same run ID. The first issue is not repeated, and the interrupted issue is finished — not skipped because its branch already existed. That's the Omega checkpoint store keeping the unattended shift crash-safe.

### 2:05–2:35 — Morning report + 4-hour proof

**On screen:** open the report:

```powershell
npm.cmd run sidecar -- report --open
```

Show the report sections:

- **Needs Human Attention** — branches ready for review/merge, quarantine decisions
- **Proven Fixes** — branch, commit, and every oracle verdict
- **Shift at a Glance** — proven fixes, quarantine counts, and budget/time metrics
- **Details** — quarantine autopsy, slop caught, crash/recovery timeline

Then open `runs/sidecar-<date>.log` or the JSONL and highlight the first `SHIFT_STARTED` / `overnight_started` timestamp and the final `SHIFT_SUMMARY` / `overnight_stopped` timestamp, roughly four hours apart.

**Say:**

> When the night ends, Sidecar writes a morning report. Needs Human Attention puts branches ready for review and quarantine decisions first. Proven Fixes shows the branch, commit, and every oracle verdict. Shift at a Glance shows proven fixes, quarantine counts, and budget/time metrics. Details keeps the honest quarantine autopsy and the crash timeline. The log in the repo shows the first timestamp and the final summary roughly four hours apart.

### 2:35–2:55 — Close

**On screen:** repo/README and four-hour log link.

**Say:**

> Sidecar is local-first, MIT-licensed, and built on Omega. Tirion built it and fixes with it; Omega runs the crew and survives a crash; five deterministic oracles decide what gets committed. The repo, four-hour log, and morning report are linked below. Thanks for watching.

## Recording checklist

- [x] SonarQube Cloud Quality Gate is **Passed** on `main` before submission (external compliance check; not part of the agent loop)
- [x] `npm.cmd run sidecar -- init --repo .` has been run and `doctor` has no `✘` items
- [x] `npm.cmd run sidecar -- run --repo . --dry-run` produces a non-empty queue
- [ ] 4-hour run uses `--hours 4 --interval-min 15 --max-issues 1` and ends on time (`hours_elapsed`), not an empty queue or cost
- [ ] `runs/sidecar-<date>.log`, `runs/sidecar-<date>.jsonl`, and `runs/README.md` are committed (note: `runs/*` is gitignored, so force-add or add an exception)
- [ ] Pull-the-plug test kills the unattended `sidecar night` shift mid-cycle, restarts it, and shows the same run ID resuming (`night`/`overnight` auto-resumes its incomplete `overnight-*` cycle; `sidecar run --resume` remains the single-run path)
- [ ] At least one honest quarantine is shown if one happened; do not edit it out
- [ ] Final video is under 3:00
- [x] Other AI coding tools used are listed in the README (hackathon rule)

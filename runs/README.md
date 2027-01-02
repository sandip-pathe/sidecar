# Sidecar run artifacts

- `sidecar-<YYYY-MM-DD>.log` — timestamped human-readable log for the night, including `SHIFT_STARTED`, `AGENT_HANDOFF`, `TIRION`, `crash_resume` (`STOPPED_AT` → `RESUMED_AT`), and `SHIFT_SUMMARY` lines.
- `sidecar-<YYYY-MM-DD>.jsonl` — one JSON event per line with the same timestamps and redacted data.
- `<shift-id>/MORNING_REPORT.md` and `<shift-id>/morning-report.html` — the morning report written at the end of a shift.
- `<shift-id>/` — per-shift state and report artifacts.

Secrets and provider tokens are redacted before either log file is written.

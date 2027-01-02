<!-- sidecar:verify -->
## Verify with Sidecar

Before proposing or pushing a commit, run `npx -y @sandip-pathe/sidecar verify --repo . --json` and fix every failing deterministic oracle. Sidecar checks blast radius, lint, typecheck, real tests, and AST slop (including `@ts-ignore`, `as any`, empty `catch {}`, skipped tests, Python suppressions, and `AGENTS.md` tampering). Do not silence or skip checks to make them pass.

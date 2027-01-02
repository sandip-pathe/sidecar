# Contributing to Sidecar

Sidecar is MIT-licensed and developed in public. Bug reports, new slop rules, benchmark fixtures, language scanners, and documentation fixes are all welcome.

## Local setup

Requires Node 22+.

```bash
git clone https://github.com/sandip-pathe/sidecar-night-shift-hackathon.git
cd sidecar-night-shift-hackathon
npm ci
npm run check
```

`npm run check` runs typecheck, lint, and the full Vitest suite.

## Optional live run

```bash
cp .env.example .env
# set OPENAI_API_KEY for gpt-6-luna, or both FIREWORKS_API_KEY and FIREWORKS_MODEL for the explicit alternate
npm run sidecar -- run --repo . --dry-run
```

## Good first contributions

- Add a new AST slop rule in `src/oracles/slopDetector.ts` with tests in `tests/slopDetector.test.ts`.
- Add a Python scanner pattern for a real shortcut or suppression.
- Add a deterministic benchmark fixture or mock task.
- Report a false positive with a minimal reproduction.
- Improve docs, examples, or the GitHub Action workflow.

## Pull request checklist

- [ ] `npm run check` passes locally.
- [ ] New behavior has a regression test.
- [ ] No `@ts-ignore`, `as any`, empty `catch {}`, or skipped tests were introduced.
- [ ] PR description explains the problem, the fix, and how it was verified.
- [ ] Security-sensitive changes call out any new path, command, or prompt handling.

## Design principles

1. **AI proposes; deterministic oracles decide.** Do not replace a deterministic check with a model judgment.
2. **Fail closed.** Unknown paths, missing oracles, and dirty working trees are rejected.
3. **Evidence over activity logs.** Reports should show exact commands, gates, and rollback proof.
4. **No silent shortcuts.** Suppression directives and skipped tests should be visible to reviewers.

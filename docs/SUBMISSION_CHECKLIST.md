# Sidecar Stage 1 Submission Checklist

## Verified Locally

- [x] `npm run check` passes
- [x] `npm run sidecar -- benchmark --mock` passes and prints the comparison table
- [x] `npm run sidecar -- benchmark --live` completed with real Fireworks usage
- [x] `npm run sidecar -- run --repo . --max-issues 5` completed on Sidecar itself
- [x] Dogfood run produced 4 proven branches, 1 quarantine, 6 slop findings caught
- [x] Founder Truth screenshot captured at `docs/assets/morning-report.png`
- [x] Sample report committed under `docs/samples/`
- [x] Mock and live benchmark summaries committed under `docs/samples/`
- [x] Fireworks Standard pricing rates documented in `.env.example`
- [x] `.env` is gitignored; no API keys are committed

## Manual Submission Steps

- [ ] Create or connect the public GitHub repository
- [ ] Push `main` and the `sidecar/<issue-id>` demo branches
- [ ] Verify the repository and README in an incognito browser
- [ ] Record the human-narrated 2.5-minute demo video
- [ ] Capture redacted Nexus Analytics screenshot
- [ ] Capture redacted Nexus Savings screenshot
- [ ] Confirm the required Nexus line is spoken verbatim
- [ ] Upload the demo video and redacted screenshots
- [ ] Submit the project on HackerSquad

## Final Safety Check

- [ ] No `.env` or secrets in git history or working tree
- [ ] No auto-merge or push to `main` from Sidecar
- [ ] Benchmark numbers in README match the committed sample summary
- [ ] Demo shows real terminal input and real outputs

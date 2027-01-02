# Sidecar Dogfooding Review

## Hard rule: test Sidecar as a normal product

Sidecar must work across products, not only in its own repository. Do not change Sidecar source or configuration just to make its own repository pass. Record self-dogfood errors and leave them unchanged unless evidence shows the underlying behavior is generic and the fix applies to unrelated repositories. Never add Sidecar-repository-specific allowlists, suppressions, fixtures, or shortcuts to make a self-run pass. Work on a separate branch; do not change latest `main` only to fit the latest changes.

## Scope

- Review work began on isolated branch `dogfood/review-fixes`, based on local snapshot `e3d14b7`; latest `main` was not edited.
- The Checkmate reality brief and landing-page files were left unchanged.
- Review findings were split into small PR slices; no PR has been merged.

## Initial Sidecar finding

Sidecar reported one candidate in `tests/cliErrors.test.ts` and fixed none. Its worker could not investigate because its model was unavailable; the retry hit quota. The linked worktree lacked `node_modules/tsx`. With a temporary junction to the existing package, all seven tests passed and the junction was removed. Bare runs still fail those three CLI cases because this linked worktree lacks that package path; this is setup, not a product defect, so no source workaround was added.

Keyless `sidecar demo` passed. Keyless `sidecar verify` passed all five checks on Sidecar and on a separate JavaScript fixture.

## AI review findings

1. CI ran the published npm package instead of the checkout under test. The workflow now invokes the checkout's `sidecar` script.
2. Oracle timeouts were treated as rule findings (exit 1), not runtime errors (exit 2). Timeouts now map to exit 2, with a regression test.
3. The README overclaimed instruction-file tampering detection. It now says the scanner checks selected secret-exfiltration, approval-bypass, and finding-suppression patterns.

## Manual review findings

The README badge said 227 tests while the suite had 249 before the two new regression tests. The badge now says 251. Manual inspection confirmed the instruction scanner is pattern-based and that `timeout` was missing from the verifier's infrastructure status set.

## Comparison

| Finding | Sidecar | AI review | Manual review | Resolution |
| --- | --- | --- | --- | --- |
| CLI test candidate | Reported one candidate; fixed none | Not reported | Reproduced all seven tests after linking missing worktree `tsx` | Environment issue; no product workaround |
| CI target | Not reported | Published package, not checkout | Confirmed workflow command | Workflow changed to local CLI |
| Timeout exit | Not reported | Timeout got exit 1 | Confirmed `timeout` was not an infrastructure status | Now exit 2; regression test added |
| Instruction-file claim | Not reported | Claim too broad | Confirmed selected pattern checks only | README narrowed |
| Test badge | Not reported | Not reported | 227 vs 249 before new tests | Updated to 251 |
| Exported helper | Found no direct test for `resolveVerifyBaseRef` | Not reported | Confirmed no direct test | Added explicit-ref and fallback coverage |
| Combined patch size | 5 files / 81 lines exceeds 2-file / 60-line limits | Not reported | Patch-size gate, not product failure | Split into separate PR slices; no limit change |
| Published/local verifier mismatch | Published package rejects `.github/workflows/sidecar.yml` as protected | Not reported | Local verifier allows the local-source workflow | Local verifier passes; published check needs user decision before posting this slice |

## Verification and PR status

- `npm run check` passed typecheck, lint, and all 251 tests across 43 files when the temporary `tsx` junction was present. Without it, the three `cliErrors` tests fail because the linked worktree lacks `node_modules/tsx`; do not change product code for this environment issue.
- `npm run build` passed.
- The timeout code/test slice passed all five published Sidecar checks against PR #64's head and is open as draft PR #68.
- The README/CI slice passes all five checks with the checkout's local verifier. Published Sidecar 0.1.3 passes lint, typecheck, tests, and slop but blocks the workflow path as protected. It remains local pending the user's decision.
- Running `npx` from inside the Sidecar checkout failed to resolve `sidecar`; running it from a clean temporary directory worked.
- PR #68's monitor reported no checks yet. No merge has happened; wait for the user's approval before any merge.

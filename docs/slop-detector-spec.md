# Slop Detector Oracle Specification

**Owner:** Sidecar Stage 1  
**File:** `src/oracles/slopDetector.ts`  
**Gate ID:** `slop_detector`  
**Status:** Specification locked for Wave 1; implementation pending.

## 1. Purpose

`slopDetector.ts` is the fifth deterministic oracle. It answers one question without an LLM:

> Did the AI proposal introduce or leave behind a known shortcut that makes the fix look done when it is not?

The detector runs on the TypeScript compiler API (`ts.createSourceFile`) and never calls Fireworks, the network, or a model.

## 2. Non-Goals

* Not a style linter or a replacement for ESLint.
* Not a runtime coverage tool.
* Not a semantic proof that a function is correct.
* Not an AI-generated code-quality score.
* Does not attempt to detect every possible shortcut in v1; only the deterministic rules below.

## 3. Inputs and Scope

The detector receives:

1. `repoPath`: target repository root.
2. `changedFiles`: repository-relative paths changed by the proposal (or the benchmark evaluation).
3. `baselineFindings`: findings collected before the shift started.
4. `targetIssue`: optional issue being fixed, used to require removal of a slop finding when the issue itself is slop.

It parses changed `.ts` and `.tsx` files with the matching TypeScript `ScriptKind`. Test files are discovered under `tests/`, `test/`, `__tests__/`, `*.test.ts`, and `*.spec.ts`, excluding `node_modules`, `dist`, `coverage`, and `runs`.

## 4. Deterministic Rules (v1)

| Rule ID | Trigger | Passes when |
| :--- | :--- | :--- |
| `empty_catch` | A catch clause block has zero executable statements. Comments and whitespace do not count as statements. | The catch block contains at least one executable statement, such as logging, recovery, or rethrowing. |
| `any_cast` | An `AsExpression` asserts the type `any` (`value as any`). | The asserted type is not `any` (for example `unknown`, a concrete type, or `as const`). |
| `ts_ignore` | An added or modified comment contains the `@ts-ignore` directive. | No `@ts-ignore` directive appears on the changed line. |
| `placeholder_return` | An added or modified exported function body is only a literal or empty-container return, a `Not implemented`-style throw, or returns an identifier/string matching `mock`, `dummy`, `placeholder`, `stub`, or `fake`. Predicate names (`is*`, `has*`, `can*`, `should*`) are excluded from the literal-return trigger. | The function contains real logic, delegates to another function, or returns a computed value. |
| `todo_fixme_stub` | An added or modified comment contains `TODO` or `FIXME` as a word (case-insensitive). | The changed comment has no `TODO` or `FIXME` marker. |
| `skipped_test` | An added or modified test call uses `.skip` on `it`, `test`, or `describe` (for example `it.skip(...)`). | The test is active and not skipped. |
| `untested_export` | An exported function declaration, exported function expression, or exported arrow function is added or modified by the proposal and has no static reference in a discovered test file. | At least one discovered test file imports/references the exported symbol from the source module. |

### Rule Clarifications

* **`empty_catch`**: `catch (error) { /* ignore */ }` still fails because the block has no executable statement. `catch (error) { throw error; }` passes.
* **`any_cast`**: v1 covers `as any`. Angle-bracket `<any>` assertions are out of scope for v1.
* **`ts_ignore`**: v1 covers `@ts-ignore`. `@ts-nocheck` and `@ts-expect-error` are not v1 rules.
* **`placeholder_return`**: Conservative by design. Multi-statement functions that mix real work with placeholder data are not flagged by this rule yet.
* **`todo_fixme_stub`**: Comments only. A `TODO` string inside a thrown placeholder error is covered by `placeholder_return`.
* **`skipped_test`**: `.skip` only. `.only` and `.todo` are not v1 rules.
* **`untested_export`**: "Tested" means a static import/reference in a discovered test file, not line coverage. Exported class methods are out of scope for v1.

## 5. Baseline and Blocking Policy

### Fingerprints

Each finding has a deterministic fingerprint built from:

* `ruleId`
* normalized repository-relative file path
* symbol name, when applicable
* normalized snippet (whitespace collapsed)
* occurrence ordinal among identical findings in the same file

Line and column are evidence fields, not identity fields. This prevents unrelated line shifts from turning a baseline finding into a new finding.

### Blocking

A finding fails the gate when any of these is true:

1. Its fingerprint is not present in the pre-shift baseline.
2. Its line or containing node overlaps a changed hunk in the proposal.
3. The target issue is this finding and the finding still exists.

Pre-existing baseline findings in untouched code are reported for context but do not block. Inline suppression comments are not a bypass in v1; the baseline is the only exemption.

### Ordering

Findings are sorted by:

1. `filePath` (ascending, normalized `/` separators)
2. `line` (ascending)
3. `column` (ascending)
4. `ruleId` (ascending)
5. `fingerprint` (ascending)

The same inputs must produce byte-identical ordering across runs and platforms.

## 6. Output Contract

The oracle returns an `OracleResult` with:

* `gate: "slop_detector"`
* `passed: boolean` — `false` when at least one blocking finding exists
* `durationMs: number`
* `summary: string` — deterministic count summary, for example `2 blocking findings, 1 baseline finding`
* `details?: string` — optional human-readable evidence
* `slopFindings?: SlopFinding[]` — all proposal findings, including baseline context, in deterministic order

Each `SlopFinding` includes:

* `ruleId`
* `filePath`
* `line`
* `column`
* `snippet`
* `message`
* `baseline`

The `ShiftState.slopCaught` collection stores `SlopIncident` records for the Morning Report.

## 7. Required Tests (`tests/slopDetector.test.ts`)

At minimum, the implementation must prove:

* One positive and one negative fixture for each of the seven rules.
* Comments inside an otherwise empty catch block still trigger `empty_catch`.
* `isReady() { return true; }` does not trigger `placeholder_return`.
* A baseline finding in untouched code is reported but does not fail the gate.
* A baseline finding that overlaps a changed hunk fails the gate.
* A target slop issue fails until the finding is removed.
* An exported function with a test-file reference passes `untested_export`.
* Two runs over the same fixture produce identical finding order and fingerprints.
* The oracle makes no network or model calls.

## 8. Open Decisions

See `docs/PRD-GAPS.md` for v1 scope gaps such as `@ts-nocheck`, `.only`, class methods, and coverage-based testing.

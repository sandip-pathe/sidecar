import { describe, expect, it } from "vitest";
import {
  EMPTY_DIFF_STATS,
  applyDiagnosticBaseline,
  formatOracleFailure,
  quarantineReason,
  targetResolved,
  targetUnresolvedResult,
} from "../src/oracleEvaluation.js";
import type {
  DiagnosticFinding,
  IssueItem,
  OracleResult,
  SlopFinding,
} from "../src/types.js";

const lintIssue: IssueItem = {
  id: "lint-b",
  filePath: "src/b.ts",
  line: 2,
  category: "lint",
  ruleId: "eslint:no-example",
  message: "example",
  status: "pending",
};

const failedLint: OracleResult = {
  gate: "lint",
  passed: false,
  status: "fail",
  durationMs: 1,
  summary: "lint failed",
  details: "src/a.ts:1:1: error message  [no-example]",
};

const baselineDiagnostic: DiagnosticFinding = {
  filePath: "src/a.ts",
  line: 1,
  column: 1,
  ruleId: "eslint:no-example",
  message: "message",
};

describe("shared oracle evaluation helpers", () => {
  it("ignores baseline diagnostics while still failing a present target diagnostic", () => {
    const passed = applyDiagnosticBaseline(
      "lint",
      failedLint,
      [baselineDiagnostic],
      lintIssue,
      "D:/repo",
    );
    const targetStillPresent = applyDiagnosticBaseline(
      "lint",
      failedLint,
      [baselineDiagnostic],
      { ...lintIssue, filePath: "src/a.ts", ruleId: "eslint:no-example" },
      "D:/repo",
    );

    expect(passed.passed).toBe(true);
    expect(passed.summary).toContain("target resolved");
    expect(targetStillPresent.passed).toBe(false);
    expect(targetStillPresent.summary).toContain("target diagnostic");
  });

  it("formats oracle failures and checks slop target resolution", () => {
    const finding: SlopFinding = {
      ruleId: "todo_fixme_stub",
      filePath: "src/a.ts",
      line: 1,
      column: 1,
      snippet: "// TODO",
      message: "TODO",
      baseline: false,
      fingerprint: "fingerprint-1",
    };
    const slopIssue: IssueItem = {
      ...lintIssue,
      category: "slop",
      fingerprint: "fingerprint-1",
    };
    const failure = formatOracleFailure([failedLint]);

    expect(EMPTY_DIFF_STATS.filesChanged).toBe(0);
    expect(targetResolved(slopIssue, [finding])).toBe(false);
    expect(targetResolved(slopIssue, [])).toBe(true);
    expect(targetUnresolvedResult(slopIssue).summary).toContain(
      "Target slop issue was not removed",
    );
    expect(quarantineReason([failedLint])).toContain("lint");
    expect(failure).toContain("\"gate\": \"lint\"");
  });
});

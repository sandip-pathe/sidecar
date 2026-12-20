import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStatusOutputs,
  emitGitHubOutputs,
  formatGitHubOutputs,
} from "../src/github/status.js";
import type { OracleResult, RiskTriage, RuleMatch } from "../src/types.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function oracle(passed: boolean): OracleResult {
  return {
    gate: "tests",
    passed,
    status: passed ? "pass" : "fail",
    durationMs: 1,
    summary: passed ? "Tests passed" : "Tests failed",
  };
}

const riskTriage: RiskTriage = {
  risk: "Low",
  reasons: [],
};

const blockerMatch: RuleMatch = {
  findingFingerprint: "finding-1",
  severity: "blocker",
  rationale: "Agentic security finding blocks merge",
};

const minorMatch: RuleMatch = {
  findingFingerprint: "finding-2",
  severity: "minor",
  rationale: "Minor style finding",
};

describe("three-signal GitHub status output", () => {
  it("keeps processing health, review verdict, and merge eligibility separate", () => {
    const outputs = buildStatusOutputs({
      processed: true,
      riskTriage,
      oracleResults: [oracle(false)],
      ruleMatches: [blockerMatch],
      policyAllowsAutoMerge: true,
    });

    expect(outputs.processedStatus).toBe("pass");
    expect(outputs.reviewVerdict).toBe("request_changes");
    expect(outputs.autoMergeEligible).toBe(false);
  });

  it("approves only when deterministic verification is clean", () => {
    const outputs = buildStatusOutputs({
      processed: true,
      riskTriage,
      oracleResults: [oracle(true)],
      ruleMatches: [],
      policyAllowsAutoMerge: true,
    });

    expect(outputs.processedStatus).toBe("pass");
    expect(outputs.reviewVerdict).toBe("approve");
    expect(outputs.autoMergeEligible).toBe(true);
  });

  it("comments for non-blocking findings without enabling auto-merge", () => {
    const outputs = buildStatusOutputs({
      processed: true,
      riskTriage,
      oracleResults: [oracle(true)],
      ruleMatches: [minorMatch],
      policyAllowsAutoMerge: true,
    });

    expect(outputs.reviewVerdict).toBe("comment");
    expect(outputs.autoMergeEligible).toBe(false);
  });

  it("request changes for blocking model code-review findings", () => {
    const outputs = buildStatusOutputs({
      processed: true,
      riskTriage,
      oracleResults: [oracle(true)],
      ruleMatches: [],
      codeReviewFindings: [
        {
          ruleId: "sidecar/security",
          filePath: "src/auth.ts",
          line: 12,
          message: "Authentication bypass",
          severity: "blocker",
        },
      ],
      policyAllowsAutoMerge: true,
    });

    expect(outputs.processedStatus).toBe("pass");
    expect(outputs.reviewVerdict).toBe("request_changes");
    expect(outputs.autoMergeEligible).toBe(false);
  });

  it("emits infra_error separately from review verdict on infrastructure failure", () => {
    const outputs = buildStatusOutputs({
      processed: false,
      riskTriage,
      oracleResults: [],
      ruleMatches: [],
      policyAllowsAutoMerge: true,
    });

    expect(outputs.processedStatus).toBe("infra_error");
    expect(outputs.reviewVerdict).toBe("comment");
    expect(outputs.autoMergeEligible).toBe(false);
  });

  it("writes three separate GitHub Actions outputs", () => {
    const directory = mkdtempSync(join(tmpdir(), "sidecar-status-"));
    temporaryDirs.push(directory);
    const outputFile = join(directory, "github_output");
    writeFileSync(outputFile, "", "utf8");

    const previous = process.env.GITHUB_OUTPUT;
    process.env.GITHUB_OUTPUT = outputFile;

    try {
      emitGitHubOutputs({
        processedStatus: "pass",
        reviewVerdict: "request_changes",
        autoMergeEligible: false,
      });
    } finally {
      if (previous === undefined) {
        delete process.env.GITHUB_OUTPUT;
      } else {
        process.env.GITHUB_OUTPUT = previous;
      }
    }

    const lines = readFileSync(outputFile, "utf8").trim().split(/\r?\n/);

    expect(lines).toEqual([
      "processed_status=pass",
      "review_verdict=request_changes",
      "auto_merge_eligible=false",
    ]);
    expect(formatGitHubOutputs({
      processedStatus: "pass",
      reviewVerdict: "approve",
      autoMergeEligible: true,
    })).toBe([
      "processed_status=pass",
      "review_verdict=approve",
      "auto_merge_eligible=true",
    ].join("\n"));
  });
});

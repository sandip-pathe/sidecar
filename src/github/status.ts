import { appendFileSync } from "node:fs";
import type {
  CodeReviewFinding,
  GitHubStatusOutput,
  OracleResult,
  RiskTriage,
  RuleMatch,
} from "../types.js";

export interface StatusSignalInput {
  processed: boolean;
  riskTriage: RiskTriage;
  oracleResults: readonly OracleResult[];
  ruleMatches: readonly RuleMatch[];
  codeReviewFindings?: readonly CodeReviewFinding[] | undefined;
  policyAllowsAutoMerge: boolean;
}

export function buildStatusOutputs(
  input: StatusSignalInput,
): GitHubStatusOutput {
  const processedStatus = input.processed ? "pass" : "infra_error";
  const blockingFindings = input.ruleMatches.filter(
    (match) => match.severity === "blocker",
  );
  const failedOracles = input.oracleResults.filter(
    (result) => !result.passed,
  );
  const hasFindings = input.ruleMatches.length > 0;
  const codeReviewFindings = input.codeReviewFindings ?? [];
  const blockingCodeReviewFindings = codeReviewFindings.filter(
    (finding) => finding.severity === "blocker",
  );
  const clean =
    input.processed &&
    failedOracles.length === 0 &&
    blockingFindings.length === 0 &&
    !hasFindings &&
    codeReviewFindings.length === 0;

  const reviewVerdict = clean
    ? "approve"
    : blockingFindings.length > 0 ||
        failedOracles.length > 0 ||
        blockingCodeReviewFindings.length > 0
      ? "request_changes"
      : "comment";

  const autoMergeEligible =
    clean && input.policyAllowsAutoMerge && input.riskTriage.risk !== "High";

  return {
    processedStatus,
    reviewVerdict,
    autoMergeEligible,
  };
}

export function formatGitHubOutputs(
  outputs: GitHubStatusOutput,
): string {
  return [
    `processed_status=${outputs.processedStatus}`,
    `review_verdict=${outputs.reviewVerdict}`,
    `auto_merge_eligible=${outputs.autoMergeEligible ? "true" : "false"}`,
  ].join("\n");
}

export function emitGitHubOutputs(
  outputs: GitHubStatusOutput,
): void {
  const githubOutput = process.env.GITHUB_OUTPUT;

  if (githubOutput === undefined) {
    return;
  }

  appendFileSync(
    githubOutput,
    `${formatGitHubOutputs(outputs)}\n`,
    "utf8",
  );
}

import { redactValue } from "./redact.js";
import {
  normalizeDiagnosticPath,
  parseEslintDiagnostics,
  parseTypeScriptDiagnostics,
} from "./scanner.js";
import type {
  DiagnosticFinding,
  DiffStats,
  IssueItem,
  OracleResult,
  SlopFinding,
} from "./types.js";

export const EMPTY_DIFF_STATS: DiffStats = {
  filesChanged: 0,
  linesAdded: 0,
  linesDeleted: 0,
  files: [],
};

export function formatOracleFailure(
  results: readonly OracleResult[],
): string {
  return JSON.stringify(
    redactValue(
      results
        .filter((result) => !result.passed)
        .map((result) => ({
          gate: result.gate,
          summary: result.summary,
          details: result.details ?? "",
        })),
    ),
    null,
    2,
  );
}

export function targetUnresolvedResult(issue: IssueItem): OracleResult {
  return {
    gate: "slop_detector",
    passed: false,
    status: "fail",
    durationMs: 0,
    summary: "Target slop issue was not removed",
    details: `Issue ${issue.id} still exists after the proposal`,
  };
}

export function targetResolved(
  issue: IssueItem,
  slopFindings: readonly SlopFinding[],
): boolean {
  if (issue.category !== "slop" || issue.fingerprint === undefined) {
    return true;
  }

  return !slopFindings.some(
    (finding) => finding.fingerprint === issue.fingerprint,
  );
}

function diagnosticKey(finding: DiagnosticFinding): string {
  return `${finding.filePath}|${finding.ruleId}|${finding.message}`;
}

export function applyDiagnosticBaseline(
  gate: "lint" | "typecheck",
  result: OracleResult,
  baseline: readonly DiagnosticFinding[],
  issue: IssueItem,
  repoPath: string,
): OracleResult {
  if (result.passed || result.status !== "fail") {
    return result;
  }

  const parser =
    gate === "lint" ? parseEslintDiagnostics : parseTypeScriptDiagnostics;
  const current = parser(result.details ?? "").map((finding) => ({
    ...finding,
    filePath: normalizeDiagnosticPath(repoPath, finding.filePath),
  }));

  if (current.length === 0) {
    return result;
  }

  const baselineKeys = new Set(baseline.map(diagnosticKey));
  const newDiagnostics = current.filter(
    (finding) => !baselineKeys.has(diagnosticKey(finding)),
  );
  const targetStillPresent = current.some(
    (finding) =>
      issue.category === gate &&
      finding.filePath === issue.filePath &&
      finding.ruleId === issue.ruleId,
  );

  if (newDiagnostics.length === 0 && !targetStillPresent) {
    return {
      ...result,
      passed: true,
      status: "pass",
      summary: `No new ${gate} diagnostics; target resolved`,
    };
  }

  const reasons: string[] = [];

  if (newDiagnostics.length > 0) {
    reasons.push(`${newDiagnostics.length} new diagnostic(s)`);
  }

  if (targetStillPresent) {
    reasons.push("target diagnostic still present");
  }

  return {
    ...result,
    passed: false,
    status: "fail",
    summary: `${gate} failed: ${reasons.join("; ")}`,
  };
}

export function quarantineReason(
  results: readonly OracleResult[],
): string {
  const failed = results.filter((result) => !result.passed);
  const gates = failed.map((result) => result.gate).join(", ");
  const first = failed[0];

  if (first === undefined) {
    return "Proposal failed for an unknown reason";
  }

  return `Failed gates: ${gates}. ${first.summary}`;
}

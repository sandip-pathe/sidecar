import { redactValue } from "../redact.js";
import type { ShiftState } from "../types.js";

function oracleLine(
  gate: string,
  passed: boolean,
  summary: string,
  details?: string | undefined,
): string {
  const verdict = passed ? "PASS" : "FAIL";
  const detail = details === undefined || details.length === 0 ? "" : ` — ${details}`;
  return `- **${gate}:** ${verdict} — ${summary}${detail}`;
}

function fixedBranchSection(state: ShiftState): string {
  if (state.fixedBranches.length === 0) {
    return "_No fixes passed all five deterministic oracles._";
  }

  return state.fixedBranches
    .map((fixed) => {
      const diff =
        fixed.diffStats === undefined
          ? `${fixed.filesChanged} file(s)`
          : `${fixed.diffStats.filesChanged} file(s), +${fixed.diffStats.linesAdded}/-${fixed.diffStats.linesDeleted}`;
      const oracles = fixed.oracleResults
        .map((result) =>
          oracleLine(result.gate, result.passed, result.summary, result.details),
        )
        .join("\n");

      return [
        `### ${fixed.issueId}`,
        `- **Branch:** \`${fixed.branch}\``,
        `- **Commit:** \`${fixed.commitSha}\``,
        `- **Diff stat:** ${diff}`,
        `- **Latency:** ${fixed.latencyMs}ms`,
        "",
        oracles,
      ].join("\n");
    })
    .join("\n\n");
}

function slopSection(state: ShiftState): string {
  if (state.slopCaught.length === 0) {
    return "_No slop findings were detected by the deterministic v1 rules._";
  }

  return state.slopCaught
    .flatMap((incident) =>
      incident.findings.map((finding) => {
        const caught = incident.blocked ? "caught" : "observed";

        return [
          `### ${finding.ruleId}`,
          `- **File:** \`${finding.filePath}:${finding.line}:${finding.column}\``,
          `- **Snippet:** \`${finding.snippet}\``,
          `- **Status:** ${caught}`,
          `- **Message:** ${finding.message}`,
        ].join("\n");
      }),
    )
    .join("\n\n");
}

function quarantineSection(state: ShiftState): string {
  if (state.quarantined.length === 0) {
    return "_No issues were quarantined._";
  }

  return state.quarantined
    .map((entry) => {
      const failedGates = entry.failedGates.join(", ");
      const diff = `${entry.proposedDiffStats.filesChanged} file(s), +${entry.proposedDiffStats.linesAdded}/-${entry.proposedDiffStats.linesDeleted}`;
      const lines = [
        `### ${entry.issueId}`,
        `- **File:** \`${entry.filePath}\``,
        `- **Failed gates:** ${failedGates}`,
        `- **Attempts:** ${entry.attempts}`,
        `- **Reason:** ${entry.reason}`,
        `- **Proposed diff:** ${diff}`,
      ];

      if (entry.slopIncidents !== undefined && entry.slopIncidents.length > 0) {
        lines.push(`- **Slop incidents:** ${entry.slopIncidents.length}`);
      }

      lines.push(
        `- **Rollback confirmed:** ${entry.rollbackConfirmed ? "yes" : "no"}`,
      );

      return lines.join("\n");
    })
    .join("\n\n");
}

export function renderMarkdownReport(inputState: ShiftState): string {
  const state = redactValue(inputState);
  const proven = state.fixedBranches.length;
  const quarantined = state.quarantined.length;
  const slopCaught = state.slopCaught.reduce(
    (total, incident) => total + incident.findings.length,
    0,
  );
  const memoryHits = state.totals.memoryHits;
  const tokens = state.totals.tokensIn + state.totals.tokensOut;
  const costPerVerifiedFix =
    proven > 0 ? state.totals.costUsd / proven : 0;
  const elapsedMs = Math.max(
    0,
    new Date(state.updatedAt).getTime() - new Date(state.startedAt).getTime(),
  );

  return [
    "# Sidecar Morning Report",
    "",
    `**Shift:** \`${state.shiftId}\``,
    `**Repo:** \`${state.repoPath}\``,
    `**Model:** \`${state.model}\``,
    "",
    "## Metrics",
    "",
    `- Proven: **${proven}**`,
    `- Quarantined: **${quarantined}**`,
    `- Slop caught: **${slopCaught}**`,
    `- Memory hits: **${memoryHits}**`,
    `- Tokens: **${tokens}**`,
    `- Cost per verified fix: **$${costPerVerifiedFix.toFixed(4)}**`,
    `- Elapsed: **${elapsedMs}ms**`,
    "",
    "## What Is Deterministically Proven to Work",
    "",
    fixedBranchSection(state),
    "",
    "## What AI Faked/Skipped (Slop Caught)",
    "",
    slopSection(state),
    "",
    "## What Sidecar Refused to Touch (Quarantine Autopsy)",
    "",
    quarantineSection(state),
    "",
  ].join("\n");
}

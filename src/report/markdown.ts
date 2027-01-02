import { costUsdNote } from "../cost.js";
import { redactValue } from "../redact.js";
import type {
  CrashRecoveryEntry,
  ShiftState,
} from "../types.js";
import {
  buildAgentPrompt,
  buildReportBrief,
  countSlopFindings,
  deriveCarriedOverReviewItems,
  deriveNeedsYouItems,
  describeIssueForState,
  formatDuration,
  heartbeatLabel,
  resolveRepoDisplayName,
  sonarReportStatus,
  type ReportRenderOptions,
} from "./model.js";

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
      const files =
        fixed.diffStats === undefined || fixed.diffStats.files.length === 0
          ? "_none recorded_"
          : fixed.diffStats.files
              .map((file) => `\`${file.path}\``)
              .join(", ");
      const oracles = fixed.oracleResults
        .map((result) =>
          oracleLine(result.gate, result.passed, result.summary, result.details),
        )
        .join("\n");
      const lines = [
        `### ${describeIssueForState(state, fixed.issueId)}`,
        `- **Branch:** \`${fixed.branch}\``,
        `- **Commit:** \`${fixed.commitSha}\``,
        `- **Undo:** \`sidecar undo --branch ${fixed.branch}\``,
        `- **Diff stat:** ${diff}`,
        `- **Files changed:** ${files}`,
        `- **Latency:** ${formatDuration(fixed.latencyMs)}`,
      ];

      if (fixed.prUrl !== undefined) {
        lines.push(`- **PR:** ${fixed.prUrl}`);
      }

      lines.push("", oracles);

      return lines.join("\n");
    })
    .join("\n\n");
}

function slopSection(state: ShiftState): string {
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
  return state.quarantined
    .map((entry) => {
      const failedGates = entry.failedGates.join(", ");
      const diff = `${entry.proposedDiffStats.filesChanged} file(s), +${entry.proposedDiffStats.linesAdded}/-${entry.proposedDiffStats.linesDeleted}`;
      const lines = [
        `### ${describeIssueForState(state, entry.issueId, entry.filePath)}`,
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

function sonarSummary(state: ShiftState): string {
  const summary = sonarReportStatus(state);

  if (summary.verdict === "NOT CONFIGURED") {
    return "**NOT CONFIGURED** (local-only scan)";
  }

  const error =
    summary.error === undefined || summary.error.length === 0
      ? ""
      : ` - ${summary.error}`;
  return `**${summary.verdict}** (status: ${summary.status}, issue delta: ${summary.delta})${error}`;
}

function flakyTestsSection(state: ShiftState): string {
  const flakyTests = state.flakyTests ?? [];

  return flakyTests.map((testId) => `- \`${testId}\``).join("\n");
}

function crashEntryLine(entry: CrashRecoveryEntry): string {
  const stopped = `- **STOPPED_AT:** \`${entry.stoppedAt}\` at step \`${entry.step}\` (${entry.stepIndex} of ${entry.totalSteps})`;

  if (entry.resumedAt === undefined) {
    return stopped;
  }

  return `${stopped} -> **RESUMED_AT:** \`${entry.resumedAt}\` step ${entry.stepIndex} of ${entry.totalSteps}`;
}

function crashTimelineSection(state: ShiftState): string {
  const cycles = state.cyclesRun ?? 1;
  const heartbeat = heartbeatLabel(cycles);
  const entries = state.crashRecovery ?? [];
  const markers = entries
    .map(
      (entry) =>
        `- \`STOPPED_AT ${entry.stoppedAt}\` (step ${entry.stepIndex}/${entry.totalSteps}) -> \`${
          entry.resumedAt === undefined
            ? "NOT YET RESUMED"
            : `RESUMED_AT ${entry.resumedAt}`
        }\``,
    )
    .join("\n");

  return [
    `Heartbeat: \`${heartbeat}\``,
    "",
    entries.map(crashEntryLine).join("\n"),
    "",
    markers,
  ].join("\n");
}

function needsYouSection(state: ShiftState): string {
  const items = deriveNeedsYouItems(state);

  if (items.length === 0) {
    return "_Nothing is waiting on a human._";
  }

  return items.map((item) => `- ${item}`).join("\n");
}

function carriedOverReviewSection(state: ShiftState): string[] {
  const items = deriveCarriedOverReviewItems(state);
  if (items.length === 0) {
    return [];
  }

  return [
    "",
    "**Ready for your review/merge from earlier runs:**",
    "",
    ...items.map((item) => `- ${item}`),
  ];
}

function settlementSection(state: ShiftState): string {
  const settlement = state.settlement;
  if (settlement === undefined) {
    return "";
  }
  const finished =
    settlement.finished.length === 0
      ? "_none_"
      : settlement.finished
          .map((item) => `\`${item.issueId}\` (${item.status})`)
          .join(", ");
  const notStarted =
    settlement.notStarted.length === 0
      ? "_none_"
      : settlement.notStarted
          .map(
            (item) =>
              `\`${item.issueId}\` (${item.reason ?? "not_started"})`,
          )
          .join(", ");
  const limits = [
    settlement.maxHours === undefined
      ? undefined
      : `maxHours=${settlement.maxHours}`,
    settlement.maxCostUsd === undefined
      ? undefined
      : `maxCostUsd=${settlement.maxCostUsd}`,
    settlement.reserveUsd === undefined
      ? undefined
      : `reserveUsd=${settlement.reserveUsd}`,
  ]
    .filter((value): value is string => value !== undefined)
    .join(", ");

  return [
    "## Settlement",
    "",
    `- **Stop reason:** \`${settlement.stopReason}\``,
    `- **Currency:** \`${settlement.currency}\``,
    `- **Finished:** ${finished}`,
    `- **Not started:** ${notStarted}`,
    `- **Resumable:** ${settlement.resumable ? "yes" : "no"}`,
    `- **Elapsed:** ${settlement.elapsedHours.toFixed(4)}h`,
    ...(limits.length === 0 ? [] : [`- **Limits:** ${limits}`]),
  ].join("\n");
}

function detailSections(state: ShiftState): string[] {
  const sections: string[] = [];
  const slopFindings = countSlopFindings(state);

  if (state.quarantined.length > 0) {
    sections.push(
      "## Rolled Back (Quarantine Autopsy)",
      "",
      quarantineSection(state),
    );
  }

  if (slopFindings > 0) {
    sections.push("## Slop Caught Before Commit", "", slopSection(state));
  }

  const flakyTests = state.flakyTests ?? [];
  if (flakyTests.length > 0) {
    sections.push(
      "## Flaky Tests Observed",
      "",
      flakyTestsSection(state),
    );
  }

  const crashRecovery = state.crashRecovery ?? [];
  if (crashRecovery.length > 0) {
    sections.push(
      "## Crash & Recovery Timeline",
      "",
      crashTimelineSection(state),
    );
  }

  return sections;
}

export function renderMarkdownReport(
  inputState: ShiftState,
  options: ReportRenderOptions = {},
): string {
  const state = redactValue(inputState);
  const brief = buildReportBrief(state);
  const needsYouCount = deriveNeedsYouItems(state).length;
  const prompt = buildAgentPrompt(state, options);
  const proven = state.fixedBranches.length;
  const quarantined = state.quarantined.length;
  const slopCaught = countSlopFindings(state);
  const memoryHits = state.totals.memoryHits;
  const tokens = state.totals.tokensIn + state.totals.tokensOut;
  const costPerVerifiedFix =
    proven > 0 ? state.totals.costUsd / proven : 0;
  const elapsedMs = Math.max(
    0,
    new Date(state.updatedAt).getTime() - new Date(state.startedAt).getTime(),
  );
  const cycles = state.cyclesRun ?? 1;
  const heartbeat = heartbeatLabel(cycles);

  const repoName = resolveRepoDisplayName(state.repoPath);

  return [
    "# Sidecar Report",
    "",
    `**Repository:** \`${repoName}\``,
    `**Run ID:** \`${state.shiftId}\``,
    `**Duration:** ${formatDuration(elapsedMs)}`,
    `**Started:** ${state.startedAt}`,
    `**Tokens:** ${tokens} · **Cost:** $${state.totals.costUsd.toFixed(4)}`,
    "",
    brief,
    "",
    `## Needs Human Attention (${needsYouCount})`,
    "",
    "_Things Sidecar did not fix that need a human decision._",
    "",
    needsYouSection(state),
    "",
    "## Continue This With Agent",
    "",
    "```text",
    prompt,
    "```",
    "",
    "## Proven Fixes",
    "",
    fixedBranchSection(state),
    ...carriedOverReviewSection(state),
    "",
    "## Summary",
    "",
    `- Proven: **${proven}**`,
    `- Quarantined: **${quarantined}**`,
    `- Slop caught: **${slopCaught}**`,
    `- Memory hits: **${memoryHits}**`,
    `- Tokens: **${tokens}**`,
    `- Cost per verified fix: **$${costPerVerifiedFix.toFixed(4)}** ${costUsdNote(costPerVerifiedFix)}`,
    `- Duration: **${formatDuration(elapsedMs)}**`,
    `- Cycles run: **${cycles}** — heartbeat \`${heartbeat}\``,
    ...(state.sonar?.configured === true
      ? [`- SonarQube Quality Gate: ${sonarSummary(state)}`]
      : []),
    "",
    ...(state.settlement === undefined
      ? []
      : [settlementSection(state), ""]),
    ...detailSections(state),
  ].join("\n");
}

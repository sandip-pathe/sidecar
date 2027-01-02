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
  resolveRepoDisplayName,
  sonarReportStatus,
  type ReportRenderOptions,
} from "./model.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function linkify(value: string): string {
  return escapeHtml(value).replace(
    /https:\/\/[^\s]+/g,
    (url) => `<a href="${url}">${url}</a>`,
  );
}

function oracleLine(
  gate: string,
  passed: boolean,
  summary: string,
): string {
  const className = passed ? "pass" : "fail";
  const verdict = passed ? "PASS" : "FAIL";

  return [
    `<li class="oracle ${className}">`,
    `<code>${escapeHtml(gate)}</code> `,
    `<span class="verdict">${verdict}</span> `,
    `<span class="summary">${escapeHtml(summary)}</span>`,
    "</li>",
  ].join("");
}

function fixedBranchEntries(state: ShiftState): string {
  if (state.fixedBranches.length === 0) {
    return '<p class="empty">No fixes passed all five deterministic oracles.</p>';
  }

  return state.fixedBranches
    .map((fixed) => {
      const oracles = fixed.oracleResults
        .map((result) =>
          oracleLine(result.gate, result.passed, result.summary),
        )
        .join("");
      const files =
        fixed.diffStats === undefined || fixed.diffStats.files.length === 0
          ? "none recorded"
          : fixed.diffStats.files
              .map((file) => `<code>${escapeHtml(file.path)}</code>`)
              .join(", ");
      const diffStat =
        fixed.diffStats === undefined
          ? `${fixed.filesChanged} file(s)`
          : `${fixed.diffStats.filesChanged} file(s), +${fixed.diffStats.linesAdded}/-${fixed.diffStats.linesDeleted}`;
      const prLine =
        fixed.prUrl === undefined
          ? ""
          : `<dt>PR</dt><dd>${linkify(fixed.prUrl)}</dd>`;

      return [
        '<div class="entry">',
        `<h3>${escapeHtml(describeIssueForState(state, fixed.issueId))}</h3>`,
        '<dl class="kv">',
        `<dt>Branch</dt><dd><code>${escapeHtml(fixed.branch)}</code></dd>`,
        `<dt>Commit</dt><dd><code>${escapeHtml(fixed.commitSha)}</code></dd>`,
        `<dt>Undo</dt><dd><code>sidecar undo --branch ${escapeHtml(fixed.branch)}</code></dd>`,
        `<dt>Diff stat</dt><dd>${diffStat}</dd>`,
        `<dt>Files changed</dt><dd>${files}</dd>`,
        `<dt>Latency</dt><dd>${formatDuration(fixed.latencyMs)}</dd>`,
        prLine,
        "</dl>",
        `<ul class="oracles">${oracles}</ul>`,
        "</div>",
      ].join("");
    })
    .join("");
}

function slopEntries(state: ShiftState): string {
  return state.slopCaught
    .flatMap((incident) =>
      incident.findings.map((finding) => {
        const status = incident.blocked ? "caught" : "observed";

        return [
          '<div class="entry">',
          `<h3>${escapeHtml(finding.ruleId)}</h3>`,
          '<dl class="kv">',
          `<dt>File</dt><dd><code>${escapeHtml(`${finding.filePath}:${finding.line}:${finding.column}`)}</code></dd>`,
          `<dt>Snippet</dt><dd><code>${escapeHtml(finding.snippet)}</code></dd>`,
          `<dt>Status</dt><dd>${status}</dd>`,
          `<dt>Message</dt><dd>${escapeHtml(finding.message)}</dd>`,
          "</dl>",
          "</div>",
        ].join("");
      }),
    )
    .join("");
}

function quarantineEntries(state: ShiftState): string {
  return state.quarantined
    .map((entry) => {
      const failedGates = entry.failedGates.map(escapeHtml).join(", ");
      const diff = `${entry.proposedDiffStats.filesChanged} file(s), +${entry.proposedDiffStats.linesAdded}/-${entry.proposedDiffStats.linesDeleted}`;
      const slopIncidentLine =
        entry.slopIncidents !== undefined && entry.slopIncidents.length > 0
          ? `<dt>Slop incidents</dt><dd>${entry.slopIncidents.length}</dd>`
          : "";

      return [
        '<div class="entry">',
        `<h3>${escapeHtml(describeIssueForState(state, entry.issueId, entry.filePath))}</h3>`,
        '<dl class="kv">',
        `<dt>File</dt><dd><code>${escapeHtml(entry.filePath)}</code></dd>`,
        `<dt>Failed gates</dt><dd>${failedGates}</dd>`,
        `<dt>Attempts</dt><dd>${entry.attempts}</dd>`,
        `<dt>Reason</dt><dd>${escapeHtml(entry.reason)}</dd>`,
        `<dt>Proposed diff</dt><dd>${diff}</dd>`,
        slopIncidentLine,
        `<dt>Rollback confirmed</dt><dd>${entry.rollbackConfirmed ? "yes" : "no"}</dd>`,
        "</dl>",
        "</div>",
      ].join("");
    })
    .join("");
}

function sonarSummaryText(state: ShiftState): string {
  const summary = sonarReportStatus(state);

  if (summary.verdict === "NOT CONFIGURED") {
    return "NOT CONFIGURED (local-only scan)";
  }

  return `${summary.verdict} (status: ${summary.status}, issue delta: ${summary.delta})`;
}

function flakyTestsList(state: ShiftState): string {
  const flakyTests = state.flakyTests ?? [];

  return `<ul>${flakyTests
    .map((testId) => `<li><code>${escapeHtml(testId)}</code></li>`)
    .join("")}</ul>`;
}

function crashEntry(entry: CrashRecoveryEntry): string {
  const resumed =
    entry.resumedAt === undefined
      ? ""
      : ` &rarr; <strong>RESUMED_AT:</strong> <code>${escapeHtml(entry.resumedAt)}</code> step ${entry.stepIndex} of ${entry.totalSteps}`;

  return [
    '<div class="entry">',
    `<p><strong>STOPPED_AT:</strong> <code>${escapeHtml(entry.stoppedAt)}</code> at step <code>${escapeHtml(entry.step)}</code> (${entry.stepIndex} of ${entry.totalSteps})${resumed}</p>`,
    "</div>",
  ].join("");
}

function crashTimelineStrip(state: ShiftState): string {
  const cycles = state.cyclesRun ?? 1;
  const beats = '<li class="beat"></li>'.repeat(cycles);
  const entries = state.crashRecovery ?? [];

  const markers = entries
    .map((entry) => [
      '<li class="crash">',
      `<span class="stop">STOPPED_AT ${escapeHtml(entry.stoppedAt)}</span> `,
      `<span class="step">step ${entry.stepIndex} of ${entry.totalSteps}</span> `,
      entry.resumedAt === undefined
        ? '<span class="resume pending">NOT YET RESUMED</span>'
        : `<span class="resume">RESUMED_AT ${escapeHtml(entry.resumedAt)}</span>`,
      "</li>",
    ].join(""))
    .join("");

  return `<ol class="timeline">${beats}${markers}</ol>`;
}

function needsYouList(state: ShiftState): string {
  const items = deriveNeedsYouItems(state);

  if (items.length === 0) {
    return '<p class="empty">Nothing is waiting on a human.</p>';
  }

  return `<ul>${items
    .map((item) => `<li>${linkify(item)}</li>`)
    .join("")}</ul>`;
}

function carriedOverReviewList(state: ShiftState): string {
  const items = deriveCarriedOverReviewItems(state);
  if (items.length === 0) {
    return "";
  }

  return [
    '<p class="note"><strong>Ready for your review/merge from earlier runs:</strong></p>',
    `<ul>${items.map((item) => `<li>${linkify(item)}</li>`).join("")}</ul>`,
  ].join("");
}

function detailBlocks(state: ShiftState): string {
  const blocks: string[] = [];
  const slopFindings = countSlopFindings(state);

  if (state.settlement !== undefined) {
    const settlement = state.settlement;
    const finished = settlement.finished
      .map(
        (item) =>
          `<li><code>${escapeHtml(item.issueId)}</code> (${escapeHtml(item.status)})</li>`,
      )
      .join("");
    const notStarted = settlement.notStarted
      .map(
        (item) =>
          `<li><code>${escapeHtml(item.issueId)}</code> (${escapeHtml(item.reason ?? "not_started")})</li>`,
      )
      .join("");
    blocks.push(
      `<details><summary>Settlement (${escapeHtml(settlement.stopReason)})</summary>` +
        `<dl class="kv"><dt>Currency</dt><dd><code>${escapeHtml(settlement.currency)}</code></dd>` +
        `<dt>Resumable</dt><dd>${settlement.resumable ? "yes" : "no"}</dd>` +
        `<dt>Elapsed</dt><dd>${formatDuration(settlement.elapsedHours * 3_600_000)}</dd></dl>` +
        `<p>Finished:</p><ul>${finished || "<li>none</li>"}</ul>` +
        `<p>Not started:</p><ul>${notStarted || "<li>none</li>"}</ul>` +
        `</details>`,
    );
  }

  if (state.quarantined.length > 0) {
    blocks.push(
      `<details><summary>Rolled Back (Quarantine Autopsy) (${state.quarantined.length})</summary>${quarantineEntries(state)}</details>`,
    );
  }

  if (slopFindings > 0) {
    blocks.push(
      `<details><summary>Slop Caught Before Commit (${slopFindings})</summary>${slopEntries(state)}</details>`,
    );
  }

  const flakyTests = state.flakyTests ?? [];
  if (flakyTests.length > 0) {
    blocks.push(
      `<details><summary>Flaky Tests Observed (${flakyTests.length})</summary>${flakyTestsList(state)}</details>`,
    );
  }

  const crashRecovery = state.crashRecovery ?? [];
  if (crashRecovery.length > 0) {
    blocks.push(
      `<details><summary>Crash &amp; Recovery Timeline (${crashRecovery.length})</summary>${crashTimelineStrip(state)}${crashRecovery.map(crashEntry).join("")}</details>`,
    );
  }

  return blocks.join("\n  ");
}

export function renderHtmlReport(
  inputState: ShiftState,
  options: ReportRenderOptions = {},
): string {
  const state = redactValue(inputState);
  const repoName = resolveRepoDisplayName(state.repoPath);
  const brief = buildReportBrief(state);
  const needsYou = deriveNeedsYouItems(state);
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
  const prompt = buildAgentPrompt(state, options);
  const sonarSummaryBlock =
    state.sonar?.configured === true
      ? `<p class="note"><strong>SonarQube Quality Gate:</strong> ${escapeHtml(sonarSummaryText(state))}</p>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sidecar report — ${escapeHtml(repoName)}</title>
  <style>
    :root {
      color-scheme: light;
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      background: #ffffff;
      color: #111827;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    main {
      max-width: 820px;
      margin: 0 auto;
      padding: 40px 24px 56px;
    }
    header {
      margin: 0 0 24px;
      padding-bottom: 18px;
      border-bottom: 1px solid #e5e7eb;
    }
    .label {
      margin: 0 0 6px;
      color: #6b7280;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 24px;
      font-weight: 600;
      letter-spacing: -0.01em;
      line-height: 1.2;
    }
    h2 {
      margin: 0 0 10px;
      font-size: 15px;
      font-weight: 600;
    }
    h3 {
      margin: 0 0 6px;
      font-size: 14px;
      font-weight: 600;
    }
    section {
      margin: 0 0 28px;
    }
    .meta {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 20px;
      margin: 0;
      color: #4b5563;
      font-size: 13px;
    }
    .brief {
      margin: 12px 0 0;
      font-size: 15px;
      font-weight: 600;
    }
    code, pre {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Cascadia Mono", monospace;
      font-size: 12px;
    }
    code {
      color: #111827;
    }
    pre {
      margin: 0;
      padding: 0 0 0 12px;
      border-left: 2px solid #d1d5db;
      color: #374151;
      white-space: pre-wrap;
      word-break: break-word;
    }
    a {
      color: #1d4ed8;
      text-underline-offset: 3px;
    }
    ul, ol {
      margin: 0;
      padding-left: 20px;
    }
    li {
      margin: 3px 0;
    }
    .empty {
      margin: 0;
      color: #6b7280;
    }
    section.attention {
      border-left: 2px solid #d97706;
      padding-left: 16px;
    }
    section.attention h2 {
      color: #92400e;
    }
    section.attention li::marker {
      color: #b45309;
      font-weight: 600;
    }
    .copy-button {
      margin: 14px 0 0;
      padding: 7px 14px;
      border: 1px solid #111827;
      border-radius: 6px;
      background: #111827;
      color: #ffffff;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .copy-button:hover {
      background: #1f2937;
    }
    .note {
      margin: 12px 0 0;
    }
    .entry {
      margin: 0 0 16px;
      padding-top: 14px;
      border-top: 1px solid #f0f1f3;
    }
    .entry:first-child {
      padding-top: 0;
      border-top: 0;
    }
    dl.kv {
      display: grid;
      grid-template-columns: 120px 1fr;
      gap: 2px 12px;
      margin: 0;
    }
    dl.kv dt {
      color: #6b7280;
    }
    dl.kv dd {
      margin: 0;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    dl.facts {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 3px 16px;
      margin: 0;
    }
    dl.facts dt {
      color: #6b7280;
    }
    dl.facts dd {
      margin: 0;
      font-variant-numeric: tabular-nums;
    }
    .oracles {
      margin: 8px 0 0;
      padding-left: 0;
      list-style: none;
    }
    .oracle {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 10px;
      padding: 1px 0;
      font-size: 13px;
    }
    .oracle .verdict {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Cascadia Mono", monospace;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
    }
    .oracle.pass .verdict {
      color: #15803d;
    }
    .oracle.fail .verdict {
      color: #b91c1c;
    }
    .oracle .summary {
      color: #4b5563;
    }
    details {
      margin: 0 0 10px;
    }
    summary {
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
    }
    details[open] summary {
      margin-bottom: 10px;
    }
    .timeline {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 10px;
      margin: 0 0 10px;
      padding: 0;
      list-style: none;
    }
    .timeline .beat {
      width: 6px;
      height: 6px;
      background: #9ca3af;
    }
    .timeline .crash {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 12px;
      margin: 0;
    }
    .timeline .crash::before {
      content: "\\2192";
      color: #b91c1c;
    }
    .timeline .stop {
      color: #b91c1c;
      font-weight: 600;
    }
    .timeline .resume {
      color: #15803d;
      font-weight: 600;
    }
    .timeline .resume.pending {
      color: #6b7280;
    }
    .timeline .step {
      color: #6b7280;
    }
    @media (max-width: 640px) {
      main {
        padding: 28px 16px 40px;
      }
      dl.kv {
        grid-template-columns: 1fr;
      }
      dl.kv dd {
        margin-bottom: 4px;
      }
    }
    @media print {
      main {
        max-width: none;
        padding: 0;
      }
    }
  </style>
</head>
<body>
<main>
  <header>
    <p class="label">Sidecar report</p>
    <h1>${escapeHtml(repoName)}</h1>
    <p class="meta">
      <span>Run ID <code>${escapeHtml(state.shiftId)}</code></span>
      <span>Duration ${escapeHtml(formatDuration(elapsedMs))}</span>
      <span>Started ${escapeHtml(state.startedAt)}</span>
      <span>Tokens ${tokens}</span>
      <span>Cost $${state.totals.costUsd.toFixed(4)}</span>
    </p>
    <p class="brief">${escapeHtml(brief)}</p>
  </header>
  <section class="attention">
    <h2>Needs Human Attention (${needsYou.length})</h2>
    ${needsYouList(state)}
    <button type="button" class="copy-button" data-copy-target="agent-prompt">Continue this with agent</button>
    <pre id="agent-prompt" class="agent-prompt" hidden>${escapeHtml(prompt)}</pre>
  </section>
  <section>
    <h2>Proven Fixes (${proven})</h2>
    ${fixedBranchEntries(state)}
    ${carriedOverReviewList(state)}
  </section>
  <section>
    <h2>Summary</h2>
    <dl class="facts">
      <dt>Proven fixes</dt><dd>${proven}</dd>
      <dt>Quarantined</dt><dd>${quarantined}</dd>
      <dt>Slop caught</dt><dd>${slopCaught}</dd>
      <dt>Memory hits</dt><dd>${memoryHits}</dd>
      <dt>Tokens</dt><dd>${tokens}</dd>
      <dt>Cost per verified fix</dt><dd>$${costPerVerifiedFix.toFixed(4)} ${escapeHtml(costUsdNote(costPerVerifiedFix))}</dd>
      <dt>Duration</dt><dd>${escapeHtml(formatDuration(elapsedMs))}</dd>
      <dt>Cycles run</dt><dd>${cycles}</dd>
    </dl>
    ${sonarSummaryBlock}
  </section>
  ${detailBlocks(state)}
</main>
<script>
(function () {
  function legacyCopy(text) {
    var area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    var copied = false;
    try {
      copied = document.execCommand("copy");
    } catch (error) {
      copied = false;
    }
    document.body.removeChild(area);
    return copied;
  }
  function copyText(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        navigator.clipboard.writeText(text).then(
          function () {
            done(true);
          },
          function () {
            done(legacyCopy(text));
          },
        );
        return;
      } catch (error) {
        // Fall through to the legacy copy path.
      }
    }
    done(legacyCopy(text));
  }
  var buttons = document.querySelectorAll("button[data-copy-target]");
  for (var i = 0; i < buttons.length; i += 1) {
    (function (button) {
      var originalLabel = button.textContent || "Continue this with agent";
      button.addEventListener("click", function () {
        var targetId = button.getAttribute("data-copy-target");
        var target = targetId ? document.getElementById(targetId) : null;
        if (!target) {
          return;
        }
        copyText(target.textContent || "", function (copied) {
          button.textContent = copied ? "Copied" : "Copy failed";
          window.setTimeout(function () {
            button.textContent = originalLabel;
          }, 1500);
        });
      });
    })(buttons[i]);
  }
})();
</script>
</body>
</html>
`;
}

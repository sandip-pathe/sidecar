import { redactValue } from "../redact.js";
import type { ShiftState } from "../types.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function oracleBadge(
  gate: string,
  passed: boolean,
  summary: string,
): string {
  const className = passed ? "pass" : "fail";
  const verdict = passed ? "PASS" : "FAIL";

  return [
    `<div class="oracle ${className}">`,
    `<strong>${escapeHtml(gate)}</strong>`,
    `<span>${verdict}</span>`,
    `<span>${escapeHtml(summary)}</span>`,
    "</div>",
  ].join("");
}

function fixedBranchCards(state: ShiftState): string {
  if (state.fixedBranches.length === 0) {
    return "<p class=\"empty\">No fixes passed all five deterministic oracles.</p>";
  }

  return state.fixedBranches
    .map((fixed) => {
      const oracles = fixed.oracleResults
        .map((result) =>
          oracleBadge(result.gate, result.passed, result.summary),
        )
        .join("");

      return [
        "<article>",
        `<h3>${escapeHtml(fixed.issueId)}</h3>`,
        `<p><strong>Branch:</strong> <code>${escapeHtml(fixed.branch)}</code></p>`,
        `<p><strong>Commit:</strong> <code>${escapeHtml(fixed.commitSha)}</code></p>`,
        `<p><strong>Diff stat:</strong> ${
          fixed.diffStats === undefined
            ? `${fixed.filesChanged} file(s)`
            : `${fixed.diffStats.filesChanged} file(s), +${fixed.diffStats.linesAdded}/-${fixed.diffStats.linesDeleted}`
        }</p>`,
        `<p><strong>Latency:</strong> ${fixed.latencyMs}ms</p>`,
        "<section class=\"oracles\">",
        oracles,
        "</section>",
        "</article>",
      ].join("");
    })
    .join("");
}

function slopCards(state: ShiftState): string {
  if (state.slopCaught.length === 0) {
    return "<p class=\"empty\">No slop findings were detected by the deterministic v1 rules.</p>";
  }

  return state.slopCaught
    .flatMap((incident) =>
      incident.findings.map((finding) => {
        const status = incident.blocked ? "caught" : "observed";

        return [
          "<article>",
          `<h3>${escapeHtml(finding.ruleId)}</h3>`,
          `<p><strong>File:</strong> <code>${escapeHtml(`${finding.filePath}:${finding.line}:${finding.column}`)}</code></p>`,
          `<p><strong>Snippet:</strong> <code>${escapeHtml(finding.snippet)}</code></p>`,
          `<p><strong>Status:</strong> ${status}</p>`,
          `<p><strong>Message:</strong> ${escapeHtml(finding.message)}</p>`,
          "</article>",
        ].join("");
      }),
    )
    .join("");
}

function quarantineCards(state: ShiftState): string {
  if (state.quarantined.length === 0) {
    return "<p class=\"empty\">No issues were quarantined.</p>";
  }

  return state.quarantined
    .map((entry) => {
      const failedGates = entry.failedGates.map(escapeHtml).join(", ");
      const diff = `${entry.proposedDiffStats.filesChanged} file(s), +${entry.proposedDiffStats.linesAdded}/-${entry.proposedDiffStats.linesDeleted}`;
      const slopIncidentLine =
        entry.slopIncidents !== undefined && entry.slopIncidents.length > 0
          ? `<p><strong>Slop incidents:</strong> ${entry.slopIncidents.length}</p>`
          : "";

      return [
        "<article>",
        `<h3>${escapeHtml(entry.issueId)}</h3>`,
        `<p><strong>File:</strong> <code>${escapeHtml(entry.filePath)}</code></p>`,
        `<p><strong>Failed gates:</strong> ${failedGates}</p>`,
        `<p><strong>Attempts:</strong> ${entry.attempts}</p>`,
        `<p><strong>Reason:</strong> ${escapeHtml(entry.reason)}</p>`,
        `<p><strong>Proposed diff:</strong> ${diff}</p>`,
        slopIncidentLine,
        `<p><strong>Rollback confirmed:</strong> ${entry.rollbackConfirmed ? "yes" : "no"}</p>`,
        "</article>",
      ].join("");
    })
    .join("");
}

export function renderHtmlReport(inputState: ShiftState): string {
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

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sidecar Morning Report</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f8fa;
      --fg: #111827;
      --card: #ffffff;
      --muted: #4b5563;
      --pass: #047857;
      --fail: #b91c1c;
      --accent: #2563eb;
      --border: #d1d5db;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1220;
        --fg: #f9fafb;
        --card: #111827;
        --muted: #9ca3af;
        --pass: #34d399;
        --fail: #f87171;
        --accent: #60a5fa;
        --border: #374151;
      }
    }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--fg);
      line-height: 1.5;
    }
    main {
      max-width: 960px;
      margin: 0 auto;
      padding: 24px;
    }
    header {
      margin-bottom: 24px;
    }
    h1, h2, h3 {
      margin: 0 0 8px;
    }
    .metrics {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 8px;
      margin-bottom: 24px;
    }
    .metric {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
    }
    .metric strong {
      display: block;
      font-size: 20px;
      color: var(--accent);
    }
    .metric span {
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: .04em;
    }
    article {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      margin-bottom: 12px;
    }
    .oracles {
      display: grid;
      gap: 4px;
      margin-top: 12px;
    }
    .oracle {
      display: grid;
      grid-template-columns: 130px 50px 1fr;
      gap: 8px;
      align-items: center;
      font-size: 13px;
    }
    .oracle.pass strong, .oracle.pass span:nth-child(2) {
      color: var(--pass);
    }
    .oracle.fail strong, .oracle.fail span:nth-child(2) {
      color: var(--fail);
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      font-size: 12px;
    }
    .empty {
      color: var(--muted);
    }
    section {
      margin-bottom: 32px;
    }
  </style>
</head>
<body>
<main>
  <header>
    <h1>Sidecar Morning Report</h1>
    <p>Shift <code>${escapeHtml(state.shiftId)}</code> · Repo <code>${escapeHtml(state.repoPath)}</code> · Model <code>${escapeHtml(state.model)}</code></p>
  </header>
  <section class="metrics" aria-label="Shift metrics">
    <div class="metric"><strong>${proven}</strong><span>Proven</span></div>
    <div class="metric"><strong>${quarantined}</strong><span>Quarantined</span></div>
    <div class="metric"><strong>${slopCaught}</strong><span>Slop caught</span></div>
    <div class="metric"><strong>${memoryHits}</strong><span>Memory hits</span></div>
    <div class="metric"><strong>${tokens}</strong><span>Tokens</span></div>
    <div class="metric"><strong>$${costPerVerifiedFix.toFixed(4)}</strong><span>Cost / verified fix</span></div>
    <div class="metric"><strong>${elapsedMs}ms</strong><span>Elapsed</span></div>
  </section>
  <section>
    <h2>What Is Deterministically Proven to Work</h2>
    ${fixedBranchCards(state)}
  </section>
  <section>
    <h2>What AI Faked/Skipped (Slop Caught)</h2>
    ${slopCards(state)}
  </section>
  <section>
    <h2>What Sidecar Refused to Touch (Quarantine Autopsy)</h2>
    ${quarantineCards(state)}
  </section>
</main>
</body>
</html>
`;
}

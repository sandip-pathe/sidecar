import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MORNING_REPORT_FILE,
  MORNING_REPORT_HTML_FILE,
  writeDualMorningReport,
} from "../src/report/index.js";
import { renderHtmlReport } from "../src/report/html.js";
import { renderMarkdownReport } from "../src/report/markdown.js";
import { createInitialShiftState } from "../src/state.js";
import type {
  OracleResult,
  ShiftState,
  SlopFinding,
} from "../src/types.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const oracleResult: OracleResult = {
  gate: "slop_detector",
  passed: true,
  status: "pass",
  durationMs: 12,
  summary: "No new slop findings",
};

const slopFinding: SlopFinding = {
  ruleId: "todo_fixme_stub",
  filePath: "src/example.ts",
  line: 4,
  column: 1,
  snippet: "// TODO: fix with fw_secret_key_123",
  message: "TODO stub detected",
  baseline: false,
  fingerprint: "fingerprint",
};

function buildState(): ShiftState {
  const state = createInitialShiftState({
    shiftId: "sidecar-report",
    repoPath: "D:/repo",
    model: "test-model",
    now: "2026-12-19T12:00:00.000Z",
    baseline: {
      failingTests: [],
      slopFingerprints: [],
      typecheckDiagnostics: [],
      lintDiagnostics: [],
      capturedAt: "2026-12-19T12:00:00.000Z",
    },
  });

  return {
    ...state,
    updatedAt: "2026-12-19T12:01:00.000Z",
    totals: {
      tokensIn: 10,
      tokensOut: 20,
      costUsd: 0.5,
      memoryHits: 2,
      slopBlocked: 1,
    },
    fixedBranches: [
      {
        issueId: "issue-fixed",
        branch: "sidecar/issue-fixed",
        commitSha: "abc123",
        filesChanged: 1,
        diffStats: {
          filesChanged: 1,
          linesAdded: 1,
          linesDeleted: 1,
          files: [
            {
              path: "src/example.ts",
              linesAdded: 1,
              linesDeleted: 1,
              binary: false,
            },
          ],
        },
        costUsd: 0,
        latencyMs: 123,
        oracleResults: [oracleResult],
      },
    ],
    slopCaught: [
      {
        issueId: "issue-slop",
        attempt: 1,
        source: "proposal",
        findings: [slopFinding],
        blocked: true,
      },
    ],
    quarantined: [
      {
        issueId: "issue-quarantined",
        filePath: "src/quarantine.ts",
        attempts: 2,
        failedGates: ["slop_detector", "tests"],
        reason: "Failed gates: slop_detector, tests. fw_secret_key_123",
        proposedDiffStats: {
          filesChanged: 1,
          linesAdded: 2,
          linesDeleted: 3,
          files: [
            {
              path: "src/quarantine.ts",
              linesAdded: 2,
              linesDeleted: 3,
              binary: false,
            },
          ],
        },
        rollbackConfirmed: true,
        slopIncidents: [
          {
            issueId: "issue-quarantined",
            attempt: 1,
            source: "proposal",
            findings: [slopFinding],
            blocked: true,
          },
        ],
      },
    ],
  };
}

describe("dual morning report", () => {
  it("renders all three Founder Truth sections, metrics, and no leaked secrets", () => {
    const state = buildState();
    const markdown = renderMarkdownReport(state);
    const html = renderHtmlReport(state);

    for (const report of [markdown, html]) {
      expect(report).toContain(
        "What Is Deterministically Proven to Work",
      );
      expect(report).toContain("What AI Faked/Skipped (Slop Caught)");
      expect(report).toContain("What Sidecar Refused to Touch (Quarantine Autopsy)");
      expect(report).toContain("sidecar/issue-fixed");
      expect(report).toContain("+1/-1");
      expect(report).toContain("slop_detector");
      expect(report).toContain("src/example.ts:4:1");
      expect(report).toContain("Rollback confirmed");
      expect(report).toContain("Slop incidents");
      expect(report).not.toContain("fw_secret_key_123");
    }

    expect(markdown).toContain("Proven: **1**");
    expect(markdown).toContain("Quarantined: **1**");
    expect(markdown).toContain("Slop caught: **1**");
    expect(markdown).toContain("Memory hits: **2**");
    expect(markdown).toContain("Tokens: **30**");
    expect(markdown).toContain("Cost per verified fix: **$0.5000**");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  it("writes both report files atomically into the run directory", () => {
    const runDir = createTempDir("sidecar-report-");
    const state = buildState();
    const paths = writeDualMorningReport(runDir, state);
    const markdownPath = join(runDir, MORNING_REPORT_FILE);
    const htmlPath = join(runDir, MORNING_REPORT_HTML_FILE);

    expect(paths.markdownPath).toBe(markdownPath);
    expect(paths.htmlPath).toBe(htmlPath);
    expect(readFileSync(markdownPath, "utf8")).toContain(
      "What Is Deterministically Proven to Work",
    );
    expect(readFileSync(htmlPath, "utf8")).toContain(
      "What Sidecar Refused to Touch (Quarantine Autopsy)",
    );

    cleanupTempDir(runDir);
  });
});
